/**
 * 场景：目录被删（目录墓碑），随后目录被重建、里面多了一个 mtime 晚于
 * `deletedAt` 的文件；但这次重建只发生在**真远端**上，本地主存储还没 pull 到。
 *
 * 变体与 `gitee-replica-real-backend.test.ts` 的 B2 不同点：这里把副本实例（L3）
 * 的新鲜度 TTL 设成 60s，让「索引陈旧」这个状态**可观测地成立**——建索引之后
 * 远端才出现的文件，在 TTL 到期前 `readdir` / `stat` 都看不见（前置断言会证明
 * 这一点）。因此本轮修复不能依赖 TTL 到期，只能靠墓碑判定前的显式刷新。
 *
 * 语义：目录里的文件比 `deletedAt` 新 ⇒ 墓碑被用户的写操作撤销 ⇒ 文件保留、
 * 墓碑删除。断言的都是**正确行为**，不含任何 monkey-patch。
 */
import { describe, it, expect } from 'vitest';
import { GiteeFS } from 'zen-fs-gitee';
import { createConfigRepo } from '../config-repo';
import { serializeTombstone, TOMBSTONES_DIR, encodeMetaPath } from '../group-meta';
import type { TombstoneMeta } from '../types';
import { FakeGiteeApi } from './helpers/fake-gitee-api';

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
    deletedBy: 'local:gitee',
    confirmedBy: ['local:gitee'],
    type: 'directory',
  };
  const p = `${TOMBSTONES_DIR}/${encodeMetaPath(TARGET_DIR)}.json`;
  await (repo.rootFS.promises as any).writeFile(p, serializeTombstone(tombstone));
  return p;
}

describe('config group: 重建只发生在真远端，且副本索引陈旧', () => {
  it('keeps the newer file and revokes the directory tombstone', async () => {
    const repo = await createConfigRepo(uniqueApp('remote-only'), { nodeId: 'n' });
    const api = new FakeGiteeApi();
    const replica = new GiteeFS({
      token: 'fake-token',
      owner: 'fake-owner',
      repo: 'fake-repo',
      branch: 'main',
      disableAsyncCache: true,
      useCommitTimeAsMtime: true,
      // 30 分钟：远大于本用例的执行时间，等价于「TTL 帮不上忙」。
      indexTtlMs: 30 * 60 * 1000,
    } as any);
    (replica as any).api = api;

    try {
      api.seedDir(TARGET_DIR);
      await replica.ready();

      // 另一台设备此刻在真远端重建了目录、写入了文件（本实例索引不知道）。
      api.seed(RESTORED_FILE, '{"a":1}');

      // 前置事实：副本实例的视图确实陈旧 —— 目录看着是空的，文件看着不存在。
      expect(await replica.readdir(TARGET_DIR), '前置：索引里目录应为空').toEqual([]);
      expect(
        await replica.exists(RESTORED_FILE),
        '前置：索引陈旧时文件应不可见（这正是要修的缺陷）',
      ).toBe(false);

      (repo as any).replicaBackends.set('gitee', {
        instance: replica,
        syncable: null,
        pairId: 'pair-gitee',
      });

      const tombPath = await writeDirTombstone(repo, Date.now() - DELETED_AT_AGO_MS);

      // 本地主存储没有这个目录（pull 被排除表挡住）。
      expect(await (repo.rootFS.promises as any).exists(TARGET_DIR)).toBe(false);

      await (repo as any).processTombstones();

      // 预期一：文件 mtime 晚于 deletedAt ⇒ 属于重建，必须保留。
      expect(api.has(RESTORED_FILE), `${RESTORED_FILE} 应被视为重建产物而保留`).toBe(true);

      // 预期二：墓碑必须撤销。否则下一轮 tombstone pass 还会再删一次，
      // 一直持续到 7 天后的 GC —— 判定语义事实上没有生效。
      expect(
        await (repo.rootFS.promises as any).exists(tombPath),
        '重建已发生，目录墓碑应被撤销（unlink），不该滞留到 7 天 GC',
      ).toBe(false);
    } finally {
      await (repo as any).close?.();
    }
  });
});