/**
 * 本地 StoreFS 的只读化。
 *
 * 背景：`@zenfs/dom` 的 `IndexedDBStore.transaction()` 不接收 mode，硬编码
 * `'readwrite'`（dist/IndexedDB.js:103-105），于是 `stat` / `readdir` / `read`
 * 这些纯读操作也占一条写通道。同一库的写事务必须串行，首屏几千次读互相排队，
 * 实测单次读要等 4.6 秒。
 *
 * 这里锁住三件事：
 *   1. 读操作开的是 readonly 事务，写操作仍然是 readwrite；
 *   2. 判断只看操作开始时的同步段（StoreFS 的 `transaction()` 是整个方法体的
 *      第一句），所以并发时读在等数据、写刚进来，不会被误判成读；
 *   3. readonly 事务里若真的出现写，要抛出能定位问题的错误，而不是静默改库。
 */
import { describe, it, expect } from 'vitest';
import { enableReadOnlyReads, createReadOnlyTransaction } from '../idb-readonly';

/** 记录每次开事务的 mode，并给出最小的 objectStore 假实现。 */
function createFakeStore(options: { cached?: Map<number, Uint8Array> } = {}) {
  const modes: string[] = [];
  const store: any = {
    db: {
      name: 'fake-db',
      transaction(scope: string, mode: string) {
        modes.push(mode);
        return {
          objectStore() {
            return {
              getAllKeys: () => ({ result: [1, 2] }),
              get: (id: number) => ({ result: id === 1 ? new Uint8Array([7]) : undefined }),
              put: () => ({ result: undefined }),
              delete: () => ({ result: undefined }),
            };
          },
        };
      },
    },
    cache: options.cached ?? new Map<number, Uint8Array>(),
    name: 'fake-db',
  };
  // 与 @zenfs/dom 的 IndexedDBStore 同名同签名：不接收 mode，一律 readwrite
  store.transaction = () => {
    store.db.transaction('fake-db', 'readwrite'); // 真实现也是这么开事务的，顺带记录 mode
    return {
      marker: 'readwrite',
      async get(id: number) {
        return id === 1 ? new Uint8Array([7]) : undefined;
      },
    getSync: () => undefined,
    async set() {},
    setSync() {},
    async remove() {},
    removeSync() {},
    async commit() {},
    commitSync() {},
    async abort() {},
    abortSync() {},
    };
  };
  return { store, modes };
}

/** 模仿 StoreFS：方法体的第一句就 `this.transaction()`，之后才 await。 */
function createFakeFs(store: any) {
  return {
    async stat() {
      const tx = store.transaction();
      return tx.get(1);
    },
    async readdir() {
      const tx = store.transaction();
      await tx.get(2);
      return Promise.resolve([]);
    },
    async read() {
      const tx = store.transaction();
      return tx.get(1);
    },
    async write(data: Uint8Array) {
      const tx = store.transaction();
      await tx.set(3, data);
    },
    async mkdir() {
      const tx = store.transaction();
      await tx.set(4, new Uint8Array([1]));
    },
  };
}

describe('enableReadOnlyReads', () => {
  it('读操作开只读事务，写操作仍然是读写事务', async () => {
    const { store, modes } = createFakeStore();
    const fs = createFakeFs(store);
    enableReadOnlyReads(fs, store);

    await fs.stat();
    await fs.readdir();
    await fs.read();
    await fs.write(new Uint8Array([1]));
    await fs.mkdir();

    expect(modes).toEqual(['readonly', 'readonly', 'readonly', 'readwrite', 'readwrite']);
  });

  it('并发的读还在等数据时进来的写，不会被当成读', async () => {
    const { store, modes } = createFakeStore();
    const fs = createFakeFs(store);
    enableReadOnlyReads(fs, store);

    const pendingRead = fs.readdir(); // 已经开了只读事务，还没 await 完
    await fs.write(new Uint8Array([1]));
    await pendingRead;

    expect(modes).toEqual(['readonly', 'readwrite']);
  });

  it('读事务读到的内容会进 store 缓存，keys 给出数字 id', async () => {
    const { store } = createFakeStore();
    const fs = createFakeFs(store);
    enableReadOnlyReads(fs, store);
    const tx = createReadOnlyTransaction(store);

    expect(await tx.keys()).toEqual([1, 2]);
    expect(Array.from((await tx.get(1)) as Uint8Array)).toEqual([7]);
    expect(Array.from(store.cache.get(1))).toEqual([7]);
    expect(tx.getSync(1, 0, 1)).toEqual(new Uint8Array([7]));
  });

  it('只读事务里出现写要报错，而不是静默改库', async () => {
    const { store } = createFakeStore();
    const tx = createReadOnlyTransaction(store);

    await expect(tx.set(1, new Uint8Array([1]))).rejects.toThrow(/readonly/i);
    await expect(tx.remove(1)).rejects.toThrow(/readonly/i);
    expect(() => tx.setSync(1, new Uint8Array([1]))).toThrow(/readonly/i);
  });

  it('重复包装同一个 store 不会叠出多层判断', async () => {
    const { store, modes } = createFakeStore();
    const fs = createFakeFs(store);
    enableReadOnlyReads(fs, store);
    enableReadOnlyReads(fs, store);

    await fs.stat();
    await fs.write(new Uint8Array([1]));
    expect(modes).toEqual(['readonly', 'readwrite']);
  });
});
