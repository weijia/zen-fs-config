/**
 * 配置组（`group-type: config-sync`）的目录墓碑判定。
 *
 * 线上真正跑的是 `ConfigRepo.processTombstones()`（preSyncHook / postSyncHook），
 * 不是数据组的 `TombstoneStore`。这两条路径的判定逻辑是各自实现的一份拷贝，
 * 所以必须分别覆盖。
 *
 * 语义：目录墓碑只对「删除之后没有被写入」的路径有效。删除后目录里出现比
 * `deletedAt + SKEW` 更新的真实数据项（`.keep` / `.mtime` / `.version` 除外），
 * 说明用户把目录写回来了 → 墓碑撤销、目录保留。
 */
import { describe, it, expect } from 'vitest';
import { createConfigRepo } from '../config-repo';
import { createBackend } from '../backend-registry';
import { serializeTombstone, TOMBSTONES_DIR, encodeMetaPath } from '../group-meta';
import type { TombstoneMeta } from '../types';

const dirTombstone: TombstoneMeta = {
  path: '/struct',
  deletedAt: 0,
  deletedBy: 'local:remote-storage',
  confirmedBy: ['local:remote-storage'],
  type: 'directory',
};

function uniqueApp(tag: string): string {
  return `tomb-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

async function writeTombstone(repo: any, deletedAt: number): Promise<string> {
  const p = `${TOMBSTONES_DIR}/${encodeMetaPath('/struct')}.json`;
  await (repo.rootFS.promises as any).writeFile(p, serializeTombstone({ ...dirTombstone, deletedAt }));
  return p;
}

describe('config group: directory tombstone vs. re-created directory', () => {
  it('drops the tombstone and keeps the directory when a child is newer than deletedAt', async () => {
    const repo = await createConfigRepo(uniqueApp('reborn'), { nodeId: 'n' });
    try {
      const tombPath = await writeTombstone(repo, Date.now() - 60_000);
      // 用户在删除之后把目录写回来：子文件 mtime = now。
      await (repo.rootFS.promises as any).writeFile('/struct/1EFA-B734.json', '{"a":1}');

      await (repo as any).processTombstones();

      expect(await (repo.rootFS.promises as any).exists('/struct/1EFA-B734.json')).toBe(true);
      expect(await (repo.rootFS.promises as any).exists(tombPath)).toBe(false);
    } finally {
      await (repo as any).close?.();
    }
  });

  it('purges the tree when every child predates deletedAt', async () => {
    const repo = await createConfigRepo(uniqueApp('stale'), { nodeId: 'n' });
    try {
      const tombPath = await writeTombstone(repo, Date.now() - 60_000);
      await (repo.rootFS.promises as any).writeFile('/struct/1EFA-B734.json', '{"a":1}');

      // 模拟 GiteeFS：落盘时间早于删除时刻（真实的旧残留）。
      const cfs: any = (repo as any).cachedFS;
      const origStat = cfs.stat.bind(cfs);
      cfs.stat = async (p: string) => {
        const s: any = await origStat(p);
        if (p.startsWith('/struct/')) return { ...s, mtimeMs: Date.now() - 120_000 };
        return s;
      };

      await (repo as any).processTombstones();

      expect(await (repo.rootFS.promises as any).exists('/struct/1EFA-B734.json')).toBe(false);
      // 墓碑保留：删除意图仍然有效。
      expect(await (repo.rootFS.promises as any).exists(tombPath)).toBe(true);
    } finally {
      await (repo as any).close?.();
    }
  });

  it('purges when the directory holds nothing but backend placeholders', async () => {
    const repo = await createConfigRepo(uniqueApp('keep'), { nodeId: 'n' });
    try {
      const tombPath = await writeTombstone(repo, Date.now() - 60_000);
      await (repo.rootFS.promises as any).writeFile('/struct/.keep', '\n');
      await (repo.rootFS.promises as any).writeFile('/struct/.keep.mtime', '{"mtime":1}');

      await (repo as any).processTombstones();

      expect(await (repo.rootFS.promises as any).exists('/struct/.keep')).toBe(false);
      expect(await (repo.rootFS.promises as any).exists(tombPath)).toBe(true);
    } finally {
      await (repo as any).close?.();
    }
  });

  // 回归用例：副本一次 readdir 失败（限流 / 网络抖动）时，判定是「未知」而不是
  // 「没重建」。此时本轮不得对这个副本执行整树删除，墓碑原样保留等下一轮。
  it('does not purge a replica whose listing could not be read', async () => {
    const repo = await createConfigRepo(uniqueApp('unreadable'), { nodeId: 'n' });
    try {
      const remote = await createBackend({
        type: 'InMemory',
        options: { label: 'unreadable-remote' },
      });
      await remote.mkdir('/struct', { recursive: true } as any).catch(() => undefined);
      await remote.writeFile('/struct/a.json', '{"a":1}');

      // 第一轮 readdir 失败（模拟限流/网络问题），之后恢复正常：如果判定把
      // 「读不到」当成「没重建」，删除阶段就会把这棵目录真的删掉。
      const origReaddir = remote.readdir.bind(remote);
      let calls = 0;
      (remote as any).readdir = async (p: string) => {
        if (calls++ === 0) throw new Error('429 Too Many Requests');
        return origReaddir(p);
      };
      (repo as any).replicaBackends.set('gitee', {
        instance: remote,
        syncable: null,
        pairId: 'pair-gitee',
      });

      const tombPath = await writeTombstone(repo, Date.now() - 60_000);

      await (repo as any).processTombstones();

      expect(await remote.exists('/struct/a.json')).toBe(true);
      expect(await (repo.rootFS.promises as any).exists(tombPath)).toBe(true);
    } finally {
      await (repo as any).close?.();
    }
  });

  // 反向保护：本地副本已经被删空（readdir 抛 ENOENT）是「正常删除传播」的起点，
  // 必须继续删干净副本，不能被三态判定误拦成「未知」。
  it('still propagates a deletion when the local copy is already gone', async () => {
    const repo = await createConfigRepo(uniqueApp('propagate'), { nodeId: 'n' });
    try {
      const remote = await createBackend({
        type: 'InMemory',
        options: { label: 'propagate-remote' },
      });
      await remote.mkdir('/struct', { recursive: true } as any).catch(() => undefined);
      await remote.writeFile('/struct/a.json', '{"a":1}');

      // 副本上是删除之前留下的旧残留。
      const origStat = remote.stat.bind(remote);
      (remote as any).stat = async (p: string) => {
        const s: any = await origStat(p);
        if (p.startsWith('/struct/')) return { ...s, mtimeMs: Date.now() - 120_000 };
        return s;
      };
      (repo as any).replicaBackends.set('gitee', {
        instance: remote,
        syncable: null,
        pairId: 'pair-gitee',
      });

      const tombPath = await writeTombstone(repo, Date.now() - 60_000);

      await (repo as any).processTombstones();

      expect(await remote.exists('/struct/a.json')).toBe(false);
      expect(await (repo.rootFS.promises as any).exists(tombPath)).toBe(true);
    } finally {
      await (repo as any).close?.();
    }
  });

  // 死锁的结构前提：目录墓碑路径会进入同步排除表，`/struct` 与 `/struct/` 都被排除。
  // 排除项挡住了 pull，而副本的 readdir 走内存索引、只在 pull 时刷新 —— 于是判定
  // 永远看到「删除前」的旧状态。这条测试把这个前提钉住：谁要改排除逻辑（方案 2），
  // 必须同步重新审视下面那条陈旧索引用例。
  it('excludes directory tombstone paths from sync (the premise of the stale-index deadlock)', async () => {
    const repo = await createConfigRepo(uniqueApp('exclude'), { nodeId: 'n' });
    try {
      await writeTombstone(repo, Date.now() - 60_000);
      await (repo as any).readTombstones();

      const excluded: string[] = (repo as any).tombstoneExcludePrefixes;
      expect(excluded).toContain('/struct');
      expect(excluded).toContain('/struct/');
    } finally {
      await (repo as any).close?.();
    }
  });

  // 三态判定的下界：某一面读不到（限流、网络失败、后端索引不可用）时，既不能
  // 认成「重建了」（会误撤墓碑），也不能认成「没重建」（会直接删掉用户数据），
  // 只能本轮不动 —— 文件保留、墓碑保留，下一轮重新判定。
  it('defers (deletes nothing) when a replica surface cannot be read', async () => {
    const repo = await createConfigRepo(uniqueApp('unreadable-surface'), { nodeId: 'n' });
    try {
      const remote = await createBackend({
        type: 'InMemory',
        options: { label: 'unreadable-remote' },
      });
      await remote.mkdir('/struct', { recursive: true } as any).catch(() => undefined);
      await remote.writeFile('/struct/a.json', '{"a":1}');

      // 该面读不到目录（非 ENOENT 的存储错误）——不能等同于「目录是空的」。
      (remote as any).readdir = async (p: string) => {
        if (p === '/struct') {
          const err: any = new Error('rate limited');
          err.code = 'EIO';
          throw err;
        }
        return [];
      };
      (repo as any).replicaBackends.set('gitee', {
        instance: remote,
        syncable: null,
        pairId: 'pair-gitee',
      });

      const tombPath = await writeTombstone(repo, Date.now() - 60_000);

      await (repo as any).processTombstones();

      expect(await remote.exists('/struct/a.json'), '读不到 ≠ 该删，文件必须保留').toBe(true);
      expect(
        await (repo.rootFS.promises as any).exists(tombPath),
        '判定为未知时墓碑原样保留，下一轮再判',
      ).toBe(true);
    } finally {
      await (repo as any).close?.();
    }
  });
});


