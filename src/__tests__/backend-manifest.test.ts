/**
 * 后端清单：单写者提交 + 幂等（BACKEND-KEY.zh-CN.md）。
 *
 * 锁住的不变量：
 * - M1 首次提交 revision=1，且同样的操作产生逐字节相同的文本；
 * - M2 同内容重放 → committed=false，不写、revision 不变；
 * - M3 令牌过期 → 重读后只重放自己的 ops，别人的条目保留，revision 只在成功那次 +1；
 * - M4 冲突重试耗尽 → 抛错，绝不退化成无条件覆盖；
 * - M5 删除幂等；
 * - M6 解析容错：坏 JSON / 键与内容不符 / 同键重复 都不会丢整份清单；
 * - M7 旧描述符合并：内容相同、旧 id 不同 → 收敛成一条，并给出别名；
 * - M8 影子投影：id 可作文件名，投影结果确定。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import {
  GITEE_BACKEND_METADATA,
  REMOTESTORAGE_BACKEND_METADATA,
  registerBackend,
} from '../backend-registry';
import { computeBackendKey, fnv1a64 } from '../backend-key';
import {
  MANIFEST_PATH,
  ManifestConflictError,
  commitBackendOps,
  emptyManifest,
  legacyIdOf,
  mergeLegacyDescriptors,
  parseManifest,
  projectLegacyFiles,
  readManifest,
  serializeManifest,
  shadowFingerprint,
  type ManifestEntry,
  type RevisionedTextStore,
} from '../backend-manifest';

beforeAll(() => {
  const stub = async () => {
    throw new Error('not used in unit test');
  };
  registerBackend('Gitee', stub as never, GITEE_BACKEND_METADATA);
  registerBackend('RemoteStorage', stub as never, REMOTESTORAGE_BACKEND_METADATA);
});

class FakeStore implements RevisionedTextStore {
  files = new Map<string, string>();
  writes = 0;
  /** 接下来 N 次写入直接冲突（模拟别人抢先写）。 */
  forcedConflicts = 0;

  private tokenOf(text: string): string {
    return `sha:${fnv1a64(text).slice(0, 12)}`;
  }

  async read(path: string): Promise<{ text: string; token: string } | null> {
    const text = this.files.get(path);
    if (text === undefined) return null;
    return { text, token: this.tokenOf(text) };
  }

  async write(path: string, text: string, token: string | null): Promise<{ token: string }> {
    if (this.forcedConflicts > 0) {
      this.forcedConflicts -= 1;
      throw new ManifestConflictError();
    }
    const current = this.files.get(path);
    if (token === null) {
      if (current !== undefined) throw new ManifestConflictError();
    } else if (current === undefined || this.tokenOf(current) !== token) {
      throw new ManifestConflictError();
    }
    this.writes += 1;
    this.files.set(path, text);
    return { token: this.tokenOf(text) };
  }

  /** 模拟另一台设备的写入（不带条件，直接改）。 */
  externalWrite(text: string): void {
    this.files.set(MANIFEST_PATH, text);
  }
}

const giteeEntry = (repo = 'configs'): ManifestEntry => {
  const key = computeBackendKey({ type: 'Gitee', options: { owner: 'weijia432', repo, branch: 'master' } });
  return {
    key,
    type: 'Gitee',
    options: { owner: 'weijia432', repo, branch: 'master', token: 't' },
    createdAt: 100,
  };
};

describe('M1/M2 首次提交与重放', () => {
  it('首次提交 revision=1，两次独立提交产生相同文本', async () => {
    const a = new FakeStore();
    const b = new FakeStore();
    const ops = [{ op: 'put' as const, key: giteeEntry().key, entry: giteeEntry() }];
    const ra = await commitBackendOps(a, ops, { now: () => 1 });
    const rb = await commitBackendOps(b, ops, { now: () => 1 });
    expect(ra.committed).toBe(true);
    expect(ra.manifest.revision).toBe(1);
    expect(a.files.get(MANIFEST_PATH)).toBe(b.files.get(MANIFEST_PATH));
    expect(rb.committed).toBe(true);
  });

  it('同内容重放：committed=false、不再写、revision 不变', async () => {
    const store = new FakeStore();
    const entry = giteeEntry();
    const ops = [{ op: 'put' as const, key: entry.key, entry }];
    const first = await commitBackendOps(store, ops, { now: () => 1 });
    const firstText = store.files.get(MANIFEST_PATH);
    const writesAfterFirst = store.writes;
    const second = await commitBackendOps(store, ops, { now: () => 999 });
    expect(first.committed).toBe(true);
    expect(second.committed).toBe(false);
    expect(second.manifest.revision).toBe(first.manifest.revision);
    expect(store.writes).toBe(writesAfterFirst);
    expect(store.files.get(MANIFEST_PATH)).toBe(firstText);
  });
});

describe('M3 令牌过期 → 重读重放', () => {
  it('别人的条目保留，revision 只 +1', async () => {
    const store = new FakeStore();
    const mine = giteeEntry('mine');
    await commitBackendOps(store, [{ op: 'put', key: mine.key, entry: mine }], { now: () => 1 });

    // 另一台设备抢先写入自己的后端
    const theirs = giteeEntry('theirs');
    const store2 = new FakeStore();
    store2.files = store.files;
    const theirCommit = await commitBackendOps(store2, [{ op: 'put', key: theirs.key, entry: theirs }], { now: () => 2 });

    // 我们用已经过期的快照提交：先按旧令牌写 → 冲突 → 重读合并
    const stale = await readManifest(store, MANIFEST_PATH);
    expect(stale.manifest.revision).toBe(theirCommit.manifest.revision);

    const result = await commitBackendOps(store, [{ op: 'put', key: mine.key, entry: { ...mine, description: '改描述' } }], {
      now: () => 3,
    });
    expect(result.committed).toBe(true);
    expect(result.manifest.revision).toBe(theirCommit.manifest.revision + 1);
    const keys = result.manifest.backends.map((b) => b.key).sort();
    expect(keys).toEqual([theirs.key, mine.key].sort());
  });

  it('重试成功前不产生半写法：只写一次', async () => {
    const store = new FakeStore();
    store.forcedConflicts = 2;
    const entry = giteeEntry();
    const result = await commitBackendOps(store, [{ op: 'put', key: entry.key, entry }], { now: () => 1 });
    expect(result.attempts).toBe(2);
    expect(result.committed).toBe(true);
    expect(store.writes).toBe(1);
    expect(result.manifest.revision).toBe(1);
  });
});

describe('M4 重试耗尽', () => {
  it('抛错且不留半截数据', async () => {
    const store = new FakeStore();
    store.forcedConflicts = 10;
    const entry = giteeEntry();
    await expect(
      commitBackendOps(store, [{ op: 'put', key: entry.key, entry }], { maxRetries: 2 }),
    ).rejects.toBeInstanceOf(ManifestConflictError);
    expect(store.files.get(MANIFEST_PATH)).toBeUndefined();
    expect(store.writes).toBe(0);
  });
});

describe('M5 删除幂等', () => {
  it('删两次：第一次提交，第二次无操作', async () => {
    const store = new FakeStore();
    const entry = giteeEntry();
    await commitBackendOps(store, [{ op: 'put', key: entry.key, entry }]);
    const del = await commitBackendOps(store, [{ op: 'delete', key: entry.key }]);
    const again = await commitBackendOps(store, [{ op: 'delete', key: entry.key }]);
    expect(del.committed).toBe(true);
    expect(del.manifest.backends).toEqual([]);
    expect(again.committed).toBe(false);
    expect(again.manifest.revision).toBe(del.manifest.revision);
  });
});

describe('M6 解析容错', () => {
  it('坏 JSON 返回空清单并记录问题，不抛', () => {
    const parsed = parseManifest('{ not json');
    expect(parsed.manifest.backends).toEqual([]);
    expect(parsed.problems[0].reason).toContain('invalid json');
  });

  it('键与内容不符的条目被隔离，其余照常', () => {
    const good = giteeEntry();
    const doc = {
      version: 2,
      revision: 3,
      backends: [
        { key: 'gitee:a/b@master#000000000000', type: 'Gitee', options: { owner: 'a', repo: 'b', branch: 'master' } },
        { key: good.key, type: good.type, options: good.options, createdAt: 100 },
      ],
    };
    const parsed = parseManifest(JSON.stringify(doc));
    expect(parsed.manifest.backends).toHaveLength(1);
    expect(parsed.manifest.backends[0].key).toBe(good.key);
    expect(parsed.problems.some((p) => p.reason.startsWith('key mismatch'))).toBe(true);
  });

  it('同键重复保留 createdAt 更早的一条', () => {
    const key = computeBackendKey({ type: 'Gitee', options: { owner: 'o', repo: 'r', branch: 'master' } });
    const doc = {
      version: 2,
      revision: 1,
      backends: [
        { key, type: 'Gitee', options: { owner: 'o', repo: 'r', branch: 'master' }, description: '晚', createdAt: 200 },
        { key, type: 'Gitee', options: { owner: 'o', repo: 'r', branch: 'master' }, description: '早', createdAt: 100 },
      ],
    };
    const parsed = parseManifest(JSON.stringify(doc));
    expect(parsed.manifest.backends).toHaveLength(1);
    expect(parsed.manifest.backends[0].description).toBe('早');
  });
});

describe('M7 旧描述符合并', () => {
  it('内容相同、旧 id 不同 → 一条清单 + 两条别名', () => {
    const result = mergeLegacyDescriptors(emptyManifest(), [
      { id: 'gitee', type: 'Gitee', options: { owner: 'o', repo: 'r', branch: 'master', token: 'a' }, createdAt: 200 },
      { id: 'Gitee-replica', type: 'Gitee', options: { owner: 'o', repo: 'r', branch: 'master', token: 'a' }, createdAt: 100 },
    ]);
    const key = computeBackendKey({ type: 'Gitee', options: { owner: 'o', repo: 'r', branch: 'master' } });
    expect(result.manifest.backends).toHaveLength(1);
    expect(result.manifest.backends[0].key).toBe(key);
    expect(result.manifest.backends[0].createdAt).toBe(100);
    expect(result.aliases.map((a) => a.into)).toEqual([key, key]);
    expect(result.dropped).toEqual(['Gitee-replica']);
  });

  it('不同仓库 → 两条', () => {
    const result = mergeLegacyDescriptors(emptyManifest(), [
      { id: 'a', type: 'Gitee', options: { owner: 'o', repo: 'r1', branch: 'master' } },
      { id: 'b', type: 'Gitee', options: { owner: 'o', repo: 'r2', branch: 'master' } },
    ]);
    expect(result.manifest.backends).toHaveLength(2);
    expect(result.dropped).toEqual([]);
  });
});

describe('M8 影子投影', () => {
  const manifest = mergeLegacyDescriptors(emptyManifest(), [
    { id: 'x', type: 'Gitee', options: { owner: 'weijia432', repo: 'configs', branch: 'master' }, description: '主仓' },
    { id: 'y', type: 'RemoteStorage', options: { href: 'https://storage.5apps.com/weijia/', basePath: '/app_data/golf', token: 't' } },
  ]).manifest;

  it('旧文件名 id 合法（无 / \\ ..）', () => {
    for (const entry of manifest.backends) {
      const id = legacyIdOf(entry.key);
      expect(id).not.toContain('/');
      expect(id).not.toContain('\\');
      expect(id).not.toContain('..');
      expect(id.length).toBeGreaterThan(0);
    }
  });

  it('投影确定：两次结果指纹相同', () => {
    expect(shadowFingerprint(projectLegacyFiles(manifest))).toBe(shadowFingerprint(projectLegacyFiles(manifest)));
    expect(projectLegacyFiles(manifest).map((f) => f.path)).toEqual([
      `.meta/backends/${legacyIdOf(manifest.backends[0].key)}.json`,
      `.meta/backends/${legacyIdOf(manifest.backends[1].key)}.json`,
    ]);
  });
});

describe('提交前校验钩子', () => {
  it('validate 抛错 → 不写远端', async () => {
    const store = new FakeStore();
    const entry = giteeEntry();
    await expect(
      commitBackendOps(store, [{ op: 'put', key: entry.key, entry }], {
        validate: () => {
          throw new Error('零后端不允许');
        },
      }),
    ).rejects.toThrow('零后端不允许');
    expect(store.writes).toBe(0);
  });
});

describe('序列化稳定性', () => {
  it('ops 顺序不同，清单文本相同', () => {
    const a = giteeEntry('a');
    const b = giteeEntry('b');
    const m = (list: ManifestEntry[]) =>
      serializeManifest({ version: 2, revision: 1, updatedAt: 1, backends: list });
    expect(m([a, b])).toBe(m([b, a]));
  });
});
