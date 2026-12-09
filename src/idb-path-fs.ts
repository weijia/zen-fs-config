/**
 * IDB-PATH-FS — 按路径存文件的本地后端。
 *
 * 实现 `IDB-PATH-FS.zh-CN.md` 的 v1 设计，替代 StoreFS + `@zenfs/dom` 的
 * IndexedDBStore。三条硬规则：
 *
 *   1. 路径即 key，一个文件一条记录；
 *   2. 目录单独占一条 key，以 "/" 结尾；
 *   3. 不存"目录里有哪些名字"的数组，readdir 用 getAllKeys 扫 key 前缀区间。
 *
 * 与 StoreFS 的差别（见文档 §1）：没有 inode、没有号段、没有共享的目录清单，
 * 因此不存在"清单有名字但号不存在"（幽灵）和"一个号被两个名字引用"这两种形态。
 *
 * 事务约定：以下每个方法的全部读写都在同一个 readwrite 事务里完成，事务中途
 * 只 await 本事务发出的 IDB 请求（不 await 其它 Promise），从而在跨标签页场景
 * 下也能拿到 IndexedDB 的串行化保证。
 */

import type { BackendInstance } from './backend-registry';

/** object store 名。固定值，库名由构造参数决定。 */
export const PATH_STORE = 'path';

const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
/** 目录 mode：0o40755 = 16877 */
export const DIR_MODE = S_IFDIR | 0o755;
/** 普通文件 mode：0o100644 = 33188 */
export const FILE_MODE = S_IFREG | 0o644;

/** 前缀区间的上界字符。`"/a/b/" + "\uffff"` 能覆盖所有以 `"/a/b/"` 开头的 key。 */
const UPPER = '\uffff';

type Rec =
  | { t: 'f'; data: Uint8Array; mode: number; mtimeMs: number }
  | { t: 'd'; mode: number; mtimeMs: number };

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function idbFactory(): any {
  return (globalThis as any).indexedDB ?? null;
}

function keyRange(): any {
  return (globalThis as any).IDBKeyRange;
}

function err(code: string, message?: string): Error {
  const e: any = new Error(message ?? code);
  e.code = code;
  return e;
}

function toBytes(data: any): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof data === 'string') return new TextEncoder().encode(data);
  return new Uint8Array(data);
}

function byteLength(data: any): number {
  if (data instanceof Uint8Array) return data.byteLength;
  if (data instanceof ArrayBuffer) return data.byteLength;
  return 0;
}

function reqP<T>(request: any): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as T);
    request.onerror = () => reject(request.error);
  });
}

function txDone(tx: any): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? err('EIO', 'transaction aborted'));
  });
}

/** 归一化：补前导斜杠、折叠重复斜杠、去掉尾斜杠（根除外）。 */
export function normalizePath(path: string): string {
  let s = String(path ?? '/').replace(/\\/g, '/');
  if (!s.startsWith('/')) s = '/' + s;
  s = s.replace(/\/{2,}/g, '/');
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s || '/';
}

/** 文件 key：归一化后的路径本身。 */
export function fileKeyOf(path: string): string {
  return normalizePath(path);
}

/** 目录 key：归一化后的路径 + "/"（根为 "/"）。 */
export function dirKeyOf(path: string): string {
  const n = normalizePath(path);
  return n === '/' ? '/' : n + '/';
}

/** 父目录列表（含根，不含自身）。`/a/b/c` → `["/", "/a", "/a/b"]` */
function parentsOf(path: string): string[] {
  const n = normalizePath(path);
  if (n === '/') return [];
  const parts = n.split('/').filter(Boolean);
  const out: string[] = ['/'];
  let cur = '';
  for (let i = 0; i < parts.length - 1; i++) {
    cur += '/' + parts[i];
    out.push(cur);
  }
  return out;
}

function childRange(path: string): any {
  const prefix = dirKeyOf(path);
  return keyRange().bound(prefix, prefix + UPPER);
}

function dirRec(mtimeMs: number): Rec {
  return { t: 'd', mode: DIR_MODE, mtimeMs };
}

/** 保证根目录占位存在（幂等）。 */
async function ensureRoot(db: any): Promise<void> {
  const tx = db.transaction(PATH_STORE, 'readwrite');
  const os = tx.objectStore(PATH_STORE);
  const root = await reqP<Rec | undefined>(os.get('/'));
  if (!root || root.t !== 'd') os.put(dirRec(Date.now()), '/');
  await txDone(tx);
}

// ---------------------------------------------------------------------------
// IdbPathFS
// ---------------------------------------------------------------------------

/**
 * 按路径存文件的 IndexedDB 后端。一个实例对应一个库（库名 = `name`）。
 * 多个实例（多个标签页）可以安全地同时写不同路径。
 */
export class IdbPathFS implements BackendInstance {
  readonly name: string;
  private _db: any = null;
  private _opening: Promise<any> | null = null;
  private _changeCb: (() => void) | null = null;

  constructor(name: string = 'zen-fs-path') {
    this.name = name;
  }

  /**
   * 本地写入回调，供 sync 引擎注册（与 `wrapZenFSFileSystem` 挂的 `onChange`
   * 同形）。换了后端实现也不能让同步引擎听不见本地变更。
   */
  onChange(callback: () => void): void {
    this._changeCb = callback;
  }

  private _notify(): void {
    if (this._changeCb) this._changeCb();
  }

  // -- 连接 ---------------------------------------------------------------

  private async db(): Promise<any> {
    if (this._db) return this._db;
    if (!this._opening) {
      const factory = idbFactory();
      if (!factory) throw err('ENODEV', 'IndexedDB is not available');
      this._opening = new Promise<any>((resolve, reject) => {
        const request = factory.open(this.name, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(PATH_STORE)) db.createObjectStore(PATH_STORE);
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(err('EBUSY', `IndexedDB open blocked: ${this.name}`));
      }).then(async (db: any) => {
        // 删库请求到来时让路，避免 deleteDatabase 永远 blocked。
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            /* ignore */
          }
          this._db = null;
          this._opening = null;
        };
        this._db = db;
        await ensureRoot(db);
        return db;
      });
    }
    return this._opening;
  }

  /** 等库打开（并确保根目录存在）。迁移脚本用。 */
  async ready(): Promise<void> {
    await this.db();
  }

  async dispose(): Promise<void> {
    const db = this._db;
    this._db = null;
    this._opening = null;
    try {
      db?.close?.();
    } catch {
      /* ignore */
    }
  }

  // -- 读 -----------------------------------------------------------------

  async readFile(path: string, ...args: any[]): Promise<any> {
    const encoding = typeof args[0] === 'string' ? args[0] : undefined;
    const db = await this.db();
    const tx = db.transaction(PATH_STORE, 'readonly');
    const os = tx.objectStore(PATH_STORE);
    const rec = await reqP<Rec | undefined>(os.get(fileKeyOf(path)));
    if (!rec || rec.t !== 'f') {
      const dir = await reqP<Rec | undefined>(os.get(dirKeyOf(path)));
      if (dir && dir.t === 'd') throw err('EISDIR', `${path}: is a directory`);
      throw err('ENOENT', `${path}: no such file`);
    }
    const bytes = rec.data instanceof Uint8Array ? rec.data : new Uint8Array(rec.data as any);
    return encoding ? new TextDecoder().decode(bytes) : bytes;
  }

  async readdir(path: string): Promise<string[]> {
    const db = await this.db();
    const tx = db.transaction(PATH_STORE, 'readonly');
    const os = tx.objectStore(PATH_STORE);
    const dir = await reqP<Rec | undefined>(os.get(dirKeyOf(path)));
    if (!dir || dir.t !== 'd') {
      const file = await reqP<Rec | undefined>(os.get(fileKeyOf(path)));
      if (file && file.t === 'f') throw err('ENOTDIR', `${path}: not a directory`);
      throw err('ENOENT', `${path}: no such directory`);
    }
    const keys = await reqP<string[]>(os.getAllKeys(childRange(path)));
    const prefix = dirKeyOf(path);
    const names = new Set<string>();
    for (const key of keys) {
      if (typeof key !== 'string' || key === prefix) continue;
      const rest = key.slice(prefix.length);
      if (!rest) continue;
      if (rest.endsWith('/')) {
        const name = rest.slice(0, -1);
        if (name && !name.includes('/')) names.add(name);
      } else if (!rest.includes('/')) {
        names.add(rest);
      }
    }
    return Array.from(names).sort();
  }

  async stat(path: string): Promise<any> {
    const db = await this.db();
    const tx = db.transaction(PATH_STORE, 'readonly');
    const os = tx.objectStore(PATH_STORE);
    const file = await reqP<Rec | undefined>(os.get(fileKeyOf(path)));
    if (file && file.t === 'f') {
      return { mode: file.mode ?? FILE_MODE, size: byteLength(file.data), mtimeMs: file.mtimeMs ?? 0 };
    }
    const dir = await reqP<Rec | undefined>(os.get(dirKeyOf(path)));
    if (dir && dir.t === 'd') {
      return { mode: dir.mode ?? DIR_MODE, size: 0, mtimeMs: dir.mtimeMs ?? 0 };
    }
    throw err('ENOENT', `${path}: no such file or directory`);
  }

  async exists(path: string): Promise<boolean> {
    try {
      await this.stat(path);
      return true;
    } catch {
      return false;
    }
  }

  // -- 写 -----------------------------------------------------------------

  async writeFile(
    path: string,
    data: string | Uint8Array | ArrayBuffer,
    options?: { mtime?: number; mtimeMs?: number },
  ): Promise<void> {
    const bytes = toBytes(data);
    const mtimeMs = Number(options?.mtimeMs ?? options?.mtime ?? Date.now()) || Date.now();
    const db = await this.db();
    const tx = db.transaction(PATH_STORE, 'readwrite');
    const os = tx.objectStore(PATH_STORE);

    // 同路径不能既是文件又是目录。一次 get 是必要的一致性检查（同一事务内）。
    const dir = await reqP<Rec | undefined>(os.get(dirKeyOf(path)));
    if (dir && dir.t === 'd') throw err('EISDIR', `${path}: is a directory`);

    for (const parent of parentsOf(path)) os.put(dirRec(mtimeMs), dirKeyOf(parent));
    os.put({ t: 'f', data: bytes, mode: FILE_MODE, mtimeMs }, fileKeyOf(path));
    await txDone(tx);
    this._notify();
  }

  async mkdir(path: string, options?: { recursive?: boolean }): Promise<any> {
    const target = normalizePath(path);
    const db = await this.db();
    const tx = db.transaction(PATH_STORE, 'readwrite');
    const os = tx.objectStore(PATH_STORE);

    const file = await reqP<Rec | undefined>(os.get(fileKeyOf(target)));
    if (file && file.t === 'f') throw err('ENOTDIR', `${path}: is a file`);

    const chain = options?.recursive ? [...parentsOf(target), target] : [target];
    if (!options?.recursive) {
      const parent = parentsOf(target).slice(-1)[0];
      if (parent !== undefined) {
        const p = await reqP<Rec | undefined>(os.get(dirKeyOf(parent)));
        if (!p || p.t !== 'd') throw err('ENOENT', `${path}: parent does not exist`);
      }
    }
    const now = Date.now();
    for (const dir of chain) os.put(dirRec(now), dirKeyOf(dir));
    await txDone(tx);
    return { mode: DIR_MODE };
  }

  async unlink(path: string): Promise<void> {
    const db = await this.db();
    const tx = db.transaction(PATH_STORE, 'readwrite');
    const os = tx.objectStore(PATH_STORE);
    const key = fileKeyOf(path);
    const rec = await reqP<Rec | undefined>(os.get(key));
    if (rec && rec.t === 'f') {
      os.delete(key);
      await txDone(tx);
      this._notify();
      return;
    }
    const dir = await reqP<Rec | undefined>(os.get(dirKeyOf(path)));
    if (dir && dir.t === 'd') throw err('EISDIR', `${path}: is a directory`);
    throw err('ENOENT', `${path}: no such file`);
  }

  async rmdir(path: string): Promise<void> {
    const target = normalizePath(path);
    if (target === '/') throw err('EBUSY', 'cannot remove root');
    const db = await this.db();
    const tx = db.transaction(PATH_STORE, 'readwrite');
    const os = tx.objectStore(PATH_STORE);
    const key = dirKeyOf(target);
    const dir = await reqP<Rec | undefined>(os.get(key));
    if (!dir || dir.t !== 'd') {
      const file = await reqP<Rec | undefined>(os.get(fileKeyOf(target)));
      throw file ? err('ENOTDIR', `${path}: not a directory`) : err('ENOENT', `${path}: no such directory`);
    }
    const keys = await reqP<string[]>(os.getAllKeys(childRange(target)));
    if (keys.some(k => k !== key)) throw err('ENOTEMPTY', `${path}: directory not empty`);
    os.delete(key);
    await txDone(tx);
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    const from = normalizePath(oldPath);
    const to = normalizePath(newPath);
    if (from === to) return;
    if (from === '/') throw err('EBUSY', 'cannot rename root');

    const db = await this.db();
    const tx = db.transaction(PATH_STORE, 'readwrite');
    const os = tx.objectStore(PATH_STORE);

    const now = Date.now();
    const file = await reqP<Rec | undefined>(os.get(fileKeyOf(from)));
    if (file && file.t === 'f') {
      const clash = await reqP<Rec | undefined>(os.get(dirKeyOf(to)));
      if (clash && clash.t === 'd') throw err('EISDIR', `${newPath}: is a directory`);
      for (const parent of parentsOf(to)) os.put(dirRec(now), dirKeyOf(parent));
      os.put({ ...file, mtimeMs: now }, fileKeyOf(to));
      os.delete(fileKeyOf(from));
      await txDone(tx);
      this._notify();
      return;
    }

    const dir = await reqP<Rec | undefined>(os.get(dirKeyOf(from)));
    if (!dir || dir.t !== 'd') throw err('ENOENT', `${oldPath}: no such file or directory`);

    const fromPrefix = dirKeyOf(from);
    const toPrefix = dirKeyOf(to);
    if (toPrefix.startsWith(fromPrefix)) throw err('EINVAL', `${newPath}: cannot move a directory into itself`);

    const range = childRange(from);
    // getAllKeys 与 getAll 都按 key 升序返回，结果按下标对齐（同 zenfs preload 的约定）。
    const keys = await reqP<string[]>(os.getAllKeys(range));
    const values = await reqP<Rec[]>(os.getAll(range));

    for (const parent of parentsOf(to)) os.put(dirRec(now), dirKeyOf(parent));
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const suffix = key.slice(fromPrefix.length);
      os.put(values[i], toPrefix + suffix);
      os.delete(key);
    }
    await txDone(tx);
    this._notify();
  }
}

/** 打开（必要时创建）一个 path-keyed 库并返回实例。迁移脚本复用。 */
export async function openPathDb(name: string): Promise<IdbPathFS> {
  const fs = new IdbPathFS(name);
  await fs.ready();
  return fs;
}
