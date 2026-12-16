/**
 * zen-fs-config — SyncableFS Adapters
 *
 * Adapters that wrap various FS-like objects into the SyncableFS
 * interface required by zen-fs-sync.
 *
 * Browser-safe: uses Uint8Array / TextEncoder / TextDecoder instead of
 * Node.js Buffer, so adapters work in both browser and Node.js environments.
 */

import type { FileStat, SyncableFS } from 'zen-fs-sync';
import type { BackendInstance } from './backend-registry';
import { wrapGroupTypeGuard } from './group-type-guard';

/**
 * Safely convert a value to Uint8Array. Works in both browser and Node.js.
 * Node.js Buffer is a subclass of Uint8Array, so `instanceof Uint8Array`
 * covers both. We only fall back to Buffer.isBuffer when Buffer exists.
 */
function toUint8Array(data: any): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data);
}

/**
 * Safely decode bytes to string. Handles Uint8Array, ArrayBuffer, and Buffer.
 */
function toString(data: any, encoding?: string): string {
  if (typeof data === 'string') return data;
  const bytes = toUint8Array(data);
  return new TextDecoder().decode(bytes);
}

// ---------------------------------------------------------------------------
// BackendInstance → SyncableFS
// ---------------------------------------------------------------------------

/**
 * Wrap a BackendInstance (from backend-registry) into a SyncableFS.
 * BackendInstance's readFile may return string | Buffer | Uint8Array;
 * SyncableFS requires readFile(path, 'utf-8') → string and readFile(path) → Uint8Array.
 */
export function backendToSyncableFS(backend: BackendInstance, name?: string): SyncableFS {
  const syncable: SyncableFS = {
    async readdir(path: string): Promise<string[]> {
      return backend.readdir(path);
    },

    async readFile(path: string, encoding?: string): Promise<any> {
      const result = await backend.readFile(path, encoding);
      // If encoding was requested, ensure string return
      if (encoding) {
        return toString(result, encoding);
      }
      // No encoding — return Uint8Array (browser-safe; works for sync engine)
      return toUint8Array(result);
    },

    async writeFile(path: string, data: string | Uint8Array): Promise<void> {
      return backend.writeFile(path, data);
    },

    async writeFileWithMtime(path: string, data: string | Uint8Array, mtime: number): Promise<void> {
      return backend.writeFile(path, data, { mtime });
    },

    async unlink(path: string): Promise<void> {
      return backend.unlink(path);
    },

    async stat(path: string): Promise<FileStat> {
      const s = await backend.stat(path);
      // Directly pass through mode/size/mtimeMs — zen-fs-sync now uses mode to detect type
      return {
        mode: typeof s.mode === 'number' ? s.mode : undefined,
        size: s.size ?? 0,
        mtimeMs: typeof s.mtimeMs === 'number' ? s.mtimeMs
          : s.mtime ? new Date(s.mtime).getTime()
          : 0,
      };
    },

    async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
      return backend.mkdir(path, options);
    },

    async exists(path: string): Promise<boolean> {
      return backend.exists(path);
    },
  };

  // 透传 onChange（本地后端用，writeFile/unlink 时推送变更通知）
  if (typeof (backend as any).onChange === 'function') {
    (syncable as any).onChange = (cb: () => void) => (backend as any).onChange(cb);
  }

  // 透传 shouldSync（远程后端用，检查远端是否有外部变更）
  if (typeof (backend as any).shouldSync === 'function') {
    (syncable as any).shouldSync = () => (backend as any).shouldSync();
  }

  // 透传 createSnapshot（后端提供的高效快照方法）
  if (typeof (backend as any).createSnapshot === 'function') {
    (syncable as any).createSnapshot = (root: string, filter?: any) =>
      (backend as any).createSnapshot(root, filter);
  }

  // 透传增量快照需要的四个方法（本地按路径存的 IDB 后端才有）。
  // 少了这一步，zen-fs-sync 会以为「不支持增量」，每轮仍旧全量 walk 一遍。
  if (typeof (backend as any).getRev === 'function') {
    (syncable as any).getRev = () => (backend as any).getRev();
  }
  if (typeof (backend as any).readChangesSince === 'function') {
    (syncable as any).readChangesSince = (rev: number) => (backend as any).readChangesSince(rev);
  }
  if (typeof (backend as any).readAux === 'function') {
    (syncable as any).readAux = (key: string) => (backend as any).readAux(key);
  }
  if (typeof (backend as any).writeAux === 'function') {
    (syncable as any).writeAux = (key: string, value: unknown) => (backend as any).writeAux(key, value);
  }

  // 透传 writeFileWithMtime（写入文件时保留指定 mtime，如 Gitee 的 sidecar 方式）
  if (typeof (backend as any).writeFileWithMtime === 'function') {
    (syncable as any).writeFileWithMtime = (path: string, data: string | Uint8Array, mtimeMs: number) =>
      (backend as any).writeFileWithMtime(path, data, mtimeMs);
  }

  // 透传 checkForUpdates（已废弃，保留兼容）
  if (typeof (backend as any).checkForUpdates === 'function') {
    (syncable as any).checkForUpdates = () => (backend as any).checkForUpdates();
  }

  // Set backendName for zen-fs-sync logging
  if (name) {
    syncable.backendName = name;
  } else if ((backend as any).backendName) {
    syncable.backendName = (backend as any).backendName;
  } else {
    syncable.backendName = (backend.constructor as any).name || 'Backend';
  }

  // 身份守卫：`group-type` / `group.json` 的 kind / 数据组描述符的 groupType
  // 一旦写入就代表组的身份，同步不允许把它改成另一个值（详见 group-type-guard）。
  return wrapGroupTypeGuard(syncable, syncable.backendName || 'backend');
}

// ---------------------------------------------------------------------------
// ZenFS promises → SyncableFS
// ---------------------------------------------------------------------------

/**
 * Wrap a ZenFS fs.promises object into a SyncableFS.
 */
export function zenfsPromisesToSyncableFS(promises: Record<string, any>): SyncableFS {
  return {
    async readdir(path: string): Promise<string[]> {
      const entries = await promises.readdir(path);
      // ZenFS readdir may return Dirent[] or string[]
      return entries.map((e: any) => typeof e === 'string' ? e : e.name);
    },

    async readFile(path: string, encoding?: string): Promise<any> {
      if (encoding) {
        return promises.readFile(path, encoding);
      }
      return promises.readFile(path);
    },

    async writeFile(path: string, data: string | Uint8Array): Promise<void> {
      return promises.writeFile(path, data);
    },

    async writeFileWithMtime(path: string, data: string | Uint8Array, mtime: number): Promise<void> {
      await promises.writeFile(path, data);
      // VFS promises doesn't support mtime in writeFile; use utimes as fallback
      const time = new Date(mtime);
      try {
        await promises.utimes(path, time, time);
      } catch {
        // utimes may fail on some backends — non-fatal
      }
    },

    async unlink(path: string): Promise<void> {
      return promises.unlink(path);
    },

    async stat(path: string): Promise<FileStat> {
      const s = await promises.stat(path);
      return {
        mode: typeof s.mode === 'number' ? s.mode : undefined,
        size: s.size,
        mtimeMs: s.mtimeMs,
      };
    },

    async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
      return promises.mkdir(path, options);
    },

    async exists(path: string): Promise<boolean> {
      try {
        await promises.stat(path);
        return true;
      } catch {
        return false;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// CachedFileSystem → SyncableFS
// ---------------------------------------------------------------------------

/**
 * Wrap a CachedFileSystem from zen-fs-cache into a SyncableFS.
 * CachedFileSystem's readFile returns Uint8Array.
 */
export function cachedFSToSyncableFS(cached: any, name?: string): SyncableFS {
  const syncable: SyncableFS = {
    async readdir(path: string): Promise<string[]> {
      return cached.readdir(path);
    },

    async readFile(path: string, encoding?: string): Promise<any> {
      const data = await cached.readFile(path);
      if (encoding) {
        if (typeof data === 'string') return data;
        return new TextDecoder().decode(
          data instanceof ArrayBuffer ? new Uint8Array(data) : data,
        );
      }
      // No encoding — return Uint8Array (browser-safe)
      if (typeof data === 'string') return new TextEncoder().encode(data);
      if (data instanceof ArrayBuffer) return new Uint8Array(data);
      return data;
    },

    async writeFile(path: string, data: string | Uint8Array): Promise<void> {
      return cached.writeFile(path, data);
    },

    async writeFileWithMtime(path: string, data: string | Uint8Array, mtime: number): Promise<void> {
      // CachedFileSystem wraps a backend; pass mtime through writeFile options
      return cached.writeFile(path, data, { mtime });
    },

    async unlink(path: string): Promise<void> {
      return cached.unlink(path);
    },

    async stat(path: string): Promise<FileStat> {
      const s = await cached.stat(path);
      // CachedFileSystem may return a deserialized JSON object (no methods).
      // zen-fs-sync now uses mode directly, so we just pass it through.
      return {
        mode: typeof s.mode === 'number' ? s.mode : undefined,
        size: s.size,
        mtimeMs: s.mtimeMs ?? s.mtime,
      };
    },

    async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
      return cached.mkdir(path, options);
    },

    async exists(path: string): Promise<boolean> {
      return cached.exists(path);
    },
  };

  syncable.backendName = name || 'CachedFS';
  return wrapGroupTypeGuard(syncable, syncable.backendName);
}