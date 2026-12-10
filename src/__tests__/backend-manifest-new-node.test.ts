/**
 * B8 —— 新节点第一次开始同步。
 *
 * 现场：老机器 A 上已经有两个后端（列表已经推到共享远端）。新页面 B 的本地库
 * 是空的，用户在上面**先加了一个后端**，然后才开始和同一个远端同步。
 *
 * 期望：B 从远端读到已有的清单，把「加一个」合并进去 → 三台设备都看到 3 条。
 * 实际风险：B 在还没有远端基线的时候就把「只有 1 条、mtime 最新」的清单写下去，
 * 首同步按 mtime 判等 → B 覆盖远端 → A 的两个后端凭空消失，然后 A 再推回来，
 * 两边开始互相改同一个文件。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { registerBackend, createBackend, type BackendInstance } from '../backend-registry';
import { createConfigRepo } from '../config-repo';

const sharedMockStores = new Map<string, Map<string, Uint8Array>>();

function createSharedMockBackend(storeKey: string): BackendInstance {
  let store = sharedMockStores.get(storeKey);
  if (!store) {
    store = new Map();
    sharedMockStores.set(storeKey, store);
  }
  return {
    async readFile(path: string, ...args: any[]) {
      const data = store!.get(path);
      if (!data) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
      if (args[0] === 'utf-8') return new TextDecoder().decode(data);
      return data;
    },
    async writeFile(path: string, data: string | Uint8Array | ArrayBuffer) {
      const bytes = data instanceof Uint8Array ? data
        : data instanceof ArrayBuffer ? new Uint8Array(data)
        : new TextEncoder().encode(data);
      store!.set(path, bytes);
    },
    async readdir(path: string) {
      const prefix = path.endsWith('/') ? path : path + '/';
      const entries = new Set<string>();
      for (const key of store!.keys()) {
        if (key.startsWith(prefix)) {
          const rest = key.slice(prefix.length);
          const firstSlash = rest.indexOf('/');
          entries.add(firstSlash === -1 ? rest : rest.slice(0, firstSlash));
        }
      }
      return Array.from(entries);
    },
    async stat(path: string) {
      const data = store!.get(path);
      if (data) return { mode: 0o100644, size: data.byteLength, mtimeMs: Date.now() };
      const prefix = path.endsWith('/') ? path : path + '/';
      for (const key of store!.keys()) {
        if (key.startsWith(prefix) || key.startsWith(path + '/')) {
          return { mode: 0o040000, size: 0, mtimeMs: Date.now() };
        }
      }
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    },
    async exists(path: string) {
      if (store!.has(path)) return true;
      const prefix = path.endsWith('/') ? path : path + '/';
      for (const key of store!.keys()) {
        if (key.startsWith(prefix) || key.startsWith(path + '/')) return true;
      }
      return false;
    },
    async mkdir() { /* no-op */ },
    async unlink(path: string) { store!.delete(path); },
    async rmdir() { /* no-op */ },
    async dispose() { /* keep store */ },
  };
}

const persistentStores = new Map<string, Map<string, Uint8Array>>();

function createPersistentMock(storeName: string): BackendInstance {
  let store = persistentStores.get(storeName);
  if (!store) {
    store = new Map();
    persistentStores.set(storeName, store);
  }
  return createSharedMockBackendFrom(store);
}

function createSharedMockBackendFrom(store: Map<string, Uint8Array>): BackendInstance {
  return {
    async readFile(path: string, ...args: any[]) {
      const data = store.get(path);
      if (!data) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
      if (args[0] === 'utf-8') return new TextDecoder().decode(data);
      return data;
    },
    async writeFile(path: string, data: string | Uint8Array | ArrayBuffer) {
      const bytes = data instanceof Uint8Array ? data
        : data instanceof ArrayBuffer ? new Uint8Array(data)
        : new TextEncoder().encode(data);
      store.set(path, bytes);
    },
    async readdir(path: string) {
      const prefix = path.endsWith('/') ? path : path + '/';
      const entries = new Set<string>();
      for (const key of store.keys()) {
        if (key.startsWith(prefix)) {
          const rest = key.slice(prefix.length);
          const firstSlash = rest.indexOf('/');
          entries.add(firstSlash === -1 ? rest : rest.slice(0, firstSlash));
        }
      }
      return Array.from(entries);
    },
    async stat(path: string) {
      const data = store.get(path);
      if (data) return { mode: 0o100644, size: data.byteLength, mtimeMs: Date.now() };
      const prefix = path.endsWith('/') ? path : path + '/';
      for (const key of store.keys()) {
        if (key.startsWith(prefix) || key.startsWith(path + '/')) {
          return { mode: 0o040000, size: 0, mtimeMs: Date.now() };
        }
      }
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    },
    async exists(path: string) {
      if (store.has(path)) return true;
      const prefix = path.endsWith('/') ? path : path + '/';
      for (const key of store.keys()) {
        if (key.startsWith(prefix) || key.startsWith(path + '/')) return true;
      }
      return false;
    },
    async mkdir() { /* no-op */ },
    async unlink(path: string) { store.delete(path); },
    async rmdir() { /* no-op */ },
    async dispose() { /* keep store */ },
  };
}

function uniqueApp(tag: string): string {
  return `new-node-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

beforeAll(() => {
  registerBackend('MockShared', async (options) =>
    createSharedMockBackend(options.storeKey as string), {
    type: 'MockShared',
    label: 'MockShared',
    icon: '🗄️',
    fields: [{ key: 'storeKey', label: 'Store Key', type: 'text' }],
    defaultOptions: { storeKey: '' },
    identityFields: ['storeKey'],
  });
  registerBackend('Folder', async (options) => {
    const dir = options.path as string;
    if (dir && dir.startsWith('persistent-')) return createPersistentMock(dir);
    return createBackend({
      type: 'InMemory',
      options: { label: `mock-folder-${dir ?? Date.now()}` },
    });
  });
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('B8 新节点首次同步不能覆盖远端已有的后端列表', () => {
  it('B 先加一个后端再首次同步，A 的两个后端不会被覆盖', async () => {
    const appId = uniqueApp('clobber');
    const sharedKey = `shared-${appId}`;

    // A：老机器，本地主存储 + 一个共享远端副本，列表里两条
    const repoA: any = await createConfigRepo(appId, {
      folderPath: `persistent-A-${appId}`,
      backendInfo: { type: 'MockShared', options: { storeKey: sharedKey } },
      primaryBackendId: 'rs-1',
      nodeId: 'node-A',
    });
    await wait(100);
    await repoA.writeBackendDescriptor({
      id: 'gitee',
      type: 'Gitee',
      options: { owner: 'weijia432', repo: 'configs', branch: 'master' },
    });
    await repoA.flush();
    await wait(100);
    expect((await repoA.readAllBackendDescriptors()).map((b: any) => b.id).sort()).toEqual(
      ['gitee', 'rs-1'],
    );

    // B：新页面。本地库是空的，先加一个后端，然后才连上同一个远端。
    const repoB: any = await createConfigRepo(appId, {
      folderPath: `persistent-B-${appId}`,
      nodeId: 'node-B',
    });
    await repoB.addBackend('rs-1', 'MockShared', { storeKey: sharedKey });
    await wait(200);
    await repoB.flush();
    await wait(200);

    // 期望：B 合并远端已有的两条，加上不变 → 仍是 2 条
    expect((await repoB.readAllBackendDescriptors()).map((b: any) => b.id).sort()).toEqual(
      ['gitee', 'rs-1'],
    );

    // 期望：A 那边一条都没少
    await repoA.flush();
    await wait(100);
    expect((await repoA.readAllBackendDescriptors()).map((b: any) => b.id).sort()).toEqual(
      ['gitee', 'rs-1'],
    );

    await repoA.dispose();
    await repoB.dispose();
  });
});
