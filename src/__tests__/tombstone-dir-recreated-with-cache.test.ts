/**
 * 场景：目录墓碑（`/struct`）存在，之后**真远端**在该目录下新建了文件；
 * 本地主存储还没 pull 到，副本实例（L3）的索引也还是旧的。
 *
 * 与 `replica-index-stale-recreate.test.ts` 的差别：这里副本实例套了
 * `CachedFileSystem`（`createConfigRepo` 的默认行为 —— `options.cache` 缺省即开启），
 * 并且**先把 TTL 窗口打开**（先读一次 `/struct`），把「判定时视图陈旧」这个状态
 * 稳定构造出来，再让判定发生。
 *
 * 这一层差别正好命中一个真实缺口：`refreshReplicaSurfaces()` 是通过
 * `instance.createSnapshot('/')` 把副本视图对齐到当前远端的，包装层如果不转发
 * `createSnapshot`，这一步会被 `typeof !== 'function'` 静默跳过 ——
 * 于是判定只能读陈旧索引，得出「没重建」，目录墓碑永远撤不掉。
 *
 * 断言的都是**正确行为**，不含 monkey-patch。
 */
import { describe, it, expect } from 'vitest';
import { GiteeFS } from 'zen-fs-gitee';
import { createConfigRepo } from '../config-repo';
import { wrapWithCache } from '../cache-wrapper';
import { isDirectoryTombstone, serializeTombstone, TOMBSTONES_DIR, encodeMetaPath } from '../group-meta';
import type { TombstoneMeta } from '../types';
import { FakeGiteeApi } from './helpers/fake-gitee-api';

const TARGET_DIR = '/struct';
const RESTORED_FILE = '/struct/1EFA-B734.json';
const DELETED_AT_AGO_MS = 60_000;

function uniqueApp(tag: string): string {
  return `cached-dir-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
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

describe('缓存包装层：目录墓碑判定必须看到最新远端', () => {
  it('转发 createSnapshot', async () => {
    const api = new FakeGiteeApi();
    const replica = new GiteeFS({
      token: 'fake-token', owner: 'fake-owner', repo: 'fake-repo',
      branch: 'main', disableAsyncCache: true,
    } as any);
    (replica as any).api = api;
    await replica.ready();

    const cached: any = wrapWithCache(replica as any, 'gitee-cap', {
      storeType: 'MemoryCacheStore',
    });

    expect(typeof cached.createSnapshot, '包装层必须转发 createSnapshot').toBe('function');
    // 转发必须是「真调到底层」，而不是返回一个空实现。
    let called = 0;
    const original = (replica as any).createSnapshot.bind(replica);
    (replica as any).createSnapshot = async (...args: any[]) => { called += 1; return original(...args); };
    await cached.createSnapshot('/');
    expect(called).toBe(1);
  });

  it('TTL 窗口内（视图陈旧）远端新增文件后，目录不被删、墓碑被撤销', async () => {
    const repo = await createConfigRepo(uniqueApp('recreate'), { nodeId: 'n' });
    // 等后台初始同步收尾，避免它的墓碑读取与用例写入交错（否则前置断言会抖）。
    await (repo as any).flush?.();
    const api = new FakeGiteeApi();
    const replica = new GiteeFS({
      token: 'fake-token',
      owner: 'fake-owner',
      repo: 'fake-repo',
      branch: 'main',
      disableAsyncCache: true,
      useCommitTimeAsMtime: true,
      // 30 分钟：等价于「TTL 帮不上忙」，只能靠判定前的显式刷新。
      indexTtlMs: 30 * 60 * 1000,
    } as any);
    (replica as any).api = api;

    try {
      api.seedDir(TARGET_DIR);
      await replica.ready();

      const cached: any = wrapWithCache(replica as any, 'gitee-cached', {
        storeType: 'MemoryCacheStore',
      });

      // 关键：先读一次，打开 TTL 窗口。此后本周期内的读都不会再探远端。
      expect(await cached.readdir(TARGET_DIR)).toEqual([]);

      // 另一台设备此刻在真远端写入了文件（本实例索引不知道）。
      api.seed(RESTORED_FILE, '{"a":1}');

      // 前置事实：视图确实陈旧 —— 文件看不见、目录看着是空的。
      expect(await cached.readdir(TARGET_DIR), '前置：陈旧索引应看不到新文件').toEqual([]);

      (repo as any).replicaBackends.set('gitee', {
        instance: cached,
        syncable: null,
        pairId: 'pair-gitee',
      });

      const tombPath = await writeDirTombstone(repo, Date.now() - DELETED_AT_AGO_MS);

      // 前置事实：墓碑本身被正确解析成「目录墓碑」，否则判定会走文件分支。
      (repo as any).invalidateTombstoneCache();
      const parsed = await (repo as any).readTombstones();
      const dirTomb = parsed.find((t: TombstoneMeta) => t.path === TARGET_DIR);
      expect(dirTomb && isDirectoryTombstone(dirTomb), '前置：应解析为目录墓碑').toBe(true);

      await (repo as any).processTombstones();

      expect(api.has(RESTORED_FILE), `${RESTORED_FILE} 属于重建产物，必须保留`).toBe(true);
      expect(
        await (repo.rootFS.promises as any).exists(tombPath),
        '重建已发生，目录墓碑应被撤销（否则下一轮还会再删一次，一直删下去）',
      ).toBe(false);
    } finally {
      await (repo as any).close?.();
    }
  });
});