/**
 * 旧格式墓碑（`deletedAt: 0`）引发的「建 → 删 → 建」提交抖动。
 *
 * 现场：Gitee 仓库里 `/.meta/tombstones/++config__backends__Gitee-replica++json.json`
 * 每 8–15 分钟一对 Create/Delete，内容一直是 `deletedAt: 0`。原因是保留期判断
 * 把「年龄未知」当「早已过期」：GC 每轮都把它删掉，而其它本地库里还留着这份
 * 副本的实例又把同一份文件（mtime 不变）当成「本地新增」推回来。
 *
 * 规则（本文件锁定）：
 * 1. `deletedAt` 缺失/为 0 的墓碑**不算到期**，GC 不许回收。
 * 2. 读取时把非法 `deletedAt` 规范化成真实时间（文件 mtime，取不到用当前时间），
 *    让它重新进入正常的保留期生命周期。
 * 3. 重复删同一批已不存在的路径不再重写墓碑（幂等），避免每次加载多一次提交；
 *    但目标路径真的又出现后再删，必须刷新 `deletedAt`。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { registerBackend, createBackend, type BackendInstance } from '../backend-registry';
import { createConfigRepo } from '../config-repo';
import { encodeMetaPath, isTombstoneRetentionElapsed, readTombstonesFromFs } from '../group-meta';

const TOMBSTONES_DIR = '/.meta/tombstones';
const localStores = new Map<string, BackendInstance>();

beforeAll(() => {
  process.env.ZEN_FS_CONFIG_HOME = path.join(os.tmpdir(), `zen-fs-config-legacy-deletedAt-${Date.now()}`);

  registerBackend('IndexedDB', async (options) => {
    const key = String((options as any).storeName ?? 'default');
    let inst = localStores.get(key);
    if (!inst) {
      inst = await createBackend({ type: 'InMemory', options: { label: `local-${key}` } });
      localStores.set(key, inst);
    }
    return inst;
  });

  registerBackend(
    'DirRemote',
    async (options) =>
      createBackend({
        type: 'InMemory',
        options: { label: `legacy-deletedAt-${String((options as any).label ?? 'default')}` },
      }),
    {
      type: 'DirRemote',
      label: 'Dir remote',
      icon: 'D',
      fields: [],
      defaultOptions: {},
      identityFields: ['label'],
    } as any,
  );
});

async function exists(fs: any, p: string): Promise<boolean> {
  try {
    await fs.promises.stat(p);
    return true;
  } catch {
    return false;
  }
}

async function mkdirp(fs: any, p: string): Promise<void> {
  const api = fs.promises ?? fs;
  let current = '';
  for (const part of p.split('/').filter(Boolean)) {
    current += `/${part}`;
    try {
      await api.mkdir(current);
    } catch (err: any) {
      if (err?.code !== 'EEXIST' && !/exists/i.test(String(err?.message ?? ''))) throw err;
    }
  }
}

function tombstonePath(target: string): string {
  return `${TOMBSTONES_DIR}/${encodeMetaPath(target)}.json`;
}

async function readTombstone(fs: any, target: string): Promise<any> {
  const api = fs.promises ?? fs;
  const raw = await api.readFile(tombstonePath(target));
  const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw as any);
  return JSON.parse(text);
}

async function writeTombstone(fs: any, target: string, body: unknown): Promise<void> {
  const p = tombstonePath(target);
  await mkdirp(fs, TOMBSTONES_DIR);
  const api = fs.promises ?? fs;
  await api.writeFile(p, new TextEncoder().encode(JSON.stringify(body, null, 2)));
}

async function runTombstonePipeline(repo: any): Promise<void> {
  await repo.processTombstonesPublic();
  await repo.updateTombstoneConfirmations();
  await repo.gcTombstones();
  repo.invalidateTombstoneCache();
}

describe('legacy tombstone without a usable deletedAt', () => {
  it('is never considered elapsed by the retention check', () => {
    const base = { path: '/data/a.txt', deletedBy: 'local-idb', confirmedBy: ['local-idb'] };
    expect(isTombstoneRetentionElapsed({ ...base, deletedAt: 0 } as any)).toBe(false);
    expect(isTombstoneRetentionElapsed({ ...base, deletedAt: -1 } as any)).toBe(false);
    expect(isTombstoneRetentionElapsed({ deletedAt: undefined } as any)).toBe(false);
    // 正常墓碑仍然按保留期判断。
    expect(isTombstoneRetentionElapsed({ ...base, deletedAt: Date.now() - 8 * 24 * 3600_000 } as any)).toBe(true);
    expect(isTombstoneRetentionElapsed({ ...base, deletedAt: Date.now() } as any)).toBe(false);
  });

  it('readTombstonesFromFs normalizes deletedAt: 0 to a real timestamp', async () => {
    const fs: any = await createBackend({ type: 'InMemory', options: { label: 'legacy-normalize' } });
    await writeTombstone(fs, '/data/legacy.txt', {
      path: '/data/legacy.txt',
      deletedAt: 0,
      deletedBy: 'local-idb',
      confirmedBy: ['local-idb'],
      type: 'directory',
    });

    const tombstones = await readTombstonesFromFs(fs, () => {});

    expect(tombstones).toHaveLength(1);
    expect(tombstones[0].deletedAt).toBeGreaterThan(0);
    expect(isTombstoneRetentionElapsed(tombstones[0])).toBe(false);
  });

  it('GC keeps a legacy tombstone instead of deleting it every cycle', async () => {
    const appId = 'legacy-keep';
    const repo: any = await createConfigRepo(appId, { nodeId: 'n-legacy-keep' });
    await repo.addBackend('replica-l', 'DirRemote', { label: 'legacy-keep' });

    // 目标路径早已不存在，只剩一条旧格式墓碑（现场就是这一种）。
    const target = `/${appId}/gone/backend.json`;
    await writeTombstone(repo.rootFS, target, {
      path: target,
      deletedAt: 0,
      deletedBy: 'local-idb',
      confirmedBy: ['local-idb', 'replica-l'],
      type: 'directory',
    });
    repo.invalidateTombstoneCache();

    await runTombstonePipeline(repo);
    expect(await exists(repo.rootFS, tombstonePath(target))).toBe(true);

    // 再跑两轮，依然保留（旧实现里第二轮就被 GC 删掉了）。
    await runTombstonePipeline(repo);
    await runTombstonePipeline(repo);
    expect(await exists(repo.rootFS, tombstonePath(target))).toBe(true);

    await repo.dispose();
  });

  it('repeated deletes of an absent path do not rewrite the tombstone', async () => {
    const appId = 'legacy-idempotent';
    const repo: any = await createConfigRepo(appId, { nodeId: 'n-legacy-idempotent' });

    const target = `/${appId}/never-existed.json`;
    await repo.deleteFile(target);
    const first = await readTombstone(repo.rootFS, target);

    // 打一个哨兵：只要被重写，deletedAt 就会变。
    const sentinel = first.deletedAt - 12345;
    await writeTombstone(repo.rootFS, target, { ...first, deletedAt: sentinel });
    repo.invalidateTombstoneCache();

    await repo.deleteFile(target);
    await repo.deleteFile(target);

    const after = await readTombstone(repo.rootFS, target);
    expect(after.deletedAt).toBe(sentinel);

    await repo.dispose();
  });

  it('re-deleting a path that came back refreshes deletedAt', async () => {
    const appId = 'legacy-refresh';
    const repo: any = await createConfigRepo(appId, { nodeId: 'n-legacy-refresh' });

    const target = `/${appId}/back.json`;
    await mkdirp(repo.rootFS, `/${appId}`);
    await repo.rootFS.promises.writeFile(target, 'v1');
    await repo.deleteFile(target);

    const sentinel = (await readTombstone(repo.rootFS, target)).deletedAt - 12345;
    await writeTombstone(repo.rootFS, target, {
      ...(await readTombstone(repo.rootFS, target)),
      deletedAt: sentinel,
    });
    repo.invalidateTombstoneCache();

    // 目标又出现了 → 旧 deletedAt 不能再当这次删除的基准。
    await repo.rootFS.promises.writeFile(target, 'v2');
    await repo.deleteFile(target);

    const after = await readTombstone(repo.rootFS, target);
    expect(after.deletedAt).toBeGreaterThan(sentinel);

    await repo.dispose();
  });
});
