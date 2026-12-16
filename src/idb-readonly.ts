/**
 * 让本地 StoreFS 的纯读操作走 IndexedDB 只读事务。
 *
 * 为什么需要：`@zenfs/dom` 的 `IndexedDBStore.transaction()` 不接收 mode，硬编码
 * `'readwrite'`（dist/IndexedDB.js:103-105），`keys()` / `get()` 都挂在它上面。
 * 结果首屏的 `stat` / `readdir` / `read` 每次读都开一个写事务；同一库的写事务
 * 必须串行，于是几千次读互相排队（实测单次最长等 4.6 秒，一个纯读库在首屏
 * 真写次数为 0）。
 *
 * 做法：不动 `node_modules`，也不改 StoreFS。只在 store 实例外面套一层判断——
 * StoreFS 每个操作的第一句同步代码就是 `this.transaction()`，所以只要在进入
 * 读方法时同步抬高一个计数，`store.transaction()` 就能知道这次该开只读事务；
 * 读方法一返回 Promise 计数立刻复原，之后并发进来的写不会被误判。
 */

/** StoreFS 上纯读的低层方法：只做 get / getAllKeys，不写任何键。 */
export const READ_ONLY_FS_OPS = [
  'stat',
  'readdir',
  'read',
  'statSync',
  'readdirSync',
  'readSync',
] as const;

const ENABLED = Symbol.for('zen-fs-config.readOnlyReads');

function request<T>(req: any): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (!req || typeof req.addEventListener !== 'function') {
      resolve(req?.result as T);
      return;
    }
    req.addEventListener('success', () => resolve(req.result as T), { once: true });
    req.addEventListener('error', () => reject(req.error), { once: true });
  });
}

function readOnlyViolation(op: string): Error {
  return new Error(
    `[zen-fs-config] readonly 事务里出现 ${op}：读路径被误判成了写，这会把只读事务搞坏`,
  );
}

/**
 * 与 `@zenfs/dom` 的 `IndexedDBTransaction` 同形的最小只读事务：
 * StoreFS 只依赖 `keys` / `get` / `getSync`（读）和 `commit` / `abort`（收尾）。
 * `@zenfs/dom` 没有导出那个类，所以这里按它的行为复刻：读到的内容照旧进
 * `store.cache`，`getSync` 仍然只从缓存取。
 */
export function createReadOnlyTransaction(store: any): any {
  const db = store.db;
  const name = store.name;
  const idbTx = db.transaction(name, 'readonly');
  const raw = idbTx.objectStore(name);
  const cache: Map<number, Uint8Array> = store.cache;

  return {
    // WrappedTransaction.flag() 会读 raw.store.flags
    store,
    idbTx,
    async keys(): Promise<number[]> {
      const keys = await request<any[]>(raw.getAllKeys());
      return (keys ?? []).map(Number);
    },
    async get(id: number): Promise<Uint8Array | undefined> {
      const data = await request<ArrayBuffer | undefined>(raw.get(id));
      if (data) cache.set(id, new Uint8Array(data));
      return data as any;
    },
    getSync(id: number, offset?: number, end?: number): Uint8Array | undefined {
      if (!cache.has(id)) return undefined;
      const data = new Uint8Array(cache.get(id)!);
      return data.subarray(offset ?? 0, end ?? data.byteLength);
    },
    async set(): Promise<never> {
      throw readOnlyViolation('set');
    },
    setSync(): never {
      throw readOnlyViolation('setSync');
    },
    async remove(): Promise<never> {
      throw readOnlyViolation('remove');
    },
    removeSync(): never {
      throw readOnlyViolation('removeSync');
    },
    // 只读事务没有要提交的东西：请求全部结算后浏览器自己收尾。
    async commit(): Promise<void> {},
    commitSync(): void {},
    async abort(): Promise<void> {
      try {
        idbTx.abort();
      } catch {
        /* 已经结束的事务，忽略 */
      }
    },
    abortSync(): void {
      try {
        idbTx.abort();
      } catch {
        /* 同上 */
      }
    },
  };
}

/**
 * 给「StoreFS + store 实例」套上读判断。重复调用是幂等的。
 */
export function enableReadOnlyReads(fs: any, store: any): void {
  if (!fs || !store || typeof store.transaction !== 'function') return;
  if (store[ENABLED]) return;

  let readDepth = 0;
  const originalTransaction = store.transaction.bind(store);
  store.transaction = function patchedTransaction(): any {
    return readDepth > 0 ? createReadOnlyTransaction(store) : originalTransaction();
  };

  for (const name of READ_ONLY_FS_OPS) {
    const original = fs[name];
    if (typeof original !== 'function') continue;
    fs[name] = function patchedRead(this: unknown, ...args: unknown[]): unknown {
      readDepth += 1;
      try {
        return original.apply(this, args);
      } finally {
        // 同步段跑完就复原：StoreFS 的 transaction() 就在这段里，之后的 await
        // 期间进来的写操作必须还是 readwrite。
        readDepth -= 1;
      }
    };
  }

  Object.defineProperty(store, ENABLED, { value: true, enumerable: false });
}
