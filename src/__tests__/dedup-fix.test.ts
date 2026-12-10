/**
 * Tests for backend deduplication fixes:
 * 1. Stable key: same options with different key ordering should be detected as duplicate
 * 2. addBackend rejects duplicate configurations (same type+options, different ID)
 * 3. createConfigRepo skips writing duplicate descriptors (needs persistent mock)
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { registerBackend, createBackend, getBackendMetadata, type BackendInstance } from '../backend-registry';
import { createConfigRepo, ConfigRepo } from '../config-repo';
import type { BackendDescriptor } from '../types';

// --- Persistent mock IndexedDB for cross-connection tests ---

const persistentStores = new Map<string, Map<string, Uint8Array>>();

function createPersistentMock(storeName: string): BackendInstance {
  let store = persistentStores.get(storeName);
  if (!store) {
    store = new Map();
    persistentStores.set(storeName, store);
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
      if (path === '/') {
        for (const key of store!.keys()) {
          const trimmed = key.replace(/^\//, '');
          const firstSlash = trimmed.indexOf('/');
          entries.add(firstSlash === -1 ? trimmed : trimmed.slice(0, firstSlash));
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
    async mkdir(path: string) { /* no-op */ },
    async unlink(path: string) { store!.delete(path); },
    async rmdir(path: string) { /* no-op */ },
    async dispose() { /* keep store for cross-connection persistence */ },
  };
}

// --- Shared mock backend for sync tests (simulates a remote storage) ---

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
      if (path === '/') {
        for (const key of store!.keys()) {
          const trimmed = key.replace(/^\//, '');
          const firstSlash = trimmed.indexOf('/');
          entries.add(firstSlash === -1 ? trimmed : trimmed.slice(0, firstSlash));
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
    async mkdir(path: string) { /* no-op */ },
    async unlink(path: string) { store!.delete(path); },
    async rmdir(path: string) { /* no-op */ },
    async dispose() { /* keep store for cross-connection persistence */ },
  };
}

// Register MockShared backend for sync tests
beforeAll(() => {
  registerBackend('MockShared', async (options) => {
    return createSharedMockBackend(options.storeKey as string);
  }, {
    type: 'MockShared',
    label: 'MockShared',
    icon: '🗄️',
    fields: [{ key: 'storeKey', label: 'Store Key', type: 'text' }],
    defaultOptions: { storeKey: '' },
    // storeKey uniquely identifies the shared remote — extra tuning options
    // (e.g. basePath/persistCache added by a UI form) must NOT break dedup.
    identityFields: ['storeKey'],
  });
});

// Mock Folder (Node local primary): zen-fs-config uses the Folder backend as the
// local primary on Node.js. This mock keeps a persistent in-memory store for the
// same `path` key so the dedup/corruption tests can introspect the local store
// across connections (mirrors the previous IndexedDB mock).
let persistentStoreCounter = 0;
beforeAll(() => {
  registerBackend('Folder', async (options) => {
    const dir = options.path as string;
    if (dir && dir.startsWith('persistent-')) {
      return createPersistentMock(dir);
    }
    return createBackend({
      type: 'InMemory',
      options: { label: `mock-folder-${dir ?? Date.now()}` },
    });
  });
});

describe('Backend deduplication — stable key ordering', () => {
  it('detects duplicate backends with same options but different key order', async () => {
    const repo = await createConfigRepo('test-dedup-keyorder', { nodeId: 'test-node' }) as ConfigRepo;

    const opts1 = { token: 'abc', owner: 'user', repo: 'my-repo' };
    const opts2 = { owner: 'user', token: 'abc', repo: 'my-repo' };

    await repo.writeBackendDescriptor({ id: 'gitee-1', type: 'Gitee', options: opts1 as any });
    await new Promise(r => setTimeout(r, 10));
    await repo.writeBackendDescriptor({ id: 'gitee-2', type: 'Gitee', options: opts2 as any });

    const result = await repo.readAllBackendDescriptors();
    expect(result.length).toBe(1);
    expect(result[0].id).toBe('gitee-1');

    await repo.dispose();
  });

  it('detects duplicate backends with nested objects in different key order', async () => {
    const repo = await createConfigRepo('test-dedup-nested', { nodeId: 'test-node' }) as ConfigRepo;

    const opts1 = { config: { branch: 'main', repo: 'data' }, token: 'abc' };
    const opts2 = { token: 'abc', config: { repo: 'data', branch: 'main' } };

    await repo.writeBackendDescriptor({ id: 'b1', type: 'TestType', options: opts1 as any });
    await new Promise(r => setTimeout(r, 10));
    await repo.writeBackendDescriptor({ id: 'b2', type: 'TestType', options: opts2 as any });

    const result = await repo.readAllBackendDescriptors();
    expect(result.length).toBe(1);
    expect(result[0].id).toBe('b1');

    await repo.dispose();
  });

  it('does NOT deduplicate backends with actually different options', async () => {
    const repo = await createConfigRepo('test-dedup-diff', { nodeId: 'test-node' }) as ConfigRepo;

    await repo.writeBackendDescriptor({
      id: 'gitee-prod', type: 'Gitee',
      options: { token: 'abc', owner: 'user', repo: 'prod-repo' } as any,
    });
    await repo.writeBackendDescriptor({
      id: 'gitee-dev', type: 'Gitee',
      options: { token: 'abc', owner: 'user', repo: 'dev-repo' } as any,
    });

    const result = await repo.readAllBackendDescriptors();
    expect(result.length).toBe(2);

    await repo.dispose();
  });
});

describe('addBackend — duplicate configuration rejection', () => {
  it('rejects adding a backend with same type+options but different ID', async () => {
    const repo = await createConfigRepo('test-add-dup', { nodeId: 'test-node' }) as ConfigRepo;

    await repo.addBackend('gitee-prod', 'InMemory', { label: 'shared-store' });

    await expect(
      repo.addBackend('gitee-backup', 'InMemory', { label: 'shared-store' }),
    ).rejects.toThrow(/same configuration as existing backend "gitee-prod"/);

    await repo.dispose();
  });

  it('rejects adding a backend with same type+options but different key order', async () => {
    const repo = await createConfigRepo('test-add-dup-order', { nodeId: 'test-node' }) as ConfigRepo;

    await repo.addBackend('b1', 'InMemory', { label: 'store', maxSize: 100 });

    await expect(
      repo.addBackend('b2', 'InMemory', { maxSize: 100, label: 'store' }),
    ).rejects.toThrow(/same configuration as existing backend "b1"/);

    await repo.dispose();
  });

  it('allows adding backends with same type but different options', async () => {
    const repo = await createConfigRepo('test-add-diff', { nodeId: 'test-node' }) as ConfigRepo;

    await repo.addBackend('mem-1', 'InMemory', { label: 'store-a' });
    await repo.addBackend('mem-2', 'InMemory', { label: 'store-b' });

    const backends = await repo.readAllBackendDescriptors();
    expect(backends.length).toBe(2);

    await repo.dispose();
  });
});

describe('createConfigRepo — duplicate prevention on connect', () => {
  it('does not create duplicate descriptor when connecting with same config but different ID', async () => {
    const appId = 'test-connect-dedup';
    const storeName = `persistent-${appId}-${++persistentStoreCounter}`;

    // First connection: creates a replica with ID 'gitee-prod'
    const repo1 = await createConfigRepo(appId, {
      folderPath: storeName,
      backendInfo: { type: 'InMemory', options: { label: 'shared-store' } },
      primaryBackendId: 'gitee-prod',
      nodeId: 'node-1',
    }) as ConfigRepo;

    const backends1 = await repo1.readAllBackendDescriptors();
    expect(backends1.length).toBe(1);
    expect(backends1[0].id).toBe('gitee-prod');

    await repo1.dispose();

    // Second connection: SAME backend config but different (default) ID
    const repo2 = await createConfigRepo(appId, {
      folderPath: storeName,
      backendInfo: { type: 'InMemory', options: { label: 'shared-store' } },
      nodeId: 'node-2',
    }) as ConfigRepo;

    const backends2 = await repo2.readAllBackendDescriptors();
    expect(backends2.length).toBe(1);
    expect(backends2[0].id).toBe('gitee-prod');

    await repo2.dispose();
  });

  it('does not create duplicate when key order differs in options', async () => {
    const appId = 'test-connect-dedup-order';
    const storeName = `persistent-${appId}-${++persistentStoreCounter}`;

    // First connection with options in one order
    const repo1 = await createConfigRepo(appId, {
      folderPath: storeName,
      backendInfo: { type: 'InMemory', options: { label: 'store', maxSize: 200 } },
      primaryBackendId: 'mem-1',
      nodeId: 'node-1',
    }) as ConfigRepo;

    await repo1.dispose();

    // Second connection with same options in different key order
    const repo2 = await createConfigRepo(appId, {
      folderPath: storeName,
      backendInfo: { type: 'InMemory', options: { maxSize: 200, label: 'store' } },
      primaryBackendId: 'mem-2',
      nodeId: 'node-2',
    }) as ConfigRepo;

    const backends = await repo2.readAllBackendDescriptors();
    expect(backends.length).toBe(1);
    expect(backends[0].id).toBe('mem-1');

    await repo2.dispose();
  });
});

describe('readAllBackendDescriptors — corrupted JSON is skipped, not deleted', () => {
  it('ignores malformed descriptor files (malformed JSON)', async () => {
    const appId = 'test-corrupt-json-cleanup';
    const idbStore = `persistent-${appId}`;

    const repo = await createConfigRepo(appId, {
      folderPath: idbStore,
      nodeId: 'node-1',
    }) as ConfigRepo;

    // Write a valid backend descriptor
    await repo.writeBackendDescriptor({
      id: 'valid-backend',
      type: 'InMemory',
      options: { label: 'test-store' },
    });

    // Manually write a CORRUPTED descriptor file (malformed JSON with trailing garbage)
    // This simulates the real-world issue found in the Gitee configs repository where
    // remotestorage.json had trailing garbage '}步"' after the closing brace.
    const corruptContent = '{"id":"corrupt-rs","type":"RemoteStorage","options":{"href":"https://storage.example.com/","token":"abc","basePath":"/configs"}}garbage';
    const localStore = persistentStores.get(idbStore)!;
    localStore.set('/.meta/backends/corrupt-rs.json', new TextEncoder().encode(corruptContent));

    // readAllBackendDescriptors should skip the corrupted file at read time
    const result = await repo.readAllBackendDescriptors();

    // Only the valid backend is returned
    expect(result.length).toBe(1);
    expect(result[0].id).toBe('valid-backend');

    // The corrupted file is left on disk: read-time filtering only
    expect(localStore.has('/.meta/backends/corrupt-rs.json')).toBe(true);

    // No tombstone is written for it either
    const deletedEntries = await repo.rootFS.promises.readdir('/.meta/tombstones').catch(() => []);
    const corruptTombstone = deletedEntries.find((f: string) => f.includes('corrupt-rs'));
    expect(corruptTombstone).toBeUndefined();

    await repo.dispose();
  });

  it('ignores descriptors missing required id/type fields', async () => {
    const appId = 'test-missing-fields-cleanup';
    const idbStore = `persistent-${appId}`;

    const repo = await createConfigRepo(appId, {
      folderPath: idbStore,
      nodeId: 'node-1',
    }) as ConfigRepo;

    // Write a valid backend descriptor
    await repo.writeBackendDescriptor({
      id: 'good-backend',
      type: 'InMemory',
      options: { label: 'good-store' },
    });

    // Write a descriptor file with valid JSON but missing 'type' field
    const incompleteContent = JSON.stringify({
      id: 'incomplete-backend',
      options: { label: 'some-store' },
      // missing "type" field
    }, null, 2);
    const localStore = persistentStores.get(idbStore)!;
    localStore.set('/.meta/backends/incomplete-backend.json', new TextEncoder().encode(incompleteContent));

    const result = await repo.readAllBackendDescriptors();

    // Only the valid backend is returned…
    expect(result.length).toBe(1);
    expect(result[0].id).toBe('good-backend');

    // …but the unreadable file is never deleted: deleting something another
    // client still considers valid is how backend lists got annihilated.
    expect(localStore.has('/.meta/backends/incomplete-backend.json')).toBe(true);

    await repo.dispose();
  });

  it('corrupted file is ignored but stays on disk (never deleted)', async () => {
    const appId = 'test-corrupt-no-resync';
    const sharedStoreKey = `shared-${appId}-${Date.now()}`;
    const idbStore = `persistent-${appId}`;

    // Create a repo with a MockShared backend
    const repo = await createConfigRepo(appId, {
      folderPath: idbStore,
      backendInfo: { type: 'MockShared', options: { storeKey: sharedStoreKey } },
      primaryBackendId: 'rs-1',
      nodeId: 'node-1',
    }) as ConfigRepo;

    await new Promise(r => setTimeout(r, 100));
    await repo.flush();

    // Manually inject a corrupted descriptor into the REMOTE store
    const remoteStore = sharedMockStores.get(sharedStoreKey)!;
    const corruptContent = '{"id":"corrupt-rs","type":"MockShared","options":{"storeKey":"' + sharedStoreKey + '"}}TRAILING_GARBAGE';
    remoteStore.set('/.meta/backends/corrupt-rs.json', new TextEncoder().encode(corruptContent));
    remoteStore.set('/.meta/backends/.corrupt-rs.json.version', new TextEncoder().encode(
      JSON.stringify({ version: 1, hash: 'fake', author: 'remote', timestamp: Date.now() }),
    ));

    // Flush — sync pulls the corrupted file from remote; it must be ignored at
    // read time but left untouched on both sides.
    await repo.flush();

    const localStore = persistentStores.get(idbStore)!;
    expect(localStore.has('/.meta/backends/corrupt-rs.json')).toBe(true);

    // The corrupted file is left on remote as well.
    expect(remoteStore.has('/.meta/backends/corrupt-rs.json')).toBe(true);

    // Flush again — still nothing is deleted.
    await repo.flush();
    expect(localStore.has('/.meta/backends/corrupt-rs.json')).toBe(true);
    expect(remoteStore.has('/.meta/backends/corrupt-rs.json')).toBe(true);

    // Only rs-1 should remain
    const backends = await repo.readAllBackendDescriptors();
    expect(backends.length).toBe(1);
    expect(backends[0].id).toBe('rs-1');

    await repo.dispose();
  });
});

describe('dedup during createConfigRepo — duplicates are filtered, never deleted', () => {
  it('two identical backends on remote: one effective backend, both files preserved', async () => {
    const appId = 'test-dedup-survives-sync';
    const sharedStoreKey = `shared-${appId}-${Date.now()}`;
    const idbStore = `persistent-${appId}`;

    // Phase 1: Create a repo with one MockShared backend "rs-1"
    // This pushes rs-1.json to the shared remote store.
    const repo1 = await createConfigRepo(appId, {
      folderPath: idbStore,
      backendInfo: { type: 'MockShared', options: { storeKey: sharedStoreKey } },
      primaryBackendId: 'rs-1',
      nodeId: 'node-1',
    }) as ConfigRepo;

    await new Promise(r => setTimeout(r, 100));
    await repo1.flush();
    await repo1.dispose();

    // Phase 2: Manually write a SECOND descriptor with same config but different ID
    // directly into the shared store, simulating a pre-existing duplicate.
    const remoteStore = sharedMockStores.get(sharedStoreKey)!;
    const rs2Desc = JSON.stringify({
      id: 'rs-2',
      type: 'MockShared',
      options: { storeKey: sharedStoreKey },
    }, null, 2);
    remoteStore.set('/.meta/backends/rs-2.json', new TextEncoder().encode(rs2Desc));
    // Also add a version sidecar like writeBackendDescriptor would
    remoteStore.set('/.meta/backends/.rs-2.json.version', new TextEncoder().encode(
      JSON.stringify({ version: 1, hash: 'fake', author: 'test', timestamp: Date.now() }),
    ));

    // Verify both exist on remote
    expect(remoteStore.has('/.meta/backends/rs-1.json')).toBe(true);
    expect(remoteStore.has('/.meta/backends/rs-2.json')).toBe(true);

    // Phase 3: Reconnect. createConfigRepo will:
    //   Step 6: readAllBackendDescriptors → dedup (rs-1 and rs-2 have same config)
    //   Step 8: setupSync (only surviving backend gets a sync pair)
    //   syncMetaToReplicas → flush → processTombstones + syncAll
    //
    // The key question: does the deleted duplicate (rs-2) survive the sync,
    // or does syncAll bring it back from remote?
    const repo2 = await createConfigRepo(appId, {
      folderPath: idbStore,
      nodeId: 'node-2',
    }) as ConfigRepo;

    // Wait for background sync
    await new Promise(r => setTimeout(r, 200));

    // Check: only ONE effective backend is reported
    const backends = await repo2.readAllBackendDescriptors();
    expect(backends.length).toBe(1);

    // Check: the duplicate descriptor file is NOT deleted anywhere — it is only
    // ignored when reading. Deleting it is what let two clients erase each
    // other's canonical descriptor until no backend was left.
    expect(remoteStore.has('/.meta/backends/rs-2.json')).toBe(true);
    expect(persistentStores.get(idbStore)!.has('/.meta/backends/rs-2.json')).toBe(true);

    await repo2.flush();
    expect(remoteStore.has('/.meta/backends/rs-2.json')).toBe(true);
    expect(persistentStores.get(idbStore)!.has('/.meta/backends/rs-2.json')).toBe(true);

    await repo2.dispose();
  });
});

describe('removeBackend — manifest-based deletion', () => {
  it('删除后端只删清单条目与残留文件，不再写墓碑', async () => {
    const appId = 'test-remove-tombstone';
    const sharedStoreKey = `shared-${appId}-${Date.now()}`;

    const repo = await createConfigRepo(appId, {
      folderPath: `persistent-${appId}`,
      backendInfo: { type: 'MockShared', options: { storeKey: sharedStoreKey } },
      primaryBackendId: 'rs-1',
      nodeId: 'node-1',
    }) as ConfigRepo;

    // Wait for background sync to settle
    await new Promise(r => setTimeout(r, 100));
    await repo.flush();

    // Verify the backend exists
    const before = await repo.readAllBackendDescriptors();
    expect(before.length).toBe(1);
    expect(before[0].id).toBe('rs-1');

    // Remove it
    await repo.removeBackend('rs-1');

    // 清单里没有这条 → 后端列表为空
    expect(await repo.readAllBackendDescriptors()).toEqual([]);

    // 墓碑不再参与：删的是清单条目，文件只是残留。
    // （墓碑要传播「删除」这个事实，而清单缺席已经表达了同一件事，
    //   还会误伤别的设备用自己 id 保存的同一份配置。）
    const tombstoneDir = '/.meta/tombstones';
    let tombstoneFiles: string[] = [];
    try {
      const entries = await repo.rootFS.promises.readdir(tombstoneDir);
      tombstoneFiles = entries.filter((f: string) => f.includes('rs-1'));
    } catch { /* 目录不存在也算没有墓碑 */ }
    expect(tombstoneFiles).toEqual([]);

    await repo.dispose();
  });

  it('deleted backend descriptor does not reappear after flush (tombstone prevents re-sync)', async () => {
    const appId = 'test-remove-no-resync';
    const sharedStoreKey = `shared-${appId}-${Date.now()}`;

    const repo = await createConfigRepo(appId, {
      folderPath: `persistent-${appId}`,
      backendInfo: { type: 'MockShared', options: { storeKey: sharedStoreKey } },
      primaryBackendId: 'rs-1',
      nodeId: 'node-1',
    }) as ConfigRepo;

    // Wait for initial sync to push descriptor to remote
    await new Promise(r => setTimeout(r, 100));
    await repo.flush();

    // Verify descriptor exists on remote (shared store)
    const remoteStore = sharedMockStores.get(sharedStoreKey)!;
    const remoteDescPath = '/.meta/backends/rs-1.json';
    expect(remoteStore.has(remoteDescPath)).toBe(true);

    // Remove the backend — should write tombstone
    await repo.removeBackend('rs-1');

    // Flush — processTombstones should delete on remote, then sync
    await repo.flush();

    // The descriptor should be gone from remote too (tombstone propagated)
    expect(remoteStore.has(remoteDescPath)).toBe(false);

    // And it should NOT come back after another flush
    await repo.flush();
    expect(remoteStore.has(remoteDescPath)).toBe(false);

    await repo.dispose();
  });

  it('deleted backend does not reappear when another backend syncs to the same remote', async () => {
    const appId = 'test-remove-dual-sync';
    const sharedStoreKey = `shared-${appId}-${Date.now()}`;
    const idbStore = `persistent-${appId}`;

    // Create repo with a MockShared backend "rs-1"
    const repo = await createConfigRepo(appId, {
      folderPath: idbStore,
      backendInfo: { type: 'MockShared', options: { storeKey: sharedStoreKey } },
      primaryBackendId: 'rs-1',
      nodeId: 'node-1',
    }) as ConfigRepo;

    await new Promise(r => setTimeout(r, 100));
    await repo.flush();

    // Manually write a SECOND descriptor with the same config but different ID.
    // This simulates a duplicate that existed from before the dedup fix.
    // We write it directly to bypass addBackend's duplicate check.
    await repo.writeBackendDescriptor({
      id: 'rs-2',
      type: 'MockShared',
      options: { storeKey: sharedStoreKey },
    });

    // Flush — the manifest keeps rs-1 (earlier createdAt / smaller legacy id)
    // and refuses to materialise rs-2 as a second backend.
    await repo.flush();

    // Verify: only ONE descriptor file exists, and only one effective backend
    const remoteStore = sharedMockStores.get(sharedStoreKey)!;
    expect(remoteStore.has('/.meta/backends/rs-1.json')).toBe(true);
    expect(remoteStore.has('/.meta/backends/rs-2.json')).toBe(false);
    expect((await repo.readAllBackendDescriptors()).length).toBe(1);

    // Now remove rs-1 via removeBackend (manifest entry deleted, no tombstone)
    await repo.removeBackend('rs-1');

    // Flush — remote cleanup lands
    await repo.flush();

    await repo.dispose();

    // Reconnect — the backend is gone, and the duplicate id did NOT take over
    const repo2 = await createConfigRepo(appId, {
      folderPath: idbStore,
      nodeId: 'node-2',
    }) as ConfigRepo;

    await new Promise(r => setTimeout(r, 100));
    await repo2.flush();

    expect(remoteStore.has('/.meta/backends/rs-1.json')).toBe(false);
    expect(remoteStore.has('/.meta/backends/rs-2.json')).toBe(false);

    // 同一份配置 = 同一个后端：删掉就是删掉了，不会由另一个旧 id 顶上来。
    expect(await repo2.readAllBackendDescriptors()).toEqual([]);

    await repo2.dispose();
  });
});

// ---------------------------------------------------------------------------
// Regression: config-sync replica dedup misses same-endpoint / different-options
// backends
//
// Reported case: `Replica backends: RemoteStorage-primary, gitee,
// remotestorage-1784761846529` — two RemoteStorage replicas pointing at the
// SAME endpoint, but NOT deduplicated.
//
// Root cause: `backendDedupKey` (config-repo.ts) hashes the ENTIRE `options`
// blob via `stableOptionsKey`, so two descriptors that connect to the very same
// remote (same baseUrl/token, i.e. same `storeKey` here) but differ in
// irrelevant fields (e.g. the admin Backends UI adds `basePath` / `persistCache`
// defaults, or key ordering with extra fields) produce DIFFERENT keys and are
// both kept. The result is two sync pairs to the same remote -> redundant/
// looping PUTs.
//
// These tests assert the INTENDED behaviour (only one replica survives) and act
// as regression guards now that dedup is connection-identity aware (keying only
// on endpoint-identifying `identityFields`).
// ---------------------------------------------------------------------------

describe('config-sync replica dedup — same endpoint, different option serialization', () => {
  it('readAllBackendDescriptors keeps only one of two same-endpoint descriptors with differing extra options', async () => {
    const appId = 'test-cfg-dedup-same-endpoint';
    const sharedStoreKey = `shared-${appId}-${Date.now()}`;
    const idbStore = `persistent-${appId}`;

    // First "connect": explicit primaryBackendId, minimal options.
    const repo = await createConfigRepo(appId, {
      folderPath: idbStore,
      backendInfo: { type: 'MockShared', options: { storeKey: sharedStoreKey } },
      primaryBackendId: 'RemoteStorage-primary',
      nodeId: 'node-1',
    }) as ConfigRepo;

    // Simulate the second replica that the admin Backends UI created with an
    // auto-generated id (`remotestorage-<timestamp>`) and its default options.
    // `storeKey` is identical (same endpoint) but extra fields are present —
    // exactly the divergence that defeats the current strict key.
    await repo.writeBackendDescriptor({
      id: 'remotestorage-1784761846529',
      type: 'MockShared',
      options: { storeKey: sharedStoreKey, basePath: '/', persistCache: true },
    } as unknown as BackendDescriptor);

    const backends = await repo.readAllBackendDescriptors();

    // BUG: both survive (length === 2) because backendDedupKey compares the
    // whole options object.
    expect(backends.length).toBe(1);

    await repo.dispose();
  });

  it('createConfigRepo creates only ONE sync pair for two same-endpoint replicas', async () => {
    const appId = 'test-cfg-dedup-single-pair';
    const sharedStoreKey = `shared-${appId}-${Date.now()}`;
    const idbStore = `persistent-${appId}`;

    // Phase 1: connect with explicit id, push descriptor to the shared remote.
    const repo1 = await createConfigRepo(appId, {
      folderPath: idbStore,
      backendInfo: { type: 'MockShared', options: { storeKey: sharedStoreKey } },
      primaryBackendId: 'RemoteStorage-primary',
      nodeId: 'node-1',
    }) as ConfigRepo;
    await new Promise(r => setTimeout(r, 50));
    await repo1.flush();
    await repo1.dispose();

    // Phase 2: a second descriptor for the SAME endpoint, written via the
    // admin UI path with extra default options + auto-generated timestamp id.
    const repo2 = await createConfigRepo(appId, {
      folderPath: idbStore,
      nodeId: 'node-2',
    }) as ConfigRepo;
    await repo2.writeBackendDescriptor({
      id: 'remotestorage-1784761846529',
      type: 'MockShared',
      options: { storeKey: sharedStoreKey, basePath: '/', persistCache: true },
    } as unknown as BackendDescriptor);
    await repo2.flush();
    await repo2.dispose();

    // Phase 3: reconnect. The two descriptors share the same endpoint, so only
    // ONE replica (and ONE sync pair) should be created.
    const repo3 = await createConfigRepo(appId, {
      folderPath: idbStore,
      nodeId: 'node-3',
    }) as ConfigRepo;

    const backends = await repo3.readAllBackendDescriptors();
    expect(backends.length).toBe(1);

    // Only one sync pair should exist — not two to the same remote.
    // 默认 defer：等后台建对完成再数 pair。
    await repo3.whenReplicasReady?.();
    expect(repo3.replicaCount).toBe(1);

    await repo3.dispose();
  });
});

// ---------------------------------------------------------------------------
// Regression: re-registering a backend type must not clobber identityFields
//
// Root cause of the `remotestorage-1784761846529` duplicate-replica bug: the
// admin app (register-backends.ts) re-registers built-in backends (RemoteStorage,
// Gitee, ...) passing metadata WITHOUT `identityFields`, which used to REPLACE the
// built-in metadata and drop `identityFields`. With no `identityFields`, dedup
// falls back to a full-options comparison, so two descriptors for the same
// endpoint that differ only in client tuning fields (syncRootPath/timeout) are
// NOT deduplicated. `registerBackend` now MERGES metadata so the core
// `identityFields` survive re-registration.
// ---------------------------------------------------------------------------

const rsFactory = async () => createBackend({ type: 'InMemory', options: { label: 'rs' } } as any);

describe('registerBackend — re-registration must not drop identityFields', () => {
  it('preserves identityFields declared by the built-in registration when re-registered with partial metadata', () => {
    // Built-in registration (as in backend-registry.ts) declares identityFields.
    registerBackend('RsMerge', rsFactory, {
      type: 'RsMerge',
      label: 'RemoteStorage',
      icon: '',
      fields: [],
      defaultOptions: {},
      identityFields: ['href', 'token', 'basePath'],
    });
    expect(getBackendMetadata('RsMerge')?.identityFields).toEqual(['href', 'token', 'basePath']);

    // App re-registration (as in admin register-backends.ts) passes metadata
    // WITHOUT identityFields — this used to clobber it.
    registerBackend('RsMerge', rsFactory, {
      type: 'RsMerge',
      label: 'RemoteStorage',
      icon: '\u{1F4E1}',
      fields: [
        { key: 'href', label: 'User Address', type: 'text' },
        { key: 'token', label: 'Token', type: 'password' },
        { key: 'basePath', label: 'Base Path', type: 'text' },
      ],
      defaultOptions: { href: '', token: '', basePath: '/' },
    });

    // identityFields must survive the re-registration (merge semantics).
    expect(getBackendMetadata('RsMerge')?.identityFields).toEqual(['href', 'token', 'basePath']);
  });

  it('still allows an explicit re-registration to override identityFields', () => {
    registerBackend('RsOverride', rsFactory, {
      type: 'RsOverride',
      label: 'X',
      icon: '',
      fields: [],
      defaultOptions: {},
      identityFields: ['a', 'b'],
    });
    registerBackend('RsOverride', rsFactory, {
      type: 'RsOverride',
      label: 'X',
      icon: '',
      fields: [],
      defaultOptions: {},
      identityFields: ['c'],
    });
    expect(getBackendMetadata('RsOverride')?.identityFields).toEqual(['c']);
  });
});

describe('dedup — same endpoint, differing client tuning fields (remotestorage-1784761846529 bug)', () => {
  it('deduplicates two descriptors that differ only in syncRootPath/timeout after re-registration', async () => {
    const appId = 'test-rs-clobber-dedup';
    const idbStore = `persistent-${appId}`;

    // Built-in registration with identityFields...
    registerBackend('RsMerge', rsFactory, {
      type: 'RsMerge',
      label: 'RemoteStorage',
      icon: '',
      fields: [],
      defaultOptions: {},
      identityFields: ['href', 'token', 'basePath'],
    });
    // ...immediately followed by the app's re-registration WITHOUT identityFields
    // (the exact pattern that caused the bug). Merge must keep identityFields.
    registerBackend('RsMerge', rsFactory, {
      type: 'RsMerge',
      label: 'RemoteStorage',
      icon: '',
      fields: [{ key: 'href', label: 'href', type: 'text' }],
      defaultOptions: { href: '', token: '', basePath: '/' },
    });

    const repo = await createConfigRepo(appId, { folderPath: idbStore, nodeId: 'node-1' }) as ConfigRepo;

    // First descriptor: minimal options (the "primary" connection).
    await repo.writeBackendDescriptor({
      id: 'RemoteStorage-primary',
      type: 'RsMerge',
      options: { href: 'https://storage.5apps.com/weijia/', token: 't0k', basePath: '/app_data/configs' },
    } as unknown as BackendDescriptor);
    await new Promise(r => setTimeout(r, 10));
    // Second descriptor: same endpoint, extra client tuning fields added by the UI.
    await repo.writeBackendDescriptor({
      id: 'remotestorage-1784761846529',
      type: 'RsMerge',
      options: {
        href: 'https://storage.5apps.com/weijia/',
        token: 't0k',
        basePath: '/app_data/configs',
        syncRootPath: '',
        timeout: '30000',
      },
    } as unknown as BackendDescriptor);

    const backends = await repo.readAllBackendDescriptors();
    expect(backends.length).toBe(1);
    expect(backends[0].id).toBe('RemoteStorage-primary');

    await repo.dispose();
  });
});

// ---------------------------------------------------------------------------
// Gitee/GitHub baseUrl normalization in identityOptions: an empty/absent
// baseUrl must be treated as the SAME endpoint as the explicit default, and a
// trailing slash must not split the identity. Before the fix, a Gitee backend
// saved with `baseUrl:''` and one saved with `baseUrl:'https://gitee.com/api/v5'`
// produced different dedup keys and were both kept (the reported
// "two Gitee config backends not deduped" bug).
// ---------------------------------------------------------------------------

describe('identityOptions — Gitee/GitHub baseUrl normalization', () => {
  it('treats empty baseUrl and explicit default baseUrl as the same backend', async () => {
    const repo = await createConfigRepo('test-gitee-baseurl-norm', { nodeId: 'test-node' }) as ConfigRepo;
    await repo.writeBackendDescriptor({ id: 'g-empty', type: 'Gitee', options: { owner: 'weijia432', repo: 'configs', branch: 'master', baseUrl: '' } });
    await repo.writeBackendDescriptor({ id: 'g-default', type: 'Gitee', options: { owner: 'weijia432', repo: 'configs', branch: 'master', baseUrl: 'https://gitee.com/api/v5' } });
    const backends = await repo.readAllBackendDescriptors();
    expect(backends.length).toBe(1);
    await repo.dispose();
  });

  it('treats absent baseUrl and explicit default baseUrl as the same backend', async () => {
    const repo = await createConfigRepo('test-gitee-baseurl-absent', { nodeId: 'test-node' }) as ConfigRepo;
    await repo.writeBackendDescriptor({ id: 'g-absent', type: 'Gitee', options: { owner: 'a', repo: 'b', branch: 'master' } });
    await repo.writeBackendDescriptor({ id: 'g-default', type: 'Gitee', options: { owner: 'a', repo: 'b', branch: 'master', baseUrl: 'https://gitee.com/api/v5' } });
    const backends = await repo.readAllBackendDescriptors();
    expect(backends.length).toBe(1);
    await repo.dispose();
  });

  it('treats trailing-slash default baseUrl as the same backend', async () => {
    const repo = await createConfigRepo('test-gitee-baseurl-slash', { nodeId: 'test-node' }) as ConfigRepo;
    await repo.writeBackendDescriptor({ id: 'g1', type: 'Gitee', options: { owner: 'a', repo: 'b', branch: 'master', baseUrl: '' } });
    await repo.writeBackendDescriptor({ id: 'g2', type: 'Gitee', options: { owner: 'a', repo: 'b', branch: 'master', baseUrl: 'https://gitee.com/api/v5/' } });
    const backends = await repo.readAllBackendDescriptors();
    expect(backends.length).toBe(1);
    await repo.dispose();
  });
});
