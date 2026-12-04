/**
 * 两端视图不一致的回归用例（只描述契约，不含功能侧改动）。
 *
 * 覆盖此前完全空缺的四条：
 *   1. 写入即撤销墓碑（`clearTombstonesForWrite`）—— 之前没有任何测试引用它。
 *   2. 配置组：重建证据只存在于副本（本地主存储没有该路径）。
 *   3. 数据组：重建只发生在副本，本地主存储没有该路径 —— 契约是「保留更新的文件」，
 *      当前实现只看本地，因此这条会变红。
 *   4. 两端各改一份同一文件 —— 必须产生冲突归档，且两份内容都能读回。
 *
 * 语义依据（与 config-tombstone-recreate.test.ts 头注释一致）：目录里的数据项
 * mtime 晚于 `deletedAt + SKEW` ⇒ 用户把目录写回来了 ⇒ 墓碑撤销、目录保留。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { registerBackend, createBackend, type BackendInstance } from '../backend-registry';
import { createConfigRepo } from '../config-repo';
import {
  encodeMetaPath,
  serializeTombstone,
  TOMBSTONES_DIR,
  TombstoneStore,
} from '../group-meta';
import type { TombstoneMeta } from '../types';

const localStores = new Map<string, BackendInstance>();

beforeAll(() => {
  process.env.ZEN_FS_CONFIG_HOME = path.join(
    os.tmpdir(),
    `zen-fs-config-two-end-${Date.now()}`,
  );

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
        options: { label: `two-end-${String((options as any).label ?? 'default')}` },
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

function tombstonePath(target: string): string {
  return `${TOMBSTONES_DIR}/${encodeMetaPath(target)}.json`;
}

async function exists(fs: any, p: string): Promise<boolean> {
  const api = fs.promises ?? fs;
  if (typeof api.exists === 'function') {
    try {
      return !!(await api.exists(p));
    } catch {
      /* fall through to stat */
    }
  }
  try {
    await api.stat(p);
    return true;
  } catch {
    return false;
  }
}

async function mkdirp(fs: any, p: string): Promise<void> {
  // BackendInstance 只有 mkdir/writeFile，zenfs 视图则挂在 promises 上。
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

function dirTombstone(target: string, deletedAt: number): TombstoneMeta {
  return {
    path: target,
    deletedAt,
    deletedBy: 'local:g',
    confirmedBy: ['local:g'],
    type: 'directory',
  };
}

describe('写入撤销墓碑：clearTombstonesForWrite', () => {
  it('config group: 写入被删目录下的文件后，墓碑立即消失，文件不会被下一轮删掉', async () => {
    const appId = `two-end-write-${Date.now()}`;
    const repo: any = await createConfigRepo(appId, { nodeId: 'n' });
    try {
      const dir = `/${appId}/doc`;
      await mkdirp(repo.rootFS, dir);
      await repo.rootFS.promises.writeFile(`${dir}/old.txt`, 'old');

      await repo.deleteFile(dir);

      const tPath = tombstonePath(dir);
      expect(await exists(repo.rootFS, tPath)).toBe(true);

      // 用户重建目录并写入新文件：走公开写路径（内部调用 clearTombstonesForWrite）。
      await repo.writeRepoFile(`${dir}/b.json`, '{"b":1}');

      // 关键语义：写入是比删除更强的意图，墓碑必须当场撤销，
      // 而不是等下一轮 mtime 判定（那段时间里新文件既不参与同步又可能被再删）。
      expect(await exists(repo.rootFS, tPath)).toBe(false);

      await repo.processTombstonesPublic();
      expect(await exists(repo.rootFS, `${dir}/b.json`)).toBe(true);
    } finally {
      await repo.dispose?.();
    }
  });
});

describe('配置组：重建证据只存在于副本', () => {
  it('keeps the replica file and revokes the tombstone', async () => {
    const appId = `two-end-replica-only-${Date.now()}`;
    const repo: any = await createConfigRepo(appId, { nodeId: 'n' });
    try {
      await repo.addBackend('replica-a', 'DirRemote', { label: 'replica-only' });
      const replica = repo.replicaBackends.get('replica-a').instance;

      const dir = `/${appId}/dir`;
      // 只在副本上重建：本地主存储没有这个目录（pull 还没发生）。
      await mkdirp(replica, dir);
      await replica.writeFile(`${dir}/c.json`, '{"c":1}');

      // 墓碑删除时刻在一分钟前 ⇒ 副本上的文件 mtime（now）明显更新。
      const p = tombstonePath(dir);
      await repo.rootFS.promises.writeFile(
        p,
        serializeTombstone(dirTombstone(dir, Date.now() - 60_000)),
      );
      expect(await exists(repo.rootFS, p)).toBe(true);

      await repo.processTombstonesPublic();

      expect(await exists(replica, `${dir}/c.json`)).toBe(true);
      expect(await exists(repo.rootFS, p)).toBe(false);
    } finally {
      await repo.dispose?.();
    }
  });
});

describe('数据组：重建只发生在副本', () => {
  it('keeps the newer replica file instead of purging the tree', async () => {
    // 契约与配置组一致：目录里的文件比 deletedAt 新 ⇒ 撤销墓碑、保留文件。
    // 当前实现只用本地主存储判定（group-meta.ts:1037-1050），因此会走删除分支。
    const local = await createBackend({ type: 'InMemory', options: { label: 'two-end-local' } });
    const target = await createBackend({ type: 'InMemory', options: { label: 'two-end-target' } });

    await mkdirp(target, '/data/reborn');
    await target.writeFile('/data/reborn/c.txt', 'c');

    const store = new TombstoneStore(local, 'local:g');
    await store.write(dirTombstone('/data/reborn', Date.now() - 60_000));

    await store.process([{ id: 'target', fs: target }]);

    // 与配置组同一契约（config-repo.ts 的 dirHasEntryNewerThan）：只要有人写过
    // 比 deletedAt 新的数据项，就说明目录被重建，不该按删除传播处理。
    expect(
      await target.exists('/data/reborn/c.txt'),
      '重建只发生在副本时，数据组仍把副本上的新文件当成残留删掉了（判定只读本地主存储）',
    ).toBe(true);
    expect(await store.list()).toHaveLength(0);
  });
});

describe('两端各改一份同一文件', () => {
  it('archives a conflict and keeps both sides readable', async () => {
    const appId = `two-end-conflict-${Date.now()}`;
    const repo: any = await createConfigRepo(appId, { nodeId: 'n' });
    try {
      await repo.addBackend('replica-c', 'DirRemote', { label: 'conflict' });
      const replica = repo.replicaBackends.get('replica-c').instance;
      const file = `/${appId}/clash.json`;

      await repo.writeRepoFile(file, '{"v":"base"}');
      await repo.flush();

      // 两端各自改成不同的内容（长度不同，避免快照只看 size 时漏判）。
      await repo.writeRepoFile(file, '{"v":"local-change"}');
      await replica.writeFile(file, '{"v":"remote-change-with-longer-text"}');

      await repo.flush();

      const conflicts = await repo.listConflicts();
      // DESIGN.zh-CN.md §2.4：同一文件两端都有修改且内容不同 ⇒ 进入冲突解决，
      // 归档保证任何一方内容都不丢失。当前实现只在两端 mtime 完全相等时才判冲突，
      // 只要差 1ms 就走 NEWER_WINS 静默覆盖，旧的一侧没有任何归档。
      expect(
        conflicts.length,
        '两端各改一份时应产生冲突归档，实际被 mtime 较新者直接覆盖（详见 DESIGN.zh-CN.md §2.4）',
      ).toBeGreaterThan(0);

      const hit = conflicts.find((c: any) => c.conflictPath === file);
      expect(hit, '冲突归档里应包含这条路径').toBeTruthy();

      const source = await repo.readConflictBackup(hit.conflictId, 'source');
      const target = await repo.readConflictBackup(hit.conflictId, 'target');
      expect(source).not.toBe(target);
      expect([source, target].some((s: string) => s.includes('local-change'))).toBe(true);
      expect([source, target].some((s: string) => s.includes('remote-change'))).toBe(true);
    } finally {
      await repo.dispose?.();
    }
  });
});