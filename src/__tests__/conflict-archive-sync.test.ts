/**
 * 冲突归档默认不同步（`.meta/conflicts/` 与旧的 `.meta/.conflicts/`）。
 *
 * 语义：
 * - 冲突归档只是「冲突时另一方内容」的本地备份，供人本机查看/取回；
 * - 它不参与内容同步：既不推到副本，也不从副本拉回；
 * - 删除账本（`.meta/tombstones/`）与版本库（`.meta/versions/`）**必须**继续同步，
 *   否则删除会在其他设备复活 —— 这条只做排除表层面的对照断言。
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerBackend, createBackend, type BackendInstance } from '../backend-registry';
import { createConfigRepo } from '../config-repo';

/**
 * 每个用例独占一批远端实例：同一个远端根被两个组认领会触发「远端已被占用」。
 * 配置组可能多次向工厂要实例（探测 + 正式连接），所以这里收集全部实例，
 * 断言时逐个检查，避免只盯住其中一个。
 */
let remotes: BackendInstance[] = [];

beforeAll(async () => {
  // Node 下没有 IndexedDB，配置组的本地 primary 用 InMemory 顶替。
  registerBackend('IndexedDB', async (options) =>
    createBackend({
      type: 'InMemory',
      options: { label: `mock-idb-${options.storeName ?? Date.now()}` },
    }),
  );

  registerBackend('ConflictRemote', async () => {
    const instance = await createBackend({
      type: 'InMemory',
      options: { label: `conflict-excl-remote-${Date.now()}-${Math.random()}` },
    });
    remotes.push(instance);
    return instance;
  }, {
    type: 'ConflictRemote',
    label: 'ConflictRemote',
    icon: '\u{1F9EA}',
    fields: [],
    defaultOptions: {},
    identityFields: ['label'],
  });
});

beforeEach(() => {
  remotes = [];
});

async function exists(fs: any, path: string): Promise<boolean> {
  const api = fs?.promises ?? fs;
  try {
    await api.stat(path);
    return true;
  } catch {
    return false;
  }
}

/** 任意一个远端实例上存在该路径。 */
async function existsOnAnyRemote(path: string): Promise<boolean> {
  for (const r of remotes) {
    if (await exists(r, path)) return true;
  }
  return false;
}

/** 轮询等待（配置组的内容同步可能在 flush 返回后才落地）。 */
async function until(pred: () => Promise<boolean>, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return pred();
}

/** 写文件即可（fs 会自动补父目录），避免 StoreFS 对 recursive mkdir 的挑剔。 */
async function writeText(fs: any, path: string, text: string): Promise<void> {
  const api = fs?.promises ?? fs;
  await api.writeFile(path, text);
}

function uniqueApp(tag: string): string {
  return `conflict-excl-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

describe('conflict archives are excluded from sync by default', () => {
  it('config repo: archives stay local, ordinary data still reaches the replica', async () => {
    const appId = uniqueApp('config');
    const primaryDir = path.join(os.tmpdir(), `${appId}-primary`);
    const repo = (await createConfigRepo(appId, {
      folderPath: primaryDir,
      backendInfo: { type: 'ConflictRemote', options: { label: 'shared' } },
      nodeId: 'excl-node',
    })) as any;
    try {
      await repo.whenReplicasReady();

      // 排除表本身：冲突归档在，账本/版本不在。
      const prefixes: string[] = repo.syncFilter.excludePrefixes;
      expect(prefixes).toContain('/.meta/conflicts');
      expect(prefixes).toContain('/.meta/.conflicts');
      expect(prefixes.filter((p) => p.startsWith('/.meta/tombstones')).length).toBe(0);
      expect(prefixes.filter((p) => p.startsWith('/.meta/versions')).length).toBe(0);

      const root = repo.rootFS;
      // 冲突归档（本地备份，不该出网）
      await writeText(root, '/.meta/conflicts/c1/meta.json', '{"conflictPath":"/x"}');
      await writeText(root, '/.meta/conflicts/c1/source', 'mine');
      await writeText(root, '/.meta/conflicts/c1/target', 'theirs');
      // 旧布局同样不出去
      await writeText(root, '/.meta/.conflicts/c0/meta.json', '{}');
      // 对照组：普通数据照常同步
      await writeText(root, `/${appId}/data.json`, '{"ok":true}');

      await repo.flush();

      // 对照组先落地，再确认归档确实没跟过去（避免只看"还没同步完"的假阴性）。
      expect(await until(() => existsOnAnyRemote(`/${appId}/data.json`))).toBe(true);
      expect(await existsOnAnyRemote('/.meta/conflicts/c1/meta.json')).toBe(false);
      expect(await existsOnAnyRemote('/.meta/conflicts/c1/source')).toBe(false);
      expect(await existsOnAnyRemote('/.meta/.conflicts/c0/meta.json')).toBe(false);
    } finally {
      await repo.dispose().catch(() => {});
      fs.rmSync(primaryDir, { recursive: true, force: true });
    }
  });

  it('data group: archives stay local while data mirrors to the backend', async () => {
    const appId = uniqueApp('group');
    const repo = await createConfigRepo(appId, { nodeId: 'excl-node' });
    const group = await repo.createAppDataGroup('dir-struct-gen', [
      { id: 'remote-1', type: 'ConflictRemote', options: { label: 'shared' } },
    ]);

    const prefixes: string[] = (group as any).syncFilter.excludePrefixes;
    expect(prefixes).toContain('/.meta/conflicts');
    expect(prefixes).toContain('/.meta/.conflicts');
    expect(prefixes.filter((p) => p.startsWith('/.meta/versions')).length).toBe(0);

    // 归档写在组本地 fs：UI 视图对 `.meta` 账本只读，归档由 ConflictStore 内部写。
    const localFS = (group as any).localFS;
    await writeText(localFS, '/.meta/conflicts/c1/meta.json', '{"conflictPath":"/db.json"}');
    await writeText(localFS, '/.meta/conflicts/c1/source', 'mine');
    await group.fs.promises.mkdir('/struct', { recursive: true });
    await group.fs.promises.writeFile('/struct/data.txt', 'data');

    await group.flush();

    expect(await until(() => existsOnAnyRemote('/struct/data.txt'))).toBe(true);
    expect(await existsOnAnyRemote('/.meta/conflicts/c1/meta.json')).toBe(false);
    expect(await existsOnAnyRemote('/.meta/conflicts/c1/source')).toBe(false);

    await repo.dispose();
  });
});
