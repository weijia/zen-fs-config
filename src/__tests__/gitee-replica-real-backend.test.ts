/**
 * 场景：副本后端是**真的 `GiteeFS` 实例**（只把 REST API 换成内存桩，不 monkey-patch
 * `readdir`）。本文件验证两件事在真实后端上的表现：
 *
 *   A. 另一台设备在挂载之后往仓库里 push 了一个墓碑文件 —— 本地能否 preload 到它；
 *   B. 目录墓碑判定要问副本「这个目录里有没有比 deletedAt 更新的东西」——
 *      GiteeFS 的 `readdir` 读内存索引，而索引只在 `init()` 建过一次。
 *
 * 断言的都是**正确行为**（文件该留、墓碑该撤、墓碑该被看见），当前失败是缺口本身。
 * 本文件不含任何功能侧改动。
 */
import { describe, it, expect } from 'vitest';
import { GiteeFS } from 'zen-fs-gitee';
import { createConfigRepo } from '../config-repo';
import { serializeTombstone, TOMBSTONES_DIR, encodeMetaPath } from '../group-meta';
import type { TombstoneMeta } from '../types';
import { FakeGiteeApi } from './helpers/fake-gitee-api';

const TARGET_DIR = '/struct';
const RESTORED_FILE = '/struct/1EFA-B734.json';
const REBUILT_TOMBSTONE_PATH = '/x.json';

function uniqueApp(tag: string): string {
  return `gitee-real-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

function createReplicaFs(api: FakeGiteeApi): GiteeFS {
  const fs = new GiteeFS({
    token: 'fake-token',
    owner: 'fake-owner',
    repo: 'fake-repo',
    branch: 'main',
    disableAsyncCache: true,
    useCommitTimeAsMtime: true,
    indexTtlMs: 0,
  } as any);
  (fs as any).api = api;
  return fs;
}

async function writeLocalDirTombstone(repo: any, deletedAt: number): Promise<string> {
  const tombstone: TombstoneMeta = {
    path: TARGET_DIR,
    deletedAt,
    deletedBy: 'local:gitee',
    confirmedBy: ['local:gitee'],
    type: 'directory',
  };
  const p = `${TOMBSTONES_DIR}/${encodeMetaPath(TARGET_DIR)}.json`;
  await (repo.rootFS.promises as any).writeFile(p, serializeTombstone(tombstone));
  return p;
}

describe('config group + 真实 GiteeFS 副本后端', () => {
  it('A. 挂载之后副本仓库里新增的墓碑，本地必须能合并进来', async () => {
    const repo = await createConfigRepo(uniqueApp('prefetch'), { nodeId: 'n' });
    const api = new FakeGiteeApi();
    const replica = createReplicaFs(api);
    await replica.ready();

    try {
      (repo as any).replicaBackends.set('gitee', {
        instance: replica,
        syncable: null,
        pairId: 'pair-gitee',
      });

      // 另一台设备此刻 push 了一个墓碑（远端有，本实例索引里没有）
      const rebuilt: TombstoneMeta = {
        path: REBUILT_TOMBSTONE_PATH,
        deletedAt: Date.now() - 60_000,
        deletedBy: 'remote:gitee',
        confirmedBy: ['remote:gitee'],
        type: 'file',
      };
      api.seed(
        `${TOMBSTONES_DIR}/${encodeMetaPath(REBUILT_TOMBSTONE_PATH)}.json`,
        serializeTombstone(rebuilt),
      );
      const tombFileName = `${encodeMetaPath(REBUILT_TOMBSTONE_PATH)}.json`;

      await (repo as any).prefetchReplicaTombstones();

      // 对照：换一个刚 init 的实例去看同一个远端，它必须能看到这个墓碑
      // （证明桩和注入都没问题，差别只在于「有没有重新 getTree」）。
      const fresh = createReplicaFs(api);
      await fresh.ready();
      expect(
        await fresh.readdir(TOMBSTONES_DIR),
        '新实例 init 时 getTree 到的树里就有这个墓碑文件',
      ).toContain(tombFileName);

      const merged = await (repo as any).readTombstones();
      expect(
        merged.map((t: TombstoneMeta) => t.path),
        `副本仓库里已经有 ${REBUILT_TOMBSTONE_PATH} 的墓碑，prefetch 必须把它合并到本地`,
      ).toContain(REBUILT_TOMBSTONE_PATH);
    } finally {
      await (repo as any).close?.();
    }
  });

  it('B1. 副本 readdir 必须能读到「挂载之后才写进远端」的文件', async () => {
    const repo = await createConfigRepo(uniqueApp('readdir'), { nodeId: 'n' });
    const api = new FakeGiteeApi();
    api.seedDir(TARGET_DIR); // 挂载时远端只有这个空目录
    const replica = createReplicaFs(api);
    await replica.ready();

    try {
      // 挂载之后，这个目录里被重建出了一个文件
      await replica.writeFile(RESTORED_FILE, '{"a":1}');
      expect(api.has(RESTORED_FILE), '远端此刻确实有这个文件').toBe(true);

      // 预期：副本自己的 readdir 必须能读到它。
      // 墓碑判定（以及 purge）唯一的眼睛就是这里，读不到就等于「重建没发生」。
      expect(
        await replica.readdir(TARGET_DIR),
        '目录里已有文件，readdir 必须能读到，否则判定链永远看不到重建证据',
      ).toContain(RESTORED_FILE.slice(RESTORED_FILE.lastIndexOf('/') + 1));
    } finally {
      await (repo as any).close?.();
    }
  });

  it('B2. 目录墓碑判定：副本上「挂载后才出现」的新文件必须算重建，墓碑要撤销', async () => {
    const repo = await createConfigRepo(uniqueApp('recreate'), { nodeId: 'n' });
    const api = new FakeGiteeApi();
    api.seedDir(TARGET_DIR);
    const replica = createReplicaFs(api);
    await replica.ready();

    try {
      (repo as any).replicaBackends.set('gitee', {
        instance: replica,
        syncable: null,
        pairId: 'pair-gitee',
      });

      // 挂载之后重建出的文件，mtime = now，明显晚于 deletedAt
      await replica.writeFile(RESTORED_FILE, '{"a":1}');
      expect(api.has(RESTORED_FILE), '远端此时确实有这个文件').toBe(true);

      const tombPath = await writeLocalDirTombstone(repo, Date.now() - 60_000);

      await (repo as any).processTombstones();

      // 预期一：文件比 deletedAt 新 ⇒ 属于重建，不能被删
      expect(
        api.has(RESTORED_FILE),
        `${RESTORED_FILE} 的 mtime 晚于 deletedAt，属于重建产物，不能被删`,
      ).toBe(true);

      // 预期二：既然判定为重建，墓碑必须撤销，否则每轮都会再删一次
      expect(
        await (repo.rootFS.promises as any).exists(tombPath),
        '重建已经发生，目录墓碑应被撤销（unlink），不该滞留到 GC',
      ).toBe(false);
    } finally {
      await (repo as any).close?.();
    }
  });
});