/**
 * 清单的条件写适配器。
 *
 * 锁住的不变量：
 * - A1 Gitee：token 就是 blob sha，sha 过期必须变成 `ManifestConflictError`（可重试）；
 * - A2 Gitee：首次创建用 create、已有用 update，拿到新 sha 作为新 token；
 * - A3 RemoteStorage：token 就是 ETag，创建用 `If-None-Match: *`、覆盖用 `If-Match`；
 * - A4 RemoteStorage：412 → 冲突；
 * - A5 兜底 FS：内容相同不写（幂等），内容被改过就冲突；
 * - A6 三个适配器都能直接喂给 `commitBackendOps`，端到端跑出 revision 1→2 且重放无写。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import {
  GITEE_BACKEND_METADATA,
  registerBackend,
} from '../backend-registry';
import { computeBackendKey } from '../backend-key';
import {
  ManifestConflictError,
  commitBackendOps,
  readManifest,
  serializeManifest,
  type ManifestEntry,
} from '../backend-manifest';
import {
  fsTextStore,
  giteeTextStore,
  remoteStorageTextStore,
  tagFsStore,
  tagGiteeStore,
  type TextFileSystem,
} from '../backend-manifest-remote';

beforeAll(() => {
  registerBackend('Gitee', (async () => {
    throw new Error('unused');
  }) as never, GITEE_BACKEND_METADATA);
});

const enc = new TextEncoder();
const dec = new TextDecoder();

/** 忠实执行 sha 前置条件的 Gitee 桩：拿错 sha 就 409。 */
class StrictGiteeApi {
  files = new Map<string, { content: Uint8Array; sha: string }>();
  seq = 0;
  createCalls = 0;
  updateCalls = 0;

  private nextSha(): string {
    this.seq += 1;
    return `sha-${String(this.seq).padStart(4, '0')}`;
  }

  async getFileSha(path: string): Promise<string | null> {
    return this.files.get(path)?.sha ?? null;
  }

  async getRaw(path: string): Promise<Uint8Array> {
    const f = this.files.get(path);
    if (!f) {
      const err: any = new Error('404');
      err.status = 404;
      throw err;
    }
    return f.content;
  }

  async createFile(path: string, content: Uint8Array): Promise<string> {
    this.createCalls += 1;
    if (this.files.has(path)) {
      const err: any = new Error('409 file exists');
      err.status = 409;
      throw err;
    }
    const sha = this.nextSha();
    this.files.set(path, { content, sha });
    return sha;
  }

  async updateFile(path: string, content: Uint8Array, sha?: string): Promise<string> {
    this.updateCalls += 1;
    const current = this.files.get(path);
    if (!current || current.sha !== sha) {
      const err: any = new Error('409 sha mismatch');
      err.status = 409;
      throw err;
    }
    const next = this.nextSha();
    this.files.set(path, { content, sha: next });
    return next;
  }

  async deleteFile(path: string, sha?: string): Promise<void> {
    const current = this.files.get(path);
    if (!current || current.sha !== sha) {
      const err: any = new Error('409 sha mismatch');
      err.status = 409;
      throw err;
    }
    this.files.delete(path);
  }
}

describe('A1/A2 Gitee 适配器', () => {
  it('缺失时 read 返回 null', async () => {
    const api = new StrictGiteeApi();
    expect(await giteeTextStore(api).read('.meta/x.json')).toBeNull();
  });

  it('首次写入用 create，token 是新 sha；再读拿到同一 token', async () => {
    const api = new StrictGiteeApi();
    const store = giteeTextStore(api);
    const { token } = await store.write('.meta/x.json', 'hello', null);
    expect(api.createCalls).toBe(1);
    expect(token).toBe(api.files.get('.meta/x.json')!.sha);
    const read = await store.read('.meta/x.json');
    expect(read).toEqual({ text: 'hello', token });
  });

  it('带正确 token 的覆盖用 update，sha 变化', async () => {
    const api = new StrictGiteeApi();
    const store = giteeTextStore(api);
    const first = await store.write('.meta/x.json', 'v1', null);
    const second = await store.write('.meta/x.json', 'v2', first.token);
    expect(api.updateCalls).toBe(1);
    expect(second.token).not.toBe(first.token);
    expect((await store.read('.meta/x.json'))!.text).toBe('v2');
  });

  it('sha 过期 → ManifestConflictError', async () => {
    const api = new StrictGiteeApi();
    const store = giteeTextStore(api);
    const first = await store.write('.meta/x.json', 'v1', null);
    await store.write('.meta/x.json', 'v2', first.token); // 别人先改
    await expect(store.write('.meta/x.json', 'v3', first.token)).rejects.toBeInstanceOf(ManifestConflictError);
  });

  it('已存在时用 null token 创建 → 冲突', async () => {
    const api = new StrictGiteeApi();
    const store = giteeTextStore(api);
    await store.write('.meta/x.json', 'v1', null);
    await expect(store.write('.meta/x.json', 'v1', null)).rejects.toBeInstanceOf(ManifestConflictError);
  });
});

// ---------------------------------------------------------------------------
// RemoteStorage：用假 fetch 精确控制 ETag
// ---------------------------------------------------------------------------

interface FakeResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

class FakeRemoteStorage {
  files = new Map<string, { text: string; etag: string }>();
  seq = 0;
  lastRequest: { url: string; method: string; ifMatch?: string; ifNoneMatch?: string; body?: string } | null = null;

  fetch = async (url: string, init: any = {}): Promise<FakeResponse> => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    this.lastRequest = {
      url,
      method: init.method ?? 'GET',
      ifMatch: headers['If-Match'],
      ifNoneMatch: headers['If-None-Match'],
      body: typeof init.body === 'string' ? init.body : undefined,
    };
    const path = url;
    const current = this.files.get(path);

    if ((init.method ?? 'GET') === 'GET') {
      if (!current) return this.res(404, null, '');
      return this.res(200, current.etag, current.text);
    }

    if (headers['If-None-Match'] === '*' && current) return this.res(412, current.etag, '');
    if (headers['If-Match'] !== undefined && (!current || current.etag !== headers['If-Match'])) {
      return this.res(412, current?.etag ?? null, '');
    }
    this.seq += 1;
    const etag = `"etag-${this.seq}"`;
    this.files.set(path, { text: String(init.body ?? ''), etag });
    return this.res(200, etag, '');
  };

  private res(status: number, etag: string | null, body: string): FakeResponse {
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name: string) => (name.toLowerCase() === 'etag' ? etag : null) },
      text: async () => body,
    };
  }
}

describe('A3/A4 RemoteStorage 适配器', () => {
  it('URL 由 href + basePath + path 拼出，创建带 If-None-Match: *', async () => {
    const rs = new FakeRemoteStorage();
    const store = remoteStorageTextStore({
      href: 'https://storage.5apps.com/weijia/',
      basePath: '/app_data/configs',
      token: 't',
      fetchImpl: rs.fetch as any,
    });
    const { token } = await store.write('.meta/backends.manifest.json', '{}', null);
    expect(rs.lastRequest!.url).toBe('https://storage.5apps.com/weijia/app_data/configs/.meta/backends.manifest.json');
    expect(rs.lastRequest!.ifNoneMatch).toBe('*');
    expect(token).toBe('"etag-1"');
  });

  it('覆盖带 If-Match，读回来 token 就是 ETag', async () => {
    const rs = new FakeRemoteStorage();
    const store = remoteStorageTextStore({
      href: 'https://h/',
      token: 't',
      fetchImpl: rs.fetch as any,
    });
    const first = await store.write('m.json', 'v1', null);
    await store.write('m.json', 'v2', first.token);
    expect(rs.lastRequest!.ifMatch).toBe(first.token);
    const read = await store.read('m.json');
    expect(read!.text).toBe('v2');
    expect(read!.token).toBe('"etag-2"');
  });

  it('412 → ManifestConflictError', async () => {
    const rs = new FakeRemoteStorage();
    const store = remoteStorageTextStore({ href: 'https://h/', token: 't', fetchImpl: rs.fetch as any });
    const first = await store.write('m.json', 'v1', null);
    await store.write('m.json', 'v2', first.token);
    await expect(store.write('m.json', 'v3', first.token)).rejects.toBeInstanceOf(ManifestConflictError);
  });

  it('404 → read 返回 null', async () => {
    const rs = new FakeRemoteStorage();
    const store = remoteStorageTextStore({ href: 'https://h/', token: 't', fetchImpl: rs.fetch as any });
    expect(await store.read('nope.json')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 兜底 FS
// ---------------------------------------------------------------------------

class MemoryFS implements TextFileSystem {
  files = new Map<string, Uint8Array>();
  writes = 0;

  async readFile(path: string): Promise<Uint8Array> {
    const data = this.files.get(path);
    if (!data) {
      const err: any = new Error('ENOENT');
      err.status = 404;
      throw err;
    }
    return data;
  }

  async writeFile(path: string, data: Uint8Array): Promise<void> {
    this.writes += 1;
    this.files.set(path, data);
  }
}

describe('A5 兜底 FS 适配器', () => {
  it('内容相同不写', async () => {
    const fs = new MemoryFS();
    const store = fsTextStore(fs);
    const first = await store.write('m.json', 'same', null);
    const second = await store.write('m.json', 'same', first.token);
    expect(fs.writes).toBe(1);
    expect(second.token).toBe(first.token);
  });

  it('令牌过期 → 冲突', async () => {
    const fs = new MemoryFS();
    const store = fsTextStore(fs);
    const first = await store.write('m.json', 'v1', null);
    await store.write('m.json', 'v2', first.token);
    await expect(store.write('m.json', 'v3', first.token)).rejects.toBeInstanceOf(ManifestConflictError);
  });

  it('已存在时用 null token 创建 → 冲突', async () => {
    const fs = new MemoryFS();
    const store = fsTextStore(fs);
    await store.write('m.json', 'v1', null);
    await expect(store.write('m.json', 'v1', null)).rejects.toBeInstanceOf(ManifestConflictError);
  });
});

// ---------------------------------------------------------------------------
// A6 端到端：适配器直接喂给 commitBackendOps
// ---------------------------------------------------------------------------

describe('A6 清单跑在适配器上', () => {
  const entry = (repo: string): ManifestEntry => ({
    key: computeBackendKey({ type: 'Gitee', options: { owner: 'o', repo, branch: 'main' } }),
    type: 'Gitee',
    options: { owner: 'o', repo, branch: 'main' },
    createdAt: 1,
  });

  it('Gitee：revision 1→2，重放同一批操作不再写', async () => {
    const api = new StrictGiteeApi();
    const store = tagGiteeStore(giteeTextStore(api));
    const a = entry('a');
    const b = entry('b');

    const first = await commitBackendOps(store, [{ op: 'put', key: a.key, entry: a }], { now: () => 1 });
    expect(first.committed).toBe(true);
    expect(first.manifest.revision).toBe(1);

    const updatesBefore = api.updateCalls;
    const replay = await commitBackendOps(store, [{ op: 'put', key: a.key, entry: a }], { now: () => 2 });
    expect(replay.committed).toBe(false);
    expect(api.updateCalls).toBe(updatesBefore);

    const second = await commitBackendOps(store, [{ op: 'put', key: b.key, entry: b }], { now: () => 3 });
    expect(second.manifest.revision).toBe(2);
    expect(second.manifest.backends.map((e) => e.key).sort()).toEqual([a.key, b.key].sort());
  });

  it('Gitee：中间被别人改写 → 重读后合并，别人的条目保住', async () => {
    const api = new StrictGiteeApi();
    const store = tagGiteeStore(giteeTextStore(api));
    const mine = entry('mine');
    const theirs = entry('theirs');

    await commitBackendOps(store, [{ op: 'put', key: mine.key, entry: mine }], { now: () => 1 });

    // 模拟另一台设备用同一后端直接改写：内容里只有它的条目
    const otherText = serializeManifest({
      version: 2,
      revision: 5,
      updatedAt: 9,
      backends: [theirs],
    });
    api.files.set('.meta/backends.manifest.json', { content: enc.encode(otherText), sha: 'sha-other' });

    const result = await commitBackendOps(
      store,
      [{ op: 'put', key: mine.key, entry: { ...mine, description: '改了描述' } }],
      { now: () => 10 },
    );
    expect(result.committed).toBe(true);
    expect(result.manifest.revision).toBe(6);
    expect(result.manifest.backends.map((e) => e.key).sort()).toEqual([mine.key, theirs.key].sort());
    // 落盘内容与返回的清单一致
    const onRemote = dec.decode(api.files.get('.meta/backends.manifest.json')!.content);
    expect(JSON.parse(onRemote).revision).toBe(6);
  });

  it('RemoteStorage：端到端同样走通', async () => {
    const rs = new FakeRemoteStorage();
    const store = remoteStorageTextStore({ href: 'https://h/', token: 't', fetchImpl: rs.fetch as any });
    const a = entry('a');
    const first = await commitBackendOps(store, [{ op: 'put', key: a.key, entry: a }], { now: () => 1 });
    expect(first.committed).toBe(true);
    const snapshot = await readManifest(store, '.meta/backends.manifest.json');
    expect(snapshot.manifest.revision).toBe(1);
    expect(snapshot.problems).toEqual([]);
  });

  it('兜底 FS 标记为非原子', async () => {
    const store = tagFsStore(fsTextStore(new MemoryFS()));
    expect(store.atomic).toBe(false);
  });
});
