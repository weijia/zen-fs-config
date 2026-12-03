import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';

import { INO_BLOCK, attachAllocId, openStoreDb, withAllocId } from '../idb-alloc';

// 运行时由 fake-indexeddb/auto 注入；本包 tsconfig 不含 DOM lib，这里只补类型。
declare const indexedDB: any;

function deleteDb(name: string): Promise<void> {
  return new Promise((resolve) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
}

function putKeys(name: string, keys: number[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (db.objectStoreNames.contains(name)) db.deleteObjectStore(name);
      db.createObjectStore(name);
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(name, 'readwrite');
      const store = tx.objectStore(name);
      for (const k of keys) store.put(0, k);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
}

describe('idb-alloc: StoreFS inode 发号', () => {
  it('从磁盘上已有的最大 key 之后发号，且号段连续递增', async () => {
    const name = 'alloc-basic';
    await deleteDb(name);
    await deleteDb(`${name}__ino`);
    await putKeys(name, [1, 2, 20, 21]);

    const db = await openStoreDb(name);
    const store: Record<string, unknown> = {};
    await attachAllocId(store, name, db);
    const allocId = store.allocId as () => [number, number];

    const first = allocId();
    const second = allocId();
    expect(first[0]).toBeGreaterThan(21);
    expect(first[0] % 2).toBe(0);
    expect(first[0] + 1).toBe(first[1]);
    expect(second[0]).toBe(first[0] + 2);
  });

  it('同一个库再次打开时接着上一段发号（高水位持久化）', async () => {
    const name = 'alloc-persist';
    await deleteDb(name);
    await deleteDb(`${name}__ino`);

    const db1 = await openStoreDb(name);
    const store1: Record<string, unknown> = {};
    await attachAllocId(store1, name, db1);
    const alloc1 = store1.allocId as () => [number, number];
    const first = alloc1();
    const last = alloc1();

    const db2 = await openStoreDb(name);
    const store2: Record<string, unknown> = {};
    await attachAllocId(store2, name, db2);
    const alloc2 = store2.allocId as () => [number, number];
    const reopened = alloc2();

    expect(reopened[0]).toBeGreaterThan(last[0]);
    expect(reopened).not.toEqual(first);
  });

  it('号段用尽时抛错，而不是退回推导', async () => {
    const name = 'alloc-exhaust';
    await deleteDb(name);
    await deleteDb(`${name}__ino`);

    const db = await openStoreDb(name);
    const store: Record<string, unknown> = {};
    await attachAllocId(store, name, db);
    const allocId = store.allocId as () => [number, number];

    for (let i = 0; i < INO_BLOCK / 2 - 1; i++) allocId();
    expect(() => allocId()).toThrow(/号段已用尽/);
  });

  it('删库时连接主动让路，deleteDatabase 不会被 blocked', async () => {
    const name = 'alloc-versionchange';
    await deleteDb(name);
    await deleteDb(`${name}__ino`);

    const { IndexedDB } = await import('@zenfs/dom');
    const backend = withAllocId(IndexedDB as any);
    await backend.create({ storeName: name, disableAsyncCache: true });

    const outcome = await new Promise<string>((resolve) => {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = () => resolve('success');
      req.onerror = () => resolve('error');
      req.onblocked = () => resolve('blocked');
    });
    expect(outcome).toBe('success');
  });
});
