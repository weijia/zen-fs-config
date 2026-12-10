/**
 * 清单接线测试 —— `.meta/backends.manifest.json` 成为后端列表的权威。
 *
 * 覆盖的是「本地与远端各种情况」在**仓库入口**上的表现：
 *   B1 旧文件 → 清单的一次性导入（旧 id 保留，列表不变）
 *   B2 幂等：同样的列表再写一次，revision 与字节都不变
 *   B3 删除：清单减一条 + 文件清理，且不写墓碑
 *   B4 改内容：同 id 换参数 = 删旧键 + 建新键，最终只有一条
 *   B5 清单坏了：退回旧文件读，不把它当成「零后端」
 *   B6 内容重复的两个 id：清单收敛成一条
 *
 * 说明：清单本身仍是同步里的一个普通文件（过渡形态），所以跨设备的并发
 * 写仍可能被同步层的 last-write-wins 覆盖 —— 真正不丢需要直读远端清单，
 * 见 BACKEND-KEY.zh-CN.md 第 7 节。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { registerBackend, createBackend } from '../backend-registry';
import { createConfigRepo, LOCAL_IDB_BACKEND_ID } from '../config-repo';
import { MANIFEST_PATH } from '../backend-manifest';

const MANIFEST_FILE = `/${MANIFEST_PATH}`;

function uniqueApp(tag: string): string {
  return `manifest-repo-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

async function readManifestDoc(repo: any): Promise<any> {
  return repo.readMetaFile(MANIFEST_FILE);
}

async function manifestBytes(repo: any): Promise<string> {
  return String(await repo.rootFS.promises.readFile(MANIFEST_FILE, 'utf8'));
}

beforeAll(() => {
  registerBackend('IndexedDB', async (options) =>
    createBackend({
      type: 'InMemory',
      options: { label: `mock-idb-${options.storeName ?? Date.now()}` },
    }),
  );
});

describe('B1 旧文件导入清单', () => {
  it('清单缺失时读旧文件并导入，旧 id 与文件都保留', async () => {
    const repo: any = await createConfigRepo(uniqueApp('import'), { nodeId: 'n1' });
    try {
      await repo.writeBackendDescriptor({
        id: 'gitee',
        type: 'Gitee',
        options: { owner: 'a', repo: 'b', branch: 'master' },
      });
      // 模拟「升级上来的现场」：只有旧文件，没有清单
      await repo.rootFS.promises.unlink(MANIFEST_FILE);

      const list = await repo.readAllBackendDescriptors();
      expect(list.map((b: any) => b.id)).toEqual(['gitee']);

      const doc = await readManifestDoc(repo);
      expect(doc.version).toBe(2);
      expect(doc.backends).toHaveLength(1);
      // 身份是内容指纹，旧 id 只是引用别名
      expect(doc.backends[0].key).toMatch(/^gitee:.+#[0-9a-f]{12}$/);
      expect(doc.backends[0].legacyId).toBe('gitee');

      // 旧文件没被删：过渡期老客户端还能读
      expect(await repo.rootFS.promises.exists('/.meta/backends/gitee.json')).toBe(true);
    } finally {
      await repo.dispose();
    }
  });
});

describe('B2 幂等', () => {
  it('同一份列表再提交一次：不写、revision 不变', async () => {
    const repo: any = await createConfigRepo(uniqueApp('idempotent'), { nodeId: 'n1' });
    try {
      const meta = {
        version: 1 as const,
        backends: [{ id: 'r1', type: 'InMemory', options: { label: 'x' } }],
      };
      await repo.updateBackends(meta);
      const firstDoc = await readManifestDoc(repo);
      const firstBytes = await manifestBytes(repo);

      await repo.updateBackends(meta);

      expect((await readManifestDoc(repo)).revision).toBe(firstDoc.revision);
      expect(await manifestBytes(repo)).toBe(firstBytes);
      expect((await repo.getBackends()).backends.map((b: any) => b.id)).toEqual([
        LOCAL_IDB_BACKEND_ID,
        'r1',
      ]);
    } finally {
      await repo.dispose();
    }
  });
});

describe('B3 删除', () => {
  it('清单减一条 + 文件清理，且不写墓碑', async () => {
    const repo: any = await createConfigRepo(uniqueApp('delete'), { nodeId: 'n1' });
    try {
      await repo.updateBackends({
        version: 1,
        backends: [
          { id: 'keep', type: 'InMemory', options: { label: 'k' } },
          { id: 'drop', type: 'InMemory', options: { label: 'd' } },
        ],
      });
      expect(await repo.rootFS.promises.exists('/.meta/backends/drop.json')).toBe(true);

      await repo.updateBackends({
        version: 1,
        backends: [{ id: 'keep', type: 'InMemory', options: { label: 'k' } }],
      });

      const doc = await readManifestDoc(repo);
      expect(doc.backends).toHaveLength(1);
      expect(doc.backends[0].legacyId).toBe('keep');
      expect(await repo.rootFS.promises.exists('/.meta/backends/drop.json')).toBe(false);

      // 不写墓碑：删除的事实由「清单里没有这条」表达
      let tombstones: string[] = [];
      try {
        tombstones = await repo.rootFS.promises.readdir('/.meta/tombstones');
      } catch { /* 目录不存在也算没有 */ }
      expect(tombstones.filter((f: string) => f.includes('drop'))).toEqual([]);
    } finally {
      await repo.dispose();
    }
  });
});

describe('B4 改内容 = 删旧建新', () => {
  it('同 id 换参数后只剩一条，键变了', async () => {
    const repo: any = await createConfigRepo(uniqueApp('immutable'), { nodeId: 'n1' });
    try {
      await repo.updateBackends({
        version: 1,
        backends: [{ id: 'r1', type: 'InMemory', options: { label: 'old' } }],
      });
      const oldKey = (await readManifestDoc(repo)).backends[0].key;

      await repo.updateBackends({
        version: 1,
        backends: [{ id: 'r1', type: 'InMemory', options: { label: 'new' } }],
      });

      const doc = await readManifestDoc(repo);
      expect(doc.backends).toHaveLength(1);
      expect(doc.backends[0].key).not.toBe(oldKey);
      expect(doc.backends[0].legacyId).toBe('r1');
      expect(doc.backends[0].options).toEqual({ label: 'new' });
    } finally {
      await repo.dispose();
    }
  });
});

describe('B5 清单损坏', () => {
  it('读不成语义时退回旧文件，不当成零后端', async () => {
    const repo: any = await createConfigRepo(uniqueApp('corrupt'), { nodeId: 'n1' });
    try {
      await repo.writeBackendDescriptor({
        id: 'gitee',
        type: 'Gitee',
        options: { owner: 'a', repo: 'b', branch: 'master' },
      });
      // 半截写入 / 手改坏了
      await repo.rootFS.promises.writeFile(MANIFEST_FILE, '{"version":2,"backends":[');

      const list = await repo.readAllBackendDescriptors();
      expect(list.map((b: any) => b.id)).toEqual(['gitee']);
    } finally {
      await repo.dispose();
    }
  });
});

describe('D8 回退开关', () => {
  it("ZENFS_BACKEND_MANIFEST='legacy' 时只写旧文件，不建清单", async () => {
    const globals = globalThis as Record<string, unknown>;
    globals.ZENFS_BACKEND_MANIFEST = 'legacy';
    const repo: any = await createConfigRepo(uniqueApp('legacy'), { nodeId: 'n1' });
    try {
      await repo.writeBackendDescriptor({
        id: 'gitee',
        type: 'Gitee',
        options: { owner: 'a', repo: 'b', branch: 'master' },
      });

      expect(await repo.rootFS.promises.exists('/.meta/backends/gitee.json')).toBe(true);
      expect(await repo.rootFS.promises.exists(MANIFEST_FILE)).toBe(false);
      expect((await repo.readAllBackendDescriptors()).map((b: any) => b.id)).toEqual(['gitee']);
    } finally {
      delete globals.ZENFS_BACKEND_MANIFEST;
      await repo.dispose();
    }
  });
});

describe('B6 内容重复', () => {
  it('同内容不同 id 收敛成一条，且不为重复 id 落文件', async () => {
    const repo: any = await createConfigRepo(uniqueApp('dedupe'), { nodeId: 'n1' });
    try {
      await repo.writeBackendDescriptor({
        id: 'r1',
        type: 'InMemory',
        options: { label: 'same' },
      });
      await repo.writeBackendDescriptor({
        id: 'r2',
        type: 'InMemory',
        options: { label: 'same' },
      });

      const list = await repo.readAllBackendDescriptors();
      expect(list).toHaveLength(1);
      expect(list[0].id).toBe('r1');

      expect((await readManifestDoc(repo)).backends).toHaveLength(1);
      expect(await repo.rootFS.promises.exists('/.meta/backends/r2.json')).toBe(false);
    } finally {
      await repo.dispose();
    }
  });
});
