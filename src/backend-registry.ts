/**
 * zen-fs-config — Backend Registry
 *
 * A pluggable registry that maps backend type names to factory functions.
 *
 * Core principle: zen-fs-config does NOT hardcode every ZenFS backend.
 * Instead, it provides:
 *   1. A simple registry API (registerBackend, createBackend, etc.)
 *   2. Built-in backends: InMemory + IndexedDB (zero extra config), plus
 *      GitHub / Gitee / RemoteStorage registered by default (optional peer
 *      packages — install the package to activate; see importOptionalBackend)
 *   3. A wrapZenFSFileSystem() helper to adapt any ZenFS FileSystem
 *      implementation into the BackendInstance interface
 *
 * Applications may still register additional custom backends (e.g. WebDAV)
 * at startup.  Adding a brand-new backend type never requires forking
 * zen-fs-config itself.
 */

import type { BackendDescriptor } from './types';
import type { BackendCreateContext } from './progress-watchdog';
import { withAllocId } from './idb-alloc';
import { traceWrite } from './write-trace';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type BackendFactory = (
  options: Record<string, unknown>,
  ctx?: BackendCreateContext,
) => Promise<BackendInstance>;

/**
 * The minimal interface a backend instance must satisfy.
 * Matches zen-fs-cache's CacheableFileSystem requirements.
 */
export interface BackendInstance {
  readFile(path: string, ...args: any[]): Promise<any>;
  writeFile(path: string, data: string | Uint8Array | ArrayBuffer, options?: any): Promise<void>;
  readdir(path: string): Promise<string[]>;
  stat(path: string, ...args: any[]): Promise<any>;
  exists(path: string): Promise<boolean>;
  mkdir(path: string, options?: any): Promise<any>;
  unlink(path: string): Promise<void>;
  rmdir(path: string): Promise<void>;
  rename?(oldPath: string, newPath: string): Promise<void>;
  readFileMeta?(path: string, opts?: any): Promise<any>;
  getRevision?(path: string): Promise<string | number | undefined>;
  /** Optional: dispose backend resources (close connections, etc.) */
  dispose?(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Backend Metadata (for dynamic UI form generation)
// ---------------------------------------------------------------------------

/** A single parameter field definition for a backend type. */
export interface BackendParamDef {
  /** Option key (maps to BackendDescriptor.options[key]). */
  key: string;
  /** Human-readable label for the UI form. */
  label: string;
  /** Input type: text, password (masked), or select (dropdown). */
  type: 'text' | 'password' | 'select';
  /** Placeholder text for text/password inputs. */
  placeholder?: string;
  /** Whether the field is required. */
  required?: boolean;
  /** Options for select type. */
  options?: { value: string; label: string }[];
}

/** Metadata describing a registered backend type (for UI form generation). */
export interface BackendMetadata {
  /** Backend type name (matches the registry key). */
  type: string;
  /** Human-readable label. */
  label: string;
  /** Emoji or icon identifier. */
  icon: string;
  /** Parameter field definitions. */
  fields: BackendParamDef[];
  /** Default option values (merged into the form's initial state). */
  defaultOptions: Record<string, string>;
  /**
   * Fields that represent account credentials (e.g., token, owner, baseUrl).
   * Used by data-sync groups to reuse account info from a config-sync backend.
   * Fields not listed here are considered "storage location" fields.
   */
  accountFields?: string[];
  /**
   * Option keys that uniquely identify the backend's STORAGE ENDPOINT.
   * Two descriptors of the same `type` whose `identityFields` values match are
   * considered the SAME replica (e.g. same RemoteStorage `href`+`token`, or
   * same Gitee `owner`+`repo`+`branch`) and are deduplicated — even if they
   * differ in client-side tuning options such as `basePath`, `persistCache`,
   * `maxSize`, etc.
   *
   * When omitted, dedup falls back to the FULL options blob (legacy behavior),
   * so only types that declare `identityFields` gain the connection-aware
   * dedup. At minimum include the endpoint-identifying fields; auth/credential
   * fields may be included or omitted depending on whether same-location
   * different-credential backends should be treated as distinct.
   */
  identityFields?: string[];
  /**
   * 覆盖 `getSecretFields()` 的推导结果（默认 = `accountFields ∩ type==='password'`）。
   * 只放**密钥**字段：token / password 这类「泄漏即失守」的值；
   * `owner / repo / href / baseUrl / username` 属于身份字段，不进密钥库。
   */
  secretFields?: string[];
  /**
   * Which data-flow modes this backend type supports as a DATA-sync replica.
   * `rw` (bidirectional) is always implied; list `ro` explicitly only when the
   * backend can be used as a pull-only mirror (i.e. it supports scoped read
   * tokens and does not require writing group identity).
   */
  accessModes?: Array<'rw' | 'ro'>;
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const registry = new Map<string, BackendFactory>();
const metadataRegistry = new Map<string, BackendMetadata>();

/**
 * 重复加载检测（dev 期告警，不阻断）。
 *
 * registry 是模块级的 Map。宿主如果把 zen-fs-config 打成/装成两份（pnpm 重复实例、
 * 宿主与 UI 各带一份、子路径入口与主入口分属不同副本），就会出现：宿主在 A 上
 * registerBackend()，configurator 却在 B 上 createBackend() —— 后端"注册了却用不上"，
 * 而且不会报任何错。这里留一个可观测 token，重复加载时告警一次，把这类隐性故障
 * 变成一眼可见的警告。
 */
const REGISTRY_TOKEN = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const REGISTRY_GLOBAL_KEY = '__zenfsConfigRegistryToken';
try {
  const g = globalThis as any;
  const previous = g[REGISTRY_GLOBAL_KEY];
  if (previous && previous !== REGISTRY_TOKEN) {
    console.warn(
      `[zen-fs-config] 检测到多份实例（registry token ${previous} ≠ ${REGISTRY_TOKEN}）：` +
        'registerBackend() 与 createBackend() 可能落在不同 registry 上，后端会"注册了却用不上"。' +
        '请确保宿主只加载一份 zen-fs-config（检查重复依赖 / 打包 external 配置）。',
    );
  } else {
    g[REGISTRY_GLOBAL_KEY] = REGISTRY_TOKEN;
  }
} catch {
  /* 非浏览器/受限环境忽略 */
}

export function registerBackend(type: string, factory: BackendFactory, metadata?: BackendMetadata): void {
  registry.set(type, factory);
  if (metadata) {
    // Merge onto any existing metadata instead of replacing it, so a
    // re-registration (e.g. an app re-registering a built-in backend to supply
    // its own factory / UI metadata) cannot silently drop core fields such as
    // `identityFields` that the original registration declared. Losing
    // `identityFields` made backend deduplication fall back to a full-options
    // comparison and miss duplicates that differ only in client tuning fields
    // (the reported `remotestorage-1784761846529` duplicate-replica bug).
    const existing = metadataRegistry.get(type);
    metadataRegistry.set(type, { ...existing, ...metadata });
  }
}

export function unregisterBackend(type: string): boolean {
  metadataRegistry.delete(type);
  return registry.delete(type);
}

export async function createBackend(
  descriptor: Pick<BackendDescriptor, 'type' | 'options'>,
  ctx?: BackendCreateContext,
): Promise<BackendInstance> {
  traceCreateBackend(descriptor.type, descriptor.options);
  const factory = registry.get(descriptor.type);
  if (!factory) {
    throw new Error(
      `Unknown backend type: "${descriptor.type}". ` +
      `Available types: ${Array.from(registry.keys()).join(', ')}. ` +
      `Use registerBackend() to register a custom backend.`,
    );
  }
  return factory(descriptor.options, ctx);
}

/** Records backend creation attempts on `globalThis.__zenfsBackendTrace` (diagnostics only). */
function traceCreateBackend(type: string, options?: Record<string, unknown>): void {
  const g = globalThis as any;
  try {
    if (!Array.isArray(g.__zenfsBackendTrace)) g.__zenfsBackendTrace = [];
    g.__zenfsBackendTrace.push({
      type,
      storeName: (options as any)?.storeName ?? null,
      registered: registry.has(type),
      at: Date.now(),
    });
  } catch {
    /* ignore */
  }
}

export function hasBackend(type: string): boolean {
  return registry.has(type);
}

export function listBackends(): string[] {
  return Array.from(registry.keys());
}

/** Get metadata for a specific backend type. Returns undefined if not registered or no metadata. */
export function getBackendMetadata(type: string): BackendMetadata | undefined {
  return metadataRegistry.get(type);
}

/** Whether a backend type can be used in the given data-flow mode. */
export function backendSupportsAccessMode(type: string, mode: 'rw' | 'ro'): boolean {
  if (mode === 'rw') return true;
  return metadataRegistry.get(type)?.accessModes?.includes('ro') ?? false;
}

/** List all backend types that have registered metadata. Used for dynamic form generation. */
export function listBackendMetadata(): BackendMetadata[] {
  return Array.from(metadataRegistry.values());
}

/**
 * Get the set of account field names for a backend type.
 * Falls back to an empty array if the backend has no accountFields metadata.
 */
export function getAccountFields(type: string): string[] {
  return metadataRegistry.get(type)?.accountFields ?? [];
}

/**
 * 该后端类型的**密钥**字段：会进 KeePass 库的那几个值。
 *
 * 默认推导 = `accountFields ∩ fields[type === 'password']`（例如 github 的 `token`、
 * webdav 的 `password`），这样不需要给既有后端逐个补声明；需要更精确时可给
 * `metadata.secretFields` 显式覆盖（也用于把某个 password 字段排除出去）。
 *
 * 注意：`owner / repo / href / baseUrl / username` 这类身份字段永远不算密钥 ——
 * 它们在 descriptor 里必须保持明文，否则连库都打不开。
 */
export function getSecretFields(type: string): string[] {
  const metadata = metadataRegistry.get(type);
  if (!metadata) return [];
  if (metadata.secretFields) return metadata.secretFields.slice();
  const passwordKeys = new Set(
    (metadata.fields ?? []).filter((f) => f.type === 'password').map((f) => f.key),
  );
  if (passwordKeys.size === 0) return [];
  return (metadata.accountFields ?? []).filter((key) => passwordKeys.has(key));
}

/**
 * Merge account fields from a source backend's options into a target options object.
 * Only fields listed in the backend type's `accountFields` metadata are copied.
 * If a field already exists in target options, it is NOT overwritten.
 */
export function mergeAccountFields(
  targetType: string,
  sourceOptions: Record<string, unknown>,
  targetOptions: Record<string, unknown>,
): Record<string, unknown> {
  const accountFields = getAccountFields(targetType);
  if (accountFields.length === 0) return targetOptions;
  const merged: Record<string, unknown> = { ...targetOptions };
  for (const field of accountFields) {
    if (sourceOptions[field] !== undefined && merged[field] === undefined) {
      merged[field] = sourceOptions[field];
    }
  }
  return merged;
}

/**
 * Drop every account field from an options object (returns the same object
 * when the backend type declares no account fields).
 *
 * Used by `credentialMode: 'config'` data backends: their descriptor must
 * never persist credentials — they only reference a config-sync backend.
 */
export function stripAccountFields(
  type: string,
  options: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const source = options ?? {};
  const accountFields = getAccountFields(type);
  if (accountFields.length === 0) return source;
  let stripped: Record<string, unknown> | null = null;
  for (const field of accountFields) {
    if (source[field] !== undefined) {
      stripped ??= { ...source };
      delete stripped[field];
    }
  }
  return stripped ?? source;
}

// ---------------------------------------------------------------------------
// Helper: wrap a ZenFS FileSystem into a BackendInstance
//
// Uses resolveMountConfig to create an ISOLATED fs — does NOT touch the
// global ZenFS VFS (configureSingle). This is critical because multiple
// backends must coexist without overwriting each other.
//
// Exported so that external backend packages can reuse this adapter
// instead of reimplementing the Node.js-style API bridge.
// ---------------------------------------------------------------------------

export async function wrapZenFSFileSystem(config: any, label?: string): Promise<BackendInstance> {
  const zenfs = await import('@zenfs/core');
  const isolatedFS = await zenfs.resolveMountConfig(config);

  // 后端标识，只用于 write-trace：优先显式 label，其次从 config 里最像「身份」的
  // 字段推断（Gitee 的 owner/repo、IndexedDB 的 storeName、InMemory 的 label）。
  // 有了它，一行日志就能区分「本地库」和「哪个远端仓库」。
  const backendLabel: string = (() => {
    if (label) return label;
    const c: any = config ?? {};
    const hints: unknown[] = [
      c.owner && c.repo ? `${c.owner}/${c.repo}` : null,
      c.storeName,
      c.label,
      c.name,
    ];
    for (const hint of hints) {
      if (typeof hint === 'string' && hint.trim()) return hint.trim();
    }
    return 'backend';
  })();

  // 后端是否自带「整块替换」的 writeFile。必须显式声明，不能靠方法名探测：
  // 有的后端 writeFile 同样是合并语义（@zenfs/dom 的 FileSystemAccess 用
  // `createWritable({ keepExistingData: true })`），探测会静默留尾。
  const writeFileReplaces: boolean = (config as any)?.writeFileReplaces === true;

  // --- onChange 推送：本地写入时通知 sync 引擎 ---
  let changeCallback: (() => void) | null = null;

  const notifyChange = (): void => {
    if (changeCallback) changeCallback();
  };

  // 同一路径的写入必须串行：@zenfs/core 的 StoreFS.write 会对已有 blob 的
  // ArrayBuffer 做 `transfer()`（transfer 会 detach 原 buffer）。两个同步对
  // 同时写同一个文件时，后一个会拿到已被前一个 detach 的 buffer，报
  // “Cannot perform Construct on a detached ArrayBuffer”。
  const writeQueues = new Map<string, Promise<void>>();
  const runExclusive = async (path: string, task: () => Promise<void>): Promise<void> => {
    const prev = writeQueues.get(path);
    const run = (prev ?? Promise.resolve()).catch(() => undefined).then(task);
    writeQueues.set(path, run);
    try {
      await run;
    } finally {
      if (writeQueues.get(path) === run) writeQueues.delete(path);
    }
  };

  const backend: BackendInstance = {
    async readFile(path: string, ...args: any[]): Promise<any> {
      // 契约 §3.3：同实例的读必须先等该路径的在途写结算。B 类写路径是
      // unlink → createFile → write，中间有一个 size = 0 的窗口；此时 stat 会
      // 报 0，read 拿到 0 字节，直接返回空串就把"正在写"误判成"已被清空"
      // （墓碑被读成空 body 的成因）。
      const pendingWrite = writeQueues.get(path);
      if (pendingWrite) await pendingWrite.catch(() => undefined);

      const st = await isolatedFS.stat(path);
      const size = st.size;
      const buf = new Uint8Array(size);
      const readResult = await isolatedFS.read(path, buf, 0, size);
      // 契约 §3.6：stat 说有内容、底层实际给出 0 字节 → EIO，不得返回空串。
      // 只有底层明确返回字节数时才判定（zenfs 的 StoreFS 不返回，靠它自己抛）。
      const bytesRead = typeof readResult === 'number' ? readResult : buf.byteLength;
      if (size > 0 && bytesRead === 0) {
        const err: any = new Error(`EIO: read returned 0 of ${size} bytes, '${path}'`);
        err.code = 'EIO';
        throw err;
      }
      // 兼容三种调用形态：'utf-8' / 'utf8' / { encoding }。只认 'utf-8' 会让
      // 传 'utf8' 的调用方拿到 Uint8Array（JSON.parse 直接抛错，且静默跳过），
      // onenav 文件浏览器就踩过这个坑。
      const enc =
        typeof args[0] === 'string'
          ? args[0]
          : args[0] && typeof args[0] === 'object'
            ? args[0].encoding
            : undefined;
      if (enc === 'utf-8' || enc === 'utf8' || enc === 'UTF-8') {
        return new TextDecoder().decode(buf);
      }
      return buf;
    },
    async writeFile(path: string, data: string | Uint8Array | ArrayBuffer, _options?: any): Promise<void> {
      // 永远拷贝一份再写：@zenfs/core 的 StoreFS.write 会直接持有传入的
      // Uint8Array，并在后续写入时对它的 ArrayBuffer 做 `transfer()`
      // （transfer 会 detach 原 buffer）。若调用方复用同一个 buffer 写多个
      // 文件/多个后端，后续读取就会撞上 “detached ArrayBuffer”。
      const source = data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : data instanceof Uint8Array
          ? data
          : new TextEncoder().encode(data);
      const bytes = new Uint8Array(source);
      traceWrite(backendLabel, 'writeFile', path, bytes, _options?.mtime);
      await runExclusive(path, async () => {
        // 契约 §3.2：后端声明了「writeFile = 整块替换」就透传，一次请求写完，
        // 不存在 unlink → createFile → write 之间的 0 字节窗口（§3.3 的成因）。
        const native = isolatedFS as any;
        if (writeFileReplaces && typeof native.writeFile === 'function') {
          // 契约 §3.4 把 mtime 的责任放在后端：声明了 writeFileReplaces 的后端
          // 必须自己处理 `{ mtime }`（Gitee 落到 `.mtime` sidecar）。
          await native.writeFile(path, bytes, _options);
          return;
        }
        // Ensure parent dir exists
        const parts = path.split('/').filter(Boolean);
        parts.pop();
        let dir = '';
        for (const p of parts) {
          dir += '/' + p;
          if (!(await isolatedFS.exists(dir))) {
            await isolatedFS.mkdir(dir, { uid: 0, gid: 0, mode: 0o755 });
          }
        }
        // zenfs' `write()` merges the new bytes into the existing blob and only
        // grows the inode (`size = max(old, end)`), so an overwrite can leave the
        // old tail behind — corrupt JSON for tombstones, stale bytes elsewhere —
        // and a concurrent reader can observe a mix of old and new content.
        // Recreate the inode for every write so each write is self-contained.
        if (await isolatedFS.exists(path)) {
          await isolatedFS.unlink(path);
        }
        await isolatedFS.createFile(path, { uid: 0, gid: 0, mode: 0o644 });
        await isolatedFS.write(path, bytes, 0);
        // touch updates local Inode metadata (size/mtime). Some backends (e.g.
        // RemoteStorage) don't support touch and throw — that's fine since their
        // metadata is server-managed, so we silently ignore the error.
        // If caller provided mtime (e.g. from sync), preserve it; otherwise use now.
        try {
          await isolatedFS.touch(path, { size: bytes.byteLength, mtimeMs: _options?.mtime ?? Date.now() });
        } catch { /* backend doesn't support touch — metadata is server-managed */ }
      });
      // 通知 sync 引擎：本地有变更
      notifyChange();
    },
    async readdir(path: string): Promise<string[]> {
      return isolatedFS.readdir(path);
    },
    async stat(path: string, ..._args: any[]): Promise<any> {
      const st = await isolatedFS.stat(path);
      return {
        mode: typeof st.mode === 'number' ? st.mode : undefined,
        size: st.size,
        mtimeMs: (st as any).mtimeMs ?? (st as any).mtime ?? 0,
      };
    },
    async exists(path: string): Promise<boolean> {
      return isolatedFS.exists(path);
    },
    async mkdir(path: string, options?: any): Promise<any> {
      return isolatedFS.mkdir(path, options ?? { uid: 0, gid: 0, mode: 0o755 });
    },
    async unlink(path: string): Promise<void> {
      await isolatedFS.unlink(path);
      // 通知 sync 引擎：本地有变更
      notifyChange();
    },
    async rmdir(path: string): Promise<void> {
      return isolatedFS.rmdir(path);
    },
    async rename(oldPath: string, newPath: string): Promise<void> {
      await isolatedFS.rename(oldPath, newPath);
      // 通知 sync 引擎：本地有变更
      notifyChange();
    },
  };

  // 挂载 onChange 方法，供 sync 引擎注册回调
  (backend as any).onChange = (callback: () => void): void => {
    changeCallback = callback;
  };

  // 透传 createSnapshot（如底层 ZenFS FS 实现了此方法）
  if (typeof (isolatedFS as any).createSnapshot === 'function') {
    (backend as any).createSnapshot = (root: string, filter?: any) =>
      (isolatedFS as any).createSnapshot(root, filter);
  }

  // 透传 writeFileWithMtime（如底层 ZenFS FS 实现了此方法）
  if (typeof (isolatedFS as any).writeFileWithMtime === 'function') {
    (backend as any).writeFileWithMtime = (path: string, data: string | Uint8Array, mtimeMs: number) => {
      // 这条路径绕过了上面的 writeFile（直接落到后端原生实现），所以单独打点，
      // 否则「保留 mtime 的远端写入」在 write-trace 里会整段消失。
      traceWrite(backendLabel, 'writeFileWithMtime', path, data, mtimeMs);
      return (isolatedFS as any).writeFileWithMtime(path, data, mtimeMs);
    };
  }

  // 透传 shouldSync（如底层 ZenFS FS 实现了此方法）。
  // 远程后端（GiteeFS / RemoteStorageFileSystem 等）自带 shouldSync 用于检测
  // 远端外部变更；此前该能力在此处被丢弃，导致 zen-fs-sync 的远端轮询通道
  // 对这些后端失效（仅 GitHub 因注册工厂手工回挂而幸免）。详见契约测试。
  if (typeof (isolatedFS as any).shouldSync === 'function') {
    (backend as any).shouldSync = (...args: any[]) =>
      (isolatedFS as any).shouldSync(...args);
  }

  return backend;
}

// ---------------------------------------------------------------------------
// Built-in: InMemory
//
// No extra dependencies beyond @zenfs/core (which is a peer dep anyway).
// ---------------------------------------------------------------------------

let inMemoryCounter = 0;

registerBackend('InMemory', async (options) => {
  const { InMemory } = await import('@zenfs/core');

  const maxSize = (options.maxSize as number) ?? 100 * 1024 * 1024;
  const label = (options.label as string) ?? `zen-fs-config-${++inMemoryCounter}`;

  return wrapZenFSFileSystem({ backend: InMemory, maxSize, label });
}, {
  type: 'InMemory',
  label: 'InMemory',
  icon: '\u{1F9E0}',
  fields: [
    { key: 'maxSize', label: 'Max Size (bytes)', type: 'text', placeholder: '104857600' },
    { key: 'label', label: 'Label', type: 'text', placeholder: 'zen-fs-config-1' },
  ],
  defaultOptions: { maxSize: '', label: '' },
  // identity = store label (maxSize is just client-side capacity tuning)
  identityFields: ['label'],
});

// ---------------------------------------------------------------------------
// Built-in: IndexedDB (browser)
//
// Used as the default local primary backend for offline-first operation.
// Requires @zenfs/dom (optional peer dependency). In Node.js environments
// where @zenfs/dom is not available, this backend will fail at creation
// time with a clear error message.
// ---------------------------------------------------------------------------

registerBackend('IndexedDB', async (options) => {
  const storeName = (options.storeName as string) ?? 'zen-fs-config';
  const label = (options.label as string) ?? storeName;

  const { IndexedDB } = await import('@zenfs/dom');

  // 见 idb-alloc.ts：withAllocId 会在 create 里先修复解不开的目录槽（原逻辑），
  // 再给 store 挂上官方 `allocId` 钩子，发号不再依赖内存索引 —— 从根上消除
  // inode 撞号把目录表写成文件的问题。
  return wrapZenFSFileSystem({ backend: withAllocId(IndexedDB), storeName, label });
}, {
  type: 'IndexedDB',
  label: 'IndexedDB',
  icon: '\u{1F4BE}',
  fields: [
    { key: 'storeName', label: 'Store Name', type: 'text', placeholder: 'zen-fs-config' },
  ],
  defaultOptions: { storeName: '' },
  // identity = IndexedDB store name
  identityFields: ['storeName'],
});

// ---------------------------------------------------------------------------
// Built-in: IndexedDBPath (path-keyed browser store)
//
// 见 IDB-PATH-FS.zh-CN.md：路径即 key，没有 inode 表，因此不存在幽灵条目、
// 撞号覆盖、目录表被内容顶掉这三类故障。默认不启用，由数据组描述符显式选择。
// ---------------------------------------------------------------------------

registerBackend('IndexedDBPath', async (options) => {
  const { IdbPathFS } = await import('./idb-path-fs');

  const storeName = (options.storeName as string) || 'zen-fs-path';
  return new IdbPathFS(storeName);
}, {
  type: 'IndexedDBPath',
  label: 'IndexedDB (path-keyed)',
  icon: '\u{1F5C2}\u{FE0F}',
  fields: [
    { key: 'storeName', label: 'Store Name', type: 'text', placeholder: 'zen-fs-path' },
  ],
  defaultOptions: { storeName: '' },
  // identity = database name
  identityFields: ['storeName'],
});

// ---------------------------------------------------------------------------
// Cloud backends (optional peer packages) — registered by default.
//
// These backends live in separate packages so the core stays lean. They are
// registered here so applications get them "out of the box" — just install the
// optional package and the type becomes available. If the package is missing,
// createBackend() throws a clear install hint instead of a cryptic error.
//
//   npm install zen-fs-github          (GitHub)
//   npm install zen-fs-gitee           (Gitee)
//   npm install zen-fs-remotestoragejs (RemoteStorage)
// ---------------------------------------------------------------------------

/** In-memory fallback used when localStorage is unavailable (e.g. Node.js). */
const _memCache = new Map<string, string>();
function _cacheGet(key: string): string | null {
  const ls = (globalThis as any).localStorage;
  try {
    if (ls) return ls.getItem(key);
  } catch { /* ignore */ }
  return _memCache.get(key) ?? null;
}
function _cacheSet(key: string, value: string): void {
  const ls = (globalThis as any).localStorage;
  try {
    if (ls) { ls.setItem(key, value); return; }
  } catch { /* ignore */ }
  _memCache.set(key, value);
}

/**
 * Map optional peer package name -> candidate global variable names exposed by
 * a UMD bundle (used in the no-build <script> environment). First match wins.
 */
const OPTIONAL_BACKEND_GLOBALS: Record<string, string[]> = {
  'zen-fs-github': ['ZenFSGitHub', 'Github'],
  // Only 'ZenFSGitee' — the UMD global name emitted by zen-fs-gitee's IIFE
  // build. Do NOT add 'Gitee' here: a coincidental window.Gitee (e.g. some
  // third-party Gitee widget) would shadow the real backend and break mounting
  // with "Invalid mount configuration".
  'zen-fs-gitee': ['ZenFSGitee'],
  'zen-fs-remotestoragejs': ['ZenFSRemoteStorage', 'RemoteStorageFileSystem'],
  'zen-fs-webdav': ['ZenFSWebDAV'],
};

/**
 * Map optional peer package name -> the subpath entry that statically imports it.
 * These entries live in `src/backends/*`: importing one is what makes a bundler
 * (Vite/Rollup/webpack) statically resolve a package the core can only reach
 * through a runtime-computed `import(pkg)`.
 */
const OPTIONAL_BACKEND_SUBPATHS: Record<string, string> = {
  'zen-fs-github': 'zen-fs-config/backends/github',
  'zen-fs-gitee': 'zen-fs-config/backends/gitee',
  'zen-fs-remotestoragejs': 'zen-fs-config/backends/remotestorage',
  'zen-fs-webdav': 'zen-fs-config/backends/webdav',
};

/**
 * Lazily import an optional backend package, script-mode friendly.
 *
 * Resolution order:
 *   1. A UMD bundle loaded via <script> may have exposed the module namespace
 *      on `globalThis` (e.g. `window.ZenFSGitee`). This is what makes the
 *      no-build <script> workflow work without a bundler.
 *   2. Otherwise fall back to a dynamic `import()` — which works in a bundler
 *      environment, or in any environment that provides an import map mapping
 *      the bare specifier to a URL (e.g. <script type="importmap">).
 *
 * Throws a clear, actionable error only if neither path resolves the package.
 */
async function importOptionalBackend(pkg: string): Promise<any> {
  const candidates = OPTIONAL_BACKEND_GLOBALS[pkg];
  const fromGlobal = (): any => {
    if (!candidates) return undefined;
    for (const name of candidates) {
      const g = (globalThis as any)[name];
      if (g) return g;
    }
    return undefined;
  };
  try {
    // Prefer a real ESM/CJS module import. In a bundler (Vite/webpack) or
    // import-map environment this is the only correct path and yields the
    // named exports (e.g. `Gitee`). Falling back to a global first would let a
    // coincidental `window.Gitee` (some third-party Gitee widget) shadow the
    // real backend and break mounting with "Invalid mount configuration".
    const mod = await import(pkg);
    // Some packages ship a UMD/IIFE build (e.g. an import map pointing at
    // "*.global.js") that has no ESM exports. Importing it runs the IIFE, which
    // only sets a global — so if the ESM namespace is empty, prefer that global
    // instead of returning an unusable `{}`.
    if (mod && Object.keys(mod).length === 0) {
      const g = fromGlobal();
      if (g) return g;
    }
    return mod;
  } catch (err) {
    // Fall back to a UMD global only when a module import is impossible
    // (no-build <script> environments that loaded the UMD bundle). A bundler
    // reached this branch for a *different* reason: it saw a runtime-computed
    // `import(pkg)` it could not statically resolve, so the browser rejects the
    // bare specifier at runtime. Keep the original error so the two cases stay
    // distinguishable instead of being flattened into "package not installed".
    const g = fromGlobal();
    if (g) return g;
    throw backendUnavailableError(pkg, err);
  }
}

/**
 * Build the single "package could not be loaded" error. Both the built-in lazy
 * loader and host-injected loaders funnel through this, so a bundler host always
 * gets the same actionable hint instead of a bare `Failed to resolve module
 * specifier`.
 */
function backendUnavailableError(pkg: string, err: unknown): Error {
  // Already wrapped (the built-in loader throws this very error).
  if (err instanceof Error && err.message.startsWith(`Backend package "${pkg}" is not available`)) {
    return err;
  }
  const globalName = OPTIONAL_BACKEND_GLOBALS[pkg]?.[0];
  const entry = OPTIONAL_BACKEND_SUBPATHS[pkg];
  const hints = [
    entry
      ? `bundler/import-map host: import "${entry}" once before the first createBackend() so the package is statically resolvable, ` +
        `or load its UMD bundle (global "${globalName}")`
      : `bundler/import-map host: register this backend yourself, or load its UMD bundle`,
    `package genuinely missing: npm install ${pkg}`,
  ];
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(
    `Backend package "${pkg}" is not available. ` +
    `Hints — ${hints.join('; ')}. ` +
    `Underlying error: ${detail}`,
    { cause: err },
  );
}

/**
 * Run a backend loader (built-in or host-injected) and normalise failures.
 * Only the *load* step is wrapped: once the module is in hand, errors raised by
 * the backend itself (401, bad URL, ...) must surface untouched.
 */
async function loadOptionalModule(pkg: string, getModule: BackendModuleLoader): Promise<any> {
  try {
    return await getModule();
  } catch (err) {
    throw backendUnavailableError(pkg, err);
  }
}

/** Loader that resolves to an optional backend package's module namespace. */
export type BackendModuleLoader = () => Promise<any>;

export const GITHUB_BACKEND_METADATA: BackendMetadata = {
  type: 'GitHub',
  label: 'GitHub',
  icon: '🐙',
  fields: [
    { key: 'owner', label: 'Owner', type: 'text', placeholder: 'weijia', required: true },
    { key: 'repo', label: 'Repo', type: 'text', placeholder: 'my-configs', required: true },
    { key: 'branch', label: 'Branch', type: 'text', placeholder: 'main' },
    { key: 'token', label: 'Token', type: 'password', placeholder: 'ghp_xxxx' },
    { key: 'baseUrl', label: 'API URL', type: 'text', placeholder: 'https://api.github.com' },
  ],
  defaultOptions: { owner: '', repo: '', branch: 'main', token: '', baseUrl: '' },
  accountFields: ['token', 'owner', 'baseUrl'],
  // identity = the Git repo location (token is auth, but included so that
  // same-repo different-credential backends are still treated as distinct)
  identityFields: ['owner', 'repo', 'branch', 'baseUrl'],
};

/**
 * Register the GitHub backend.
 *
 * `getModule` decides HOW the package is reached:
 *  - default: `importOptionalBackend` (UMD global → runtime `import(pkg)`), correct
 *    for no-build <script> hosts;
 *  - bundler hosts must pass a STATIC loader (`() => import('zen-fs-github')`), or
 *    simply `import 'zen-fs-config/backends/github'`, which does exactly that.
 *
 * Metadata always comes from this module, so a subpath entry never carries a
 * second copy of the field/identity definitions.
 */
export function registerGithubBackend(
  getModule: BackendModuleLoader = () => importOptionalBackend('zen-fs-github'),
): void {
  registerBackend('GitHub', async (options, ctx) => {
    const _gh = await loadOptionalModule('zen-fs-github', getModule);
    const Github = _gh?.Github ?? _gh?.default;
    if (typeof Github !== 'function') {
      throw new Error(
        `Backend package "zen-fs-github" loaded, but its Github export is not a constructor ` +
        `(typeof=${typeof Github}). Load its UMD bundle so it exposes the global "ZenFSGitHub".`,
      );
    }
    const backend = await wrapZenFSFileSystem({
      backend: Github,
      token: options.token,
      owner: options.owner,
      repo: options.repo,
      branch: options.branch,
      baseUrl: options.baseUrl || undefined,
      // 建实例期间上报进展（可选；后端不认识就忽略），无进展看门狗据此判活。
      onProgress: ctx?.onProgress,
      signal: ctx?.signal,
    });

    // shouldSync: detect remote changes via Git tree SHA (cross-session cached)
    const { owner, repo, branch = 'main', token, baseUrl = 'https://api.github.com' } = options as Record<string, string>;
    const cacheKey = `zen-fs-github-sync:${owner}/${repo}/${branch}`;
    (backend as any).shouldSync = async (): Promise<boolean> => {
      try {
        const headers: Record<string, string> = { Accept: 'application/vnd.github.v3+json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;
        const base = String(baseUrl).replace(/\/$/, '');
        const branchRes = await (globalThis as any).fetch(`${base}/repos/${owner}/${repo}/branches/${branch}`, { headers });
        if (!branchRes.ok) return true;
        const commitSha = (await branchRes.json())?.commit?.sha;
        if (!commitSha) return true;
        const commitRes = await (globalThis as any).fetch(`${base}/repos/${owner}/${repo}/git/commits/${commitSha}`, { headers });
        if (!commitRes.ok) return true;
        const treeSha = (await commitRes.json())?.tree?.sha;
        if (!treeSha) return true;
        const cached = _cacheGet(cacheKey);
        if (cached === treeSha) return false;
        _cacheSet(cacheKey, treeSha);
        return true;
      } catch { return true; }
    };

    return backend;
  }, GITHUB_BACKEND_METADATA);
}

registerGithubBackend();

export const GITEE_BACKEND_METADATA: BackendMetadata = {
  type: 'Gitee',
  label: 'Gitee',
  icon: '🦊',
  fields: [
    { key: 'owner', label: 'Owner', type: 'text', placeholder: 'weijia', required: true },
    { key: 'repo', label: 'Repo', type: 'text', placeholder: 'my-configs', required: true },
    { key: 'branch', label: 'Branch', type: 'text', placeholder: 'master' },
    { key: 'token', label: 'Token', type: 'password', placeholder: 'gitee token' },
    { key: 'baseUrl', label: 'API URL', type: 'text', placeholder: 'https://gitee.com/api/v5' },
  ],
  defaultOptions: { owner: '', repo: '', branch: 'master', token: '', baseUrl: '' },
  accountFields: ['token', 'owner', 'baseUrl'],
  // identity = the Git repo location
  identityFields: ['owner', 'repo', 'branch', 'baseUrl'],
};

/**
 * Register the Gitee backend. See `registerGithubBackend` for the `getModule`
 * contract; bundler hosts should `import 'zen-fs-config/backends/gitee'`.
 */
export function registerGiteeBackend(
  getModule: BackendModuleLoader = () => importOptionalBackend('zen-fs-gitee'),
): void {
  registerBackend('Gitee', async (options, ctx) => {
    const _gt = await loadOptionalModule('zen-fs-gitee', getModule);
    const Gitee = _gt?.Gitee ?? _gt?.default;
    // zen-fs-gitee 的 Gitee 导出是「后端描述符对象」(含 name/options/isAvailable/create)，
    // 不是类构造器；@zenfs/core 的 resolveMountConfig 直接接受描述符，故 backend 传描述符本身。
    // 兼容两种形态：描述符(object 且含 .create) 或 旧式构造器(function)。
    if (!Gitee || (typeof Gitee !== 'function' && typeof Gitee.create !== 'function')) {
      throw new Error(
        `Backend package "zen-fs-gitee" loaded, but its Gitee export is not a usable backend ` +
        `(typeof=${typeof Gitee}). Load its UMD bundle so it exposes the global "ZenFSGitee".`,
      );
    }
    // GiteeFS has built-in shouldSync() + getRevision() that wrapZenFSFileSystem
    // auto-passthrough; its caches are persisted to IndexedDB internally.
    return wrapZenFSFileSystem({
      backend: Gitee,
      token: options.token,
      owner: options.owner,
      repo: options.repo,
      branch: options.branch,
      baseUrl: options.baseUrl || undefined,
      // zen-fs-gitee ≥1.3.3：writeFile 一次 updateFile/createFile 写全量（契约 §3.1），
      // 因此可以透传，不必让适配器用 unlink+createFile+write 合成。
      writeFileReplaces: true,
      // 建实例期间上报进展（init / preloadContents 逐文件），无进展看门狗据此判活：
      // 慢但一直在下载的仓库不会再被定长超时判死。
      onProgress: ctx?.onProgress,
      signal: ctx?.signal,
    });
  }, GITEE_BACKEND_METADATA);
}

registerGiteeBackend();

/**
 * RemoteStorage 的 href 既可能是完整存储 URL（https://storage.5apps.com/user），
 * 也可能是 user@domain 形式的用户地址。后者必须先走 WebFinger 发现真实端点，
 * 否则会被当作相对路径拼到页面源（例如 http://localhost:8000/weijia@5apps.com/...）。
 */
async function resolveRemoteStorageHref(href: unknown): Promise<string> {
  const raw = String(href ?? '').trim();
  if (!raw) throw new Error('RemoteStorage href is required.');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return raw.replace(/\/+$/, '');
  const match = raw.match(/^(?:acct:)?([^@/]+)@([^@/]+)$/);
  if (!match) {
    throw new Error(
      `RemoteStorage href "${raw}" is neither an absolute URL nor a user address (user@domain).`,
    );
  }
  const user = match[1];
  const domain = match[2];
  const webfingerUrl = `https://${domain}/.well-known/webfinger?resource=acct:${encodeURIComponent(user)}@${encodeURIComponent(domain)}`;
  let response: any;
  try {
    response = await (globalThis as any).fetch(webfingerUrl, {
      headers: { Accept: 'application/jrd+json, application/json' },
    });
  } catch (err) {
    throw new Error(
      `RemoteStorage WebFinger request failed (${webfingerUrl}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!response.ok) {
    throw new Error(`RemoteStorage WebFinger lookup failed (HTTP ${response.status}): ${webfingerUrl}`);
  }
  const jrd: any = await response.json();
  const link = (jrd?.links ?? []).find(
    (item: any) =>
      item && item.rel === 'http://tools.ietf.org/id/draft-dejong-remotestorage' && item.href,
  );
  if (!link) throw new Error(`WebFinger response has no RemoteStorage link: ${webfingerUrl}`);
  return String(link.href).replace(/\/+$/, '');
}

export const REMOTESTORAGE_BACKEND_METADATA: BackendMetadata = {
  type: 'RemoteStorage',
  label: 'RemoteStorage',
  icon: '📡',
  fields: [
    { key: 'href', label: 'User Address / Storage URL (href)', type: 'text', placeholder: 'user@5apps.com 或 https://storage.5apps.com/user', required: true },
    { key: 'token', label: 'Bearer Token', type: 'password', placeholder: 'rs-xxxxxxxx', required: true },
    { key: 'basePath', label: 'Base Path', type: 'text', placeholder: '/zen-fs-config/' },
  ],
  defaultOptions: { href: '', token: '', basePath: '/' },
  accountFields: ['href', 'token'],
  // identity = the RemoteStorage account + subtree. Client tuning (persistCache,
  // cacheFile, preciseMtime, headers, timeout) is intentionally excluded so two
  // connections to the same endpoint with different tuning are deduplicated.
  identityFields: ['href', 'token', 'basePath'],
  // RemoteStorage scope tokens can be `r` (e.g. `/app_data/:r`), which makes
  // pull-only mirroring safe: the token physically cannot write.
  accessModes: ['rw', 'ro'],
};

/**
 * Register the RemoteStorage backend. See `registerGithubBackend` for the
 * `getModule` contract; bundler hosts should
 * `import 'zen-fs-config/backends/remotestorage'`.
 */
export function registerRemoteStorageBackend(
  getModule: BackendModuleLoader = () => importOptionalBackend('zen-fs-remotestoragejs'),
): void {
  // RemoteStorage 建实例只有一次 WebFinger/握手，没有可上报的细粒度进展，
  // 因此忽略 ctx（看门狗对它就退化成「一个请求的响应时间」）。
  registerBackend('RemoteStorage', async (options, _ctx) => {
    const _rs = await loadOptionalModule('zen-fs-remotestoragejs', getModule);
    const RemoteStorageFileSystem =
      _rs?.RemoteStorageFileSystem ??
      _rs?.default ??
      (typeof _rs === 'function' ? _rs : undefined);
    if (typeof RemoteStorageFileSystem !== 'function') {
      throw new Error(
        `Backend package "zen-fs-remotestoragejs" loaded, but its RemoteStorageFileSystem ` +
        `export is not a constructor (typeof=${typeof RemoteStorageFileSystem}). ` +
        `Load its UMD bundle via <script src=".../zen-fs-remotestoragejs.global.js"> ` +
        `so it exposes the global "ZenFSRemoteStorage".`,
      );
    }
    // RemoteStorageFileSystem already implements the BackendInstance interface
    // (getRevision via ETag, shouldSync via persisted ETag snapshot).
    return new RemoteStorageFileSystem({
      href: await resolveRemoteStorageHref(options.href),
      token: options.token,
      basePath: options.basePath || undefined,
      preciseMtime: true,
      persistCache: true,
    });
  }, REMOTESTORAGE_BACKEND_METADATA);
}

registerRemoteStorageBackend();

export const WEBDAV_BACKEND_METADATA: BackendMetadata = {
  type: 'WebDAV',
  label: 'WebDAV',
  icon: '☁️',
  fields: [
    { key: 'baseUrl', label: 'Base URL', type: 'text', placeholder: 'https://dav.example.com/remote.php/dav/files/user/', required: true },
    { key: 'username', label: 'Username', type: 'text', placeholder: 'admin' },
    { key: 'password', label: 'Password', type: 'password' },
    { key: 'token', label: 'Token', type: 'password', placeholder: 'Bearer token (optional)' },
    { key: 'basePath', label: 'Base Path', type: 'text', placeholder: '/zen-fs-config/' },
    { key: 'purgeLegacyMtime', label: 'Purge legacy .mtime sidecars', type: 'select', options: [
      { value: 'false', label: 'no (default)' },
      { value: 'true', label: 'yes (one-time migration)' },
    ]},
  ],
  defaultOptions: { baseUrl: '', username: '', password: '', token: '', basePath: '/', purgeLegacyMtime: 'false' },
  // accountFields: credentials live on the endpoint, so a data-sync group can
  // reuse them from an already-connected config-sync WebDAV backend.
  accountFields: ['username', 'password', 'token'],
  // identity = the WebDAV endpoint. Credentials are auth, not location, so two
  // connections to the same URL are deduplicated as one replica.
  identityFields: ['baseUrl'],
};

/**
 * Register the WebDAV backend. See `registerGithubBackend` for the `getModule`
 * contract; bundler hosts should `import 'zen-fs-config/backends/webdav'`.
 */
export function registerWebdavBackend(
  getModule: BackendModuleLoader = () => importOptionalBackend('zen-fs-webdav'),
): void {
  registerBackend('WebDAV', async (options) => {
    const _dav = await loadOptionalModule('zen-fs-webdav', getModule);
    const SyncableWebDAVFS =
      _dav?.SyncableWebDAVFS ??
      _dav?.default?.SyncableWebDAVFS ??
      (globalThis as any).ZenFSWebDAV?.SyncableWebDAVFS;
    if (typeof SyncableWebDAVFS !== 'function') {
      throw new Error(
        `Backend package "zen-fs-webdav" loaded, but its SyncableWebDAVFS export is not a ` +
        `constructor (typeof=${typeof SyncableWebDAVFS}). ` +
        `Run: npm install zen-fs-webdav, or load its UMD bundle via ` +
        `<script src=".../zen-fs-webdav.global.js"> so it exposes the global "ZenFSWebDAV".`,
      );
    }
    // SyncableWebDAVFS implements SyncableFS, which is a superset of what
    // BackendInstance needs.
    const instance = new SyncableWebDAVFS({
      baseUrl: options.baseUrl,
      username: options.username,
      password: options.password,
      token: options.token,
      headers: options.headers,
      timeout: options.timeout,
      preciseMtime: true,
    });
    // 旧「每文件 .mtime sidecar」的清理是 **opt-in**：它会递归扫描整棵树，
    // 默认在每次连接时跑太贵。只有显式传 `purgeLegacyMtime: true` 才执行
    // （其值会被迁移进新的每目录清单，不丢失已有的精确 mtime）。
    if (options.purgeLegacyMtime === true) {
      try {
        await (instance as any).purgeLegacyMtimeSidecars({ root: options.basePath ?? '/' });
      } catch { /* best effort — never block connecting */ }
    }
    return instance as unknown as BackendInstance;
  }, WEBDAV_BACKEND_METADATA);
}

registerWebdavBackend();
