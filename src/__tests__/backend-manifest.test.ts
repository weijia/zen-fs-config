/**
 * 后端清单：单写者提交 + 幂等（BACKEND-KEY.zh-CN.md）。
 *
 * 清单只依赖 ZenFS 的 `readFile` / `writeFile`，不认识任何后端类型、没有
 * token / ETag / sha 之类的专用能力。并发安全靠「写后读回校验 + 重读重放」。
 *
 * 锁住的不变量：
 * - M1 首次提交 revision=1，且同样的操作产生逐字节相同的文本；
 * - M2 同内容重放 → committed=false，不写、revision 不变；
 * - M3 写入被覆盖 → 读回校验发现 → 重读重放 → 两条都在，revision 只 +1；
 * - M4 一直被覆盖 → 抛错，不假装成功；
 * - M5 删除幂等；
 * - M6 解析容错：坏 JSON / 键与内容不符 / 同键重复 都不会丢整份清单；
 * - M7 旧描述符合并：内容相同、旧 id 不同 → 收敛成一条，并给出别名；
 * - M8 影子投影：id 可作文件名，投影结果确定；
 * - M9 写后校验的判定本身（opsLanded）。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import {
  GITEE_BACKEND_METADATA,
  REMOTESTORAGE_BACKEND_METADATA,
  registerBackend,
} from '../backend-registry';
import { computeBackendKey } from '../backend-key';
import {
  MANIFEST_PATH,
  ManifestConflictError,
  commitBackendOps,
  emptyManifest,
  legacyIdOf,
  mergeLegacyDescriptors,
  opsLanded,
  parseManifest,
  projectLegacyFiles,
  readManifest,
  serializeManifest,
  shadowFingerprint,
  type ManifestEntry,
  type ManifestFileSystem,
} from '../backend-manifest';

beforeAll(() => {
  const stub = async () => {
    throw new Error('not used in unit test');
  };
  registerBackend('Gitee', stub as never, GITEE_BACKEND_METADATA);
  registerBackend('RemoteStorage', stub as never, REMOTESTORAGE_BACKEND_METADATA);
});

const dec = new TextDecoder();

/**
 * 内存文件系统 —— 只有 ZenFS 的两个方法。
 *
 * `overwriteAfterWrite` 用来模拟「我写完之后，另一台设备基于更旧的快照又写了一遍」，
 * 这正是没有条件写时唯一危险的窗口。
 */
class FakeFS implements ManifestFileSystem {
  files = new Map<string, string>();
  writes = 0;
  overwriteAfterWrite: string[] = [];

  async readFile(path: string): Promise<Uint8Array> {
    const text = this.files.get(path);
    if (text === undefined) {
      const err: any = new Error(`ENOENT: ${path}`);
      err.code = 'ENOENT';
      throw err;
    }
    return new TextEncoder().encode(text);
  }

  async writeFile(path: string, data: Uint8Array): Promise<void> {
    this.writes += 1;
    this.files.set(path, dec.decode(data));
    const injected = this.overwriteAfterWrite.shift();
    if (injected !== undefined) this.files.set(path, injected);
  }

  text(): string | undefined {
    return this.files.get(MANIFEST_PATH);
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
    const a = new FakeFS();
    const b = new FakeFS();
    const entry = giteeEntry();
    const ops = [{ op: 'put' as const, key: entry.key, entry }];
    const ra = await commitBackendOps(a, ops, { now: () => 1 });
    const rb = await commitBackendOps(b, ops, { now: () => 1 });
    expect(ra.committed).toBe(true);
    expect(ra.manifest.revision).toBe(1);
    expect(a.text()).toBe(b.text());
    expect(rb.committed).toBe(true);
  });

  it('同内容重放：committed=false、不再写、revision 不变', async () => {
    const fs = new FakeFS();
    const entry = giteeEntry();
    const ops = [{ op: 'put' as const, key: entry.key, entry }];
    const first = await commitBackendOps(fs, ops, { now: () => 1 });
    const firstText = fs.text();
    const writesAfterFirst = fs.writes;
    const second = await commitBackendOps(fs, ops, { now: () => 999 });
    expect(first.committed).toBe(true);
    expect(second.committed).toBe(false);
    expect(second.manifest.revision).toBe(first.manifest.revision);
    expect(fs.writes).toBe(writesAfterFirst);
    expect(fs.text()).toBe(firstText);
  });
});

describe('M3 写入被覆盖 → 读回校验后重放', () => {
  it('别人的条目保留，revision 只 +1', async () => {
    const fs = new FakeFS();
    const mine = giteeEntry('mine');
    const theirs = giteeEntry('theirs');

    await commitBackendOps(fs, [{ op: 'put', key: mine.key, entry: mine }], { now: () => 1 });

    // 我写完这一版之后，另一台设备基于「只有它自己」的快照又写了一遍。
    fs.overwriteAfterWrite.push(
      serializeManifest({ version: 2, revision: 1, updatedAt: 2, backends: [theirs] }),
    );

    const result = await commitBackendOps(
      fs,
      [{ op: 'put', key: mine.key, entry: { ...mine, description: '改描述' } }],
      { now: () => 3 },
    );

    expect(result.committed).toBe(true);
    expect(result.attempts).toBe(1);
    expect(result.manifest.revision).toBe(2);
    expect(result.manifest.backends.map((e) => e.key).sort()).toEqual([mine.key, theirs.key].sort());
    expect(result.manifest.backends.find((e) => e.key === mine.key)!.description).toBe('改描述');
  });

  it('重放后落盘内容与返回的清单一致', async () => {
    const fs = new FakeFS();
    const mine = giteeEntry('mine');
    const theirs = giteeEntry('theirs');
    await commitBackendOps(fs, [{ op: 'put', key: mine.key, entry: mine }], { now: () => 1 });
    fs.overwriteAfterWrite.push(
      serializeManifest({ version: 2, revision: 1, updatedAt: 2, backends: [theirs] }),
    );
    const result = await commitBackendOps(fs, [{ op: 'put', key: mine.key, entry: mine }], { now: () => 3 });
    expect(fs.text()).toBe(serializeManifest(result.manifest));
  });
});

describe('M4 一直被覆盖', () => {
  it('重试耗尽抛错，不假装成功', async () => {
    const fs = new FakeFS();
    const mine = giteeEntry('mine');
    const theirs = giteeEntry('theirs');
    const theirText = serializeManifest({ version: 2, revision: 1, updatedAt: 2, backends: [theirs] });
    fs.overwriteAfterWrite = [theirText, theirText, theirText, theirText, theirText, theirText, theirText];

    await expect(
      commitBackendOps(fs, [{ op: 'put', key: mine.key, entry: mine }], { maxRetries: 2, now: () => 3 }),
    ).rejects.toBeInstanceOf(ManifestConflictError);
    // 远端停在被覆盖后的状态，而不是我的半截写入
    expect(fs.text()).toBe(theirText);
  });
});

describe('M5 删除幂等', () => {
  it('删两次：第一次提交，第二次无操作', async () => {
    const fs = new FakeFS();
    const entry = giteeEntry();
    await commitBackendOps(fs, [{ op: 'put', key: entry.key, entry }]);
    const del = await commitBackendOps(fs, [{ op: 'delete', key: entry.key }]);
    const again = await commitBackendOps(fs, [{ op: 'delete', key: entry.key }]);
    expect(del.committed).toBe(true);
    expect(del.manifest.backends).toEqual([]);
    expect(again.committed).toBe(false);
    expect(again.manifest.revision).toBe(del.manifest.revision);
  });
});

describe('M9 写后校验的判定', () => {
  const entry = giteeEntry();

  it('put 已落地 → true；内容不同 → false', () => {
    const manifest = { version: 2, revision: 1, backends: [entry] };
    expect(opsLanded(manifest, [{ op: 'put', key: entry.key, entry }])).toBe(true);
    expect(
      opsLanded(manifest, [{ op: 'put', key: entry.key, entry: { ...entry, description: '别的' } }]),
    ).toBe(false);
  });

  it('put 丢失 → false', () => {
    expect(opsLanded(emptyManifest(), [{ op: 'put', key: entry.key, entry }])).toBe(false);
  });

  it('delete 已生效 → true；还在 → false', () => {
    expect(opsLanded(emptyManifest(), [{ op: 'delete', key: entry.key }])).toBe(true);
    expect(
      opsLanded({ version: 2, revision: 1, backends: [entry] }, [{ op: 'delete', key: entry.key }]),
    ).toBe(false);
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

  it('readManifest 对不存在的文件返回空清单', async () => {
    const snapshot = await readManifest(new FakeFS());
    expect(snapshot.text).toBeNull();
    expect(snapshot.manifest.backends).toEqual([]);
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
  });

  it('有旧 id 时影子文件沿用旧文件名（过渡期不制造新文件）', () => {
    expect(projectLegacyFiles(manifest).map((f) => f.path)).toEqual([
      '.meta/backends/x.json',
      '.meta/backends/y.json',
    ]);
  });

  it('没有旧 id 时回落到键派生的 id', () => {
    const bare = {
      version: 2,
      revision: 1,
      backends: [
        {
          key: mergeLegacyDescriptors(emptyManifest(), [
            { id: 'z', type: 'Gitee', options: { owner: 'a', repo: 'b', branch: 'master' } },
          ]).manifest.backends[0].key,
          type: 'Gitee',
          options: { owner: 'a', repo: 'b', branch: 'master' },
        },
      ],
    };
    expect(projectLegacyFiles(bare)[0].id).toBe(legacyIdOf(bare.backends[0].key));
  });
});

describe('提交前校验钩子', () => {
  it('validate 抛错 → 不写远端', async () => {
    const fs = new FakeFS();
    const entry = giteeEntry();
    await expect(
      commitBackendOps(fs, [{ op: 'put', key: entry.key, entry }], {
        validate: () => {
          throw new Error('零后端不允许');
        },
      }),
    ).rejects.toThrow('零后端不允许');
    expect(fs.writes).toBe(0);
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
