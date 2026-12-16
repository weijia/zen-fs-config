import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { resolveLocalPrimary, resolveBrowserLayout, localPrimaryType, pathStoreNameOf } from '../folder-backend';
import { createConfigRepo } from '../config-repo';
import { registerBackend, createBackend } from '../backend-registry';

// ---------------------------------------------------------------------------
// 本地主存储布局选择
//
// 目标：不迁移、不解读 inode。选了 `path` 就换一个库名（`<storeName>__path`），
// 老库原地不动也不再被打开 —— 语义上等于「这台设备从没缓存过」。
// 默认仍是老布局，切换必须由 app 显式选择。
// ---------------------------------------------------------------------------

declare const indexedDB: any;

function deleteDb(name: string): Promise<void> {
  return new Promise((resolve) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
}

function listStores(dbName: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const names = Array.from(db.objectStoreNames as unknown as string[]);
      db.close();
      resolve(names);
    };
  });
}

/** 库里所有 key（path store）；不是 path 布局就返回空数组。 */
async function keysOf(dbName: string): Promise<string[]> {
  const stores = await listStores(dbName);
  if (!stores.includes('path')) return [];
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const all = db.transaction('path', 'readonly').objectStore('path').getAllKeys();
      all.onsuccess = () => {
        db.close();
        resolve(all.result as string[]);
      };
      all.onerror = () => {
        db.close();
        reject(all.error);
      };
    };
  });
}

/** 数据组测试用到的库名，统一清理。 */
const DATA_DB_NAMES = [
  'zen-fs-config-data-layout-dg-remote-g1',
  'zen-fs-config-data-layout-dg-local-local-only',
  'zen-fs-config-data-layout-dg-force-g1',
  'zen-fs-config-data-layout-dg-auto-g1',
];

beforeEach(() => {
  delete (globalThis as any).ZENFS_LOCAL_LAYOUT;
});

afterEach(async () => {
  delete (globalThis as any).ZENFS_LOCAL_LAYOUT;
  await deleteDb('zen-fs-config-config-layout-app');
  await deleteDb(pathStoreNameOf('zen-fs-config-config-layout-app'));
});

describe('resolveBrowserLayout', () => {
  it('defaults to the legacy storefs layout', () => {
    expect(resolveBrowserLayout()).toBe('storefs');
    expect(resolveBrowserLayout('storefs')).toBe('storefs');
  });

  it('honours an explicit path request', () => {
    expect(resolveBrowserLayout('path')).toBe('path');
  });

  it('lets the escape hatch force the legacy layout even when path was requested', () => {
    (globalThis as any).ZENFS_LOCAL_LAYOUT = 'storefs';
    expect(resolveBrowserLayout('path')).toBe('storefs');
  });
});

describe('resolveLocalPrimary (browser)', () => {
  it('keeps the historical IndexedDB descriptor by default', async () => {
    const descriptor = await resolveLocalPrimary('layout-app', 'config');
    expect(descriptor.type).toBe('IndexedDB');
    expect(descriptor.options).toEqual({ storeName: 'zen-fs-config-config-layout-app' });
  });

  it('switches to a separate path-keyed database when opted in', async () => {
    const descriptor = await resolveLocalPrimary('layout-app', 'config', { layout: 'path' });
    expect(descriptor.type).toBe('IndexedDBPath');
    // 关键：库名与老库不同，老库不会被打开，也不会被改写
    expect(descriptor.options).toEqual({ storeName: 'zen-fs-config-config-layout-app__path' });
    expect(descriptor.options.storeName).not.toBe('zen-fs-config-config-layout-app');
  });

  it('reports the same type through localPrimaryType', () => {
    expect(localPrimaryType('config')).toBe('IndexedDB');
    expect(localPrimaryType('config', { layout: 'path' })).toBe('IndexedDBPath');
  });
});

describe('createConfigRepo with localLayout: path', () => {
  it('creates an empty path-keyed database instead of reading the old one', async () => {
    const repo = await createConfigRepo('layout-app', {
      nodeId: 'test-node',
      localLayout: 'path',
      deferReplicaSetup: false,
    });

    // 本地主存储按真实类型显示，不再靠环境推导
    const backends = await repo.getBackends();
    expect(backends?.backends[0]).toMatchObject({ id: 'local-idb', type: 'IndexedDBPath' });

    // 新库存在，且只有一个 path store —— 没有 inode store，也没有数据槽
    const stores = await listStores(pathStoreNameOf('zen-fs-config-config-layout-app'));
    expect(stores).toEqual(['path']);

    // 老库从未被创建（这台设备没缓存过，布局一切换就是全新状态）
    const oldExists = await new Promise<boolean>((resolve) => {
      const req = indexedDB.open('zen-fs-config-config-layout-app');
      req.onsuccess = () => {
        const created = req.result.objectStoreNames.length === 0;
        req.result.close();
        if (created) indexedDB.deleteDatabase('zen-fs-config-config-layout-app');
        resolve(created);
      };
      req.onerror = () => resolve(false);
    });
    expect(oldExists).toBe(true);

    await repo.dispose();
  });

  it('writes files under their path as the key', async () => {
    const repo = await createConfigRepo('layout-app', {
      nodeId: 'test-node',
      localLayout: 'path',
      deferReplicaSetup: false,
    });
    await repo.fs.promises.writeFile('/hello.txt', 'hi');
    // repo.fs 是 chroot 到 /<appId> 的，落到库里的 key 是完整路径
    const key = '/layout-app/hello.txt';

    const row = await new Promise<any>((resolve, reject) => {
      const req = indexedDB.open(pathStoreNameOf('zen-fs-config-config-layout-app'));
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('path', 'readonly');
        const get = tx.objectStore('path').get(key);
        get.onsuccess = () => {
          db.close();
          resolve(get.result);
        };
        get.onerror = () => {
          db.close();
          reject(get.error);
        };
      };
    });

    // key 就是路径本身，值里带内容和类型 —— 没有任何 inode 参与
    expect(row).toBeTruthy();
    expect(row.t).toBe('f');
    expect(Buffer.from(row.data).toString('utf8')).toBe('hi');

    // 目录用「自身路径 + /」单独占一条，父目录链被补齐
    const keys = await new Promise<string[]>((resolve, reject) => {
      const req = indexedDB.open(pathStoreNameOf('zen-fs-config-config-layout-app'));
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('path', 'readonly');
        const all = tx.objectStore('path').getAllKeys();
        all.onsuccess = () => {
          db.close();
          resolve(all.result as string[]);
        };
        all.onerror = () => {
          db.close();
          reject(all.error);
        };
      };
    });
    expect(keys).toContain('/layout-app/hello.txt');
    // 全是路径 key：没有数字 inode key，也没有 K+1 的数据槽。
    // `\u0000` 开头的是变更日志/同步缓存这类元数据键（排在 "/" 之前，
    // 不会被 readdir 的前缀区间扫到），不属于数据 key。
    const dataKeys = keys.filter((k) => !k.startsWith('\u0000'));
    expect(dataKeys.every((k) => k.startsWith('/'))).toBe(true);

    await repo.dispose();
  });
});

// ---------------------------------------------------------------------------
// 数据组：有远端后端 → 本地库只是副本 → 也换 path-keyed 新库
// 零后端的组 → 本地库是唯一一份 → 保持老布局
// ---------------------------------------------------------------------------

describe('data group layout', () => {
  beforeAll(async () => {
    registerBackend(
      'LayoutMirror',
      async () => createBackend({ type: 'InMemory', options: { label: `mirror-${Math.random()}` } }),
      {
        type: 'LayoutMirror',
        label: 'LayoutMirror',
        icon: '\u{1F9EA}',
        fields: [],
        defaultOptions: {},
        identityFields: ['label'],
      },
    );
  });

  afterEach(async () => {
    for (const name of DATA_DB_NAMES) {
      await deleteDb(name);
      await deleteDb(pathStoreNameOf(name));
    }
  });

  it('switches a group that has a remote backend to the path-keyed database', async () => {
    const appId = 'layout-dg-remote';
    const repo = await createConfigRepo(appId, { nodeId: 'test-node', deferReplicaSetup: false });
    const g = await repo.createAppDataGroup('g1', [
      { id: 'm1', type: 'LayoutMirror', options: { label: 'm1' } },
    ]);

    await g.fs.promises.writeFile('/a.txt', 'A');

    // 新库 <store>__path 里有内容，key 是完整路径（文件落在组的 chroot 下）
    const keys = await keysOf(pathStoreNameOf(`zen-fs-config-data-${appId}-g1`));
    expect(keys.some((k) => k.endsWith('/a.txt'))).toBe(true);

    // 老库从未被创建
    expect(await listStores(`zen-fs-config-data-${appId}-g1`)).toEqual([]);

    await repo.dispose();
  });

  it('keeps a group with zero backends on the legacy layout', async () => {
    const appId = 'layout-dg-local';
    const repo = await createConfigRepo(appId, { nodeId: 'test-node', deferReplicaSetup: false });
    const g = await repo.createAppDataGroup('local-only', []);

    await g.fs.promises.writeFile('/only.txt', 'KEEP');

    // 老库有内容（唯一一份，不能换库）
    expect(await listStores(`zen-fs-config-data-${appId}-local-only`)).not.toEqual([]);
    // path 库根本没被创建
    expect(await listStores(pathStoreNameOf(`zen-fs-config-data-${appId}-local-only`))).toEqual([]);

    await repo.dispose();
  });

  it('honours an explicit dataLocalLayout override', async () => {
    const appId = 'layout-dg-force';
    const repo = await createConfigRepo(appId, {
      nodeId: 'test-node',
      deferReplicaSetup: false,
      dataLocalLayout: 'storefs',
    });
    const g = await repo.createAppDataGroup('g1', [
      { id: 'm1', type: 'LayoutMirror', options: { label: 'm1' } },
    ]);
    await g.fs.promises.writeFile('/a.txt', 'A');

    expect(await listStores(`zen-fs-config-data-${appId}-g1`)).not.toEqual([]);
    expect(await listStores(pathStoreNameOf(`zen-fs-config-data-${appId}-g1`))).toEqual([]);

    await repo.dispose();
  });
});
