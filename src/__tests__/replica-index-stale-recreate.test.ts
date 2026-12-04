/**
 * 场景：目录被删（目录墓碑），随后目录被重建、里面多了一个 mtime 晚于
 * `deletedAt` 的文件；但这次重建只发生在**真远端**上，本地主存储还没 pull 到。
 *
 * 副本后端的内存索引停留在删除前的状态 —— `readdir(墓碑路径)` 成功返回空数组
 * （不是抛错）。判定链因此把「读到了旧快照」当成「确认真远端上没有重建证据」。
 *
 * 预期语义：目录里的文件比 deletedAt 新 ⇒ 墓碑被写操作撤销，文件保留、
 * 墓碑删除。实际结果见本测试的运行输出。
 *
 * 注意：本文件只描述期望，不含任何功能侧改动。
 */
import { describe, it, expect } from 'vitest';
import { createConfigRepo } from '../config-repo';
import { createBackend } from '../backend-registry';
import { serializeTombstone, TOMBSTONES_DIR, encodeMetaPath } from '../group-meta';
import type { TombstoneMeta } from '../types';

const TARGET_DIR = '/struct';
/** 真远端上重建出来的文件。 */
const RESTORED_FILE = '/struct/1EFA-B734.json';
/** 墓碑的删除时刻：一分钟前，保证重建文件的 mtime 明显晚于它。 */
const DELETED_AT_AGO_MS = 60_000;

function uniqueApp(tag: string): string {
  return `stale-index-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

async function writeDirTombstone(repo: any, deletedAt: number): Promise<string> {
  const tombstone: TombstoneMeta = {
    path: TARGET_DIR,
    deletedAt,
    deletedBy: 'local:remote-storage',
    confirmedBy: ['local:remote-storage'],
    type: 'directory',
  };
  const p = `${TOMBSTONES_DIR}/${encodeMetaPath(TARGET_DIR)}.json`;
  await (repo.rootFS.promises as any).writeFile(p, serializeTombstone(tombstone));
  return p;
}

describe('config group: 重建只发生在真远端，且副本索引陈旧', () => {
  it('keeps the newer file and revokes the directory tombstone', async () => {
    const repo = await createConfigRepo(uniqueApp('remote-only'), { nodeId: 'n' });
    try {
      const remote = await createBackend({
        type: 'InMemory',
        options: { label: 'stale-index-remote' },
      });
      await remote.mkdir(TARGET_DIR, { recursive: true } as any).catch(() => undefined);
      // 重建出来的文件：mtime 由 writeFile 置为 now，晚于 deletedAt(now-60s)。
      await remote.writeFile(RESTORED_FILE, '{"a":1}');

      // 副本后端的内存索引还没刷新：readdir 成功返回空数组，而文件其实在。
      const origReaddir = remote.readdir.bind(remote);
      (remote as any).readdir = async (p: string) =>
        p === TARGET_DIR ? [] : origReaddir(p);

      (repo as any).replicaBackends.set('gitee', {
        instance: remote,
        syncable: null,
        pairId: 'pair-gitee',
      });

      const tombPath = await writeDirTombstone(repo, Date.now() - DELETED_AT_AGO_MS);

      // 本地主存储没有这个目录（pull 被排除表挡住），所以判定只能看到：
      // 本地 = 不存在，副本 = 空目录。
      expect(await (repo.rootFS.promises as any).exists(TARGET_DIR)).toBe(false);

      await (repo as any).processTombstones();

      // 预期一：文件 mtime 晚于 deletedAt ⇒ 属于重建，必须保留。
      const keptOnRemote = await remote.exists(RESTORED_FILE);
      expect(
        keptOnRemote,
        `${RESTORED_FILE} 的 mtime 晚于 deletedAt，应被视为重建产物而保留`,
      ).toBe(true);

      // 预期二：墓碑必须撤销。否则下一轮 tombstone pass 还会再删一次，
      // 一直持续到 7 天后的 GC —— 判定语义事实上没有生效。
      const tombstoneStillThere = await (repo.rootFS.promises as any).exists(tombPath);
      expect(
        tombstoneStillThere,
        '重建已发生，目录墓碑应被撤销（unlink），不该滞留到 7 天 GC',
      ).toBe(false);
    } finally {
      await (repo as any).close?.();
    }
  });
});