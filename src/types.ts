/**
 * zen-fs-config — Core Type Definitions
 *
 * All public types for the configuration management library.
 */

import type { SyncResult, SyncPairStatus, ConflictStrategy, SyncProgress } from 'zen-fs-sync';
import type { MtimePurgeResult } from './mtime-cleanup';
import type { KeepPurgeResult } from './keep-cleanup';
import type { VersionMigrationCursor, VersionMigrationMarker } from './version-migration';
import type {
  SecretFallbackReason,
  SecretFallbackState,
  SecretRef,
  SecretStore,
  SecretResolution,
} from './secret-store';
import type { BackendProgress } from './progress-watchdog';

// ---------------------------------------------------------------------------
// Backend Topology
// ---------------------------------------------------------------------------

/** A single backend in the topology. */
export interface BackendDescriptor {
  /** Unique identifier within this config repo (e.g., "local-idb"). */
  id: string;
  /** Backend type name, resolved via the backend registry. */
  type: string;
  /** Options passed to the backend constructor. */
  options: Record<string, unknown>;
  /** Human-readable description. */
  description?: string;
  /**
   * 秘密字段的 KDBX 引用（阶段 1：双写，明文仍保留）。
   *
   * 只有目标组开了 `features.secretStore` 且注入了 provider 时才会写入；
   * 未启用组里读到它会被忽略（`unexpected-ref`），不会把整组拖入依赖。
   * 见 `secret-store.ts` 与 agent-todo task-013。
   */
  secretRef?: SecretRef;
  /**
   * 本机暂停标记（运行时视图，不落进描述符文件）。
   * 见 `SyncGroupHandle.setBackendPaused`。
   */
  paused?: boolean;
}

/** Content of `.meta/backends.json`. */
export interface BackendsMeta {
  version: 1;
  backends: BackendDescriptor[];
}

// ---------------------------------------------------------------------------
// Version Files (Sidecar)
// ---------------------------------------------------------------------------

/** Content of a sidecar `.version` file. */
export interface VersionMeta {
	/** Version number; increases only when the config content hash changes. */
	version: number;
	/** SHA-256 hash of the corresponding config file content. */
	hash: string;
  /** Author identifier (e.g., "app-a/server-1"). */
  author: string;
  /** Timestamp when the version was created. */
  timestamp: number;
}

// ---------------------------------------------------------------------------
// Tombstones (Deletion Tracking)
// ---------------------------------------------------------------------------

/**
 * 墓碑目标类型。
 * - `file`（缺省，兼容旧数据）：只删除该路径这一个文件。
 * - `directory`：删除整个目录树。目录墓碑只需一条记录，不必为树里每个文件
 *   各写一条；应用时按树清理（含 `.keep` / `.keep.mtime` 占位）。
 */
export type TombstoneType = 'file' | 'directory';

/** Content of a tombstone file in `.meta/tombstones/`. */
export interface TombstoneMeta {
  /** 被删除的路径（目录墓碑为目录本身，不带结尾 `/`）。 */
  path: string;
  /** Timestamp of deletion. */
  deletedAt: number;
  /** Backend ID that initiated the deletion. */
  deletedBy: string;
  /** Backend IDs that have confirmed the deletion (synced). */
  confirmedBy: string[];
  /** 目标类型；缺省视为 `file`（旧版本墓碑没有该字段）。 */
  type?: TombstoneType;
  /**
   * 人工作废标记：**只能由用户手改墓碑文件**置为 `true`。
   *
   * 为 `true` 时整条墓碑被忽略 —— 不删目标路径、不参与 GC、不进入同步排除表，
   * 也不会被任何自动写入路径改写（`readTombstonesFromFs` 直接把它过滤掉，所有
   * 依赖墓碑列表的逻辑都看不到它）。改回 `false` / 删掉该键即恢复。
   *
   * 只对目录墓碑（`type: "directory"`）生效；文件墓碑上的该字段被忽略。
   */
  obsolete?: boolean;
  /**
   * 解析时**未能识别**的原始键，原样保存，写回时按字典序追加在末尾。
   *
   * 目的是让「读 → 改 confirmedBy → 整条写回」不会静默丢掉别的版本新增的字段。
   * 业务代码不应依赖这里的内容；它只服务于无损往返。
   */
  extra?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Conflict Archives
// ---------------------------------------------------------------------------

/** Content of a conflict archive file in `.meta/.conflicts/`. */
export interface ConflictArchive {
  /** The config file path that conflicted. */
  conflictPath: string;
  /** Timestamp of the conflict. */
  timestamp: number;
  /** Author of the source side. */
  sourceAuthor: string;
  /** Author of the target side. */
  targetAuthor: string;
  /** Source side version. */
  sourceVersion: number;
  /** Target side version. */
  targetVersion: number;
  /** Strategy that was used to auto-resolve (if any). */
  resolvedStrategy?: ConflictStrategy;

  // --- Backup file paths (relative to CONFLICTS_DIR) ---
  /** Path to the source-side backup file. */
  sourceBackupPath: string;
  /** Path to the target-side backup file. */
  targetBackupPath: string;
  /** Path to the resolved file (present after resolution). */
  resolvedBackupPath?: string;
}

/** Information passed to conflict event handlers. */
export interface ConflictInfo {
  /** Unique conflict ID (derived from archive filename). */
  conflictId: string;
  /** The config file path that conflicted. */
  path: string;
  /** Source side author. */
  sourceAuthor: string;
  /** Target side author. */
  targetAuthor: string;
  /** Source content. */
  sourceContent: unknown;
  /** Target content. */
  targetContent: unknown;
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

/** Pluggable serializer for config files. */
export interface ConfigSerializer {
  /** Serialize a value to bytes. */
  serialize(data: unknown): Uint8Array;
  /** Deserialize bytes to a value. */
  deserialize(raw: Uint8Array, path: string): unknown;
  /** Check if this serializer can handle the given file path. */
  canHandle(path: string): boolean;
}

// ---------------------------------------------------------------------------
// ConfigRepo Options
// ---------------------------------------------------------------------------

/** Cache configuration. */
export interface CacheOptions {
  /**
   * Type of cache store for replica backends.
   * Default: `'IdbCacheStore'` — persists across page reloads so cached
   * content + revision tokens survive. Use `'MemoryCacheStore'` for
   * session-only caching (lost on reload).
   */
  storeType?: 'MemoryCacheStore' | 'IdbCacheStore';
  /** Cache store prefix (for IdbCacheStore). Default: `'zen-fs-config:'`. */
  storePrefix?: string;
  /**
   * TTL in milliseconds for cache hits without revalidation.
   * Default: 0 (always revalidate via `getRevision` — exact, no stale data).
   * Ignored when the backend implements `getRevision`.
   */
  ttlMs?: number;
}

/** Options for creating a ConfigRepo. */
export interface ConfigRepoOptions {
  /**
   * ID for a user-provided replica backend.
   * If `backendInfo` is provided, this ID identifies the replica in `.meta/backends/`.
   * If omitted, a default ID based on the backend type is generated.
   * The local IndexedDB primary always uses the fixed ID `local-idb`.
   */
  primaryBackendId?: string;

  /**
   * Connection info for a user-provided replica backend.
   * When provided, this backend is added as a replica and auto-synced with
   * the local IndexedDB primary. When omitted, only the local IndexedDB
   * primary is used (offline-first mode).
   */
  backendInfo?: {
    type: string;
    options: Record<string, unknown>;
  };

  /**
   * 连接前已探测到的远端描述符（内部优化）：同一个 type+options 的副本在
   * `setupSync()` 里直接复用，省掉一次重复的 `group.json` 远端读。
   * `descriptor: null` 表示已确认远端没有描述符（空库 / 老仓库）。
   */
  prefetchedRemote?: {
    type: string;
    options?: Record<string, unknown>;
    descriptor: GroupDescriptor | null;
  };

  /**
   * 把副本建对推迟到后台（默认 true）。`createConfigRepo` 先用本地缓存可用，
   * 副本校验与建对由 `whenReplicasReady()` 通知；校验完成前不会建任何 pair，
   * 也不会启动首同步。传 `false` 恢复旧行为（逐个校验远端后再返回，任一后端
   * 不响应会一直等下去）。
   */
  deferReplicaSetup?: boolean;

  /** IndexedDB store name for the local primary backend. Default: `zen-fs-config-{appId}` */
  idbStoreName?: string;

  /**
   * 浏览器里本地主存储的布局（配置组）。
   *
   * - `'storefs'`（默认）：老的 StoreFS 布局，库名 `<storeName>`，每节点一个
   *   4096 字节 inode + 一个数据槽。
   * - `'path'`：path-keyed 布局，库名 `<storeName>__path`，路径直接当 key，
   *   没有 inode 表。老库不动、也不再被打开 —— 等价于「这台设备从没缓存过」，
   *   第一次打开新库为空，需要从远端全量拉一次（配置仓自己的接入凭据是例外，
   *   它只存在本地，必须手工重配一次）。
   *
   * 只在浏览器生效。逃生开关：`globalThis.ZENFS_LOCAL_LAYOUT = 'storefs'`
   * 可以在不改代码/不降版本的情况下强制回到老布局。
   */
  localLayout?: 'path' | 'storefs';

  /**
   * 浏览器里**数据组**本地主存储的布局。缺省 `'auto'`。
   *
   * - `'auto'`：组里有远端后端（数据是副本）就换 path-keyed 新库
   *   `<storeName>__path`；**一个远端后端都没有**的组仍用老布局 —— 这种组的
   *   本地库是唯一一份，换库等于让它凭空变空。
   * - `'path'` / `'storefs'`：强制该布局，不看后端数量。
   *
   * 换布局不迁移、不读老库：新库第一次为空，由同步引擎从远端全量拉一次。
   * 老库原地保留，需要时手工取回。
   */
  dataLocalLayout?: 'path' | 'storefs' | 'auto';

  /**
   * 启动时是否巡检本地主库里的历史泄漏（`.keep` 占位 / `.mtime` sidecar）。
   *
   * 缺省（不传）按本地主存储的实际类型判断：path-keyed 副本库
   * （`IndexedDBPath`）两者都不写，跳过；老布局（`IndexedDB` / `Folder`）
   * 照扫一遍兜底。传 `true` 强制扫（含 path 库），传 `false` 一律不扫。
   *
   * 这两类文件是后端内部元数据（Gitee / RemoteStorage 自己的空目录占位与
   * mtime sidecar），同步引擎两侧都跳过，所以一旦漏进本地库只能本地清；
   * 但 path-keyed 库 3,000 个 key 实测命中 0 条，巡检成本远大于收益。
   * 需要时仍可手工调用 `ConfigRepo.purgeKeepFiles()` /
   * `purgeMtimeSidecars()` 或 `DataSyncGroup` 上的同名方法。
   */
  scanLocalPlaceholders?: boolean;

  /**
   * Directory for the local primary backend on Node.js (used when IndexedDB is
   * unavailable). Only applies on Node.js; ignored in browsers. Defaults to
   * `$ZEN_FS_CONFIG_HOME` (or `~/.zen-fs-config`) when omitted.
   */
  folderPath?: string;

  /** Node identifier. Auto-detected if not provided (see DESIGN.md §8.2). */
  nodeId?: string;

  /**
   * 配置组的 profile 名。缺省 `config`。
   *
   * 身份按 profile 确定性派生（`config:<profile>`），所以多个应用共享同一个
   * 配置组时，只要 profile 与远端根相同，各端算出的 instanceId 都相同。
   * 一个远端根只能承载一个 profile。
   */
  profile?: string;

  /**
   * Cache configuration for replica backends.
   *
   * - **Default** (omitted): Caching is enabled with `IdbCacheStore`
   *   (persists across page reloads). Replica backends (Gitee,
   *   RemoteStorage, etc.) are wrapped with `CachedFileSystem` to avoid
   *   redundant network reads via `getRevision` revalidation.
   * - Pass a `CacheOptions` object to customize the store type, prefix,
   *   or TTL.
   * - Pass `false` to disable caching entirely (all reads go directly
   *   to the backend).
   */
  cache?: CacheOptions | false;

  /** Custom serializer. */
  serializer?: ConfigSerializer;

  /** Custom conflict handler. Called before auto-resolution. */
  onConflict?: (conflict: ConflictInfo) => Promise<unknown | null>;

  /**
   * Sync polling interval in milliseconds.
   * Controls how often the sync engine checks for remote changes.
   * Default: 1800000 (30 minutes).
   */
  syncPollIntervalMs?: number;

  /**
   * Delete leaked `.mtime` sidecars from the local primary on startup.
   *
   * Backends that keep a precise mtime out-of-band (RemoteStorage, Gitee…)
   * write a `.mtime` file next to each data file. Older builds copied those
   * backend-internal files into the local primary, where sync ignores them —
   * so they linger forever and warn on every walk.
   *
   * Default: `true`. Pass `false` to skip the (local-only) startup sweep.
   */
  purgeMtimeSidecars?: boolean;

  /**
   * Delete leaked `.keep` placeholders from the local primary on startup.
   *
   * Backends that cannot store empty directories (Gitee, RemoteStorage…) keep a
   * directory alive with an internal `.keep` placeholder. Older builds copied
   * those backend-internal files into the local primary, where sync ignores
   * them — so they linger forever. The intentional `/.meta/backends/.keep` is
   * always protected.
   *
   * Default: `true`. Pass `false` to skip the (local-only) startup sweep.
   */
  purgeKeepFiles?: boolean;

  /**
   * Migrate legacy `.x.version` sidecars to the new `<name>.version` naming on
   * startup (rename locally, delete the remote residual).
   *
   * Older builds stored version sidecars as hidden dotfiles (`.db.json.version`).
   * They are now `<name>.version`. This one-time sweep renames existing legacy
   * sidecars (preserving version history) and removes the old copy from every
   * replica so sync does not pull it back.
   *
   * Default: `true`. Pass `false` to skip the startup sweep.
   */
  migrateVersionSidecars?: boolean;

  /**
   * 「旧命名侧车已经整树扫完」的本地持久化标记。有标记时迁移直接返回，
   * 一个目录都不读 —— 这是一次性改名，不是每次启动的全树扫描。
   *
   * 标记由调用方持有（浏览器用 localStorage），因为本地 primary 本身没有
   * 适合放纯本地元数据的 KV。
   */
  versionMigrationMarker?: VersionMigrationMarker;

  /**
   * 把迁移交给调用方的空闲调度器驱动。提供了它就**不会**在启动路径上跑完，
   * 调用方要自己反复 `cursor.step(budgetMs)` 直到 `done`。
   *
   * 浏览器首屏就靠这个：`view-done` 之后再在 requestIdleCallback 里分片走。
   */
  scheduleVersionMigration?: (cursor: VersionMigrationCursor) => void;

  /**
   * 密钥库 provider（`zen-fs-secrets-keepass` 的 `KeepassSecretStore`）。
   *
   * **不传 = 整条 KDBX 路径不存在**（最外层开关，默认关闭）。传了也只是「具备能力」：
   * 还要该组在本机 `.meta/group.json` 打开 `features.secretStore`、且后端描述符带
   * `secretRef`，才会真正读写 KDBX。见 agent-todo task-013。
   */
  secretStore?: SecretStore;

  /**
   * 回退策略：
   * - `allow`（缺省）：KDBX 读不到时退回明文，但必须产生 `secret:fallback` 事件与状态。
   * - `strict`：任何回退都抛 `SecretFallbackError`，测试用它证明 KDBX 路径真的被走到。
   */
  secretFallback?: 'allow' | 'strict';
}

// ---------------------------------------------------------------------------
// Sync Group Types
// ---------------------------------------------------------------------------

/** Type of sync group. */
export type SyncGroupType = 'config-sync' | 'data-sync';

/** Descriptor for a backend within a data-sync group. */
export interface AppDataBackendDescriptor {
  id: string;
  type: string;
  options: Record<string, unknown>;
  /** Optional: reuse account fields from a config-sync backend. */
  accountBackendId?: string;
  /**
   * Where the backend's account credentials come from.
   *
   * - `inline` (default for every legacy descriptor): account fields live in
   *   `options` and are persisted with the descriptor. Self-contained: a device
   *   that only has the data repo can still connect.
   * - `config`: account fields are NEVER persisted. `options` holds only
   *   storage-location fields; credentials are resolved at connect time from
   *   the config-sync group's `.meta/backends/{accountBackendId}.json`.
   *
   * Missing field = `inline`, so old files keep working unchanged.
   */
  credentialMode?: 'inline' | 'config';
  /**
   * 数据流方向。
   *
   * - `rw`（缺省，旧行为）：双向同步，本地写入会推送到该后端。
   * - `ro`：**只读镜像**。该后端只作为数据来源（pull-only）：远端有而本地
   *   没有/较新的文件会被拉下来，本地新增或修改的文件不会推上去；本地多出来
   *   的文件也不会被删除（避免误删本地数据）。
   *
   * 只读后端必须在远端已经存在本组的 `.meta/group.json`（身份一致），
   * 因为 `ro` 永远不会认领/改写远端身份。仅 `backendTypeSupportsReadOnly()`
   * 为真的类型（目前是 RemoteStorage）允许设置。
   */
  accessMode?: 'rw' | 'ro';
  description?: string;
  /** 秘密字段的 KDBX 引用（阶段 1：双写，明文仍保留）。语义同 `BackendDescriptor.secretRef`。 */
  secretRef?: SecretRef;
  /**
   * 本机暂停标记（运行时视图，**不落进** `.meta/backends/{id}.json`）。
   *
   * 由 `setBackendPaused()` 维护，持久化在 `.meta/local/paused-backends.json`；
   * `listBackends()` 返回的条目会带上它，UI 据此显示「已暂停（本机）」。
   */
  paused?: boolean;
  /**
   * Optional creation timestamp (ms). Used when deduplicating backends that
   * point to the same endpoint — the OLDEST one is kept. Backends without
   * this field are treated as legacy/oldest (e.g. a fixed `*-primary` id).
   */
  createdAt?: number;
}

/**
 * 新增/修改数据组后端时可选的凭证来源参数。
 * 与 `AppDataBackendDescriptor` 里的同名字段一一对应；单独抽出来是因为
 * `addBackend()` / `replaceAppDataGroupBackend()` 的 options 只是位置字段。
 */
export interface BackendCredentialRef {
  /** 配置同步组里提供账号的后端 id（`credentialMode: 'config'` 时必填）。 */
  accountBackendId?: string;
  /** 凭证来源模式，缺省 `inline`。 */
  credentialMode?: 'inline' | 'config';
  /** 数据流方向，缺省 `rw`；`ro` 为只读镜像（pull-only）。 */
  accessMode?: 'rw' | 'ro';
}

/**
 * 应用数据组后端文件的磁盘结构：
 * `/.config/app-data-groups/<appId>/backends/<backendId>.json`。
 * 归属（appId + groupId）由目录与 `groupId` 字段共同决定，一个文件只描述一个端点。
 */
export interface AppDataBackendFileDescriptor extends AppDataBackendDescriptor {
  groupId: string;
}

/** Descriptor for a data-sync group referenced by a config-sync group. */
export interface AppDataGroupDescriptor {
  id: string;
  groupType: 'data-sync';
  /** User-editable display name. `id` is the stable identifier. */
  name?: string;
  /**
   * 组的实例身份（见 `GroupDescriptor.instanceId`）。引导副本随它一起下发，
   * 让新设备在连远端之前就知道该组声明的身份，避免认领到别人的仓库。
   */
  instanceId?: string;
  /** Capability overrides (versions/conflicts are opt-in for data groups). */
  features?: Partial<SyncGroupFeatures>;
  /**
   * @deprecated 不再写入描述符文件：后端改存独立文件
   * `/.config/app-data-groups/<appId>/backends/<backendId>.json`。
   * 读取时仍兼容旧描述符里的数组，并会在首次加载时迁移成文件。
   * 运行时 API 返回的对象仍带这份列表，方便调用方直接使用。
   */
  backends: AppDataBackendDescriptor[];
}

/** Descriptor for the config-sync group itself (display metadata only). */
export interface ConfigSyncGroupDescriptor {
  groupType: 'config-sync';
  /** User-editable display name. The group has no separate id. */
  name?: string;
}

/**
 * 「元数据落地」的状态：后端加上之后那一轮首同步（拉远端清单 + 推本地文件）。
 *
 * `addBackend()` 不再等这轮同步跑完（上千文件的仓库可以跑上千秒），而是立刻
 * 返回，把结果用这个状态位 + `backend:ready` 事件告知：
 *  - 事件：`onSyncEvent()` 里 `type === 'backend:ready'`，一次性的，只在
 *    首同步结束（成功或失败）时发一次；
 *  - 状态位：`getBackendSyncStates()` 里 `firstSync`，给晚订阅/轮询型消费方。
 *
 * 两个通道说同一件事，以状态位为准（事件可能在你订阅之前就发完了）。
 */
export interface BackendFirstSyncState {
  state: 'pending' | 'done' | 'error';
  /** 首同步开始的时刻（收报时间，毫秒）。 */
  startedAt: number;
  /** 结束时刻；`pending` 时没有。 */
  finishedAt?: number;
  /** `error` 时的错误消息。 */
  message?: string;
}

/** Per-backend sync state of a group. */
export interface BackendSyncState {
  backendId: string;
  /** Pair id when the backend instance was created and paired successfully. */
  pairId?: string;
  /**
   * 首轮同步（元数据落地）的状态；见 `BackendFirstSyncState`。
   *
   * 只在这个后端被「新加/重建」后出现，普通轮询同步不写它。
   */
  firstSync?: BackendFirstSyncState;
  /**
   * Present when this descriptor could not be connected (e.g. a required
   * option is missing), so no sync pair exists for it.
   */
  error?: { message: string; timestamp: number };
  /**
   * 连接时解析出的账号字段指纹（不可逆、不含原值）。
   *
   * 只对 `credentialMode: 'config'` 的后端记录：用来判断引用的配置组账号
   * 是否在连接后变更过（见 `getAppDataGroupCredentialStaleness`）。
   */
  credentialFingerprint?: string;
  /**
   * 最近一次「凭据从 KDBX 回退到明文」的痕迹（常驻，聚合同一原因）。
   * 见 `SecretFallbackState`；UI 据此渲染一条不会自己消失的提示。
   */
  secretFallback?: SecretFallbackState;
  /**
   * 建实例期间的最近一次进展（可选，仅远端阶段未结束时出现）。
   *
   * 用来把「慢但一直在推进」和「真的卡死」区分开：UI 显示成「预载 318/532」，
   * 而判死口径是「连续 N 秒没有新进展」，不是总耗时。
   */
  progress?: BackendProgress & { at: number };
  /**
   * 本后端「这一轮同步正在处理到第几个文件」（需要 zen-fs-sync ≥ 0.4.25）。
   *
   * 与上面的 `progress`（建实例阶段：读本地缓存 / 拉取远端树 / 预载 N/M）
   * 是两件事，刻意分开存，免得 UI 把「预载 318/532」和「同步 12/40 文件」
   * 混成同一句文案。同步结束/失败后由库清掉。
   *
   * `at` 是这条进度被记下的时刻（收报时间），和 `progress.at` 同一个口径：
   * 上层用它算「多久没有新条目」和速率，不必自己再存一份采样时间。
   */
  syncProgress?: SyncProgress & { at?: number };
}

/**
 * 一条「凭证可能已过期」的结果：数据后端仍连着连接时那套账号，但引用源
 * 的账号字段已经变了（或已解析不出）。
 */
export interface CredentialStalenessEntry {
  backendId: string;
  accountBackendId?: string;
  /** 面向用户的说明，不含任何凭据值。 */
  reason: string;
}

/**
 * 同步对事件（`onSyncEvent`）。
 *
 * `sync:end` 每轮同步结束都会发（**包含零变更轮**），调用方可用 `result`
 * 里的计数过滤自己关心的变更；`sync:error` 只在整轮抛错时发。
 */
export interface SyncGroupSyncEvent {
  /**
   * `sync:progress` 由 `zen-fs-sync` ≥ 0.4.25 的逐条目进度提供（`progress` 字段）；
   * 老版本上游不发这个事件，所以调用方仍要把它当成「可能永远不出现」。
   *
   * `backend:ready` 不属于某一轮同步：它是「这个后端新加之后的首轮同步已经
   * 结束（成功或失败）」，即元数据已经落地。每个后端只发一次，`firstSync`
   * 带状态（**以 `getBackendSyncStates().firstSync` 为准**，事件可能发在你
   * 订阅之前）。
   *
   * `secret:fallback` 不属于任何同步对：它是「这次读取某段凭据回退到了明文」，
   * 同一 `backendId + field + reason` 只在首次出现时发一次（不逐轮刷屏）。
   */
  type: 'sync:start' | 'sync:progress' | 'sync:end' | 'sync:error' | 'conflict' | 'backend:ready' | 'secret:fallback';
  /** 事件所属组的类型。 */
  groupKind: SyncGroupKind;
  /** 配置组固定为 `config`；数据组为其 groupId。 */
  groupId: string;
  /** 该同步对对应的后端 id（不含隐式本地主库）。 */
  backendId: string;
  /** `secret:fallback` 固定为 `'secret-store'`（此事件不对应任何同步对）；其余事件为真实 pairId。 */
  pairId: string;
  timestamp: number;
  /** `sync:end` 时附带本轮结果。 */
  result?: SyncResult;
  /** `sync:error` 时的错误消息。 */
  error?: string;
  /**
   * `secret:fallback` 的详情：哪一段凭据回退了、为什么。**不含任何凭据值**。
   */
  secret?: {
    field: string;
    reason: SecretFallbackReason;
    source: 'inline';
  };
  /**
   * 逐条目进度。上游 `zen-fs-sync` ≥ 0.4.25 才有；调用方不能假设它一定存在，
   * 也不能在拿不到时伪造百分比。
   */
  progress?: SyncProgress;
  /** `conflict` 时的上游冲突详情。 */
  conflict?: unknown;
  /** `backend:ready` 时的首同步状态（与 `getBackendSyncStates().firstSync` 同源）。 */
  firstSync?: BackendFirstSyncState;
}


// ---------------------------------------------------------------------------
// Sync Group (unified config-sync / data-sync model)
// ---------------------------------------------------------------------------

/** Structural discriminator for a sync group. */
export type SyncGroupKind = 'config' | 'data';

/** Capability switches, derived from `kind` + the group descriptor. */
export interface SyncGroupFeatures {
  tombstones: boolean;
  versions: boolean;
  conflicts: boolean;
  /** Config payload: app config, node config, group descriptors. */
  configHost: boolean;
  /** Whether the product layer may read/write the group root directly. */
  appData: boolean;
  /**
   * 本机是否对该组启用 KDBX 秘密存储（写在本机 `.meta/group.json`，不参与同步）。
   * 缺省 = 关闭；关闭时已有 `secretRef` 仍可读（S37：关开关不等于删数据）。
   */
  secretStore?: boolean;
}

/** Content of `.meta/group.json` — the unified group descriptor. */
export interface GroupDescriptor {
  /**
   * 2 = 规范化序列化 + 不再写 `updatedAt`。读取时 1 与 2 一视同仁；
   * 1 的老文件会在下一次内容变化时被就地升级。
   */
  schemaVersion: 1 | 2;
  kind: SyncGroupKind;
  /** Group id (`config` for the config-sync group, the descriptor id otherwise). */
  id?: string;
  /**
   * 组的实例身份（UUID）。创建时生成一次，之后不可变。
   *
   * 同步边界就是它：连接任何远端之前先读对方的 `.meta/group.json`，实例身份
   * 不一致就**不建立同步对**，因此两个不同的同步组永远不会互相同步。
   * 缺失表示「尚未认领」的老仓库，由第一个连接的组认领并写入。
   */
  instanceId?: string;
  /** User-editable display name. */
  name?: string;
  /**
   * 配置组的 profile 名（仅 `kind=config`）。缺省 `config`。
   *
   * 一个远端根只承载一个 profile；身份按 profile 派生，因此多个应用共享同一个
   * 配置组（同一 profile、同一远端根）时算出的 instanceId 天然一致。
   */
  profile?: string;
  features?: Partial<SyncGroupFeatures>;
  /**
   * @deprecated 不再写入、读取侧忽略。时间戳写进随同步走的内容会形成
   * 「写 → 内容变 → 触发同步 → 对端再写」的无限回环，只允许放在本地存储。
   */
  updatedAt?: number;
}

/**
 * `.meta/aliases/{instanceId}.json` — 共享远端根上的成员别名。
 *
 * 一个远端根只有一个 canonical 身份（`.meta/group.json` 的 `instanceId`）。
 * 其它应用的数据组可以显式加入同一个根：各自保留自己的 `instanceId`，
 * 在该根写一份 alias 文件。绑定阶段同时认 canonical 与 alias，因此不同
 * `appId` / 不同 `groupId` 的组可以共享同一份数据，而不会互相改写身份。
 *
 * alias 文件必须一实例一文件：所有成员并发加入时各写各的文件，不存在
 * read-modify-write 覆盖；`.meta/group.json` 始终由 canonical 组持有。
 */
export interface GroupAliasDescriptor {
  schemaVersion: 2;
  kind: 'data';
  /** 成员组自己的 id（canonical 组的 id 不在这里）。 */
  id: string;
  /** 成员组自己的实例身份，同时是文件名。 */
  instanceId: string;
  /** 成员所属应用，仅用于界面展示与排查。 */
  appId?: string;
}

/**
 * One sync group = a local primary store + zero-or-more remote replicas +
 * the shared `.meta/` metadata area + that group's own backend definitions.
 *
 * 配置组与数据组是**同一基座上的两个能力位**，不是「配置组 ⊃ 数据组」：
 *   - 配置组 `configHost = true`：可承载 `.config`（数据组登记、引导副本、
 *     `group-type`），整棵 `/` 参与同步；
 *   - 数据组 `appData = true`：可被登记为数据组，同步时排除 `/.config`、
 *     `/nodes`、`/shared`。
 * 两个能力位互不蕴含。
 */
/** 归属冲突的细分原因。 */
export type BackendConflictReason =
  | 'kind-mismatch'
  | 'id-mismatch'
  | 'instance-mismatch'
  | 'unreadable'
  | 'claim-failed'
  /** 本组实例身份尚未确定（没有读到任何候选），本轮不判定、也不认领。 */
  | 'local-unset';

/**
 * 一个后端与远端根归属冲突的完整信息。
 *
 * `kind` / `id` / `instanceId` 三者用途不同，必须同时展示：
 *   - `kind`：组类型（config / data）；
 *   - `id`：组 id（同时决定本地库名与引导副本路径）；
 *   - `instanceId`：组实例身份（UUID，判定“这个远端根归谁”）。
 */
export interface BackendConflictInfo {
  backendId: string;
  /** 一句话原因（已含两侧身份摘要，可直接展示）。 */
  reason: string;
  conflict?: BackendConflictReason;
  /** 远端根的现状；空仓库或读不到时为 null。 */
  remote: { kind?: SyncGroupKind; id?: string; instanceId?: string; name?: string } | null;
  /** 本组身份。 */
  local: { kind: SyncGroupKind; id: string; instanceId?: string };
  /** 允许“只把本地 instanceId 对齐到远端”（要求 kind 与 id 都相同）。 */
  canAdoptRemoteInstance: boolean;
  /** 允许“把远端 group.json 改写成本组身份”（要求 kind 相同；会影响共享该根的副本）。 */
  canRewriteRemoteIdentity: boolean;
  /**
   * 允许“作为 alias 加入这个共享根”：远端已有 data 身份，本组身份也有效。
   *
   * 加入只写本组自己的 `.meta/aliases/{instanceId}.json`，不改远端
   * `.meta/group.json`；canonical 组不受影响。必须由用户显式确认后调用
   * `resolveBackendConflict(..., 'join-shared-root')`。
   */
  canJoinSharedRoot?: boolean;
  unreadable?: boolean;
  error?: string;
}

/** 用户确认后的冲突解决动作。 */
export type BackendConflictResolution =
  | 'adopt-remote-instance'
  | 'rewrite-remote-identity'
  /** 把本组身份写进远端 `.meta/aliases/`，加入已有数据根（不改 group.json）。 */
  | 'join-shared-root';

export interface BackendConflictResolutionResult {
  mode: BackendConflictResolution;
  ok: boolean;
  reason?: string;
  /** adopt-remote-instance 成功后应落盘的本地 instanceId。 */
  instanceId?: string;
  /** join-shared-root 成功后写入的 alias 实例身份。 */
  aliasInstanceId?: string;
}

/** `instanceId` 的候选来源：本地描述符 / 共享引导副本 / 某个远端根。 */
export type IdentityCandidateSource = 'local' | 'bootstrap' | 'remote';

/**
 * 一条身份候选。同一值可能被多个根持有，用 `rootCount` 表示。
 * 界面必须把它们全部列出，由用户决定本组最终使用哪个值。
 */
export interface IdentityCandidate {
  source: IdentityCandidateSource;
  /** 远端候选对应的后端 id（local / bootstrap 无此字段）。 */
  backendId?: string;
  instanceId: string;
  /** 持有该值的根数量（local / bootstrap 为 1）。 */
  rootCount: number;
  /** 该值所属的 kind / id；与本组不一致的候选已在收集阶段被排除。 */
  kind?: SyncGroupKind;
  id?: string;
}

/** 用户决定本组实例身份时的选项。 */
export interface SetGroupInstanceIdOptions {
  /**
   * 同时把本组所有 `kind` / `id` 相同的远端根统一成该值（默认 false）。
   * 这是唯一会改写远端 `group.json` 的路径，必须由用户确认后调用。
   */
  rewriteRoots?: boolean;
}

/** 逐个远端根的写回结果。 */
export interface GroupInstanceIdRootResult {
  backendId: string;
  ok: boolean;
  /** 该根原本的 instanceId（用于如实汇报“从什么改成什么”）。 */
  before?: string;
  reason?: string;
}

export interface SetGroupInstanceIdResult {
  ok: boolean;
  instanceId?: string;
  reason?: string;
  /** 各根的处理结果（`rewriteRoots: true` 时逐条返回）。 */
  roots: GroupInstanceIdRootResult[];
}

export interface SyncGroupHandle {
  readonly groupId: string;
  readonly appId: string;
  readonly kind: SyncGroupKind;
  /** Derived, never persisted separately from the descriptor. */
  readonly features: SyncGroupFeatures;
  readonly name?: string;
  /**
   * 本组的实例身份（UUID）。它是同步边界：连接远端前比对对方
   * `.meta/group.json` 的 `instanceId`，不一致就不建同步对。
   */
  getGroupInstanceId(): string | undefined;
  /** 因归属其他同步组而被跳过的后端（不建同步对）。 */
  listSkippedBackends(): { backendId: string; reason: string }[];
  /**
   * 归属冲突的完整信息（含两侧 kind / id / instanceId 与可执行的对齐动作）。
   * UI 应展示这些字段让用户判断，而不是只给一句“不一致”。
   */
  listBackendConflicts(): BackendConflictInfo[];
  /**
   * 用户确认后解决某个后端的归属冲突。
   * 调用方负责二次确认，并在成功后重新连接/刷新（本组实例需要重新 init）。
   */
  resolveBackendConflict(
    backendId: string,
    mode: BackendConflictResolution,
  ): Promise<BackendConflictResolutionResult>;
  /**
   * 本组 `instanceId` 的全部候选（本地 / 引导副本 / 每个远端根）。
   * 不一致时界面必须让用户挑一个，不允许代码静默择一。
   */
  getIdentityCandidates(): IdentityCandidate[];
  /**
   * 同上，但会现场回读各根再返回（同步 getter 只给缓存）。
   * 界面优先用它，才能在「本地已有身份、远端与本地不一致」时看到两个值。
   * 可选：老版本实现可能没有这个方法。
   */
  getIdentityCandidatesAsync?(): Promise<IdentityCandidate[]>;
  /**
   * 候选之间是否互相矛盾（需要用户在界面上拍板）。
   * 可选：老版本实现可能没有这个方法，调用方按候选去重自行判断。
   */
  isIdentityUnsettled?(): boolean;
  /**
   * 用户确认后的唯一写入口：把本组身份设成指定值。
   * `rewriteRoots: true` 时一并把本组所有 kind/id 相同的根统一成该值。
   */
  setGroupInstanceId(
    instanceId: string,
    options?: SetGroupInstanceIdOptions,
  ): Promise<SetGroupInstanceIdResult>;

  /**
   * Direct fs view of the group root. `.config/` is hidden (config-sync
   * territory); sync bookkeeping under `.meta/` (tombstones / versions /
   * conflicts / group.json) is visible but read-only — writes there fail with
   * `EPERM`. Everything else, including `.meta/backends/`, is normal data.
   */
  readonly fs: typeof import('node:fs');

  // --- sync lifecycle ---
  getSyncStatuses(): Map<string, SyncPairStatus>;
  getBackendSyncStates(): Map<string, BackendSyncState>;
  /**
   * 订阅同步对事件（`sync:end` / `sync:error`）。返回取消订阅函数。
   * 可选：老版本实现可能没有该方法，调用方按可选处理。
   */
  onSyncEvent?(handler: (event: SyncGroupSyncEvent) => void): () => void;
  flush(): Promise<SyncResult[]>;
  dispose(): Promise<void>;

  // --- backend management ---
  /**
   * 加一个后端。**不等首轮同步跑完**（可能上千秒）：返回即表示描述符、实例、
   * 同步对都就绪，元数据是否已落地看 `getBackendSyncStates()[id].firstSync`
   * 或 `backend:ready` 事件；要等就用 `waitForBackendsReady(id)`。
   */
  addBackend(
    id: string,
    type: string,
    options: Record<string, unknown>,
    description?: string,
    credential?: BackendCredentialRef,
  ): Promise<void>;
  /**
   * 等首轮同步（元数据落地）结束；`id` 省略就等全部在跑的。永不 reject。
   * 可选：老版本实现没有这个方法。
   */
  waitForBackendsReady?(id?: string): Promise<BackendFirstSyncState[]>;
  /**
   * 重试一次建对：给「描述符在、但同步对没建成」的后端（UI 上的
   * `⚠ 未建立同步对`，典型原因是当时网络/Gitee 连不上）再跑一次
   * 「建实例 → 校验归属 → 建对 → 首同步 → watch」。
   *
   * 已有同步对时是个空操作（不会重建）；后端已在别处被删掉则 reject。
   * 建对失败会继续记录到 `getBackendSyncStates()[id].error`，并 reject，
   * 由调用方决定怎么提示。可选：老版本实现没有该方法。
   */
  retryBackend?(id: string): Promise<void>;
  removeBackend(id: string): Promise<void>;
  /**
   * 暂停 / 恢复某个后端在本机的同步。
   *
   * 暂停是**本机事实**：不写进 `.meta/backends/{id}.json`（那里会跟着同步走到
   * 别的设备，一台机器暂停就等于全体暂停），只记在
   * `.meta/local/paused-backends.json`，而 `.meta/local/` 永不参与内容同步。
   *
   * 暂停期间的语义：
   * - 重启时跳过该后端，**不建实例、零网络请求**；
   * - 该后端不参与墓碑预取/确认、清单推送、元数据推送；
   * - `listBackends()` 的条目带 `paused: true`。
   *
   * 恢复时立即做一次全量对账（引擎在暂停时清空了快照），并重新 watch。
   * 旧版本没有该方法，调用方按可选处理。
   */
  setBackendPaused?(id: string, paused: boolean): Promise<void>;
  listBackends(): AppDataBackendDescriptor[];
  /**
   * 该组**声明**的后端列表（权威定义，允许尚未连接成功的条目）。
   *
   * 数据组与配置组都读自 `.meta/backends/`（唯一权威位置）。
   * 与 `listBackends()`（已连接视图）不同，这个列表不会因为后端暂时不可达
   * 而少显示条目。
   */
  listDeclaredBackends(): AppDataBackendDescriptor[];
  /** Update the display name only (descriptor-only). */
  rename(name: string): Promise<void>;

  // --- deletion & metadata (common to both kinds) ---
  /** Write a tombstone, delete the file + version record, trigger sync. */
  deleteFile(path: string): Promise<void>;
  listConflicts(): Promise<ConflictArchive[]>;
  resolveConflict(conflictId: string, mergedContent: unknown): Promise<void>;
  readConflictBackup(conflictId: string, fileType: 'source' | 'target' | 'resolved'): Promise<string>;
  purgeMtimeSidecars(options?: { root?: string; dryRun?: boolean }): Promise<MtimePurgeResult>;
  purgeKeepFiles(options?: { root?: string; dryRun?: boolean }): Promise<KeepPurgeResult>;
}

/** Handle to a data-sync group, providing direct fs access. */
export interface AppDataGroup extends SyncGroupHandle {
  readonly kind: 'data';
  /**
   * 远端阶段（建实例 → 定身份 → 建同步对 → 首同步 → watch）的完成信号。
   *
   * 组实例在本地就绪后即返回，远端后端在后台逐个（并发 + 超时）探测；调用方可以
   * 先渲染组的本地状态，再等这个 Promise 结束后刷新为真实的同步对计数 / 错误。
   * 未启动时立即 resolve，永不 reject。旧版本没有该方法，调用方按可选处理。
   */
  whenBackendsReady?: () => Promise<void>;
  /**
   * 检查 `credentialMode: 'config'` 的后端是否还在用「连接时那套账号」。
   * 返回空数组 = 都是最新的；非空 = 需要 `refreshAppDataGroupCredentials`。
   * 旧版本没有该方法，调用方按可选处理。
   */
  checkCredentialStaleness?: () => Promise<CredentialStalenessEntry[]>;
}


// ---------------------------------------------------------------------------
// Connect (unified entry point)
// ---------------------------------------------------------------------------

/** Options for the unified connect() entry point. */
export interface ConnectOptions {
  /** Connection info for a user-provided backend. */
  backendInfo?: {
    type: string;
    options: Record<string, unknown>;
  };
  /**
   * Force a specific group type. For an already-marked remote it must match the
   * remote's type; for an empty remote it is treated as the user's explicit
   * choice (legacy callers). New callers should use `initGroupType` instead.
   */
  groupType?: SyncGroupType;
  /**
   * 空库初始化授权：仅当远端完全为空（无 group.json、无 group-type 标记）时使用。
   * 未提供时 connect() 抛 `NeedsInitError`，由 UI 询问用户后带上本字段重试。
   */
  initGroupType?: SyncGroupType;
  /** IndexedDB store name. Default: `zen-fs-config-{appId}` */
  idbStoreName?: string;
  /**
   * ID for a user-provided replica backend. If `backendInfo` is provided,
   * this ID identifies the replica in `.meta/backends/`. If omitted, a default
   * ID based on the backend type is generated.
   */
  primaryBackendId?: string;
  /**
   * Directory for the local primary backend on Node.js (used when IndexedDB is
   * unavailable). Only applies on Node.js; ignored in browsers. Defaults to
   * `$ZEN_FS_CONFIG_HOME` (or `~/.zen-fs-config`) when omitted.
   */
  folderPath?: string;
  /** Node identifier. Auto-detected if not provided. */
  nodeId?: string;
  /**
   * 配置组的 profile 名。缺省 `config`（见 `GroupDescriptor.profile`）。
   * 只影响配置组的确定性身份，不改变任何目录结构。
   */
  profile?: string;
  /**
   * Cache configuration for replica backends. Omit for the default
   * (`IdbCacheStore`, persists across reloads); pass `false` to disable; pass a
   * `CacheOptions` object to customize.
   */
  cache?: CacheOptions | false;
  /** Custom serializer. */
  serializer?: ConfigSerializer;
  /** Custom conflict handler. Called before auto-resolution. */
  onConflict?: (conflict: ConflictInfo) => Promise<unknown | null>;
  /** Sync polling interval in ms. Default: 1800000 (30 min). */
  syncPollIntervalMs?: number;

  /**
   * 把「建副本同步对」整体推迟到后台：`connect()` 只做探测 + 本地仓初始化，
   * 返回后由 `whenReplicasReady` 通知结果。默认 true（本地缓存优先启动）；
   * 传 false 恢复旧行为（等待所有副本校验完成才返回）。
   * 校验完成前不建任何 pair，因此不存在「建了又拆」的冲突窗口。
   */
  deferReplicaSetup?: boolean;

  /**
   * 连接时是否顺手跑旧命名 `.x.version` 侧车的整树迁移（默认 true）。
   *
   * 传 `false` 后 `connect()` 不碰这件事，改由调用方拿
   * `repo.createVersionMigrationCursor(marker)` 自己分片推进 —— 浏览器首屏
   * 要的正是这个：迁移逐目录 stat，而 StoreFS 上每次 stat 都是写事务。
   */
  migrateVersionSidecars?: boolean;

  /**
   * 连接时是否巡检本地主库里的历史泄漏（`.keep` 占位 / `.mtime` sidecar）。
   *
   * 与 `ConfigRepoOptions.scanLocalPlaceholders` 同义，缺省按本地主存储类型
   * 推断（path-keyed 库跳过、老布局照扫）。传 `false` 表示这次连接不扫：
   * 巡检要整树 `readdir` + 每文件一次 `stat`，在 dir-struct 本地库上就是把
   * 数千次 `get` 压进首屏窗口，而实测命中 0 条，默认值留给需要兜底的老布局。
   */
  scanLocalPlaceholders?: boolean;

  /**
   * 浏览器里**配置组**本地主存储的布局：`'path'` 走 path-keyed 库
   * （`IndexedDBPath`，路径即 key、无 inode 表），缺省 `'storefs'` 保持老布局。
   *
   * 与 `ConfigRepoOptions.localLayout` 同义；此前 connect() 不转发它，所以走
   * connect 的调用方只能落 StoreFS。`'path'` 的新库首开为空，等于「这台设备
   * 没有本地缓存」，由配置组的后端清单从远端重建 —— 只适用于远端有完整副本、
   * 且调用方能接受重新配置后端的场景。
   */
  localLayout?: 'path' | 'storefs';

  /**
   * 密钥库 provider，原样透传给 `createConfigRepo()`（见 `ConfigRepoOptions.secretStore`）。
   * 不传 = 这个宿主不启用秘密存储，所有后端按改造前行为跑。
   */
  secretStore?: SecretStore;
  /** 回退策略，原样透传（见 `ConfigRepoOptions.secretFallback`）。 */
  secretFallback?: 'allow' | 'strict';
}

/** `whenReplicasReady()` 的结果：哪些副本已可用、哪些被跳过、哪些失败。 */
export interface ReplicaSetupSummary {
  /** 校验通过并已建同步对的副本 id。 */
  ready: string[];
  /** 因归属冲突/不可读被跳过的副本。 */
  skipped: { backendId: string; reason: string }[];
  /** 建实例或建对失败的副本。 */
  failed: { backendId: string; error: string }[];
}

/** Result of connect(). */
export interface ConnectResult {
  /** Detected or forced group type. */
  groupType: SyncGroupType;
  /**
   * The config-sync repo. Under the "data groups always managed by config-sync"
   * model this is always present — it hosts the data groups' topology.
   */
  repo?: IConfigRepo;
  /** The config-sync group as a unified handle (same object as `repo`). */
  configGroup?: ConfigSyncGroupHandle;
  /** All groups for this app: config group first, then data groups. */
  groups?: SyncGroupHandle[];
  /**
   * Handle to the default (`default`) app data group. Always owned by `repo`;
   * present on first launch and when a data-sync backend was connected.
   */
  dataGroup?: AppDataGroup;
  /** All app data group handles loaded for this app (may be empty). */
  appDataGroups?: AppDataGroup[];
  /**
   * 副本是否还在后台准备中。`true` 时 `repo` 已可用（本地数据可读），
   * 但远端同步对尚未建好，调用方应等待 `whenReplicasReady` 再做远端相关操作。
   */
  replicasPending?: boolean;
  /**
   * 副本准备结果。未开启 `deferReplicaSetup` 时是一个已 resolve 的 Promise。
   * 永不 reject：失败信息放在 `failed` / `skipped` 里。
   */
  whenReplicasReady?: Promise<ReplicaSetupSummary>;
}

// ---------------------------------------------------------------------------
// ConfigRepo Interface
// ---------------------------------------------------------------------------

/** The main configuration repository interface. */
export interface IConfigRepo {
  /** Application ID. */
  readonly appId: string;
  /** Node ID. */
  readonly nodeId: string;
  /**
   * 副本后台准备的结果（`deferReplicaSetup` 时才有意义）。
   * 未推迟时立即 resolve；永不 reject。
   */
  whenReplicasReady?(): Promise<ReplicaSetupSummary>;
  /** Fixed group id of the config-sync group (`config`). */
  readonly groupId: string;
  /** Structural discriminator — always `'config'`. */
  readonly kind: 'config';
  /** Capability switches (config group is the superset: all true). */
  readonly features: SyncGroupFeatures;
  /** User-editable display name (from `.config/config-sync-group.json`). */
  readonly name?: string;
  /** ZenFS-compatible fs object, context-isolated to this app's directories. */
  readonly fs: typeof import('node:fs');

  /** Un-chrooted fs for low-level browsing (includes /.meta/, all app dirs). */
  readonly rootFS: typeof import('node:fs');

  /** Load or reload configuration from a raw string. */
  load(rawConfig: string): Promise<void>;

  /** Read a config value. */
  getConfig<T = unknown>(path: string): T;

  /** Write a config value (auto-synced). */
  setConfig(path: string, data: unknown): void;

  /** Read node-local config. */
  getNodeConfig<T = unknown>(nodeId: string, path: string): Promise<T>;

  /** Write node-local config (no auto-sync). */
  setNodeConfig(nodeId: string, path: string, data: unknown): Promise<void>;

  /** Publish node-local config to sync backends (one-time, for debugging). */
  publishNodeConfig(nodeId: string, options?: {
    paths?: string[];
  }): Promise<SyncResult>;

  /** Peek at another node's published config (read-only). */
  peekNodeConfig<T = unknown>(nodeId: string, path: string): Promise<T>;

  /** Manually flush all pending sync operations. */
  flush(): Promise<SyncResult[]>;

  /** Get sync status for all registered sync pairs. */
  getSyncStatuses(): Map<string, SyncPairStatus>;

  /**
   * Subscribe to pair-level sync events (`sync:end` / `sync:error`).
   * Returns an unsubscribe function. Optional for older implementations.
   */
  onSyncEvent?(handler: (event: SyncGroupSyncEvent) => void): () => void;

  /**
   * Per-backend sync state, including replica descriptors that failed to
   * connect and therefore have no pair (they do not appear in
   * getSyncStatuses()).
   */
  getBackendSyncStates(): Map<string, BackendSyncState>;

  /** Update the config-sync group's display name only. */
  rename(name: string): Promise<void>;

  /** Resolve a conflict with custom merged content. */
  resolveConflict(conflictId: string, mergedContent: unknown): Promise<void>;

  /** List all conflict archives. */
  listConflicts(): Promise<ConflictArchive[]>;

  /** Read the raw content of a conflict backup file (source/target/resolved).
   *  @param conflictId The meta.json path (e.g., "12345_path.conflict/meta.json")
   *  @param fileType One of "source", "target", or "resolved"
   */
  readConflictBackup(conflictId: string, fileType: 'source' | 'target' | 'resolved'): Promise<string>;

  /** Read backend topology (aggregated from .meta/backends/*.json). */
  getBackends(): Promise<BackendsMeta | null>;

  /** Write backend topology (writes each backend as .meta/backends/{id}.json). */
  updateBackends(meta: BackendsMeta): Promise<void>;

  /**
   * Dynamically add a replica backend.
   * Creates the backend instance, saves its descriptor as `.meta/backends/{id}.json`,
   * sets up bi-directional sync with the local IndexedDB primary, and triggers
   * an initial sync.
   * @param id Unique backend ID (e.g., "gitee-prod")
   * @param type Backend type name (must be registered via `registerBackend()`)
   * @param options Options passed to the backend constructor (position fields
   *   only when `credential.credentialMode === 'config'`)
   * @param description Optional human-readable description
   * @param credential Where the account credentials come from (default: inline)
   */
  addBackend(
    id: string,
    type: string,
    options: Record<string, unknown>,
    description?: string,
    credential?: BackendCredentialRef,
  ): Promise<void>;

  /**
   * 等首轮同步（元数据落地）结束；`id` 省略就等全部在跑的。永不 reject。
   * 可选方法：老版本实现没有。
   */
  waitForBackendsReady?(id?: string): Promise<BackendFirstSyncState[]>;

  /**
   * Dynamically remove a replica backend.
   * Tears down the sync pair, removes the backend descriptor file, and disposes
   * the backend instance. The local IndexedDB primary cannot be removed.
   * @param id Backend ID to remove
   */
  removeBackend(id: string): Promise<void>;

  /**
   * 重试一次建对（`⚠ 未建立同步对` 的手动恢复入口）。
   *
   * 已有同步对时是空操作；没有 pair 的描述符会重跑
   * 「建实例 → 校验归属 → 建对 → 首同步 → watch」，失败照常记录到
   * `getBackendSyncStates()[id].error` 并 reject。可选：老版本实现没有该方法。
   */
  retryBackend?(id: string): Promise<void>;

  /**
   * Delete a file and record a tombstone for cross-backend sync.
   * The tombstone ensures the deletion propagates to all backends
   * instead of being treated as a "missing file" that gets re-created.
   */
  deleteFile(path: string): Promise<void>;

  /**
   * Write a repo-root file (`/.config/...`, `/.meta/...`, `/shared/...`) at its
   * real path and record its `.version` sidecar.
   *
   * Distinct from `setConfig(path)`, which prefixes `/${appId}` and is meant for
   * app payload keys; using it for root paths writes to a shadow location
   * (`/admin/.config/...`) that nothing reads.
   */
  writeRepoFile(path: string, data: string | Uint8Array): Promise<void>;

  /**
   * Sync .meta/ files (backends.json) to all replica backends.
   * Called automatically by createConfigRepo() after setupSync().
   */
  syncMetaToReplicas(): Promise<void>;

  /**
   * Delete leaked `.mtime` sidecars from the local primary backend.
   *
   * Runs automatically on `createConfigRepo()` unless
   * `options.purgeMtimeSidecars === false`. Call it manually to clean a
   * long-lived store, or with `{ dryRun: true }` to only list them.
   */
  purgeMtimeSidecars(options?: { root?: string; dryRun?: boolean }): Promise<MtimePurgeResult>;

  /**
   * Delete leaked `.keep` placeholders from the local primary backend.
   *
   * Runs automatically on `createConfigRepo()` unless
   * `options.purgeKeepFiles === false`. Call it manually to clean a
   * long-lived store, or with `{ dryRun: true }` to only list them.
   */
  purgeKeepFiles(options?: { root?: string; dryRun?: boolean }): Promise<KeepPurgeResult>;

  // --- App Data Storage (data-sync groups) ---

  /**
   * Create a data-sync group for this app.
   * Each backend can optionally reference a config-sync backend's account
   * via `accountBackendId` to reuse credentials.
   */
  createAppDataGroup(
    id: string,
    backends: AppDataBackendDescriptor[],
    options?: {
      name?: string;
      features?: Partial<SyncGroupFeatures>;
      /**
       * 允许创建时先接入一个已被其它数据组占用的远端根：不在这里抛错，
       * 由绑定阶段把冲突交给 UI，用户确认 `join-shared-root` 后再写 alias。
       * 只放行 data/data 同端点；配置组或读不到身份仍然拒绝。
       */
      allowSharedRoot?: boolean;
    },
  ): Promise<AppDataGroup>;

  /** Get an existing data-sync group handle. */
  getAppDataGroup(id: string): Promise<AppDataGroup>;

  /** List all data-sync group descriptors for this app. */
  listAppDataGroups(): Promise<AppDataGroupDescriptor[]>;

  /**
   * Update a data-sync group's display name (descriptor-only; id, backends,
   * local and remote data are untouched). Empty/oversized names are rejected.
   */
  updateAppDataGroupName(id: string, name: string): Promise<void>;

  /** Read the config-sync group's display descriptor (may be absent). */
  getConfigSyncGroupDescriptor(): Promise<ConfigSyncGroupDescriptor | null>;

  /**
   * Update the config-sync group's display name (descriptor-only; backends,
   * local store and remote data are untouched).
   */
  updateConfigSyncGroupDescriptor(patch: { name: string }): Promise<ConfigSyncGroupDescriptor>;

  /**
   * 本配置组秘密存储的开关（写本机 `.meta/group.json` 的
   * `features.secretStore`）。宿主没注入 provider 时调用无副作用。
   */
  enableSecretStoreForGroup?(enabled?: boolean): Promise<void>;

  /** 关闭本配置组的秘密存储（= `enableSecretStoreForGroup(false)`）。 */
  disableSecretStoreForGroup?(): Promise<void>;

  /**
   * 最近一次密钥解析快照：每个被考察的字段一条，标明来源（`kdbx` / `inline`）
   * 与回退原因，**不含凭据值**。
   */
  getSecretResolution?(): SecretResolution[];

  /**
   * Replace a backend's parameters while keeping its id.
   *
   * Changing parameters means switching to a different remote target:
   * the old sync pair is torn down, the new backend is instantiated, paired
   * and initially synced. Old remote data is NOT migrated. If the new
   * parameters cannot be instantiated, the old backend/pair is left intact
   * and the error is rethrown.
   */
  replaceBackend(
    id: string,
    type: string,
    options: Record<string, unknown>,
    description?: string,
  ): Promise<void>;

  /**
   * Replace a data-sync backend's parameters (same semantics as
   * replaceBackend: old pair is rebuilt against the new target).
   *
   * `credential` switches/keeps the credential source; in `config` mode
   * `options` must contain location fields only (account fields are stripped
   * before persisting and resolved from the config group at connect time).
   */
  replaceAppDataGroupBackend(
    groupId: string,
    backendId: string,
    type: string,
    options: Record<string, unknown>,
    description?: string,
    credential?: BackendCredentialRef,
  ): Promise<AppDataGroup>;

  /**
   * 显式转换一个数据组后端的凭证来源：
   * - `'config'`：剥离自身账号字段，改为引用配置同步组账号（必须给 accountBackendId）。
   * - `'inline'`：把当前解析出的账号写入自身 options 并清掉引用（凭据从此落盘）。
   */
  convertAppDataBackendCredentialMode(
    groupId: string,
    backendId: string,
    target: 'config' | 'inline',
    options?: { accountBackendId?: string },
  ): Promise<AppDataGroup>;

  /**
   * 批量把一个数据组的所有后端转成同一种凭证来源。
   *
   * `'config'` 时按类型自动配对配置组里的账号后端（同类型只有一个才自动选；
   * 多个时必须用 `accountBackendIdByType` 指定）。无法转换的后端会出现在
   * `skipped` 里并给出原因，不会中断其它后端。
   */
  convertAppDataGroupCredentialMode(
    groupId: string,
    target: 'config' | 'inline',
    options?: {
      accountBackendIdByType?: Record<string, string>;
      backendIds?: string[];
    },
  ): Promise<{ converted: string[]; skipped: Array<{ backendId: string; reason: string }> }>;

  /**
   * 重新解析并重建所有 `credentialMode: 'config'`（或指定 id）的同步对，
   * 让数据后端用上配置组里的**最新**账号。先全部解析成功才拆旧对。
   */
  refreshAppDataGroupCredentials(
    groupId: string,
    backendIds?: string[],
  ): Promise<{ refreshed: string[] }>;

  /**
   * 检查数据组后端的引用账号是否已过期（连接后配置组账号字段变了）。
   * 只返回需要刷新的条目，不含任何凭据值。
   */
  getAppDataGroupCredentialStaleness(groupId: string): Promise<CredentialStalenessEntry[]>;

  /**
   * 规范化一个数据组后端描述符：`credentialMode: 'config'` 时剥离账号字段，
   * 保证落盘的描述符里没有凭据。
   */
  prepareAppDataBackendDescriptor(desc: AppDataBackendDescriptor): AppDataBackendDescriptor;

  /**
   * 解析数据组后端「连接时」使用的 options（可能包含从配置同步组借来的账号）。
   * 返回值为内存态，调用方不得回写磁盘。
   */
  resolveAppDataBackendOptions(desc: AppDataBackendDescriptor): Promise<Record<string, unknown>>;

  /**
   * Remove a data-sync group (stops sync, removes descriptor).
   *
   * @param appId 目标登记所属 appId；默认本实例的 appId。传其它 appId 时只删
   *   配置仓里该 appId 的登记与引导副本（写墓碑），不会 dispose 别的实例里的组。
   */
  removeAppDataGroup(id: string, appId?: string): Promise<void>;

  /**
   * List config-sync backends that can be used as account sources
   * for data-sync backends. Returns backends that have `accountFields`
   * declared in their metadata (e.g., Gitee/GitHub with token+owner).
   * Excludes the local IndexedDB primary.
   */
  listAccountBackends(): Promise<BackendDescriptor[]>;

  /**
   * List registered replica backend descriptors (excludes the implicit local
   * primary). Unified handle method shared with data groups.
   */
  listBackends(): AppDataBackendDescriptor[];

  // --- Group Type ---

  /**
   * Ensure the unified group descriptor (`.meta/group.json`) exists.
   *
   * No longer writes any `group-type` marker (since 0.9.0); `type` is kept for
   * API compatibility only. Stale markers are deleted when encountered.
   */
  ensureGroupType(type: SyncGroupType): Promise<void>;

  /**
   * Read the legacy `group-type` marker (`/.config/group-type`, then
   * `/.meta/group-type`). Returns null when neither exists — which is now the
   * normal case, since type is carried by `.meta/group.json`'s `kind`.
   */
  getGroupType(): Promise<SyncGroupType | null>;

  /**
   * 建一个「旧命名 `.x.version` 侧车迁移」游标，由宿主自己分片推进。
   *
   * 连接时传了 `migrateVersionSidecars: false` 的宿主用它把迁移摊到空闲时间
   * 上跑：`step(budgetMs)` 每次只做一个目录里的若干条目，预算到点让出。
   * 迁移已完成（标记命中）时游标第一步就返回 `done: true`。
   */
  createVersionMigrationCursor?(marker?: VersionMigrationMarker): VersionMigrationCursor;

  /** Dispose: stop all sync, release cache FS and resources. */
  dispose(): Promise<void>;
}

/**
 * The config-sync group as a unified handle. It is the capability superset:
 * `SyncGroupHandle` + config payload / node config / topology management.
 */
export interface ConfigSyncGroupHandle extends IConfigRepo, SyncGroupHandle {
  readonly kind: 'config';
}
