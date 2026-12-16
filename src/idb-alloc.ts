/**
 * StoreFS inode 撞号（id collision）防护。
 *
 * 背景
 * ----
 * `@zenfs/core` 的 StoreFS 打开库时用 `_populate` 把目录树展开成内存索引；
 * `allocNew()` 在没有 `store.allocId` 的情况下用 `max(_paths.keys()) + 2` 推导
 * 下一个 inode 号。`_populate` 只要遇到一个解不开的目录表就整体中断，索引残缺
 * → 推导出的号落在已有节点上 → `commitNew` 覆盖别人的 data slot（目录表被文件
 * 字节顶掉），此后每次 readdir 都报 `Cannot convert <path> to a BigInt`，同步再
 * 把这个损坏推给远端。
 *
 * `allocNew` 的第一行就是 `if (this.store.allocId) { ... }`：官方把发号权留给
 * Store（SingleBuffer v2 就用持久化原子计数器实现）。IndexedDB 的 store
 * （`@zenfs/dom`）没有实现它，所以永远走推导分支 —— 这就是缺口。
 *
 * 做法
 * ----
 * 打开库时从持久化高水位里**预占一段连续号**，把区间放在内存，`allocId()` 同步
 * 从区间里取号：满足接口的同步签名，且完全不再依赖内存索引。预占写在独立的
 * meta 库里，用 readwrite 事务完成；IndexedDB 对同一 object store 的读写事务
 * 天然串行，多个标签页拿到的是互不相交的区间，不需要额外加锁。
 */

import { repairIndexedDBStore } from './idb-repair'
import { enableReadOnlyReads } from './idb-readonly'

/** 每次打开预占的号段长度（含 ino 与 data 槽，实际可用约 1.6 万个新节点）。 */
export const INO_BLOCK = 0x8000

const META_DB_SUFFIX = '__ino'
const META_STORE = 'meta'
const HWM_KEY = 'inoHwm'

type IdbRequest = {
  onsuccess: ((this: any, ev: any) => any) | null
  onerror: ((this: any, ev: any) => any) | null
  onupgradeneeded?: ((this: any, ev: any) => any) | null
  onblocked?: ((this: any, ev: any) => any) | null
  result?: any
  error?: any
  transaction?: any
}

function idbFactory(): any {
  return (globalThis as any).indexedDB ?? null
}

function req<T>(request: IdbRequest): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as T)
    request.onerror = () => reject(request.error)
  })
}

function txDone(tx: any): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

/** 打开（必要时创建）StoreFS 使用的库，与 `@zenfs/dom` 的 createDB 行为一致。 */
export function openStoreDb(name: string): Promise<any> {
  const factory = idbFactory()
  if (!factory) return Promise.reject(new Error('IndexedDB is not available'))
  return new Promise((resolve, reject) => {
    const request = factory.open(name)
    request.onupgradeneeded = () => {
      const db = request.result
      if (db.objectStoreNames.contains(name)) db.deleteObjectStore(name)
      db.createObjectStore(name)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

/** 打开存放 ino 高水位的 meta 库（独立库，避免污染 StoreFS 的 key 空间）。 */function openMetaDb(name: string): Promise<any> {
  const factory = idbFactory()
  if (!factory) return Promise.reject(new Error('IndexedDB is not available'))
  return new Promise((resolve, reject) => {
    const request = factory.open(name, 1)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

/**
 * 给任意 IndexedDB store 实例挂上 `allocId`：
 * 高水位 = max(持久化值, 磁盘上已有的最大 key)，再原子推进一整段。
 */
export async function attachAllocId(store: any, storeName: string, db: any): Promise<void> {
  const keys = await req<Array<unknown>>(
    db.transaction(storeName, 'readonly').objectStore(storeName).getAllKeys(),
  )
  let diskMax = 0
  for (const raw of keys) {
    const n = Number(raw)
    if (Number.isFinite(n) && n > diskMax) diskMax = n
  }

  const metaDb = await openMetaDb(storeName + META_DB_SUFFIX)
  let base: number
  let end: number
  try {
    const tx = metaDb.transaction(META_STORE, 'readwrite')
    const meta = tx.objectStore(META_STORE)
    const persisted = Number(await req<any>(meta.get(HWM_KEY))) || 0
    base = Math.max(persisted, diskMax)
    if (base % 2 !== 0) base += 1
    end = base + INO_BLOCK
    meta.put(end, HWM_KEY)
    await txDone(tx)
  } finally {
    try {
      metaDb.close?.()
    } catch {
      /* ignore */
    }
  }

  let next = base + 2
  store.allocId = (): [number, number] => {
    if (next >= end) {
      throw new Error(
        `[zen-fs-config] ${storeName}: inode 号段已用尽（${base}~${end}），请重新打开该库`,
      )
    }
    const id = next
    next += 2
    return [id, id + 1]
  }
}

/**
 * 把 `@zenfs/dom` 的 IndexedDB 后端描述符包一层，create 时构造带 `allocId` 的
 * store。保持 name / options / isAvailable 不变，`resolveMountConfig` 照旧可用。
 */
export function withAllocId(base: any): any {
  return {
    name: base?.name ?? 'IndexedDB',
    options: base?.options ?? {},
    isAvailable: base?.isAvailable?.bind?.(base) ?? (() => !!idbFactory()),
    async create(options: any): Promise<any> {
      const storeName = String(options?.storeName ?? 'zen-fs-config')
      // 打开前先修复解不开的目录槽，保证 `_populate` 能走完（原有行为）。
      await repairIndexedDBStore(storeName)
      const db = await openStoreDb(storeName)
      // 删库请求（deleteDataGroupLocalStore / DevTools 删除）到来时让路：
      // 不注册这个钩子，页面内持有的连接会让 deleteDatabase 永远 blocked，
      // 清缓存就只能靠关标签页。
      db.onversionchange = () => {
        try {
          db.close()
        } catch {
          /* ignore */
        }
      }
      const { IndexedDBStore } = await import('@zenfs/dom')
      const store: any = new (IndexedDBStore as any)(db)
      await attachAllocId(store, storeName, db)
      const zenfs: any = await import('@zenfs/core')
      const fs = new zenfs.StoreFS(store)
      // 让 stat / readdir / read 走只读事务：@zenfs/dom 一律开 readwrite，
      // 纯读也被排进写通道（首屏几千次读互相排队）。
      enableReadOnlyReads(fs, store)
      if (!options?.disableAsyncCache) {
        // 与 `@zenfs/dom` 的 IndexedDB.create 同一个预热方式：逐 key get 一遍，
        // 把内容灌进 store 的缓存。`transaction()` 上没有 `preload()` 方法。
        const tx = store.transaction()
        for (const id of await tx.keys()) await tx.get(id)
      }
      return fs
    },
  }
}
