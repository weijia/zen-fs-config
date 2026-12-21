/**
 * zen-fs-config — ConfigRepo Implementation
 *
 * Core implementation of IConfigRepo and the createConfigRepo factory.
 */

import {
  ZenFSSync,
  SyncDirection,
  type SyncableFS,
  type SyncPairStatus,
  type SyncResult,
  type SyncEvent,
  type SyncEventHandler,
  type SyncFilter,
} from 'zen-fs-sync';
import type {
  IConfigRepo,
  ConfigRepoOptions,
  BackendsMeta,
  BackendDescriptor,
  ConflictArchive,
  ConflictInfo,
  TombstoneMeta,
  SyncGroupType,
  SyncGroupKind,
  GroupDescriptor,
  AppDataBackendDescriptor,
  AppDataBackendFileDescriptor,
  AppDataGroupDescriptor,
  AppDataGroup,
  ConfigSyncGroupDescriptor,
  BackendSyncState,
  CacheOptions,
  BackendConflictInfo,
  BackendConflictResolution,
  BackendConflictResolutionResult,
  IdentityCandidate,
  SetGroupInstanceIdOptions,
  SetGroupInstanceIdResult,
  GroupInstanceIdRootResult,
  ReplicaSetupSummary,
  SyncGroupSyncEvent,
  CredentialStalenessEntry,
} from './types';
import { createSerializerChain, configKeyToFilePath } from './serializer';
import { createChrootFS } from './context-fs';
import type { PathAwareSerializer } from './serializer';
import { backendToSyncableFS } from './adapters';
import { backendSupportsAccessMode, createBackend, mergeAccountFields, stripAccountFields, getAccountFields, getBackendMetadata, getSecretFields, type BackendInstance } from './backend-registry';
import { resolveLocalPrimary, localPrimaryType } from './folder-backend';
import {
  LocalStorageUnavailableError,
  dataGroupLocalStoreName,
  isLocalStorageUnavailableError,
  summarizeError,
} from './errors';
import { createLogger } from '@richard432/localstorage-logger';
import { perfMark } from './perf-mark';
import {
  bindRemoteGroupIdentityDetailed,
  deriveGroupInstanceId,
  isValidGroupInstanceId,
  pickInstanceId,
  resolveRemoteIdentity,
  summarizeIdentity,
  type GroupIdentity,
  type IdentityResolutionMode,
  type IdentityResolutionResult,
} from './group-identity';
import { versionPathFor, incrementVersion, writeVersion, readVersion, sha256 } from './version';
import { computeBackendKey, type BackendKey, type BackendOp } from './backend-key';
import {
  withProgressWatchdog,
  type BackendProgress,
} from './progress-watchdog';
import {
  commitBackendOps,
  emptyManifest,
  readManifest,
  legacyIdOf,
  type BackendManifest,
  type ManifestEntry,
  type ManifestSnapshot,
} from './backend-manifest';

/** 把归属校验结果翻译成一句含两侧身份的可展示文案。 */
function describeConflict(result: {
  conflict?: string;
  remote: { kind?: string; id?: string; instanceId?: string } | null;
  local: { kind?: string; id?: string; instanceId?: string };
  error?: string;
}): string {
  const remote = summarizeIdentity(result.remote);
  const local = summarizeIdentity(result.local);
  switch (result.conflict) {
    case 'kind-mismatch':
      return `组类型不一致：远端 ${remote}，本组 ${local}。该远端根已被另一类组占用，已跳过该后端`;
    case 'id-mismatch':
      return `组 id 不一致：远端 ${remote}，本组 ${local}。同一远端根被另一个逻辑组占用，已跳过该后端`;
    case 'instance-mismatch':
      return `实例身份不一致：远端 ${remote}，本组 ${local}。已跳过该后端（确认后可在界面上对齐）`;
    case 'unreadable':
      return `远端 group.json 读不到（${result.error ?? '未知错误'}），无法判断归属，已跳过该后端`;
    case 'claim-failed':
      return `认领远端根失败（${result.error ?? '未知错误'}），已跳过该后端`;
    case 'local-unset':
      return '本组实例身份尚未确定（已注册的远端根都读不到 group.json），本轮既不判定归属也不写入任何远端，已跳过该后端';
    default:
      return `远端根归属冲突：远端 ${remote}，本组 ${local}`;
  }
}
import { purgeMtimeSidecars, isMtimeSidecar, type PurgeMtimeOptions, type MtimePurgeResult } from './mtime-cleanup';
import { purgeKeepFiles, type PurgeKeepOptions, type KeepPurgeResult } from './keep-cleanup';
import { decidePlaceholderScan } from './local-placeholder-scan';
import {
  createVersionSidecarMigration,
  type VersionMigrationCursor,
  type VersionMigrationMarker,
  type VersionMigrationResult,
} from './version-migration';
import {
  META_DIR,
  CONFIG_DIR,
  CONFLICTS_DIR,
  LEGACY_CONFLICTS_DIR,
  META_LOCAL_DIR,
  PAUSED_BACKENDS_FILE,
  TOMBSTONES_DIR,
  LEGACY_TOMBSTONES_DIR,
  VERSIONS_DIR,
  LEGACY_APP_DATA_GROUPS_DIR,
  isDeletableLegacyMetaPath,
  META_BACKENDS_DIR,
  encodeMetaPath,
  readGroupDescriptor,
  readGroupDescriptorStrict,
  writeGroupDescriptor,
  readBackendMetaDescriptors,
  writeBackendMetaDescriptor,
  removeBackendMetaDescriptor,
  backendMetaFilePath,
  assertValidBackendId,
  DATA_GROUP_DEFAULT_FEATURES,
  readTombstonesFromFs,
  isTombstoneRetentionElapsed,
  isDirectoryTombstone,
  normalizeTombstonePath,
  parseTombstoneFile,
  purgeTombstonedTree,
  serializeTombstone,
  writeFileOverwrite,
  ensureParentDir,
  TombstoneStore,
  VersionStore,
  ConflictStore,
} from './group-meta';
import {
  mergeBackendDescriptor,
  mergeDescriptorCreatedAt,
  serializeAppDataGroupDescriptor,
  serializeBackendDescriptor,
} from './canonical-json';
import { acquireSharedBackend, type SharedBackendHandle } from './backend-pool';
import { dualWriteSecretOptions, resolveSecretOptions, type SecretFallbackRecord, type SecretResolveDeps, type VaultCommitOutcome } from './secret-resolve';
import { vaultPaths, secretEntryName, secretReasonFromError, parseSecretRef, type SecretFallbackState, type SecretResolution, type SecretStore } from './secret-store';
import { writeVaultToTargets, type VaultFsTarget } from './vault-sync';
import type {
  TombstoneType,
  VersionMeta,
  SyncGroupFeatures,
  SyncGroupHandle,
} from './types';

const log = createLogger('zen-fs-config:config-repo');

/**
 * 这个错误是否表示「远端确实没有这个文件/目录」，而不是网络/权限故障。
 *
 * `readGroupDescriptorStrict` 只认 `isNotFoundError`，但有些后端（Gitee 的
 * raw/contents 接口）把 404 抛成 `Gitee API 404: ...` 的普通 `Error`。
 * 归属探测必须把它当成「空仓库」而不是「读不到」，否则新建组的正常流程会被拒。
 */
function isMissingDescriptorError(err: unknown): boolean {
  if (isNotFoundError(err)) return true;
  const message = String((err as Error)?.message ?? err ?? '');
  return /(^|\W)404(\W|$)|not found|no such file|不存在/i.test(message);
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const GROUP_DESCRIPTOR_FILE = `${META_DIR}/group.json`;
// Config-sync group metadata lives in `.config/` (never synced by data groups).
const GROUP_TYPE_FILE = `${CONFIG_DIR}/group-type`;
const LEGACY_GROUP_TYPE_FILE = `${META_DIR}/group-type`;
const BACKENDS_FILE = `${META_DIR}/backends.json`; // Legacy single-file format (pre-0.4.0)
/**
 * 后端描述符的权威目录：`/.meta/backends/{id}.json`。
 * 配置组与数据组共用同一位置，不再区分。
 */
const BACKENDS_DIR = META_BACKENDS_DIR;
/**
 * 后端清单（权威列表）：`/.meta/backends.manifest.json`。
 *
 * 清单模块的默认路径是相对形式，这里钉成绝对路径传给 ZenFS。
 */
const BACKEND_MANIFEST_FILE = `${META_DIR}/backends.manifest.json`;
/**
 * 历史位置 `/.config/backends/`。**不再读取**：里面的文件按普通内容对待，
 * 只在删除后端时尽力清理残留。
 */
const LEGACY_BACKENDS_DIR = `${CONFIG_DIR}/backends`;
const APP_DATA_GROUPS_DIR = `${CONFIG_DIR}/app-data-groups`;
// Display metadata (name) for the config-sync group itself. Separate file so
// renaming never touches backend/sync configuration.
const CONFIG_SYNC_GROUP_FILE = `${CONFIG_DIR}/config-sync-group.json`;
const LEGACY_CONFIG_SYNC_GROUP_FILE = `${META_DIR}/config-sync-group.json`;
const GROUP_NAME_MAX_LENGTH = 40;
const NODES_DIR = '/nodes';
const SHARED_DIR = '/shared';

// 旧版归档目录与旧版数据组镜像的「可删」判定统一放在 group-meta.ts：
// 配置组与数据组共用同一套白名单，避免两处各写一份、再慢慢走偏。

/** Fixed group id of the config-sync group. */
export const CONFIG_GROUP_ID = 'config';

/** All capabilities are on for the config-sync group. */
const CONFIG_GROUP_FEATURES: SyncGroupFeatures = {
  tombstones: true,
  versions: true,
  conflicts: true,
  configHost: true,
  appData: false,
};

// ---------------------------------------------------------------------------
// Directory deletion helpers
// ---------------------------------------------------------------------------

/** Minimal FS surface needed to walk a directory tree. */
type TreeFS = {
  readdir(path: string): Promise<string[]>;
  stat(path: string): Promise<{ mode?: number }>;
  rmdir?(path: string): Promise<void>;
};

function isDirectoryMode(mode?: number): boolean {
  return typeof mode === 'number' && (mode & 0o40000) === 0o40000;
}

async function isDirectoryPath(fs: TreeFS, absolutePath: string): Promise<boolean> {
  try {
    const st = await fs.stat(absolutePath);
    return isDirectoryMode(st?.mode);
  } catch {
    return false;
  }
}

/**
 * A FS surface that can be enumerated, plus a human-readable label used when
 * its enumeration fails (local cache vs a specific replica backend).
 */
type NamedTreeFS = { label: string; fs: TreeFS };

/** True when `path` is a directory on at least one surface. */
async function isDirectoryAny(surfaces: NamedTreeFS[], path: string): Promise<boolean> {
  for (const surface of surfaces) {
    if (await isDirectoryPath(surface.fs, path)) return true;
  }
  return false;
}

/** True when an unlink failure means "the entry was already gone" rather than a
 * real deletion failure. Needed for backend-internal placeholders (`.keep` /
 * `.mtime`) that are hidden from `exists()`: the only way to remove them is
 * unlink(), and the only signal we get is the error.
 */
function isNotFoundError(err: unknown): boolean {
  const code = (err as any)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return true;
  const message = String((err as any)?.message ?? err);
  return /ENOENT|not found|does not exist|\b404\b/i.test(message);
}

/**
 * 单次远端请求（读 `group.json`、归属校验、读引导副本）的响应上限。
 *
 * 这类操作要么很快回、要么根本不会回 —— 固定上限是合理的。建实例不适用：
 * 那一步会下载整个仓库的内容，用定长超时会把「慢但一直在推进」的后端判死。
 */
const REMOTE_REQUEST_TIMEOUT_MS = 30_000;

/**
 * 建实例的「无进展」判死时长：连续一分钟没有任何进展事件才认为真的坏了。
 *
 * 手机冷缓存 + 移动网络下，一个要预载几百个文件的 Gitee 仓库跑几分钟是正常的；
 * 判据是「有没有动静」而不是「总共花了多久」（见 progress-watchdog.ts）。
 */
const REPLICA_IDLE_TIMEOUT_MS = 60_000;

/** 建实例的总时长上限：仅作最终保护，正常走不到。 */
const REPLICA_HARD_CAP_MS = 10 * 60_000;

function withRequestTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} 超时（${Math.round(ms / 1000)}s）`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * 建一个副本后端实例：按「无进展」判死，并收掉判死之后才建出来的实例。
 *
 * 旧实现只做 `Promise.race`：超时后 `createBackend` 仍会跑完，返回的实例没人
 * 持有也不会 dispose —— 手机上每重试一次就漏一个带完整缓存的 FS。
 */
async function createBackendWatched(
  descriptor: Pick<BackendDescriptor, 'type' | 'options'>,
  options: {
    /** 报错前缀，例如「数据组后端 gitee 创建实例」。 */
    what: string;
    /** 旁路观察者：进度写进 backendStates，UI 能显示「预载 318/532」。 */
    onProgress?: (info: BackendProgress) => void;
  },
): Promise<BackendInstance> {
  return withProgressWatchdog<BackendInstance>(
    (report, signal) => {
      const created = createBackend(descriptor, { onProgress: report, signal });
      void created.then(
        (instance) => {
          // 看门狗已经判死（signal aborted）→ 这个迟到实例必须销毁。
          if (signal.aborted) {
            void Promise.resolve((instance as any)?.dispose?.()).catch(() => { /* best effort */ });
          }
        },
        () => { /* 创建自身失败，由下面的 await 传播 */ },
      );
      return created;
    },
    {
      what: options.what,
      idleMs: REPLICA_IDLE_TIMEOUT_MS,
      hardCapMs: REPLICA_HARD_CAP_MS,
      onProgress: options.onProgress,
    },
  );
}

/**
 * Validate and normalize a group display name. Ids are never edited, so this
 * only guards the human-readable label.
 */
function normalizeGroupName(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('Group name must be a string');
  }
  const name = value.trim();
  if (!name) {
    throw new Error('Group name must not be empty');
  }
  if (name.length > GROUP_NAME_MAX_LENGTH) {
    throw new Error(`Group name must be at most ${GROUP_NAME_MAX_LENGTH} characters`);
  }
  return name;
}

/**
 * 配置同步组专用的顶层路径。
 * 数据同步组与配置同步组可能共用同一个远端账号/根目录，因此数据组的两向同步
 * 必须跳过这些路径：既不能把配置内容（`.config/`、`.meta/backends` 等）推送到
 * 数据组远端，也不能从数据组远端把它们拉进数据组。
 *
 * 注意：`.meta/` 不再整体排除。`.meta/tombstones`、`.meta/versions` 属于通用
 * 同步元数据，必须允许跨设备同步，否则删除会在其他设备复活；数据组视图让它们
 * 可见但对写入只读（见 AppDataGroupImpl.init）。
 * 例外是冲突归档 `.meta/conflicts`：它只是本地备份，按 PERMANENT_SYNC_EXCLUSIONS
 * 默认不参与任何同步。
 */
const CONFIG_ONLY_PREFIXES = [CONFIG_DIR, NODES_DIR, SHARED_DIR];

/** Fixed ID for the local IndexedDB primary backend. */
export const LOCAL_IDB_BACKEND_ID = 'local-idb';

/**
 * 「删除后重建」判定的容差（毫秒）。
 *
 * 墓碑记录的是删除时刻（deletedAt）。若同一路径在删除之后又被写入（同步工具的
 * `.sync.lock` 每轮删了再建就是典型例子），文件的 mtime 会晚于删除时刻，说明
 * 墓碑已被用户的写操作"撤销"。时钟与提交时间有秒级抖动，这里留出余量避免误判。
 */
const TOMBSTONE_RECREATE_SKEW_MS = 3000;

/**
 * 同步前「预取副本墓碑」的节流间隔。
 *
 * 远端墓碑不会秒级变化，但每轮同步都要来得及在快照比对之前看到它们；
 * 一分钟一次足以覆盖默认 30 分钟的轮询，又不会把 readdir 打成热点。
 */
const TOMBSTONE_PREFETCH_INTERVAL_MS = 60 * 1000;

/** Encode a file path into a tombstone filename (no slashes, no dots issue). */
function tombstoneFileName(filePath: string): string {
  return `${encodeMetaPath(filePath)}.json`;
}

/** Tombstone path in the new (canonical) or legacy layout. */
function tombstonePathFor(filePath: string, dir = TOMBSTONES_DIR): string {
  return `${dir}/${tombstoneFileName(filePath)}`;
}

/** Decode a tombstone filename back to the original file path. */
function decodeTombstoneFileName(name: string): string {
  return '/' + name
    .replace(/\.json$/, '')
    .replace(/\+\+/g, '.')
    .replace(/__/g, '/');
}

/**
 * Produce a stable string representation of a backend descriptor's options.
 * Object keys are sorted recursively so that two objects with the same
 * key-value pairs but different insertion order produce the same string.
 *
 * This is critical for deduplication: without stable key ordering,
 * `JSON.stringify({ token: 'a', owner: 'b' })` !== `JSON.stringify({ owner: 'b', token: 'a' })`,
 * causing the dedup logic to miss duplicates.
 */
function stableOptionsKey(options: Record<string, unknown> | undefined): string {
  if (!options || typeof options !== 'object') return '{}';
  return JSON.stringify(sortKeysDeep(options));
}

function sortKeysDeep(obj: unknown): unknown {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(sortKeysDeep);
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj as Record<string, unknown>).sort()) {
    sorted[key] = sortKeysDeep((obj as Record<string, unknown>)[key]);
  }
  return sorted;
}

/**
 * Extract only the endpoint-identity options for a backend descriptor.
 *
 * If the backend type declares `identityFields` metadata, only those keys are
 * kept (so client-side tuning options — `basePath`, `persistCache`, `maxSize`,
 * `cacheFile`, etc. — do NOT break dedup). Types without `identityFields`
 * metadata fall back to the full options blob (legacy behavior), preserving
 * existing dedup semantics for unregistered/custom backends.
 */
function identityOptions(type: string, options: Record<string, unknown> | undefined): Record<string, unknown> {
  const fields = getBackendMetadata(type)?.identityFields;
  if (!fields || fields.length === 0) return options ?? {};
  const subset: Record<string, unknown> = {};
  for (const f of fields) {
    if (options && options[f] !== undefined) subset[f] = options[f];
  }
  // 归一化 Gitee/GitHub 的 baseUrl：空/未设置 → 默认端点，并去掉尾部斜杠，
  // 使「未设/空 baseUrl」与「显式默认端点」的同一仓库判为同一后端（此前该差异会误判为不同）。
  if (type === 'Gitee' || type === 'GitHub') {
    const defaultEndpoint = type === 'Gitee' ? 'https://gitee.com/api/v5' : 'https://api.github.com';
    const raw = options && options.baseUrl;
    const value = typeof raw === 'string' && raw.trim() !== '' ? raw : defaultEndpoint;
    subset['baseUrl'] = value.replace(/\/+$/, '');
  }
  return subset;
}

/**
 * Generate a dedup key for a backend descriptor.
 * Two backends with the same type + endpoint-identity options (regardless of
 * key ordering or extra client-side tuning options) produce the same key.
 *
 * `credentialMode: 'config'` descriptors carry no account fields in `options`,
 * so the referenced account id becomes part of the identity. Otherwise two
 * backends pointing at the same repo under DIFFERENT accounts (e.g. Gitee
 * `owner`, which is both an account field and an identity field) would collide
 * and silently dedupe into one. Inline descriptors keep the legacy key.
 */
function backendDedupKey(
  desc: BackendDescriptor & { accountBackendId?: string; credentialMode?: 'inline' | 'config' },
): string {
  const accountPart =
    desc.credentialMode === 'config' && desc.accountBackendId
      ? `ref(${desc.accountBackendId}):`
      : '';
  return `${desc.type}:${accountPart}${stableOptionsKey(identityOptions(desc.type, desc.options))}`;
}

/**
 * 取出连接前探测过的远端描述符（type+options 必须完全一致）。
 * 返回 `undefined` 表示「没探测过，自己读」；返回 `null` 表示「已确认没有描述符」。
 */
function prefetchedDescriptorFor(
  desc: BackendDescriptor,
  prefetched?: ConfigRepoOptions['prefetchedRemote'],
): GroupDescriptor | null | undefined {
  if (!prefetched) return undefined;
  const candidate: BackendDescriptor = {
    id: 'prefetched',
    type: prefetched.type,
    options: prefetched.options ?? {},
  };
  return backendDedupKey(candidate) === backendDedupKey(desc) ? prefetched.descriptor : undefined;
}

/**
 * Age rank for a data backend — SMALLER means OLDER.
 * - backends with a numeric `createdAt` use that timestamp;
 * - legacy backends without `createdAt` are treated as the oldest; among
 *   those, a fixed id (not ending in a numeric timestamp, e.g.
 *   `RemoteStorage-primary`) ranks oldest, while dynamic ids like
 *   `remotestorage-1784761846529` rank by their embedded timestamp.
 */
function backendAgeRank(b: AppDataBackendDescriptor): number {
  if (typeof b.createdAt === 'number') return b.createdAt;
  const m = /-(\d{10,})$/.exec(b.id);
  if (m) return Number(m[1]);
  return -Infinity; // fixed/legacy id → oldest
}

/**
 * Deduplicate data backends that point to the same endpoint (same type +
 * options). When duplicates are found, the OLDEST one is kept (per product
 * requirement) and the rest are returned as `removed` so the caller can drop
 * them from the persisted descriptor. This cleans up the case where a
 * data-sync backend got registered twice — e.g. once with a fixed `*-primary`
 * id and again with a dynamically generated `remotestorage-<timestamp>` id.
 */
function dedupeAppDataBackends(
  backends: AppDataBackendDescriptor[],
): { kept: AppDataBackendDescriptor[]; removed: AppDataBackendDescriptor[] } {
  const byKey = new Map<string, AppDataBackendDescriptor>();
  const removed: AppDataBackendDescriptor[] = [];
  for (const b of backends) {
    const key = backendDedupKey({
      id: b.id,
      type: b.type,
      options: b.options,
      accountBackendId: b.accountBackendId,
      credentialMode: b.credentialMode,
    });
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, b);
      continue;
    }
    // Duplicate endpoint — keep the older of the two.
    if (backendAgeRank(b) < backendAgeRank(existing)) {
      removed.push(existing);
      byKey.set(key, b);
    } else {
      removed.push(b);
    }
  }
  return { kept: Array.from(byKey.values()), removed };
}

// ---------------------------------------------------------------------------
// Minimal async FS interface for internal use
// ---------------------------------------------------------------------------

interface MinimalAsyncFS extends BackendInstance {}

// ---------------------------------------------------------------------------
// ConfigRepo
// ---------------------------------------------------------------------------

export class ConfigRepo implements IConfigRepo {
  readonly appId: string;
  readonly nodeId: string;
  /** Fixed id for the unified sync-group model. */
  readonly groupId = CONFIG_GROUP_ID;
  readonly kind = 'config' as const;
  /** Capability switches — the config group is the superset. */
  readonly features: SyncGroupFeatures = CONFIG_GROUP_FEATURES;
  /** Display name, hydrated from `.config/config-sync-group.json`. */
  name?: string;
  /** Chroot-isolated fs for app-facing API. Typed as `any` to match `typeof import('node:fs')` duck-typically. */
  readonly fs: any;
  /** Un-chrooted fs for low-level browsing. */
  readonly rootFS: any;

  private cachedFS: MinimalAsyncFS;
  /**
   * 本地主存储实际的 backend 类型（`IndexedDB` / `IndexedDBPath` / `Folder` /
   * `InMemory`）。`getBackends()` 里那行「隐式本地主存储」要按真实类型显示，
   * 不能靠环境重新推导 —— 布局是 app 显式选的。
   */
  localPrimaryTypeName: string = localPrimaryType();
  /**
   * 数据组本地主存储的布局策略（见 `CreateConfigRepoOptions.dataLocalLayout`）。
   * `'auto'`：组里有远端后端就换 path-keyed 库，零后端的组保持老布局。
   */
  dataLocalLayout: 'path' | 'storefs' | 'auto' = 'auto';
  /**
   * 是否在启动时巡检本地主库的历史泄漏（`.keep` / `.mtime`）。
   * 缺省（`undefined`）按本地库类型自动判断：path-keyed 副本库不扫，老布局照扫。
   * 见 `CreateConfigRepoOptions.scanLocalPlaceholders`。
   */
  scanLocalPlaceholders: boolean | undefined = undefined;
  private fullFS: SyncableFS;
  private serializer: PathAwareSerializer;
  private syncEngine: ZenFSSync;
  private replicaBackends: Map<
    string,
    { instance: any; syncable: SyncableFS; pairId: string; shared?: SharedBackendHandle }
  >;
  /**
   * 被本机暂停的副本。
   *
   * 暂停时把副本从 {@link replicaBackends} **挪到这里**，而不是留在原表里加
   * 判断：所有遍历 `replicaBackends` 的流程（墓碑预取/确认、清单推送、
   * `syncMetaToReplicas`、`pushManifestTo`、`getBackendInstances`…）都会自动
   * 跳过暂停项，不必逐个补过滤，也就不会漏。
   */
  private pausedReplicas: Map<
    string,
    { instance: any; syncable: SyncableFS; pairId: string; shared?: SharedBackendHandle }
  > = new Map();
  /** 本机暂停的后端 id（`replicaBackends` + `pausedReplicas` 的子集）。 */
  private pausedBackendIds = new Set<string>();
  /** 暂停清单是否已从 `.meta/local/paused-backends.json` 读进内存。 */
  private pausedStateLoaded = false;
  private appDataGroups: Map<string, AppDataGroupImpl> = new Map();
  private onConflictCallback?: (conflict: ConflictInfo) => Promise<unknown | null>;
  private disposed = false;
  private configCache = new Map<string, unknown>();
  /**
   * 引导副本（`.config/app-data-groups/**`）改动后的「立刻推送」定时器。
   *
   * 写完描述符只落到本地主存储，配置组的同步对要等下一轮 poll（默认几十秒）
   * 才会把文件搬上远端；这中间的窗口里，远端 `app-data-groups` 描述符和
   * 数据组真实的后端拓扑不一致 —— 新设备 / 另一台机器此时接进来，按旧描述符
   * 建组就会得到一套过期后端（线上 golf-admin 的 `gitee` ↔ `gitee-mwuh02rn`
   * 就是这么来的）。这里在同一轮变更后合并触发一次 flush，把描述符立刻推上去。
   */
  private descriptorPushTimer?: ReturnType<typeof setTimeout>;
  /**
   * 已做过「凭据回填」的端点去重键。同一进程内每个端点只回填一次，
   * 避免每次建对都重写一遍别人的描述符。
   */
  private credentialBackfillDone = new Set<string>();
  /** 后台建对（deferReplicaSetup）的状态，见 `whenReplicasReady()`。 */
  private replicaSetupPromise: Promise<ReplicaSetupSummary> | null = null;
  private replicaSetupSummary: ReplicaSetupSummary | null = null;
  /** 同步对事件订阅者，见 `onSyncEvent()`。 */
  private syncEventHandlers = new Set<(event: SyncGroupSyncEvent) => void>();
  /** 密钥库 provider（宿主注入）。不注入 = 秘密存储整条链路不生效。 */
  private secretStore?: SecretStore;
  /** 回退策略：`strict` 下任何回退都抛 `SecretFallbackError`。默认 allow。 */
  private secretFallbackMode: 'allow' | 'strict' = 'allow';
  /**
   * 本会话内 `features.secretStore` 的显式覆盖。`enableSecretStoreForGroup()`
   * 写盘后立刻用它生效，不必等下一次重读 `.meta/group.json`。
   */
  private secretStoreFeatureOverride?: boolean;
  /** 最近一次解析结果（只存来源与原因，绝不存值），见 `getSecretResolution()`。 */
  private secretResolutions = new Map<string, SecretResolution>();
  /** `backendId:field` → 上次发过事件的 reason；用于合并重复回退，见 `recordSecretFallback()`。 */
  private lastSecretFallback = new Map<string, SecretFallbackState['reason']>();
  private readonly primaryBackendId: string;
  private readonly cacheOptions?: CacheOptions;
  private readonly pollIntervalMs?: number;
  /** Tombstone cache — avoids redundant reads within a single flush() cycle. */
  private tombstoneCache: TombstoneMeta[] | null = null;
  /**
   * 墓碑存在期间被排除在同步之外的路径。
   *
   * 远端副本可能仍残留被删路径（哪怕只剩 `.keep` / `.keep.mtime` 占位）。
   * 若同步照常进行，这类残留会被当成"远端新增"再拉回本地，造成空壳复活。
   * 这些路径改由 processTombstones 主动删除，直到所有副本确认不存在、
   * 墓碑被 GC 之后才恢复同步。
   */
  /**
   * 永不参与内容同步的元数据路径。
   *
   * `.meta/group.json` 是同步身份（kind/id/instanceId）的载体，只在身份流程里写：
   * 建同步对时读它、认领/对齐时写它。一旦让普通内容同步（按 mtime 双向）
   * 也去搬这个文件，身份就成了"谁最后写谁赢"——两台设备各持一个实例 ID 时会
   * 互相覆盖，远端根的 instanceId 便会反复变化，且全程绕开 claim / 冲突判定。
   * 所以这里固定排除，刷新墓碑排除表时也不得清掉。
   */
  private static readonly PERMANENT_SYNC_EXCLUSIONS = [
    GROUP_DESCRIPTOR_FILE,
    BACKEND_MANIFEST_FILE,
    // 冲突归档默认不参与内容同步。`.meta/conflicts/` 只是「冲突时另一方内容」
    // 的本地备份，供人在本机查看/取回；跨设备搬运既浪费流量，又会在对端制造
    // 新的「本地多出文件」冲突。旧的 `.meta/.conflicts/` 同理。
    // 注意：删除账本（`.meta/tombstones`）与版本库（`.meta/versions`）必须继续
    // 同步，否则删除会在其他设备复活。
    CONFLICTS_DIR,
    `${CONFLICTS_DIR}/`,
    LEGACY_CONFLICTS_DIR,
    `${LEGACY_CONFLICTS_DIR}/`,
    // `.meta/local/` 只存「本机事实」（目前是暂停了哪些后端）。它一旦跟着同步
    // 走到别的设备，一台机器暂停就等于全体暂停 —— 必须排除。
    META_LOCAL_DIR,
    `${META_LOCAL_DIR}/`,
    // 密钥库（`.config/secrets.kdbx` + 清单 + blob）不走文件同步：它有自己的
    // 提交点（manifest）与回读校验，按 mtime 搬会在对端写出半份库或陈旧副本。
    // 跨副本一致性由 `commitVaultBytes()` 直推完成。见 vault-sync.ts。
    ...vaultPaths('config').excludePrefixes,
  ];
  private readonly tombstoneExcludePrefixes: string[] = [...ConfigRepo.PERMANENT_SYNC_EXCLUSIONS];
  private readonly syncFilter: SyncFilter = { excludePrefixes: this.tombstoneExcludePrefixes };
  /**
   * 本轮 processTombstones 中，各副本对墓碑路径"已确认不存在"的结果。
   * 目录类路径用 exists() 复核；`.mtime` 侧车对部分后端不可见，只能用
   * unlink() 是否成功来判定。
   */
  private readonly tombstoneConfirmations = new Map<string, Set<string>>();
  /**
   * 上次从副本预取墓碑的时间戳（毫秒）。
   * 节流用：preSyncHook 每轮都会调用 {@link prefetchReplicaTombstones}，
   * 但远端墓碑不会秒级变化，一分钟一次足够。
   */
  private lastTombstonePrefetchAt = 0;
  /** Per-backend sync state (successful pairs + connect failures). */
  private backendStates = new Map<string, BackendSyncState>();
  /**
   * 本组的实例身份（UUID，见 `group-identity.ts`）。
   *
   * 它同时是同步边界：连接任何远端副本前先比对对方 `.meta/group.json` 里的
   * `instanceId`，不一致就不建同步对 —— 两个不同的同步组永不互相同步。
   */
  private instanceId?: string;
  /**
   * 配置组的 profile 名（缺省 `config`）。身份按它确定性派生；
   * 一个远端根只承载一个 profile，因此不改变任何目录结构。
   */
  private profile: string;
  /** 调用方是否显式传了 profile（否则沿用描述符里的值）。 */
  private profileExplicit = false;
  /** 配置组身份的候选（本地 + 每个后端根），供界面展示。 */
  private identityCandidates: IdentityCandidate[] = [];
  /** 候选互相矛盾：需要用户裁决，绝不由库层自动择一。 */
  private configIdentityUnsettled = false;
  /** 因归属他人而被跳过的后端 id → 原因，供 UI 展示。 */
  private skippedBackends = new Map<string, string>();
  /** 归属冲突的完整信息（两侧 kind / id / instanceId + 可执行动作）。 */
  private backendConflicts = new Map<string, BackendConflictInfo>();
  /** Last known backend descriptors, for the synchronous unified handle API. */
  private backendDescriptorCache: AppDataBackendDescriptor[] = [];
  /**
   * 本会话内被用户**显式**清空后端的数据组 id。
   *
   * 只有这类组允许把「0 个后端」的引导副本推给远端；启动时读到的空副本
   * （历史脏数据、或「清空本页配置」后本地新建的空组）绝不覆盖远端既有拓扑，
   * 见 `healEmptyBootstrapDescriptors()`。
   */
  private explicitEmptyDescriptors = new Set<string>();
  /**
   * 描述符文件路径 → 已确认在远端不存在。目录清单按 ETag 复用，删除不会
   * 改变 ETag，所以清单会长期保留已删除的文件名；这里记住 404 结果，
   * 避免每次 `listAppDataGroups()` 都为同一批死文件再发一次 GET。
   */
  private missingDescriptorFiles = new Set<string>();
  /**
   * Tracks the background initial sync started by createConfigRepo().
   * `flush()` and `dispose()` will await this if it hasn't completed yet,
   * preventing concurrent syncEngine.syncAll() calls.
   */
  private initialSyncPromise: Promise<void> | null = null;

  /**
   * 在途的冲突归档。冲突是同步过程中通过事件抛出来的，归档本身是异步副作用；
   * 不登记的话 `flush()` 返回时归档可能还没落盘（`listConflicts()` 直接读不到）。
   */
  private pendingConflictArchives = new Set<Promise<void>>();

  /** 登记一次冲突归档，并把「等它完成」纳入 flush / listConflicts 的语义。 */
  private trackConflictArchive(event: SyncEvent): void {
    let p: Promise<void>;
    p = this.handleConflict(event)
      .catch((err) => {
        log.warn('[ConfigRepo] conflict archive failed:', err);
      })
      .finally(() => {
        this.pendingConflictArchives.delete(p);
      });
    this.pendingConflictArchives.add(p);
  }

  private async drainConflictArchives(): Promise<void> {
    // 归档过程本身可能再触发同步事件，用循环等到集合真的空掉。
    while (this.pendingConflictArchives.size > 0) {
      await Promise.allSettled(Array.from(this.pendingConflictArchives));
    }
  }

  constructor(
    appId: string,
    nodeId: string,
    primaryBackendId: string,
    cachedFS: MinimalAsyncFS,
    serializer: PathAwareSerializer,
    onConflict?: (conflict: ConflictInfo) => Promise<unknown | null>,
    pollIntervalMs?: number,
    cacheOptions?: CacheOptions,
    profile?: string,
    secret?: { store?: SecretStore; fallback?: 'allow' | 'strict' },
  ) {
    this.appId = appId;
    this.nodeId = nodeId;
    this.primaryBackendId = primaryBackendId;
    this.cachedFS = cachedFS;
    this.serializer = serializer;
    this.profile = (profile ?? 'config').trim() || 'config';
    this.profileExplicit = typeof profile === 'string' && profile.trim() !== '';
    this.syncEngine = new ZenFSSync();
    this.replicaBackends = new Map();
    this.onConflictCallback = onConflict;
    this.pollIntervalMs = pollIntervalMs;
    this.cacheOptions = cacheOptions;
    this.secretStore = secret?.store;
    this.secretFallbackMode = secret?.fallback ?? 'allow';

    this.fullFS = backendToSyncableFS(cachedFS, primaryBackendId);
    // Deletes through the app-facing fs are tombstone-aware (files and dirs),
    // so `repo.fs.promises.unlink/rmdir` never silently resurrects data.
    this.fs = createChrootFS(cachedFS, `/${appId}`, {
      onUnlink: (path) => this.deleteFile(path),
      onRmdir: (path) => this.deleteFile(path),
    });
    // rootFS = no chroot, so admin UI can browse /.meta/, /shared/, /nodes/, etc.
    this.rootFS = createChrootFS(cachedFS, '/');
  }

  /** Full path to this node's directory on the primary backend. */
  get nodePath(): string {
    return `/nodes/${this.nodeId}`;
  }

  /** Number of replica backends registered (excludes the local primary). */
  get replicaCount(): number {
    return this.replicaBackends.size;
  }

  // -----------------------------------------------------------------------
  // IConfigRepo — Load
  // -----------------------------------------------------------------------

  async load(rawConfig?: string): Promise<void> {
    this.assertNotDisposed();

    if (rawConfig) {
      const data = JSON.parse(rawConfig);
      if (data.backends) {
        await this.updateBackends({
          version: 1,
          backends: data.backends,
        } as BackendsMeta);
      }
    }

    await this.reloadConfigCache();
  }

  // -----------------------------------------------------------------------
  // IConfigRepo — Config Read/Write
  // -----------------------------------------------------------------------

  getConfig<T = unknown>(path: string): T {
    this.assertNotDisposed();
    const filePath = configKeyToFilePath(path);
    const key = `/${this.appId}${filePath}`;
    if (!this.configCache.has(key)) {
      throw new Error(
        `Config not loaded: ${path}. Call load() first, or use fs.promises.readFile().`,
      );
    }
    return this.configCache.get(key) as T;
  }

  setConfig(path: string, data: unknown): void {
    this.assertNotDisposed();
    const filePath = configKeyToFilePath(path);
    const fullPath = `/${this.appId}${filePath}`;
    const bytes = this.serializer.serialize(data, fullPath);

    this.configCache.set(fullPath, data);

    this.persistConfig(fullPath, bytes).catch((err) => {
      log.error(`[zen-fs-config] Failed to persist ${fullPath}:`, err);
    });
  }

  // -----------------------------------------------------------------------
  // IConfigRepo — Node-Local Config
  // -----------------------------------------------------------------------

  async getNodeConfig<T = unknown>(nodeId: string, path: string): Promise<T> {
    this.assertNotDisposed();
    const filePath = configKeyToFilePath(path);
    const fullPath = `${NODES_DIR}/${nodeId}${filePath}`;
    try {
      const raw = await this.cachedFS.readFile(fullPath);
      return this.serializer.deserialize(toUint8Array(raw), fullPath) as T;
    } catch {
      throw new Error(`Node config not found: ${nodeId}${path}`);
    }
  }

  async setNodeConfig(nodeId: string, path: string, data: unknown): Promise<void> {
    this.assertNotDisposed();
    const filePath = configKeyToFilePath(path);
    const fullPath = `${NODES_DIR}/${nodeId}${filePath}`;
    const bytes = this.serializer.serialize(data, fullPath);

    await this.ensureDir(fullPath);
    await this.cachedFS.writeFile(fullPath, bytes);
  }

  // -----------------------------------------------------------------------
  // IConfigRepo — Publish Node Config
  // -----------------------------------------------------------------------

  async publishNodeConfig(
    nodeId: string,
    options?: { paths?: string[] },
  ): Promise<SyncResult> {
    this.assertNotDisposed();

    const nodeDir = `${NODES_DIR}/${nodeId}`;
    const files: string[] = options?.paths?.map((p) => configKeyToFilePath(p))
      .map((p) => `${nodeDir}${p}`) ?? [];

    if (files.length === 0) {
      const allFiles = await this.walkDir(nodeDir);
      files.push(...allFiles);
    }

    const results: SyncResult[] = [];
    for (const [_id, replica] of this.replicaBackends) {
      const pair = this.syncEngine.addPair(
        this.fullFS,
        replica.syncable,
        {
          direction: SyncDirection.OneWay,
          filter: {
            includePrefixes: files,
          },
        },
        '/',
      );
      try {
        const result = await this.syncEngine.sync(pair.pairId);
        results.push(result);
      } finally {
        this.syncEngine.removePair(pair.pairId);
      }
    }

    return results.reduce(
      (acc, r) => ({
        ...acc,
        filesCreated: acc.filesCreated + r.filesCreated,
        filesUpdated: acc.filesUpdated + r.filesUpdated,
        filesDeleted: acc.filesDeleted + r.filesDeleted,
        conflicts: [...acc.conflicts, ...r.conflicts],
        changes: [...acc.changes, ...r.changes],
        durationMs: acc.durationMs + r.durationMs,
      }),
      {
        pairId: `publish-${nodeId}`,
        direction: SyncDirection.OneWay,
        timestamp: Date.now(),
        filesCreated: 0,
        filesUpdated: 0,
        filesDeleted: 0,
        filesSkipped: 0,
        conflicts: [],
        changes: [],
        durationMs: 0,
      } as SyncResult,
    );
  }

  // -----------------------------------------------------------------------
  // IConfigRepo — Peek Node Config
  // -----------------------------------------------------------------------

  async peekNodeConfig<T = unknown>(nodeId: string, path: string): Promise<T> {
    this.assertNotDisposed();
    const filePath = configKeyToFilePath(path);
    const fullPath = `${NODES_DIR}/${nodeId}${filePath}`;
    try {
      const raw = await this.cachedFS.readFile(fullPath);
      return this.serializer.deserialize(toUint8Array(raw), fullPath) as T;
    } catch {
      throw new Error(`Node config not found: ${nodeId}${path}`);
    }
  }

  // -----------------------------------------------------------------------
  // IConfigRepo — Sync Management
  // -----------------------------------------------------------------------

  async flush(): Promise<SyncResult[]> {
    this.assertNotDisposed();
    // defer 模式下副本可能还在后台建对：等它完成，否则 flush 会跑在 0 个 pair 上。
    if (this.replicaSetupPromise) {
      try { await this.replicaSetupPromise; } catch { /* never rejects */ }
    }
    // Wait for background initial sync if still running — prevents
    // concurrent syncEngine.syncAll() calls which could cause race conditions.
    if (this.initialSyncPromise) {
      await this.initialSyncPromise;
      this.initialSyncPromise = null;
    }
    // 0. 先把远端墓碑合并进来（无节流）：priority 高于「本地有什么」。
    try {
      await this.prefetchReplicaTombstones();
    } catch (err) {
      log.warn('[ConfigRepo] flush tombstone prefetch failed:', err);
    }
    // 1. Process tombstones: delete actual files on all replicas
    await this.processTombstones();
    // 1b. 「空引导副本」不允许覆盖远端既有拓扑（见 healEmptyBootstrapDescriptors）
    await this.healEmptyBootstrapDescriptors();
    // 2. Run normal sync (syncs data files + tombstone files)
    const resultsMap = await this.syncEngine.syncAll();
    // Invalidate tombstone cache — sync may have pulled new tombstones from remote
    this.invalidateTombstoneCache();
    // 3. Post-sync dedup: sync may have pulled duplicate backend descriptors
    //    from remote. Re-run readAllBackendDescriptors to detect and remove
    //    any duplicates that arrived via sync, then process their tombstones
    //    so the deletion propagates back to remote.
    await this.readAllBackendDescriptors();
    await this.processTombstones();
    // 4. Update tombstone confirmations + GC
    await this.updateTombstoneConfirmations();
    await this.gcTombstones();
    // 5. 等挂起的冲突归档落盘：冲突事件是同步过程中抛出的，归档是异步副作用，
    //    不 await 的话 `flush()` 返回时 `listConflicts()` 还看不到刚发生的冲突。
    await this.drainConflictArchives();
    // Clear cache — flush is complete, next read should fetch fresh data
    this.invalidateTombstoneCache();
    return Array.from(resultsMap.values());
  }

  // -----------------------------------------------------------------------
  // Tombstone (Deletion Tracking)
  // -----------------------------------------------------------------------

  /**
   * Write the tombstone record for `path` under `.meta/tombstones/`.
   * Records only metadata — it never creates the deleted path locally, and the
   * legacy `/.meta/.deleted/` archive is neither read nor written.
   *
   * `type: 'directory'` 表示这是一条目录墓碑：应用时按整棵树清理。
   */
  private async writeTombstoneFor(path: string, type?: TombstoneType): Promise<void> {
    const normalizedPath = normalizeTombstonePath(path);
    const tombstonePath = tombstonePathFor(normalizedPath, TOMBSTONES_DIR);
    // 幂等：同一条目标已经有「仍在保留期内」的同型墓碑、且目标确实不在本地，
    // 就不重写。重写只会刷新 `.meta/tombstones/*` 的 mtime，让同步引擎当成
    // 一次 `changed file` → 仓库里多一次无信息量的 Create 提交。重复删同一批
    // 早已不存在的旧路径（每次页面加载一次的遗留清理）正是这类写的来源。
    if (await this.hasActiveTombstone(normalizedPath, tombstonePath, type)) return;
    const tombstone: TombstoneMeta = {
      path: normalizedPath,
      deletedAt: Date.now(),
      deletedBy: this.primaryBackendId,
      confirmedBy: [this.primaryBackendId],
      ...(type ? { type } : {}),
    };
    const tombstoneBytes = new TextEncoder().encode(serializeTombstone(tombstone));
    await this.ensureDir(tombstonePath);
    await writeFileOverwrite(this.cachedFS, tombstonePath, tombstoneBytes);
  }

  /**
   * 目标路径是否已有一条「有效、且还没到期」的墓碑。
   *
   * 「有效」按 `isTombstoneRetentionElapsed` 判断（`deletedAt` 非法的老墓碑不算，
   * 那种情况必须重写成新时间）。目标又出现在本地时也返回 false：这时旧
   * `deletedAt` 已经不能作为「这次删除」的基准，必须覆盖。
   */
  private async hasActiveTombstone(
    normalizedPath: string,
    tombstonePath: string,
    type?: TombstoneType,
  ): Promise<boolean> {
    let existing: TombstoneMeta | undefined;
    try {
      const raw: any = await this.cachedFS.readFile(tombstonePath);
      const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array);
      const parsed = parseTombstoneFile(text, normalizedPath);
      existing = parsed.tombstones.find(
        (t) => normalizeTombstonePath(t.path) === normalizedPath,
      );
    } catch {
      return false; // 没有墓碑 / 读不到 → 按「需要写」处理
    }
    if (!existing) return false;
    if ((existing.type ?? null) !== (type ?? null)) return false;
    if (isTombstoneRetentionElapsed(existing)) return false;
    return !(await this.pathExistsOnBackend(this.cachedFS, normalizedPath));
  }

  /**
   * Delete a file and write a tombstone so the deletion propagates
   * to all backends instead of being treated as "missing file → re-create".
   */
  async deleteFile(path: string): Promise<void> {
    this.assertNotDisposed();
    const normalizedPath = normalizeTombstonePath(path);

    // 目录：写一条「目录墓碑」，不再为树里每个文件各写一条。
    // 应用墓碑时按树清理（`purgePathOnBackend`），因此：
    // - 不需要枚举目录（省掉 N 次 readdir/stat，以及 N 次后端往返）；
    // - 远端独有的孩子也一并被清理，不会因"本地没看见"而漏删；
    // - `.keep` / `.keep.mtime` 占位在按树清理里被显式删除，不必单独建墓碑。
    //
    // 仅在任一表面（本地缓存或副本后端）上确实是目录时才走目录墓碑：路径只
    // 以文件形式存在时（或所有表面都 stat 失败）仍按单文件墓碑处理。
    const surfaces: NamedTreeFS[] = [{ label: 'local-cache', fs: this.cachedFS }];
    for (const [id, replica] of this.replicaBackends) {
      surfaces.push({ label: id, fs: replica.instance as TreeFS });
    }

    if (await isDirectoryAny(surfaces, normalizedPath)) {
      await this.writeTombstoneFor(normalizedPath, 'directory');
      // 本地也按树清理（含隐藏占位）：目录墓碑只记录"这棵树被删了"，实际的
      // 删除动作在本地与各副本上都要发生一次。
      await this.purgePathOnBackend(this.cachedFS, normalizedPath);
      this.invalidateTombstoneCache();
      this.schedulePostDeleteSync();
      log.log(`[ConfigRepo] deleteFile(directory): ${normalizedPath} (single directory tombstone)`);
      return;
    }

    // 1. Write tombstone (new `.meta/tombstones` + legacy mirror for one cycle)
    await this.writeTombstoneFor(normalizedPath);

    // 2. Delete the actual file on primary
    try {
      await this.cachedFS.unlink(normalizedPath);
    } catch {
      // File may already be gone — tombstone is still valid
    }

    // 3. Also delete the version sidecar if it exists
    const versionPath = versionPathFor(normalizedPath);
    if (versionPath) {
      try {
        await this.cachedFS.unlink(versionPath);
      } catch { /* no version file */ }
    }

    // 3b. Best-effort: drop the backend-internal mtime sidecar from the local
    // primary as well (older builds leaked `<file>.mtime` into it, and a stale
    // sidecar would outlive its data file forever). Remote backends delete it
    // inside their own remove() path.
    if (!isMtimeSidecar(normalizedPath)) {
      try {
        await this.cachedFS.unlink(`${normalizedPath}.mtime`);
      } catch { /* no sidecar */ }
    }

    log.log(`[ConfigRepo] deleteFile: ${normalizedPath} (tombstone at ${tombstonePathFor(normalizedPath)})`);
    // Invalidate cache — a new tombstone was written
    this.invalidateTombstoneCache();

    // 4. Trigger a background sync to propagate the tombstone immediately.
    // Without this, the tombstone sits locally until the next poll interval
    // (default 30 min) or manual flush. During that window, zen-fs-sync's
    // onChange could fire and resurrect the file from a remote replica.
    // The preSyncHook on each sync pair will processTombstones() before
    // the snapshot comparison runs, preventing resurrection.
    this.schedulePostDeleteSync();
  }

  /**
   * Background sync scheduled after a deleteFile() call.
   * Uses a short debounce to coalesce multiple rapid deletions.
   * If a sync is already in progress, the next poll will pick up the tombstone.
   */
  private postDeleteSyncTimer?: ReturnType<typeof setTimeout>;
  private schedulePostDeleteSync(): void {
    if (this.postDeleteSyncTimer) {
      clearTimeout(this.postDeleteSyncTimer);
    }
    this.postDeleteSyncTimer = setTimeout(() => {
      this.postDeleteSyncTimer = undefined;
      if (this.disposed) return;
      // syncAll() on each pair triggers preSyncHook → processTombstones
      // before the snapshot comparison, then postSyncHook for confirmation/GC.
      this.syncEngine.syncAll().catch((err) => {
        log.warn('[ConfigRepo] post-delete sync failed:', err);
      });
    }, 500); // 500ms debounce — coalesce rapid deletions
  }

  /**
   * Read all tombstones from the primary backend.
   * Results are cached within a flush() cycle to avoid redundant reads.
   */
  private async readTombstones(): Promise<TombstoneMeta[]> {
    // Return cached result if available
    if (this.tombstoneCache !== null) {
      return this.tombstoneCache;
    }
    this.tombstoneCache = await readTombstonesFromFs(this.cachedFS, (message) => log.warn(message));
    this.refreshSyncExclusions(this.tombstoneCache);
    return this.tombstoneCache;
  }

  /**
   * 把当前墓碑路径同步到同步排除表。
   *
   * 排除表与各同步对共享同一个数组实例（zen-fs-sync 在每次检测时实时读取
   * `filter.excludePrefixes`），所以这里原地更新即可生效。
   */
  private refreshSyncExclusions(tombstones: TombstoneMeta[]): void {
    // 只清墓碑部分：永久排除项（身份文件）必须保留，否则身份会重新进入内容同步。
    this.tombstoneExcludePrefixes.length = ConfigRepo.PERMANENT_SYNC_EXCLUSIONS.length;
    const add = (target: string) => {
      this.tombstoneExcludePrefixes.push(target, `${target}/`);
    };
    for (const tombstone of tombstones) {
      if (!tombstone.path) continue;
      add(tombstone.path);
      // 目录墓碑的 `${path}/` 前缀是故意加的：整棵树已被删除，保留期内任何
      // 子路径都不参与同步（否则远端残留会被逐文件拉回来）。
      //
      // 文件墓碑的 `<path>/` 前缀匹配不到任何真实路径，加与不加等价。
      //
      // 注意：这里**不能**为 `.keep` 占位墓碑额外排除其父目录 —— 那样会把该
      // 目录下的真实数据一并挡在同步之外（表现为快照只看到寥寥几个文件、深层
      // data 永远传不上去）。空目录被重建是无害的；丢数据才是致命的。
    }
  }

  /** Invalidate the tombstone cache — call after tombstones are modified. */
  private invalidateTombstoneCache(): void {
    this.tombstoneCache = null;
  }

  /**
   * 把各副本上的墓碑合并进本地，必须早于本轮的快照比对。
   *
   * 为什么需要它：墓碑文件本身也是被同步的文件，一个节点在「拿到墓碑」之前
   * 就已经跑完了 preSyncHook —— 这时它本地没有该路径的墓碑，同步就会把自己
   * 那份陈旧副本当成「本地新增」推回远端（BiDirectional + source-wins），
   * 删除被复活。只靠墓碑文件被同步拉下来，永远慢半拍。
   *
   * 所以在每轮同步之前先只读地把副本上的 `.meta/tombstones/` 合并到本地：
   * 合并完成后排除表立刻生效，随后的 processTombstones() 会把本地陈旧副本
   * 一并清掉，同步再不会把它推上去。
   *
   * @param minIntervalMs 节流间隔（0 = 立即执行）。preSyncHook 传 60s。
   */
  /**
   * 把每个副本实例（L3）的视图对齐到当前远端。
   *
   * 走的是后端已有的 `createSnapshot()`（`SyncableFS` 契约方法，同步引擎每个
   * 周期本来就要调它）：它无条件取整棵树，因此不会被读路径上的新鲜度 TTL 挡住。
   * 一轮只做一次、按实例去重——判定过程会对每个墓碑逐面 stat，若把刷新放进判定
   * 内部，请求数就是「墓碑数 × 副本数」。
   *
   * 没有 `createSnapshot` 的后端（纯本地库）退化为 no-op。
   */
  private async refreshReplicaSurfaces(reason: string): Promise<void> {
    if (this.disposed || this.replicaBackends.size === 0) return;
    const seen = new Set<unknown>();
    for (const [replicaId, replica] of this.replicaBackends) {
      const instance = replica?.instance as any;
      if (!instance || seen.has(instance)) continue;
      seen.add(instance);
      if (typeof instance.createSnapshot !== 'function') continue;
      try {
        await instance.createSnapshot('/');
      } catch (err) {
        log.warn(`[ConfigRepo] align replica ${replicaId} (${reason}) failed:`, err);
      }
    }
  }

  private async prefetchReplicaTombstones(minIntervalMs = 0): Promise<void> {
    if (this.disposed || this.replicaBackends.size === 0) return;
    const now = Date.now();
    if (minIntervalMs > 0 && now - this.lastTombstonePrefetchAt < minIntervalMs) return;
    this.lastTombstonePrefetchAt = now;

    let local: TombstoneMeta[];
    try {
      local = await this.readTombstones();
    } catch {
      return;
    }
    const byPath = new Map<string, TombstoneMeta>(local.map((t) => [t.path, t]));
    let changed = false;

    // 副本实例（L3）的目录列表来自它自己的内存索引，那是在它 ready() 时建的一次
    // 快照。挂载之后别处 push 上来的墓碑，索引里根本没有，readTombstonesFromFs()
    // 的 readdir 自然看不见 —— 于是「远端已有墓碑」这条路永远走不通。
    // 这里在读取前走一次 createSnapshot('/')（同步引擎每周期本来就会调），把视图
    // 对齐到当前远端，后面 processTombstones() 的 stat 也才拿到同一批事实。
    // 一轮只对齐一次（函数内部按实例去重），不要放进 per-replica 循环里。
    try {
      await this.refreshReplicaSurfaces('tombstone prefetch');
    } catch (err) {
      log.warn('[ConfigRepo] align replicas before tombstone prefetch failed:', err);
    }

    for (const [replicaId, replica] of this.replicaBackends) {
      let remote: TombstoneMeta[];
      try {
        remote = await readTombstonesFromFs(replica.instance as any, (message) =>
          log.warn(`[ConfigRepo] prefetch tombstones (${replicaId}): ${message}`));
      } catch (err) {
        log.warn(`[ConfigRepo] prefetch tombstones from ${replicaId} failed:`, err);
        continue;
      }

      for (const tombstone of remote) {
        if (!tombstone.path) continue;
        const tombstonePath = tombstonePathFor(tombstone.path, TOMBSTONES_DIR);
        const prev = byPath.get(tombstone.path);

        // 本地没有 → 直接补一条（远端删除意图比本地副本更权威）。
        if (!prev) {
          byPath.set(tombstone.path, tombstone);
          try {
            await this.ensureDir(tombstonePath);
            await writeFileOverwrite(
              this.cachedFS,
              tombstonePath,
              new TextEncoder().encode(serializeTombstone(tombstone)),
            );
            changed = true;
          } catch (err) {
            log.warn(`[ConfigRepo] prefetch tombstone write failed for ${tombstone.path}:`, err);
          }
          continue;
        }

        // 已有 → 合并确认集合，保留更早的 deletedAt（更早的删除才是真正的删除）。
        const merged: TombstoneMeta = {
          ...prev,
          deletedAt: Math.min(prev.deletedAt, tombstone.deletedAt),
          confirmedBy: Array.from(new Set([...prev.confirmedBy, ...tombstone.confirmedBy])),
        };
        // 同一路径既有文件墓碑又有目录墓碑时，目录墓碑语义更强。
        if (isDirectoryTombstone(tombstone) && !isDirectoryTombstone(prev)) {
          merged.type = 'directory';
        }
        const dirty =
          merged.deletedAt !== prev.deletedAt ||
          merged.confirmedBy.length !== prev.confirmedBy.length ||
          (merged.type === 'directory' && prev.type !== 'directory');
        if (!dirty) continue;
        byPath.set(tombstone.path, merged);
        try {
          await writeFileOverwrite(
            this.cachedFS,
            tombstonePath,
            new TextEncoder().encode(serializeTombstone(merged)),
          );
          changed = true;
        } catch (err) {
          log.warn(`[ConfigRepo] prefetch tombstone merge failed for ${tombstone.path}:`, err);
        }
      }
    }

    if (changed) {
      // 墓碑集合变了 → 排除表必须立刻重建，否则本轮同步仍会放过这些路径。
      this.invalidateTombstoneCache();
      await this.readTombstones();
      log.log('[ConfigRepo] prefetchReplicaTombstones: merged remote tombstones');
    }
  }

  /**
   * 写入成功即撤销该路径（及其被删祖先目录）上的墓碑。
   *
   * 墓碑表达的是「删除意图」，而同一路径被重新写入是更强的意图。只靠
   * `isPathRecreatedAfterTombstone` 的 mtime 判定要等到下一轮 tombstone pass 才
   * 解除排除表：这段窗口里新写入既进不了同步，又可能在 process 里被再删一次。
   * 因此在写入路径上即时撤销，并立即刷新排除表。
   */
  private async clearTombstonesForWrite(filePath: string): Promise<void> {
    let tombstones: TombstoneMeta[];
    try {
      tombstones = await this.readTombstones();
    } catch {
      return;
    }
    const normalized = normalizeTombstonePath(filePath);
    const affected = tombstones.filter((t) => {
      if (!t.path) return false;
      if (t.path === normalized) return true;
      // 祖先目录墓碑：写入其子路径意味着该子树被重新建立，整树删除不再成立。
      return isDirectoryTombstone(t) && normalized.startsWith(`${t.path}/`);
    });
    if (affected.length === 0) return;

    for (const tombstone of affected) {
      try {
        await this.cachedFS.unlink(tombstonePathFor(tombstone.path, TOMBSTONES_DIR));
      } catch {
        /* 墓碑已不存在 —— 结果等价 */
      }
    }
    this.invalidateTombstoneCache();
    await this.readTombstones();
    log.log(
      `[ConfigRepo] cleared ${affected.length} tombstone(s) on write: ${normalized}`,
    );
  }

  /**
   * 判定墓碑目标路径是否在删除之后被重新创建。
   *
   * 墓碑表达的是「删除意图」，但删除之后同一路径完全可能被再次写入。同步类工具
   * 的锁文件（`.sync.lock`）就是每轮「删除 → 重建」；若把墓碑当作永久否决权，
   * 这个路径会被每一轮 sync 反复删除，表现为「刚写进去 1 秒后就消失」、锁永远拿
   * 不到、深层目录刚建就没了。
   *
   * 判定依据是文件 mtime 晚于 `deletedAt`：写入必然刷新 mtime，因此 mtime 比删除
   * 时刻新就意味着这条墓碑已经被写操作撤销。
   */
  private async isPathRecreatedAfterTombstone(
    tombstone: TombstoneMeta,
  ): Promise<boolean | undefined> {
    const surfaces: NamedTreeFS[] = [{ label: 'local-cache', fs: this.cachedFS as TreeFS }];
    for (const [id, replica] of this.replicaBackends) {
      surfaces.push({ label: id, fs: replica.instance as TreeFS });
    }

    const isDirTombstone = isDirectoryTombstone(tombstone);
    // 三态：true = 确认重建（撤销墓碑）；false = 确认未重建（继续删）；
    // undefined = 有 surface 读不到，无法判断 —— 此时**不能**当作「未重建」，
    // 否则副本一次 429 / 网络抖动就会让刚恢复的目录被整棵删掉。
    let unknown = false;
    for (const surface of surfaces) {
      if (isDirTombstone) {
        // 目录自身的 mtime 不可信：GiteeFS 建索引时把所有条目（含目录）的
        // mtimeMs 都写成 Date.now()，stat() 又只对普通文件回填真实 mtime。
        // 于是「删除前就存在的旧目录」在页面重挂载后会被误判成「删除后重建」，
        // 目录墓碑被提前撤销、远端残留永远删不掉。这里只看其下数据项的 mtime。
        const result = await this.dirHasEntryNewerThan(
          surface.fs,
          tombstone.path,
          tombstone.deletedAt,
        );
        if (result === true) return true;
        if (result === undefined) unknown = true;
        continue;
      }
      let mtimeMs: number;
      try {
        const inode = await surface.fs.stat(tombstone.path);
        mtimeMs = Number((inode as any)?.mtimeMs ?? 0);
      } catch (err) {
        // 只有「不存在」才算这个表面没有重建证据；读失败是「不知道」。
        if (!isNotFoundError(err)) unknown = true;
        continue;
      }
      if (mtimeMs > tombstone.deletedAt + TOMBSTONE_RECREATE_SKEW_MS) return true;
    }
    return unknown ? undefined : false;
  }

  /**
   * 目录墓碑专用：目录下是否存在「删除之后写入」的真实数据项。
   *
   * 只递归看普通文件，不看目录 inode 的 mtime；`.keep` / `.mtime` / `.version`
   * 这些后端元数据每轮同步都可能被重写，不能当作重建证据。目录里只剩占位
   * 文件时返回 false —— 那属于待清理残留，不是用户重建。
   */
  private async dirHasEntryNewerThan(
    fs: any,
    dirPath: string,
    deletedAt: number,
    depth = 0,
  ): Promise<boolean | undefined> {
    let names: string[];
    try {
      names = await fs.readdir(dirPath);
    } catch (err) {
      // 「目录不存在」⇒ 肯定不是重建（正常删除传播走这条）。
      // 其它错误（限流 / 网络 / 权限）⇒ 读不到，返回 undefined，调用方不得据此删除。
      return isNotFoundError(err) ? false : undefined;
    }
    let unknown = false;
    for (const name of names) {
      const childPath = `${dirPath}/${name}`;
      if (this.isBackendMetadataPath(childPath)) continue;
      let inode: any;
      try {
        inode = await fs.stat(childPath);
      } catch (err) {
        if (!isNotFoundError(err)) unknown = true;
        continue;
      }
      const childIsDir =
        typeof inode?.isDirectory === 'function'
          ? inode.isDirectory()
          : !!(inode && ((inode.mode ?? 0) & 0o170000) === 0o040000);
      if (childIsDir) {
        if (depth < 4) {
          const result = await this.dirHasEntryNewerThan(fs, childPath, deletedAt, depth + 1);
          if (result === true) return true;
          if (result === undefined) unknown = true;
        }
        continue;
      }
      if (Number(inode?.mtimeMs ?? 0) > deletedAt + TOMBSTONE_RECREATE_SKEW_MS) return true;
    }
    return unknown ? undefined : false;
  }

  /** 后端内部元数据：不作为「删除后重建」的证据。 */
  private isBackendMetadataPath(filePath: string): boolean {
    return (
      filePath.endsWith('/.keep') ||
      isMtimeSidecar(filePath) ||
      filePath.endsWith('.version')
    );
  }

  /**
   * Before sync: for each tombstone, delete the actual file on all replicas.
   * This prevents bi-directional sync from copying the file back.
   *
   * Before calling unlink() on each backend, we check exists() first.
   * This avoids sending wasteful DELETE requests (or GET-then-404) to
   * remote backends when the file was already removed on a previous cycle.
   * Local backends (IndexedDB) are cheap to check, so the guard is
   * effectively free for them.
   */
  private async processTombstones(): Promise<void> {
    // 墓碑文件可能在本进程缓存建立之后才落盘（另一台设备的墓碑刚同步下来、
    // 调用方直接写了墓碑文件、上一轮 prefetch 刚合并完……）。沿用旧缓存会让
    // 这一轮直接空转 —— 既不清文件，也不撤销已重建的墓碑。每一轮都按磁盘现状
    // 重新读一次，这个读是本地的、很便宜。
    this.invalidateTombstoneCache();
    const tombstones = await this.readTombstones();
    // 每轮重置：`.mtime` 侧车对部分后端不可见，只能用本轮 unlink 结果确认。
    this.tombstoneConfirmations.clear();
    if (tombstones.length === 0) return;

    // 判定前把副本实例（L3）的索引对齐到当前分支头。陈旧索引会让
    // `isPathRecreatedAfterTombstone()` 的 stat / readdir 读到删除前的旧快照，
    // 把「已经重建」误判成「没重建」，进而把用户刚恢复的数据删掉。
    await this.refreshReplicaSurfaces('tombstone pass');

    let processed = 0;
    let alreadyDeleted = 0;
    let unresolved = 0;
    // 目标路径在删除之后被重建 → 墓碑已被撤销，需要真正删掉墓碑文件。
    const expired: TombstoneMeta[] = [];

    for (const tombstone of tombstones) {
      // `.mtime` sidecars and `.keep` placeholders are backend-internal and
      // hidden from the backend's index (GiteeFS keeps them in its SHA cache
      // only), so `exists()` returns false even when the blob is still on the
      // remote. Attempt the unlink unconditionally for them — that is what
      // removes `<dir>/.keep.mtime` / `<dir>/.keep`. Otherwise a hidden
      // placeholder would be "confirmed gone" without ever being deleted, the
      // tombstone would be GC'd, and the empty directory would reappear on the
      // next pull.
      const isKeepPlaceholder =
        tombstone.path === '/.keep' || tombstone.path.endsWith('/.keep');
      const forceDelete = isMtimeSidecar(tombstone.path) || isKeepPlaceholder;
      // 目录墓碑没有对应的版本记录；其它逻辑与文件墓碑一致（清理入口本身按树）。
      const isDirTombstone = isDirectoryTombstone(tombstone);
      const tVersionPath = forceDelete || isDirTombstone ? null : versionPathFor(tombstone.path);

      // 用户写操作撤销了删除意图：该路径在删除之后又被写入（例如 `.sync.lock`
      // 每轮删了再建）。此时必须保留文件并让墓碑过期，否则每轮 sync 都会把它删掉。
      // `.mtime` / `.keep` 是后端内部元数据，不适用此语义，仍按删除处理。
      //
      // 判定是三态的：`undefined` 表示有副本/本地缓存读不到（限流、网络失败、
      // 缓存陈旧），无法确认是否被重建。这种情况本轮**不做任何删除**，墓碑原样
      // 保留，下一轮重新判定。把「读不到」当成「没重建」会直接删掉刚恢复的目录。
      const recreated = forceDelete ? false : await this.isPathRecreatedAfterTombstone(tombstone);
      if (recreated === true) {
        expired.push(tombstone);
        continue;
      }
      if (recreated === undefined) {
        unresolved++;
        log.warn(
          `[ConfigRepo] tombstone deferred: ${tombstone.path} — re-creation state unknown ` +
            `(a surface could not be read), skipping this round`,
        );
        continue;
      }

      // 侧车墓碑（`<file>.mtime` / `<file>.version` / `<file>.version.mtime`）只在
      // 其数据文件也已被删除时才该清理。数据文件仍然存在 = 这个侧车是"仍在用的
      // 元数据"：每轮都先 DELETE、随后由同步/写入路径重建，会形成
      // delete → create 的提交抖动（Gitee 上还会因读侧滞后撞 400）。
      // 这里改为不动它：内容需要更新时由写入路径直接 PUT 覆写。
      const sidecarOwner = sidecarOwnerPath(tombstone.path);
      const isKeepSidecar = sidecarOwner === '/.keep' || (sidecarOwner?.endsWith('/.keep') ?? false);
      const liveSidecarCandidate = sidecarOwner !== null && !isKeepSidecar;

      // 1. 本地主存储：清掉可能被重建的残留（目录按树删，含 `.keep` 占位）。
      if (forceDelete) {
        if (!(liveSidecarCandidate && await this.pathExistsOnBackend(this.cachedFS, sidecarOwner!))) {
          try { await this.cachedFS.unlink(tombstone.path); processed++; } catch { /* 已不存在 */ }
        }
      } else {
        const existedOnPrimary = await this.pathExistsOnBackend(this.cachedFS, tombstone.path);
        const gone = await this.purgePathOnBackend(this.cachedFS, tombstone.path);
        if (gone) { if (existedOnPrimary) processed++; else alreadyDeleted++; }
        else unresolved++;
        if (tVersionPath) await this.purgePathOnBackend(this.cachedFS, tVersionPath);
      }

      // 2. 所有副本：同样按树清理；只有确认不存在才记录"已确认"。
      for (const [replicaId, replica] of this.replicaBackends) {
        let gone: boolean;
        if (forceDelete) {
          if (liveSidecarCandidate && await this.pathExistsOnBackend(replica.instance, sidecarOwner!)) {
            // 数据文件仍在 → 侧车仍在被使用，保留（不再 DELETE 后重建）。
            gone = true;
            alreadyDeleted++;
          } else {
            // `.mtime` 侧车对 exists() 不可见，unlink 成功（或明确报"不存在"）
            // 才算确认删除。
            try { await replica.instance.unlink(tombstone.path); gone = true; }
            catch (err) { gone = isNotFoundError(err); }
            if (gone) processed++;
          }
        } else {
          const existed = await this.pathExistsOnBackend(replica.instance, tombstone.path);
          gone = await this.purgePathOnBackend(replica.instance, tombstone.path);
          if (gone) { if (existed) processed++; else alreadyDeleted++; }
          if (tVersionPath) await this.purgePathOnBackend(replica.instance, tVersionPath);
        }

        if (gone) {
          let confirmed = this.tombstoneConfirmations.get(tombstone.path);
          if (!confirmed) {
            confirmed = new Set<string>();
            this.tombstoneConfirmations.set(tombstone.path, confirmed);
          }
          confirmed.add(replicaId);
        } else {
          // 副本仍持有该路径（哪怕只剩 `.keep` / `.keep.mtime`）：
          // 墓碑必须保留，等下一轮继续清理。
          unresolved++;
          log.warn(
            `[ConfigRepo] tombstone kept: ${tombstone.path} still present on replica ${replicaId}`,
          );
        }
      }
    }

    // 已失效的墓碑必须真正从存储里删除：墓碑路径会进入 sync 排除列表
    // （refreshSyncExclusions），留在原地的墓碑会让该路径永久不参与同步。
    if (expired.length > 0) {
      for (const tombstone of expired) {
        try {
          await this.cachedFS.unlink(tombstonePathFor(tombstone.path, TOMBSTONES_DIR));
        } catch {
          /* 已不存在 */
        }
      }
      this.invalidateTombstoneCache();
      // 立即重建缓存以刷新 sync 排除列表，否则本轮 sync 仍会跳过这些路径。
      await this.readTombstones();
      log.log(
        `[ConfigRepo] processTombstones: expired ${expired.length} tombstone(s) — path recreated after deletion`,
      );
    }

    if (processed > 0 || alreadyDeleted > 0 || unresolved > 0) {
      log.log(
        `[ConfigRepo] processTombstones: ${tombstones.length} tombstone(s), ` +
        `${processed} deleted, ${alreadyDeleted} already gone, ${unresolved} unresolved`,
      );
    }
  }

  /**
   * 删除墓碑目标在某个后端上的全部残留。
   *
   * 目录不能直接 unlink（会抛 EISDIR）。旧实现把这个异常当成"已被并发删除"
   * 而继续推进确认，墓碑随后被 GC；但副本上的占位目录仍然存在，下一次同步
   * 就把它当作远端内容拉回本地，形成空壳复活。
   *
   * 这里按树清理：
   * 1. 强制删掉 `.keep` / `.keep.mtime` 占位（部分后端把 `.keep` 隐藏在索引里，
   *    readdir 看不到，只能按路径直接删）；
   * 2. 递归清理可见子项；
   * 3. rmdir（后端不支持目录时退回 unlink）。
   *
   * @returns 是否确认该路径已不存在；清理失败返回 false，墓碑必须保留。
   */
  private async purgePathOnBackend(fs: any, targetPath: string): Promise<boolean> {
    let isDir = false;
    try {
      const stat = await fs.stat(targetPath);
      isDir = typeof stat?.isDirectory === 'function'
        ? stat.isDirectory()
        : !!(stat && ((stat.mode ?? 0) & 0o170000) === 0o040000);
    } catch {
      // stat 失败：路径可能本就不存在，也可能后端不支持 stat。
      if (!(await this.pathExistsOnBackend(fs, targetPath))) return true;
    }

    if (!isDir) {
      try { await fs.unlink(targetPath); } catch { /* 可能已被删除 */ }
      return !(await this.pathExistsOnBackend(fs, targetPath));
    }

    for (const placeholder of [`${targetPath}/.keep`, `${targetPath}/.keep.mtime`]) {
      try { await fs.unlink(placeholder); } catch { /* 不存在或后端不支持 */ }
    }
    let children: string[] = [];
    try { children = await fs.readdir(targetPath); } catch (err) {
      // 枚举失败要区分两种：「目录不存在」说明本来就没东西了，可以继续；
      // 其它错误（限流 / 网络 / 后端索引陈旧导致的意外）说明我们**看不到**目录
      // 内容，此时不能 rmdir 之后还报「已清干净」—— 那会让墓碑被当成已处理，
      // 而远端文件其实还在，从此没人清理，墓碑也就永远撤不掉。
      if (!isNotFoundError(err)) return false;
    }
    for (const child of children) {
      await this.purgePathOnBackend(fs, `${targetPath}/${child}`);
    }
    try { await fs.rmdir(targetPath); } catch {
      try { await fs.unlink(targetPath); } catch { /* 仍存在 */ }
    }
    if (await this.pathExistsOnBackend(fs, targetPath)) {
      // 目录还在（多半是占位文件又出现）：再清一次占位后判定失败。
      for (const placeholder of [`${targetPath}/.keep`, `${targetPath}/.keep.mtime`]) {
        try { await fs.unlink(placeholder); } catch { /* ignore */ }
      }
      try { await fs.rmdir(targetPath); } catch { /* ignore */ }
      return !(await this.pathExistsOnBackend(fs, targetPath));
    }
    return true;
  }

  /** 后端无关的存在性判断：优先 exists()，否则退化为 stat()。 */
  private async pathExistsOnBackend(fs: any, path: string): Promise<boolean> {
    if (typeof fs?.exists === 'function') {
      try { return !!(await fs.exists(path)); } catch { return false; }
    }
    try { await fs.stat(path); return true; } catch { return false; }
  }

  /**
   * Safe existence check — returns false on any error instead of throwing.
   * Used by processTombstones to avoid unnecessary unlink() calls.
   */
  private async safeExists(fs: any, path: string): Promise<boolean> {
    try {
      // Gather diagnostic info about the fs object
      const ctorName = fs?.constructor?.name ?? typeof fs;
      const hasExists = typeof fs?.exists === 'function';
      const hasStat = typeof fs?.stat === 'function';
      const innerBackend = fs?.inner?.constructor?.name;
      const innerBackendName = fs?.inner?.backendName;
      const directBackendName = fs?.backendName;
      const backendLabel = innerBackendName ?? directBackendName ?? innerBackend ?? ctorName;

      log.log(`[TOMB-TRACE] safeExists(${path}): fs type=${ctorName} backend=${backendLabel} hasExists=${hasExists} hasStat=${hasStat} inner=${innerBackend ?? 'N/A'}`);

      if (hasExists) {
        log.log(`[TOMB-TRACE] safeExists(${path}): → calling fs.exists() [backend=${backendLabel}]`);
        const result = await fs.exists(path);
        log.log(`[TOMB-TRACE] safeExists(${path}): ← fs.exists() [backend=${backendLabel}] → ${result}`);
        return result;
      }
      // Fallback: try stat() — if it throws, the file doesn't exist
      log.log(`[TOMB-TRACE] safeExists(${path}): no exists(), calling fs.stat() [backend=${backendLabel}]`);
      await fs.stat(path);
      log.log(`[TOMB-TRACE] safeExists(${path}): ← fs.stat() [backend=${backendLabel}] → OK (exists)`);
      return true;
    } catch (err: any) {
      const errCode = err?.code ?? err?.status ?? '';
      const errName = err?.constructor?.name ?? '';
      log.log(`[TOMB-TRACE] safeExists(${path}): ← ERROR ${errName} ${errCode} ${err?.message ?? err}`);
      return false;
    }
  }

  /** Public wrapper for processTombstones — used by createConfigRepo. */
  async processTombstonesPublic(): Promise<void> {
    await this.processTombstones();
  }

  /**
   * Delete leaked `.mtime` sidecar files from the local primary backend
   * (IndexedDB on browser, Folder on Node).
   *
   * Sidecars are produced by backends that keep a precise mtime out-of-band
   * (RemoteStorage, Gitee…). Once one is copied into the local primary it is
   * never removed: zen-fs-sync skips `.mtime` paths on both sides, so it is
   * invisible to sync, and every walk warns about the leak.
   *
   * Only the local primary is scanned — replica sidecars are live metadata of
   * the backend that owns them and must be left alone.
   *
   * @param options.root Scan only this subtree (default `/`).
   * @param options.dryRun List the sidecars without deleting them.
   */
  async purgeMtimeSidecars(options?: PurgeMtimeOptions): Promise<MtimePurgeResult> {
    this.assertNotDisposed();
    const result = await purgeMtimeSidecars(this.cachedFS, options);
    if (result.removed.length > 0) {
      log.log(
        `[ConfigRepo] purged ${result.removed.length} .mtime sidecar(s) from local primary` +
        (options?.dryRun ? ' (dry run)' : ''),
        result.removed,
      );
    }
    if (result.failed.length > 0) {
      log.warn(`[ConfigRepo] failed to purge ${result.failed.length} .mtime sidecar(s):`, result.failed);
    }
    return result;
  }

  /**
   * Delete leaked `.keep` placeholders from the local primary backend.
   *
   * Backends that cannot store empty directories (Gitee, RemoteStorage…) keep a
   * directory alive with an internal `.keep` placeholder. Older builds copied
   * those backend-internal files into the local primary, where sync ignores
   * them — so they linger forever. `/.meta/backends/.keep` (intentional) is
   * protected and never removed.
   *
   * @param options.root Scan only this subtree (default `/`).
   * @param options.dryRun List the placeholders without deleting them.
   */
  async purgeKeepFiles(options?: PurgeKeepOptions): Promise<KeepPurgeResult> {
    this.assertNotDisposed();
    const result = await purgeKeepFiles(this.cachedFS, options);
    if (result.removed.length > 0) {
      log.log(
        `[ConfigRepo] purged ${result.removed.length} .keep placeholder(s) from local primary` +
        (options?.dryRun ? ' (dry run)' : ''),
        result.removed,
      );
    }
    if (result.failed.length > 0) {
      log.warn(`[ConfigRepo] failed to purge ${result.failed.length} .keep placeholder(s):`, result.failed);
    }
    return result;
  }

  /**
   * Build a resumable legacy-sidecar migration over the local primary.
   *
   * Callers that must not block startup (the browser tier dashboard) get this
   * cursor and drive `step(budget)` from idle time; walking every directory
   * eagerly costs thousands of IDB transactions on the local backend.
   */
  createVersionMigrationCursor(marker?: VersionMigrationMarker): VersionMigrationCursor {
    this.assertNotDisposed();
    const replicas = [...this.replicaBackends.values()].map((r) => ({
      unlink: (p: string) => r.syncable.unlink(p),
    }));
    return createVersionSidecarMigration(this.cachedFS, { replicas, marker });
  }

  /**
   * Migrate legacy `.x.version` sidecars (old dotfile naming) to the new
   * `<name>.version` naming. Renames local sidecars (preserving content/history)
   * and deletes the residual legacy copy from every replica backend so sync
   * does not pull it back. Best-effort: failures are logged, never thrown.
   *
   * Runs the cursor to completion. Idle schedulers should call
   * `createVersionMigrationCursor()` and step it instead.
   */
  async migrateLegacyVersionSidecars(marker?: VersionMigrationMarker): Promise<VersionMigrationResult> {
    const cursor = this.createVersionMigrationCursor(marker);
    let step = await cursor.step(Number.POSITIVE_INFINITY);
    while (!step.done) step = await cursor.step(Number.POSITIVE_INFINITY);
    const result: VersionMigrationResult = {
      renamed: step.renamed,
      deleted: step.deleted,
      remoteDeleted: step.remoteDeleted,
      failed: step.failed,
    };
    if (result.renamed.length > 0) {
      log.log(
        `[ConfigRepo] migrated ${result.renamed.length} legacy version sidecar(s) to new naming`,
        result.renamed,
      );
    }
    if (result.deleted.length > 0) {
      log.log(
        `[ConfigRepo] removed ${result.deleted.length} orphaned legacy version sidecar(s)`,
        result.deleted,
      );
    }
    if (result.remoteDeleted.length > 0) {
      log.log(
        `[ConfigRepo] removed ${result.remoteDeleted.length} remote residual legacy version sidecar(s)`,
      );
    }
    if (result.failed.length > 0) {
      log.warn(`[ConfigRepo] failed to migrate ${result.failed.length} legacy version sidecar(s):`, result.failed);
    }
    return result;
  }

  /**
   * Perform a full sync + dedup cycle without the watch snapshot cache.
   * Used by createConfigRepo to pull remote-only files (like duplicate
   * backend descriptors) that watch()'s initial snapshot would skip.
   */
  async initialSyncAndDedup(): Promise<void> {
    this.syncEngine.unwatchAll();
    // 首次同步同样遵守「空引导副本只升不降」：否则启动那一刻就会把远端拓扑抹平。
    await this.healEmptyBootstrapDescriptors();
    // 启动时先把远端墓碑拉平（无节流），再让首轮 syncAll 做快照比对：
    // 顺序反了的话，本地陈旧副本会被当成「新增」推回远端，删除被复活。
    try {
      await this.prefetchReplicaTombstones();
      await this.processTombstones();
    } catch (err) {
      log.warn('[ConfigRepo] initial tombstone prefetch failed:', err);
    }
    await this.syncEngine.syncAll();
    await this.readAllBackendDescriptors();
    await this.processTombstones();
    this.syncEngine.watchAll();
  }

  /**
   * Start the initial sync + dedup cycle in the background.
   * `flush()` and `dispose()` will await this promise if it hasn't
   * completed yet, preventing concurrent syncEngine operations.
   */
  startBackgroundSync(): void {
    this.initialSyncPromise = this.initialSyncAndDedup()
      .then(() => {
        log.log('[ConfigRepo] Background initial sync complete');
      })
      .catch((err) => {
        log.error('[ConfigRepo] Background initial sync failed:', err);
      })
      .finally(() => {
        this.initialSyncPromise = null;
      });
  }

  /**
   * After sync: mark each tombstone as confirmed by replicas where the target
   * path was actually verified absent.
   *
   * 旧实现把所有副本无条件写进 confirmedBy，只要有一轮同步跑过就认为
   * "所有副本都删干净了"。但副本可能因为网络/后端限制删除失败，或只剩
   * `.keep` / `.keep.mtime` 占位目录；墓碑一旦被 GC，下一轮同步就把残留
   * 当作远端内容拉回本地。现在只确认 processTombstones 本轮真正清干净的副本。
   */
  private async updateTombstoneConfirmations(): Promise<void> {
    const tombstones = await this.readTombstones();
    if (tombstones.length === 0) return;

    let modified = 0;
    for (const tombstone of tombstones) {
      let changed = false;
      const confirmedReplicas = this.tombstoneConfirmations.get(tombstone.path);
      for (const replicaId of this.replicaBackends.keys()) {
        if (tombstone.confirmedBy.includes(replicaId)) continue;
        if (!confirmedReplicas?.has(replicaId)) continue;
        tombstone.confirmedBy.push(replicaId);
        changed = true;
      }
      // Only rewrite when the confirmation set actually changed — otherwise we
      // would re-touch the tombstone's mtime every cycle and feed the sync
      // engine a spurious "changed file", causing needless MTIME NORMALIZE churn
      // until the tombstone is eventually GC'd.
      if (changed) {
        try {
          const bytes = new TextEncoder().encode(serializeTombstone(tombstone));
          const tombstonePath = tombstonePathFor(tombstone.path, TOMBSTONES_DIR);
          if (await this.safeExists(this.cachedFS, tombstonePath)) {
            await this.cachedFS.writeFile(tombstonePath, bytes);
          }
          modified++;
        } catch { /* ignore write error */ }
      }
    }

    log.log(`[ConfigRepo] updateTombstoneConfirmations: ${modified} tombstone(s) updated`);
    // Invalidate cache — tombstones were modified (confirmedBy updated)
    if (modified > 0) this.invalidateTombstoneCache();
  }

  /**
   * 墓碑路径是否已在所有副本上确认不存在。
   *
   * `.mtime` 侧车与 `.keep` 占位对部分后端不可见（`exists()` 恒为 false），
   * 因此只能相信本轮 `processTombstones` 的 unlink 结果；其余路径在 GC 前
   * 现场复核一次，避免"确认之后副本又把残留带了回来"。
   *
   * 任一位置仍存在就返回 false —— 墓碑必须保留，直到真正删干净。
   */
  private async allReplicasConfirmAbsent(path: string): Promise<boolean> {
    const confirmed = this.tombstoneConfirmations.get(path);
    const hiddenPlaceholder = isMtimeSidecar(path) || path === '/.keep' || path.endsWith('/.keep');
    if (hiddenPlaceholder) {
      for (const replicaId of this.replicaBackends.keys()) {
        if (!confirmed?.has(replicaId)) return false;
      }
      return true;
    }

    for (const [, replica] of this.replicaBackends) {
      if (await this.pathExistsOnBackend(replica.instance, path)) return false;
    }
    return true;
  }

  /**
   * GC: remove tombstones where all backends in backends.json have confirmed.
   *
   * Tombstones are deleted from ALL backends (local + replicas), not just
   * the local IndexedDB. If we only deleted locally, the sync engine would
   * see them as "created on target" and copy them back every cycle — causing
   * an infinite loop of copy → GC → copy → GC.
   */
  private async gcTombstones(): Promise<void> {
    const tombstones = await this.readTombstones();
    if (tombstones.length === 0) return;

    // Only require confirmation from the replica backends. The implicit local
    // primary is the origin of the deletion and is never expected to appear in
    // confirmedBy as a *replica*; getBackends() also lists it (and any
    // non-replica descriptors), which made `every()` unsatisfiable and left
    // tombstones alive forever — re-touched (mtime=now) on every sync cycle and
    // feeding the sync engine spurious MTIME NORMALIZE churn.
    const allBackendIds = [...this.replicaBackends.keys()];

    let keptByRetention = 0;
    for (const tombstone of tombstones) {
      // 保留期内不回收。GC 的「确认」只覆盖本实例配置的副本后端，覆盖不到其它
      // 设备/标签页里仍然留着的文件；墓碑提前消失，滞后端就会把旧文件持续推回
      // 后端（复活），而且写回的 mtime 还可能反过来把墓碑判成「已撤销」。
      if (!isTombstoneRetentionElapsed(tombstone)) {
        keptByRetention++;
        continue;
      }
      // 不能只看历史 confirmedBy：某副本可能在上一次确认之后又把路径/占位目录
      // 带了回来。GC 前必须逐个副本复核"当前确实不存在"。
      const allConfirmed = await this.allReplicasConfirmAbsent(tombstone.path);
      if (allConfirmed) {
        const tombstonePath = tombstonePathFor(tombstone.path, TOMBSTONES_DIR);

        // Delete tombstone on local primary
        try {
          await this.cachedFS.unlink(tombstonePath);
        } catch { /* already gone */ }

        // Delete tombstone on all replicas — prevents the sync engine
        // from re-copying them back on the next cycle.
        for (const [, replica] of this.replicaBackends) {
          if (await this.safeExists(replica.instance, tombstonePath)) {
            try {
              await replica.instance.unlink(tombstonePath);
            } catch { /* race */ }
          }
        }

        log.log(`[ConfigRepo] gcTombstones: removed ${tombstonePath} (all ${allBackendIds.length} backends confirmed)`);
      }
    }
    if (keptByRetention > 0) {
      log.log(`[ConfigRepo] gcTombstones: kept ${keptByRetention} tombstone(s) within retention window`);
    }
  }

  /**
   * Sync .meta/ files (backends.json) to all replica backends.
   *
   * This ensures the backend topology is available on every replica, enabling
   * any program that connects to any backend to discover the full topology.
   *
   * Called automatically by createConfigRepo() after setupSync().
   */
  async syncMetaToReplicas(): Promise<void> {
    this.assertNotDisposed();
    // Instead of directly writing to replicas (which bypasses the sync engine),
    // trigger the sync engine to sync all pending changes immediately.
    // The sync engine performs hash-based change detection, only transfers
    // changed files, and handles conflicts properly.
    const results = await this.flush();
    for (const result of results) {
      log.log(
        `[ConfigRepo] syncMetaToReplicas: ${result.pairId} ` +
        `+${result.filesCreated}/~${result.filesUpdated}/-${result.filesDeleted} ` +
        `skip:${result.filesSkipped} ${result.durationMs}ms`,
      );
    }
  }

  getSyncStatuses(): Map<string, SyncPairStatus> {
    this.assertNotDisposed();
    return this.syncEngine.getStatusAll();
  }

  /**
   * Subscribe to sync-pair events (`sync:end` / `sync:error`). Returns an
   * unsubscribe function. Handlers run after the existing state bookkeeping,
   * so `getSyncStatuses()` is already up to date when they fire.
   */
  onSyncEvent(handler: (event: SyncGroupSyncEvent) => void): () => void {
    this.syncEventHandlers.add(handler);
    return () => { this.syncEventHandlers.delete(handler); };
  }

  private emitSyncEvent(event: SyncGroupSyncEvent): void {
    for (const handler of this.syncEventHandlers) {
      try {
        handler(event);
      } catch (err) {
        log.warn(`[ConfigRepo] sync event handler failed:`, err);
      }
    }
  }

  /**
   * Per-backend sync state. Includes replica descriptors that failed to connect
   * (they have no sync pair, so they never show up in getSyncStatuses()).
   */
  getBackendSyncStates(): Map<string, BackendSyncState> {
    this.assertNotDisposed();
    return new Map(this.backendStates);
  }

  /**
   * 记录一次建实例进展（供 UI 显示「预载 318/532」）。
   *
   * 只更新 progress 字段，不碰 pairId / error：建成功时随后的 `backendStates.set`
   * 会整条覆盖，失败时会带上 error。判成功/失败的口径不受影响。
   */
  private recordBackendProgress(backendId: string, info: BackendProgress): void {
    const current = this.backendStates.get(backendId) ?? { backendId };
    this.backendStates.set(backendId, {
      ...current,
      progress: { ...info, at: Date.now() },
    });
  }

  /**
   * Mirror per-pair `sync:error` into `getBackendSyncStates()`.
   *
   * `SyncEngine.syncAll()` catches per-pair exceptions and substitutes an empty
   * result, so a failed replica otherwise only shows up as a missing
   * `lastResult`. Recording the real error lets callers report the actual
   * status (401/403/404/timeout) instead of guessing "remote unreachable or
   * invalid credentials".
   */
  private trackSyncErrors(backendId: string, pairId: string): void {
    this.syncEngine.on(pairId, 'sync:error', (event) => {
      const error = event.error;
      const message = error instanceof Error ? error.message : String(error ?? 'sync failed');
      this.backendStates.set(backendId, {
        backendId,
        pairId,
        error: {
          message,
          timestamp: Date.now(),
        },
      });
      this.emitSyncEvent({
        type: 'sync:error',
        groupKind: 'config',
        groupId: this.groupId,
        backendId,
        pairId,
        timestamp: event.timestamp ?? Date.now(),
        error: message,
      });
    });
    this.syncEngine.on(pairId, 'sync:end', (event) => {
      const current = this.backendStates.get(backendId);
      if (current?.error) this.backendStates.set(backendId, { backendId, pairId });
      this.emitSyncEvent({
        type: 'sync:end',
        groupKind: 'config',
        groupId: this.groupId,
        backendId,
        pairId,
        timestamp: event.timestamp ?? Date.now(),
        result: event.result,
      });
    });
  }

  /** Registered replica backend descriptors (excludes the implicit local primary). */
  listBackends(): AppDataBackendDescriptor[] {
    this.assertNotDisposed();
    return this.backendDescriptorCache.map((desc) =>
      this.pausedBackendIds.has(desc.id) ? { ...desc, paused: true } : { ...desc },
    );
  }

  /** 配置组的权威后端列表（`.meta/backends/`），与 `listBackends()` 相同。 */
  listDeclaredBackends(): AppDataBackendDescriptor[] {
    return this.listBackends();
  }

  // -----------------------------------------------------------------------
  // Pause / resume a backend on THIS device
  // -----------------------------------------------------------------------

  /**
   * 读 `.meta/local/paused-backends.json`（幂等，只读一次）。
   *
   * 文件不存在或坏掉一律按「没有暂停」处理：暂停是省事的开关，不是数据正确性
   * 的一部分，读不出来不该把整个连接卡死。
   */
  private async loadPausedBackends(): Promise<void> {
    if (this.pausedStateLoaded) return;
    this.pausedStateLoaded = true;
    try {
      const raw = await this.cachedFS.readFile(PAUSED_BACKENDS_FILE);
      const text = new TextDecoder().decode(toUint8Array(raw));
      const parsed = JSON.parse(text) as { ids?: unknown };
      if (Array.isArray(parsed?.ids)) {
        for (const id of parsed.ids) {
          if (typeof id === 'string' && id) this.pausedBackendIds.add(id);
        }
      }
      if (this.pausedBackendIds.size > 0) {
        log.log(`[ConfigRepo] paused backends on this device: ${[...this.pausedBackendIds].join(',')}`);
      }
    } catch (err) {
      if (!isNotFoundError(err)) {
        log.warn('[ConfigRepo] failed to read paused-backends.json, assuming none paused:', err);
      }
    }
  }

  /** 落盘暂停清单（本地事实，`.meta/local/` 已在同步排除表里）。 */
  private async savePausedBackends(): Promise<void> {
    try {
      await ensureParentDir(this.cachedFS as any, PAUSED_BACKENDS_FILE);
      const body = JSON.stringify(
        { schemaVersion: 1, ids: [...this.pausedBackendIds].sort() },
        null,
        2,
      );
      await writeFileOverwrite(this.cachedFS as any, PAUSED_BACKENDS_FILE, body);
    } catch (err) {
      log.warn('[ConfigRepo] failed to persist paused-backends.json:', err);
    }
  }

  /**
   * 暂停 / 恢复某个后端在本机的同步。见 `SyncGroupHandle.setBackendPaused`。
   *
   * 暂停 = 把副本从 `replicaBackends` 挪到 `pausedReplicas` + `engine.pausePair`，
   * 因此该后端既不会发请求，也不会被墓碑/清单/元数据那几套流程碰到。
   * 恢复 = 挪回去 + `resumePair` + 立刻全量对账 + 重新 watch；
   * 如果本机启动时就因为暂停而没建过 pair，走 `setupReplica()` 重新接上。
   */
  async setBackendPaused(id: string, paused: boolean): Promise<void> {
    this.assertNotDisposed();
    if (id === LOCAL_IDB_BACKEND_ID) {
      throw new Error('Cannot pause the local primary backend');
    }
    await this.loadPausedBackends();

    const known = this.backendDescriptorCache.some((b) => b.id === id)
      || this.replicaBackends.has(id)
      || this.pausedReplicas.has(id);
    if (!known) {
      throw new Error(`Backend "${id}" not found`);
    }

    if (paused) {
      if (this.pausedBackendIds.has(id)) return;
      this.pausedBackendIds.add(id);
      // 先落盘：宁可多一次写，也不要「崩在中间 → 重启后照常同步」。
      await this.savePausedBackends();

      const replica = this.replicaBackends.get(id);
      if (replica) {
        this.syncEngine.pausePair(replica.pairId);
        this.replicaBackends.delete(id);
        this.pausedReplicas.set(id, replica);
        this.backendStates.set(id, { backendId: id });
      }
      log.log(`[ConfigRepo] backend "${id}" paused on this device`);
      return;
    }

    if (!this.pausedBackendIds.has(id)) return;
    this.pausedBackendIds.delete(id);
    await this.savePausedBackends();

    const replica = this.pausedReplicas.get(id);
    if (replica) {
      this.pausedReplicas.delete(id);
      this.replicaBackends.set(id, replica);
      this.syncEngine.resumePair(replica.pairId);
      this.backendStates.set(id, { backendId: id, pairId: replica.pairId });
      // 恢复即对账：resume() 已清掉旧快照，这一轮会把暂停期间的差异整个比一遍。
      try {
        await this.syncEngine.sync(replica.pairId);
      } catch (err) {
        log.warn(`[ConfigRepo] resume sync for "${id}" failed:`, err);
      }
      this.syncEngine.watch(replica.pairId);
      log.log(`[ConfigRepo] backend "${id}" resumed, full reconcile done`);
      return;
    }

    // 本机启动时它还是暂停的 → 没有 pair。按原描述符重新接一次。
    const desc = this.backendDescriptorCache.find((b) => b.id === id);
    if (!desc) return;
    await this.setupReplica(desc.id, desc.type, desc.options, desc.description);
    log.log(`[ConfigRepo] backend "${id}" resumed by reconnecting (no pair existed)`);
  }

  /** Update the config-sync group's display name only. */
  async rename(name: string): Promise<void> {
    this.assertNotDisposed();
    const descriptor = await this.updateConfigSyncGroupDescriptor({ name });
    this.name = descriptor.name;
  }

  // -----------------------------------------------------------------------
  // IConfigRepo — Conflict Management
  // -----------------------------------------------------------------------

  async resolveConflict(conflictId: string, mergedContent: unknown): Promise<void> {
    this.assertNotDisposed();

    // New layout first, legacy `.meta/.conflicts` as a one-cycle fallback.
    let metaPath: string | null = null;
    let archive: ConflictArchive | null = null;
    for (const dir of [CONFLICTS_DIR, LEGACY_CONFLICTS_DIR]) {
      const candidate = `${dir}/${conflictId}`;
      try {
        const raw = await this.cachedFS.readFile(candidate);
        archive = JSON.parse(new TextDecoder().decode(toUint8Array(raw)) as string) as ConflictArchive;
        metaPath = candidate;
        break;
      } catch { /* try next layout */ }
    }
    if (!metaPath || !archive) {
      throw new Error(`Failed to resolve conflict ${conflictId}: archive not found`);
    }

    try {
      const configPath = archive.conflictPath;
      const bytes = this.serializer.serialize(mergedContent, configPath);
      await this.cachedFS.writeFile(configPath, bytes);

      const author = `${this.appId}/${this.nodeId}`;
      const version = await incrementVersion(
        this.fullFS,
        configPath,
        bytes,
        author,
      );
      await this.writeVersionSidecar(configPath, version);

      // Save resolved content as a separate backup file
      const conflictDir = metaPath.substring(0, metaPath.lastIndexOf('/'));
      const resolvedBackupPath = `${conflictDir}/resolved`;
      const resolvedBytes = typeof mergedContent === 'string'
        ? new TextEncoder().encode(mergedContent)
        : new TextEncoder().encode(JSON.stringify(mergedContent, null, 2));
      await this.cachedFS.writeFile(resolvedBackupPath, resolvedBytes);

      // Update metadata with resolved backup path
      archive.resolvedBackupPath = `./resolved`;
      await this.cachedFS.writeFile(
        metaPath,
        new TextEncoder().encode(JSON.stringify(archive, null, 2)),
      );
    } catch (err) {
      throw new Error(`Failed to resolve conflict ${conflictId}: ${err}`);
    }
  }

  async listConflicts(): Promise<ConflictArchive[]> {
    this.assertNotDisposed();
    // 刚发生的冲突可能还在归档中：先等落盘，避免调用方看到「同步报了冲突但列表为空」。
    await this.drainConflictArchives();

    const archives: ConflictArchive[] = [];
    const seen = new Set<string>();
    for (const dir of [CONFLICTS_DIR, LEGACY_CONFLICTS_DIR]) {
      let entries: string[];
      try {
        entries = await this.cachedFS.readdir(dir);
      } catch {
        continue; // directory doesn't exist yet
      }
      for (const entry of entries) {
        if (seen.has(entry)) continue;
        // Each conflict is a directory containing meta.json
        const metaPath = `${dir}/${entry}/meta.json`;
        try {
          const raw = await this.cachedFS.readFile(metaPath);
          const archive = JSON.parse(
            new TextDecoder().decode(toUint8Array(raw)),
          );
          seen.add(entry);
          // 以目录名作为 `conflictId`：meta.json 是历史产物（早期版本没写 id），
          // 列表调用方（UI / readConflictBackup）需要它才能定位备份文件。
          archives.push({ ...archive, conflictId: archive.conflictId ?? entry });
        } catch {
          // Skip entries without valid meta.json
        }
      }
    }
    return archives.sort((a, b) => a.timestamp - b.timestamp);
  }

  async readConflictBackup(conflictId: string, fileType: 'source' | 'target' | 'resolved'): Promise<string> {
    this.assertNotDisposed();

    for (const dir of [CONFLICTS_DIR, LEGACY_CONFLICTS_DIR]) {
      const conflictDir = `${dir}/${conflictId}`.replace(/\/meta\.json$/, '');
      try {
        const raw = await this.cachedFS.readFile(`${conflictDir}/${fileType}`);
        return new TextDecoder().decode(toUint8Array(raw));
      } catch { /* try next layout */ }
    }
    throw new Error(`Conflict backup not found: ${conflictId}/${fileType}`);
  }

  // -----------------------------------------------------------------------
  // IConfigRepo — Lifecycle
  // -----------------------------------------------------------------------

  async dispose(): Promise<void> {
    if (this.disposed) return;
    // 后台建对可能还在跑：等它结束再拆，避免往已销毁的 syncEngine 上挂 pair。
    if (this.replicaSetupPromise) {
      try { await this.replicaSetupPromise; } catch { /* never rejects */ }
    }
    // Wait for background initial sync if still running
    if (this.initialSyncPromise) {
      await this.initialSyncPromise;
      this.initialSyncPromise = null;
    }
    this.disposed = true;
    this.syncEventHandlers.clear();
    // Clear post-delete sync timer
    if (this.postDeleteSyncTimer) {
      clearTimeout(this.postDeleteSyncTimer);
      this.postDeleteSyncTimer = undefined;
    }
    if (this.descriptorPushTimer) {
      clearTimeout(this.descriptorPushTimer);
      this.descriptorPushTimer = undefined;
    }
    this.syncEngine.dispose();

    for (const [_id, replica] of this.replicaBackends) {
      // 池化实例只交还引用；引用归零时池负责 dispose，避免拆掉别的 repo 在用的连接。
      if (replica.shared) {
        await replica.shared.release();
      } else if (replica.instance?.dispose) {
        await replica.instance.dispose();
      }
    }
    this.replicaBackends.clear();
    // 暂停的副本也连着远端，一样要交还实例。
    for (const [_id, replica] of this.pausedReplicas) {
      if (replica.shared) {
        await replica.shared.release();
      } else if (replica.instance?.dispose) {
        await replica.instance.dispose();
      }
    }
    this.pausedReplicas.clear();

    for (const [_id, group] of this.appDataGroups) {
      await group.dispose();
    }
    this.appDataGroups.clear();
    this.configCache.clear();
  }

  // -----------------------------------------------------------------------
  // Internal — Setup
  // -----------------------------------------------------------------------

  /** 当前副本准备结果（不等待）。 */
  private collectReplicaSetupSummary(): ReplicaSetupSummary {
    const failed: ReplicaSetupSummary['failed'] = [];
    for (const [backendId, state] of this.backendStates) {
      if (state.error) failed.push({ backendId, error: state.error.message });
    }
    return {
      ready: Array.from(this.replicaBackends.keys()),
      skipped: Array.from(this.skippedBackends, ([backendId, reason]) => ({ backendId, reason })),
      failed,
    };
  }

  /** 副本后台准备的结果。未开启 defer 时立即 resolve。永不 reject。 */
  whenReplicasReady(): Promise<ReplicaSetupSummary> {
    if (this.replicaSetupPromise) return this.replicaSetupPromise;
    return Promise.resolve(this.replicaSetupSummary ?? this.collectReplicaSetupSummary());
  }

  /**
   * 后台建对：`connect()` 只做探测 + 本地初始化，副本的 createBackend /
   * 归属校验 / addPair 全部放在这里。
   *
   * 关键点：**校验完成前不建任何 pair**，因此不存在「pair 已存在但还没校验」
   * 的冲突窗口，也不需要给同步加闸门；首同步与 watch 在 pair 建好之后才启动。
   */
  startReplicaSetupInBackground(
    backends: BackendDescriptor[],
    primaryBackendId: string,
    pollIntervalMs?: number,
    prefetchedRemote?: ConfigRepoOptions['prefetchedRemote'],
    opts?: {
      migrateVersionSidecars?: boolean;
      /** 本地持久化的「已迁移完」标记；有标记时不再遍历整棵树。 */
      versionMigrationMarker?: VersionMigrationMarker;
      /** 交给调用方的空闲调度器驱动；不传则在这里同步跑完（旧行为）。 */
      scheduleVersionMigration?: (cursor: VersionMigrationCursor) => void;
    },
  ): Promise<ReplicaSetupSummary> {
    if (this.replicaSetupPromise) return this.replicaSetupPromise;

    this.replicaSetupPromise = (async (): Promise<ReplicaSetupSummary> => {
      if (this.disposed) return { ready: [], skipped: [], failed: [] };
      try {
        await this.setupSync(backends, primaryBackendId, pollIntervalMs, prefetchedRemote);
      } catch (err) {
        log.error('[ConfigRepo] background replica setup failed:', err);
      }

      // 旧版 `.x.version` 侧车迁移（只在 defer 模式下放到这里，先有副本才谈得上远端清理）。
      // 浏览器传了空闲调度器时只交出 cursor，不在启动路径上走树。
      if (opts?.migrateVersionSidecars) {
        try {
          const cursor = this.createVersionMigrationCursor(opts.versionMigrationMarker);
          if (opts.scheduleVersionMigration) {
            opts.scheduleVersionMigration(cursor);
          } else {
            await this.migrateLegacyVersionSidecars(opts.versionMigrationMarker);
          }
        } catch (err) {
          log.warn('[ConfigRepo] background version sidecar migration failed:', err);
        }
      }

      if (this.disposed) {
        this.replicaSetupSummary = this.collectReplicaSetupSummary();
        return this.replicaSetupSummary;
      }

      // 建好对之后才启动首同步 + watch，避免 watch 快照把首同步跳掉。
      if (this.replicaCount > 0) {
        this.startBackgroundSync();
        this.syncMetaToReplicas().catch((err) => {
          log.error('[ConfigRepo] background syncMetaToReplicas failed:', err);
        });
      }

      this.replicaSetupSummary = this.collectReplicaSetupSummary();
      log.log(
        `[ConfigRepo] background replica setup done: ready=${this.replicaSetupSummary.ready.join(',') || '(none)'} `
        + `skipped=${this.replicaSetupSummary.skipped.length} failed=${this.replicaSetupSummary.failed.length}`,
      );
      return this.replicaSetupSummary;
    })();

    // 防止未处理的 rejection（内部已 catch，这里只是保险）。
    this.replicaSetupPromise.catch(() => {});
    return this.replicaSetupPromise;
  }

  async setupSync(
    backends: BackendDescriptor[],
    primaryBackendId: string,
    pollIntervalMs?: number,
    prefetchedRemote?: ConfigRepoOptions['prefetchedRemote'],
  ): Promise<void> {
    log.log(`[ConfigRepo] setupSync: ${backends.length} backends, primary=${primaryBackendId} pollInterval=${pollIntervalMs ?? 'default'}ms`);

    // 本机暂停的后端：连实例都不建，零网络请求。
    await this.loadPausedBackends();

    // 先把权威描述符读进缓存。如果**所有**后端都暂停了，下面不会走到任何
    // reconcile 分支，缓存是空的话 UI 就一个后端都看不到 —— 连「已暂停」
    // 都没得显示，用户也就没法点恢复。
    try {
      await this.readAllBackendDescriptors();
    } catch (err) {
      log.warn('[ConfigRepo] setupSync: preloading backend descriptors failed:', err);
    }

    const wanted: BackendDescriptor[] = [];
    const seenIds = new Set<string>();
    for (const desc of backends) {
      if (desc.id === primaryBackendId) continue;
      if ((desc as any).enabled === false) {
        log.log(`[ConfigRepo] Skipping disabled replica: ${desc.id}`);
        continue;
      }
      if (this.pausedBackendIds.has(desc.id)) {
        log.log(`[ConfigRepo] Skipping paused replica (this device only): ${desc.id}`);
        this.backendStates.set(desc.id, { backendId: desc.id });
        continue;
      }
      if (seenIds.has(desc.id)) {
        log.warn(`[ConfigRepo] Duplicate backend id "${desc.id}" in setupSync input — using the first entry`);
        continue;
      }
      seenIds.add(desc.id);
      wanted.push(desc);
    }

    // 阶段 1：并发建实例、并发做归属校验。
    // 每个副本的远端身份读互不依赖，原来串行执行会让延迟相加；
    // connect() 已经探测过的那个后端（type+options 相同）直接复用描述符，
    // 省掉同一次连接里的第二次 group.json 读取。
    const prepared = new Map<string, { instance: any; shared: SharedBackendHandle }>();
    await Promise.all(wanted.map(async (desc) => {
      log.log(`[ConfigRepo] Creating replica backend: id=${desc.id}, type=${desc.type}`);
      let handle: SharedBackendHandle | undefined;
      try {
        // 共享池：admin 与各 app 的 repo 只要读的是同一条后端（type + 语义参数
        // 相同），就复用同一个实例 —— 树索引、内容缓存、commit 探测都只有一份。
        const pending = acquireSharedBackend(
          { type: desc.type, options: await this.resolveConfigBackendOptions(desc) },
          { onProgress: (info) => this.recordBackendProgress(desc.id, info) },
        );
        try {
          // 建实例按「无进展」判死：慢但一直在下载的仓库不再被定长超时判死。
          handle = await withProgressWatchdog(() => pending, {
            what: `副本 ${desc.id} 创建实例`,
            idleMs: REPLICA_IDLE_TIMEOUT_MS,
            hardCapMs: REPLICA_HARD_CAP_MS,
          });
        } catch (err) {
          // 超时后实例可能还会建出来：等它出来再交还引用，避免从池里漏一条。
          void pending.then((late) => late.release()).catch(() => { /* 创建已失败 */ });
          throw err;
        }
        const instance = handle.instance;

        // 同步边界：远端根属于另一个同步组时**不建同步对**（跨组永不同步）。
        const prefetched = prefetchedDescriptorFor(desc, prefetchedRemote);
        const owner = await withRequestTimeout(
          this.bindBackendIdentity(instance, desc.id, prefetched),
          REMOTE_REQUEST_TIMEOUT_MS,
          `副本 ${desc.id} 归属校验`,
        );
        if (owner === 'conflict') {
          await handle.release();
          return;
        }
        prepared.set(desc.id, { instance, shared: handle });
      } catch (err: any) {
        // 超时/失败后实例可能已经建出来，清掉，避免留一个悬挂的后端。
        try { await handle?.release(); } catch { /* best effort */ }
        log.error(`[ConfigRepo] Failed to create replica ${desc.id} (${desc.type}):`, err);
        this.backendStates.set(desc.id, {
          backendId: desc.id,
          error: {
            message: err instanceof Error ? err.message : String(err),
            timestamp: Date.now(),
          },
        });
      }
    }));

    // 阶段 1.5：串行地把清单和每个远端对齐，再建同步对。
    //
    // 清单不参与文件同步（在 PERMANENT_SYNC_EXCLUSIONS 里），所以「远端有哪些
    // 后端」只能在这里读回来。串行执行：多个后端同时往同一份本地清单上写，
    // 后写的会覆盖先写的。
    for (const desc of wanted) {
      const entry = prepared.get(desc.id);
      if (!entry) continue;
      await this.reconcileManifestWith(entry.instance, desc.id);
    }

    // 阶段 2：按描述符顺序建同步对（addPair 是同步操作，顺序不影响结果）。
    for (const desc of wanted) {
      const entry = prepared.get(desc.id);
      if (!entry) continue;
      try {
        const instance = entry.instance;

        // Wrap replica with CachedFileSystem when caching is enabled.
        // This avoids redundant network reads on Gitee/RemoteStorage backends
        // by caching content + revision tokens (ETag / Git blob SHA) in IndexedDB.
        // The local IndexedDB primary is NOT cached (it's already local storage).
        let fsInstance = instance;
        if (this.cacheOptions) {
          const { wrapWithCache } = await import('./cache-wrapper');
          fsInstance = wrapWithCache(instance, desc.id, this.cacheOptions);
          log.log(`[ConfigRepo] Replica ${desc.id} wrapped with CachedFileSystem (store=${this.cacheOptions.storeType ?? 'IdbCacheStore'})`);
        }

        const syncable = backendToSyncableFS(fsInstance, `${desc.type}(${desc.id})`);

        // Create sync pair with tombstone hooks.
        // preSyncHook: processTombstones() deletes real files on replicas
        //   BEFORE sync runs, so zen-fs-sync doesn't resurrect them via
        //   snapshot comparison (especially after restart when in-memory
        //   snapshots are lost).
        // postSyncHook: sync may have pulled new tombstones from remote.
        //   Re-process tombstones and update confirmations.
        //   NOTE: gcTombstones() is intentionally NOT called here — GC
        //   only happens in flush() to give tombstones time to propagate
        //   to all replicas across multiple sync cycles. Running GC in
        //   every postSyncHook would delete tombstones before offline
        //   replicas have a chance to see them.
        const pair = this.syncEngine.addPair(
          this.fullFS,
          syncable,
          {
            direction: SyncDirection.BiDirectional,
            conflictStrategy: 'source-wins' as any,
            pollIntervalMs,
            // 本地侧快照缓存键（每个 pair 唯一）：本地库只由本程序写入，
            // 用「rev + 变更日志」增量更新快照，避免每轮全量 walk 一遍。
            snapshotKey: `cfg:${desc.id}`,
            // 墓碑未清理前排除被删路径：副本残留（含 `.keep` 占位）不会被当成
            // "远端新增"再拉回本地。
            filter: this.syncFilter,
            preSyncHook: async () => {
              try {
                this.invalidateTombstoneCache();
                // 先合并远端墓碑，再按合并后的删除意图清理本地/副本残留。
                // 不这样做的话，本轮同步会把「本地有、远端已被删」的陈旧副本
                // 当成新增推回去（manifest 里没有墓碑就先跑快照比对）。
                await this.prefetchReplicaTombstones(TOMBSTONE_PREFETCH_INTERVAL_MS);
                this.invalidateTombstoneCache();
                await this.processTombstones();
              } catch (err) {
                log.warn('[ConfigRepo] preSyncHook processTombstones failed:', err);
              }
            },
            postSyncHook: async () => {
              try {
                this.invalidateTombstoneCache();
                await this.processTombstones();
                await this.updateTombstoneConfirmations();
              } catch (err) {
                log.warn('[ConfigRepo] postSyncHook tombstone processing failed:', err);
              }
            },
          },
          '/',
        );

        this.replicaBackends.set(desc.id, {
          instance: fsInstance,
          syncable,
          pairId: pair.pairId,
          shared: entry.shared,
        });
        this.backendStates.set(desc.id, { backendId: desc.id, pairId: pair.pairId });

        // 这个副本真的连上了：把它的凭据回填到同端点的历史重复描述符，
        // 免得下一次「读时去重保留最早那份」又选中一个失效 token。
        void this.backfillDuplicateBackendCredentials(desc).catch((err) => {
          log.warn('[ConfigRepo] backfill duplicate backend credentials failed:', err);
        });

        // Register conflict handler
        const conflictHandler: SyncEventHandler = (event: SyncEvent) => {
          this.trackConflictArchive(event);
        };
        this.syncEngine.on(pair.pairId, 'conflict', conflictHandler);
        this.trackSyncErrors(desc.id, pair.pairId);

        // NOTE: Do NOT call watch() here. watch() triggers buildInitialSnapshots()
        // which caches a merged (source ∪ target) snapshot WITHOUT actually
        // syncing files. This causes subsequent syncAll() to see "unchanged"
        // and skip, leaving remote-only files (like duplicate backend
        // descriptors) un-pulled. The caller (createConfigRepo) will do an
        // initial sync first, then call watchAll().

        log.log(`[ConfigRepo] Replica ${desc.id} created, sync pair=${pair.pairId}`);
      } catch (err: any) {
        log.error(`[ConfigRepo] Failed to create replica ${desc.id} (${desc.type}):`, err);
        this.backendStates.set(desc.id, {
          backendId: desc.id,
          error: {
            message: err instanceof Error ? err.message : String(err),
            timestamp: Date.now(),
          },
        });
      }
    }

    log.log(`[ConfigRepo] setupSync complete. Replicas:`, Array.from(this.replicaBackends.keys()));
    log.log(`[ConfigRepo] Sync statuses:`, this.getSyncStatuses());
  }

  // -----------------------------------------------------------------------
  // Internal — Persistence
  // -----------------------------------------------------------------------

  /** Write version sidecar for a config file (no-op for .version files). */
  private async writeVersionSidecar(configPath: string, version: VersionMeta): Promise<void> {
  	const vPath = versionPathFor(configPath);
  	if (!vPath) return;
  	// Skip the write if the stored sidecar already records the same content
  	// hash. This prevents redundant PUTs to remote backends when the config
  	// data is unchanged (incrementVersion already returns the previous record
  	// in that case, so the hashes match). readVersion goes through fullFS
  	// (local-first), so this is a cheap local check that saves a network write.
  	try {
  		const existing = await readVersion(this.fullFS, vPath);
  		if (existing && existing.hash === version.hash) {
  			log.log('[ConfigRepo] skip version sidecar (hash unchanged):', vPath);
  			return;
  		}
  	} catch {
  		// No existing sidecar (or unreadable) — proceed to write.
  	}
  	log.log('[ConfigRepo] write version sidecar:', vPath, 'v' + version.version);
  	await this.ensureDir(vPath);
  	await writeVersion(this.fullFS, vPath, version);
  }

  /** Delete version sidecar on a backend (no-op for .version files). */
  private async unlinkVersionSidecar(fs: any, configPath: string): Promise<void> {
    const vPath = versionPathFor(configPath);
    if (!vPath) return;
    // Check existence before unlink — avoids wasteful DELETE requests
    // on remote backends (RemoteStorage, Gitee, WebDAV) when the version
    // sidecar was never created or already deleted on a previous cycle.
    if (!(await this.safeExists(fs, vPath))) return;
    try { await fs.unlink(vPath); } catch { /* race — removed between exists and unlink */ }
  }

  /** Read version sidecar (returns null for .version files). */
  private async readVersionSidecar(configPath: string): Promise<VersionMeta | null> {
    const vPath = versionPathFor(configPath);
    if (!vPath) return null;
    return readVersion(this.fullFS, vPath);
  }

  private async persistConfig(fullPath: string, bytes: Uint8Array): Promise<void> {
    await this.ensureDir(fullPath);
    await this.cachedFS.writeFile(fullPath, bytes);

    // 重新写入即撤销该路径（或其所在被删目录）的墓碑，再记版本。
    await this.clearTombstonesForWrite(fullPath);

    const author = `${this.appId}/${this.nodeId}`;
    const version = await incrementVersion(this.fullFS, fullPath, bytes, author);
    await this.writeVersionSidecar(fullPath, version);
  }

  private async reloadConfigCache(): Promise<void> {
    const appDir = `/${this.appId}`;
    try {
      const files = await this.walkDir(appDir);
      // Parallelize file reads — avoids serial await for each file
      const readResults = await Promise.all(
        files.map(async (filePath) => {
          try {
            const raw = await this.cachedFS.readFile(filePath);
            const data = this.serializer.deserialize(toUint8Array(raw), filePath);
            return { filePath, data };
          } catch {
            return null;
          }
        }),
      );
      for (const item of readResults) {
        if (item) this.configCache.set(item.filePath, item.data);
      }
    } catch {
      // App directory might not exist yet
    }
  }

  // -----------------------------------------------------------------------
  // Internal — Conflict Handling
  // -----------------------------------------------------------------------

  private async handleConflict(event: SyncEvent): Promise<void> {
    const conflict = event.conflict;
    if (!conflict) return;

    const conflictId = `${event.timestamp}_${conflict.path.replace(/\//g, '_')}`;
    const conflictDir = `${CONFLICTS_DIR}/${conflictId}`;

    // Backup conflict file contents as separate files
    const sourceBackupPath = `${conflictDir}/source`;
    const targetBackupPath = `${conflictDir}/target`;

    await this.ensureDir(conflictDir);
    await this.cachedFS.writeFile(
      sourceBackupPath,
      new TextEncoder().encode(conflict.sourceContent),
    );
    await this.cachedFS.writeFile(
      targetBackupPath,
      new TextEncoder().encode(conflict.targetContent),
    );

    let sourceVersion = 0;
    try {
      const srcVer = await this.readVersionSidecar(conflict.path);
      if (srcVer) sourceVersion = srcVer.version;
    } catch { /* ignore */ }

    // Write metadata JSON (no inline content)
    const archive: ConflictArchive = {
      conflictPath: conflict.path,
      timestamp: event.timestamp,
      sourceAuthor: `${this.appId}/${this.nodeId}`,
      targetAuthor: 'unknown',
      sourceVersion,
      targetVersion: 0,
      resolvedStrategy: conflict.resolvedWith as any,
      sourceBackupPath: `./source`,
      targetBackupPath: `./target`,
    };

    const metaPath = `${conflictDir}/meta.json`;
    await this.cachedFS.writeFile(
      metaPath,
      new TextEncoder().encode(JSON.stringify(archive, null, 2)),
    );

    if (this.onConflictCallback) {
      const info: ConflictInfo = {
        conflictId: `${conflictId}/meta.json`,
        path: conflict.path,
        sourceAuthor: archive.sourceAuthor,
        targetAuthor: archive.targetAuthor,
        sourceContent: this.tryParse(conflict.sourceContent),
        targetContent: this.tryParse(conflict.targetContent),
      };
      try {
        const customMerge = await this.onConflictCallback(info);
        if (customMerge !== null && customMerge !== undefined) {
          await this.resolveConflict(`${conflictId}/meta.json`, customMerge);
        }
      } catch (err) {
        log.error('[zen-fs-config] Conflict handler error:', err);
      }
    }
  }

  // -----------------------------------------------------------------------
  // Internal — File System Helpers
  // -----------------------------------------------------------------------

  async ensureDir(filePath: string): Promise<void> {
    const parts = filePath.split('/').filter(Boolean);
    parts.pop();
    let current = '';
    for (const part of parts) {
      current += `/${part}`;
      // mkdir is idempotent — no need to exists() first.
      // This avoids HEAD+GET 404 probes on every first-time directory creation.
      try {
        await this.fullFS.mkdir(current);
      } catch {
        // Directory might already exist — that's fine
      }
    }
  }

  private async walkDir(dir: string): Promise<string[]> {
    const results: string[] = [];
    const stack = [dir];

    while (stack.length > 0) {
      const current = stack.pop()!;
      try {
        const entries = await this.cachedFS.readdir(current);
        // Parallelize stat calls — avoids serial await for each entry
        const statResults = await Promise.all(
          entries
            .filter(
              (entry: string) =>
                !entry.startsWith('.') &&
                !entry.endsWith('.version') &&
                !entry.endsWith('.mtime'),
            )
            .map(async (entry: string) => {
              const fullPath = current === '/' ? `/${entry}` : `${current}/${entry}`;
              try {
                const stat = await this.cachedFS.stat(fullPath);
                return { fullPath, stat };
              } catch {
                return null;
              }
            }),
        );
        for (const item of statResults) {
          if (!item) continue;
          if (item.stat.mode !== undefined && (item.stat.mode & 0o40000) === 0o40000) {
            stack.push(item.fullPath);
          } else {
            results.push(item.fullPath);
          }
        }
      } catch {
        // Directory doesn't exist
      }
    }

    return results;
  }

  async writeMetaFile(path: string, data: unknown): Promise<void> {
    await this.ensureDir(path);

    const bytes = new TextEncoder().encode(JSON.stringify(data, null, 2));
    await this.cachedFS.writeFile(path, bytes);

    // Generate version sidecar for meta files, same as config data files
    const author = `${this.appId}/${this.nodeId}`;
    const version = await incrementVersion(this.fullFS, path, bytes, author);
    await this.writeVersionSidecar(path, version);
  }

  /**
   * 写仓库根级文件（`/.config/...`、`/.meta/...`、`/shared/...` 等，不是 app 载荷）。
   *
   * 与 `setConfig()` 的区别：`setConfig(path)` 会把路径拼成 `/${appId}${path}`，
   * 是给应用自己的配置键用的；根级文件必须落在 cachedFS 的真实路径上，否则编辑
   * 会写进 `/admin/.config/...` 之类的影子目录（读的地方看不到，文件"改了又没改"）。
   *
   * 落盘后按同一套机制记录 `.version` 边车（作者为 `appId/nodeId`），
   * 与内部写描述符 / 元数据的行为一致。
   */
  async writeRepoFile(path: string, data: string | Uint8Array): Promise<void> {
    this.assertNotDisposed();
    const p = path.startsWith('/') ? path : `/${path}`;
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    await this.ensureDir(p);
    await this.cachedFS.writeFile(p, bytes);

    // 重新写入即撤销该路径（或其所在被删目录）的墓碑，再记版本。
    await this.clearTombstonesForWrite(p);

    const author = `${this.appId}/${this.nodeId}`;
    try {
      const version = await incrementVersion(this.fullFS, p, bytes, author);
      await this.writeVersionSidecar(p, version);
    } catch (err) {
      log.warn(`[ConfigRepo] writeRepoFile: version sidecar failed for ${p}:`, err);
    }
  }

  async readMetaFile<T>(path: string): Promise<T | null> {
    try {
      const raw = await this.cachedFS.readFile(path);
      return JSON.parse(new TextDecoder().decode(toUint8Array(raw))) as T;
    } catch {
      return null;
    }
  }

  /** Read a text file; `null` when absent (used for byte-compare-then-write). */
  private async readTextIfExists(path: string): Promise<string | null> {
    try {
      const raw = await this.cachedFS.readFile(path);
      return new TextDecoder().decode(toUint8Array(raw));
    } catch {
      return null;
    }
  }

  // -----------------------------------------------------------------------
  // Internal — Backend Manifest (authoritative backend list)
  // -----------------------------------------------------------------------

  /**
   * 后端列表的权威来源是否是清单（`.meta/backends.manifest.json`）。
   *
   * 回退开关：`globalThis.ZENFS_BACKEND_MANIFEST = 'legacy'` 时回到「一后端一文件」。
   * 它只切换**读写路径**，不删除任何文件，随时可以来回切。
   */
  private get backendManifestEnabled(): boolean {
    const mode = (globalThis as Record<string, unknown>).ZENFS_BACKEND_MANIFEST;
    return mode !== 'legacy';
  }

  private readBackendManifest(): Promise<ManifestSnapshot> {
    return readManifest(this.cachedFS, BACKEND_MANIFEST_FILE);
  }

  /** 清单条目的引用 id：优先沿用旧 id，没有才由键派生。 */
  private entryId(entry: ManifestEntry): string {
    return entry.legacyId ?? legacyIdOf(entry.key);
  }

  private entryToDescriptor(entry: ManifestEntry): BackendDescriptor {
    const desc: BackendDescriptor = {
      id: this.entryId(entry),
      type: entry.type,
      options: entry.options,
    };
    if (entry.description !== undefined) desc.description = entry.description;
    if (entry.secretRef) desc.secretRef = entry.secretRef;
    return desc;
  }

  private descriptorToEntry(desc: BackendDescriptor, createdAt?: number): ManifestEntry {
    const entry: ManifestEntry = {
      key: computeBackendKey({ type: desc.type, options: desc.options }),
      legacyId: desc.id,
      type: desc.type,
      options: desc.options,
    };
    if (desc.description !== undefined) entry.description = desc.description;
    if (desc.secretRef) entry.secretRef = desc.secretRef;
    const inherited = createdAt ?? (desc as { createdAt?: number }).createdAt;
    if (inherited !== undefined) entry.createdAt = inherited;
    return entry;
  }

  /**
   * 同一个键的两条条目谁留下。
   *
   * 键相同 ⇒ 远端身份相同 ⇒ 它们描述的是同一个后端，只是旧 id 不一样。
   * 保留「先创建的」（`createdAt` 更早），缺失 `createdAt` 时按旧 id 字典序，
   * 与 `dedupeBackends()` 的规则一致 —— 两台设备必须算出同一个赢家。
   */
  private pickManifestWinner(a: ManifestEntry, b: ManifestEntry): ManifestEntry {
    const ca = a.createdAt ?? Number.POSITIVE_INFINITY;
    const cb = b.createdAt ?? Number.POSITIVE_INFINITY;
    if (ca !== cb) return ca < cb ? a : b;
    const ia = a.legacyId ?? a.key;
    const ib = b.legacyId ?? b.key;
    return ia <= ib ? a : b;
  }

  /**
   * 提交一批幂等操作到清单。
   *
   * 两件事在写之前做完：
   *  - **去重**：同一个键（= 同一个远端身份）只留一条，按 `pickManifestWinner`
   *    决定留哪个旧 id，保证两台设备算出同一个结果，不会互相改写；
   *  - **继承**：已有条目的 `createdAt` / `legacyId` 不让一次重写冲掉。
   *
   * 返回「键 → 最终留下的旧 id」，调用方据此判断自己那条是不是被并掉了。
   */
  private async commitManifestOps(
    ops: BackendOp<ManifestEntry>[],
    options: { maxRetries?: number } = {},
  ): Promise<Map<BackendKey, string>> {
    const kept = new Map<BackendKey, string>();
    if (ops.length === 0) return kept;

    const snapshot = await this.readBackendManifest();
    const existing = new Map<BackendKey, ManifestEntry>(
      snapshot.manifest.backends.map((entry) => [entry.key, entry] as const),
    );

    const puts = new Map<BackendKey, ManifestEntry>();
    const deletes: BackendOp<ManifestEntry>[] = [];
    for (const op of ops) {
      if (op.op === 'delete') {
        deletes.push(op);
        continue;
      }
      let entry: ManifestEntry = { ...op.entry };
      const previous = existing.get(op.key) ?? puts.get(op.key);
      if (previous) {
        const createdAt = entry.createdAt ?? previous.createdAt;
        if (createdAt !== undefined) entry.createdAt = createdAt;
        if (entry.legacyId === undefined && previous.legacyId !== undefined) entry.legacyId = previous.legacyId;
        // 同一身份、不同旧 id：这是重复描述符，不是一次更新 —— 只留确定的那个。
        const previousId = previous.legacyId;
        if (previousId !== undefined && entry.legacyId !== undefined && previousId !== entry.legacyId) {
          entry = this.pickManifestWinner(previous, entry);
        }
      }
      puts.set(op.key, entry);
    }

    const merged: BackendOp<ManifestEntry>[] = [
      ...[...puts].map(([key, entry]): BackendOp<ManifestEntry> => ({ op: 'put', key, entry })),
      ...deletes,
    ];

    await this.ensureDir(BACKEND_MANIFEST_FILE);
    const result = await commitBackendOps(this.cachedFS, merged, {
      path: BACKEND_MANIFEST_FILE,
      maxRetries: options.maxRetries ?? 3,
      onConflict: (attempt) => {
        log.warn(`[ConfigRepo] backend manifest commit was overwritten, retrying (attempt ${attempt})`);
      },
    });
    if (result.committed) {
      log.log(
        `[ConfigRepo] backend manifest committed: revision=${result.manifest.revision} `
        + `backends=${result.manifest.backends.length} ops=${merged.length}`,
      );
      // 清单不参与文件同步，提交后必须自己推到各副本。
      await this.pushManifestToAll();
    }
    for (const key of puts.keys()) {
      const landed = result.manifest.backends.find((entry) => entry.key === key);
      if (landed) kept.set(key, this.entryId(landed));
    }
    return kept;
  }

  /** 清单文本存在但读不成语义（半截写入 / 手改坏了）—— 这种不能当成「零后端」。 */
  private isUnusableManifest(snapshot: ManifestSnapshot): boolean {
    if (snapshot.text === null) return false;
    return snapshot.problems.some(
      (p) => p.reason.startsWith('invalid json') || p.reason === 'manifest is not an object',
    );
  }

  /**
   * 一次性过渡：把已有的 `.meta/backends/*.json` 导入清单。
   *
   * 失败只记日志 —— 读路径不能因为「清单暂时写不进去」就瘫痪（只读镜像、
   * 权限不足、远端抖动都可能）；下一次读会重试。
   */
  private async importLegacyDescriptors(descriptors: BackendDescriptor[]): Promise<void> {
    if (descriptors.length === 0) return;
    try {
      const ops: BackendOp<ManifestEntry>[] = descriptors.map((desc) => ({
        op: 'put' as const,
        key: computeBackendKey({ type: desc.type, options: desc.options }),
        entry: this.descriptorToEntry(desc),
      }));
      await this.commitManifestOps(ops);
      log.log(`[ConfigRepo] imported ${descriptors.length} legacy descriptor(s) into ${BACKEND_MANIFEST_FILE}`);
    } catch (err) {
      log.warn('[ConfigRepo] importing legacy descriptors into the manifest failed (retried on next read):', err);
    }
  }

  /** 已连接的副本实例（清单直读直写用）。 */
  private connectedReplicas(): Array<{ id: string; instance: any }> {
    return [...this.replicaBackends].map(([id, replica]) => ({ id, instance: replica.instance }));
  }

  /** 把本地清单原样推到某个远端，并读回确认。 */
  private async pushManifestTo(instance: any, label = 'replica'): Promise<boolean> {
    const text = await this.readTextIfExists(BACKEND_MANIFEST_FILE);
    if (text === null) return false;
    const bytes = new TextEncoder().encode(text);
    try {
      try { await instance.mkdir(META_DIR); } catch { /* 已存在 / 后端自己会建 */ }
      await instance.writeFile(BACKEND_MANIFEST_FILE, bytes);
      const back = await readManifest(instance, BACKEND_MANIFEST_FILE);
      if (back.text === text) return true;
      log.warn(`[ConfigRepo] manifest push to ${label} not confirmed (read back differs)`);
      return false;
    } catch (err) {
      log.warn(`[ConfigRepo] manifest push to ${label} failed:`, err);
      return false;
    }
  }

  /** 提交成功后把清单推到所有已连接的副本。 */
  private async pushManifestToAll(): Promise<void> {
    for (const { id, instance } of this.connectedReplicas()) {
      await this.pushManifestTo(instance, id);
    }
  }

  /** 采用远端那份清单（远端是更新的/本地还没有）。 */
  private async adoptManifest(remote: ManifestSnapshot, label: string, reason: string): Promise<void> {
    if (remote.text === null) return;
    await this.ensureDir(BACKEND_MANIFEST_FILE);
    await this.cachedFS.writeFile(BACKEND_MANIFEST_FILE, new TextEncoder().encode(remote.text));
    // 影子文件与缓存跟着换，避免列表还停在旧值
    for (const entry of remote.manifest.backends) {
      await this.writeShadowDescriptorFile(this.entryToDescriptor(entry));
    }
    this.backendDescriptorCache = remote.manifest.backends.map((entry) => this.entryToDescriptor(entry));
    log.log(
      `[ConfigRepo] adopted backend manifest from ${label} (${reason}): `
      + `${remote.manifest.backends.length} backends, revision ${remote.manifest.revision}`,
    );
  }

  /**
   * 和某个远端的清单对齐 —— **直读直写，不走文件同步**。
   *
   * 清单已经在 `PERMANENT_SYNC_EXCLUSIONS` 里：同步不搬它，所以「远端有哪些
   * 后端」只能在这里读回来。判定是确定性的，两台设备算出来同一个结果：
   *
   *  - 远端没有、本地有 → 推上去（本地是唯一有内容的一方）
   *  - 本地没有、远端有 → 整份采用（新页面第一次连上，是这条救了远端列表）
   *  - revision 不同 → 大的赢（它被提交过更多次）
   *  - revision 相同、内容不同 → `updatedAt` 晚的赢；再相同按文本字典序
   */
  private async reconcileManifestWith(instance: any, label = 'replica'): Promise<void> {
    let remote: ManifestSnapshot;
    try {
      remote = await readManifest(instance, BACKEND_MANIFEST_FILE);
    } catch (err) {
      if (!isMissingDescriptorError(err)) {
        log.warn(`[ConfigRepo] reading the manifest of ${label} failed, keeping local:`, err);
        return;
      }
      remote = { manifest: emptyManifest(), text: null, problems: [] };
    }

    const local = await this.readBackendManifest();
    if (this.isUnusableManifest(local)) {
      log.warn(`[ConfigRepo] local manifest is unreadable, not reconciling with ${label}`);
      return;
    }
    if (this.isUnusableManifest(remote)) {
      // 远端那份坏了：用本地的完整清单覆盖它（这是修，不是丢）
      log.warn(`[ConfigRepo] manifest on ${label} is unreadable, repairing it from local`);
      if (local.text !== null) await this.pushManifestTo(instance, label);
      return;
    }
    if (remote.text === null) {
      if (local.text !== null) await this.pushManifestTo(instance, label);
      return;
    }
    if (local.text === null) {
      await this.adoptManifest(remote, label, 'local had none');
      return;
    }
    if (remote.text === local.text) return;

    const remoteRevision = remote.manifest.revision;
    const localRevision = local.manifest.revision;
    if (remoteRevision > localRevision) {
      await this.adoptManifest(remote, label, `revision ${remoteRevision} > ${localRevision}`);
      return;
    }
    if (localRevision > remoteRevision) {
      await this.pushManifestTo(instance, label);
      return;
    }
    const remoteUpdated = remote.manifest.updatedAt ?? 0;
    const localUpdated = local.manifest.updatedAt ?? 0;
    if (remoteUpdated > localUpdated || (remoteUpdated === localUpdated && remote.text < local.text)) {
      await this.adoptManifest(remote, label, 'same revision, deterministic tiebreak');
      return;
    }
    await this.pushManifestTo(instance, label);
  }

  // -----------------------------------------------------------------------
  // Internal — Individual Backend Descriptor Files
  // -----------------------------------------------------------------------

  /** Path for a single backend descriptor: `.meta/backends/{id}.json`. */
  backendFilePath(id: string): string {
    return `${BACKENDS_DIR}/${id}.json`;
  }

  /**
   * Legacy pre-0.7 path `/.config/backends/{id}.json`.
   *
   * 该目录已不再读取：此处只用于删除后端时尽力清理残留副本。
   */
  legacyBackendFilePath(id: string): string {
    return `${LEGACY_BACKENDS_DIR}/${id}.json`;
  }

  /** Read every parseable descriptor in one directory. */
  private async readBackendDescriptorsFrom(dir: string): Promise<{
    items: { desc: BackendDescriptor; mtime: number }[];
    corruptFiles: string[];
  }> {
    let entries: string[];
    try {
      entries = await this.cachedFS.readdir(dir);
    } catch {
      return { items: [], corruptFiles: [] }; // Directory doesn't exist yet
    }
    const jsonEntries = entries.filter((e: string) => e.endsWith('.json'));

    // Parallelize readFile + stat for all descriptor files
    const readResults = await Promise.all(
      jsonEntries.map(async (entry: string) => {
        const filePath = `${dir}/${entry}`;
        try {
          const raw = await this.cachedFS.readFile(filePath);
          const desc = JSON.parse(new TextDecoder().decode(toUint8Array(raw)));
          if (desc.id && desc.type) {
            let mtime = 0;
            try {
              const stat = await this.cachedFS.stat(filePath);
              mtime = stat.mtimeMs ?? 0;
            } catch { /* mtime unknown */ }
            return { kind: 'ok' as const, desc, mtime };
          } else {
            log.warn(`[ConfigRepo] Backend descriptor ${entry} is missing id/type fields, marking for cleanup`);
            return { kind: 'corrupt' as const, filePath };
          }
        } catch (parseErr) {
          log.warn(`[ConfigRepo] Backend descriptor ${entry} has corrupted JSON: ${parseErr}. Marking for cleanup.`);
          return { kind: 'corrupt' as const, filePath };
        }
      }),
    );

    const items: { desc: BackendDescriptor; mtime: number }[] = [];
    const corruptFiles: string[] = [];
    for (const result of readResults) {
      if (result.kind === 'ok') {
        items.push({ desc: result.desc, mtime: result.mtime });
      } else {
        corruptFiles.push(result.filePath);
      }
    }
    return { items, corruptFiles };
  }

  /**
   * 后端列表（权威）。清单在就读清单；清单缺失时读旧文件并**顺手导入**清单。
   */
  async readAllBackendDescriptors(): Promise<BackendDescriptor[]> {
    if (this.backendManifestEnabled) {
      try {
        const snapshot = await this.readBackendManifest();
        if (this.isUnusableManifest(snapshot)) {
          // 半截写入 / 手改坏了：不能当成「一个后端都没有」，也不能拿旧文件
          // 去覆盖它（那可能正是另一台设备写到一半的版本）。退回旧文件只读。
          log.error(
            `[ConfigRepo] ${BACKEND_MANIFEST_FILE} is unreadable (${snapshot.problems.map((p) => p.reason).join('; ')}); `
            + 'falling back to legacy descriptor files for this read',
          );
          return this.readLegacyBackendDescriptors();
        }
        if (snapshot.text !== null) {
          for (const problem of snapshot.problems) {
            log.warn(
              `[ConfigRepo] backend manifest: ${problem.reason}`
              + `${problem.key ? ` (${problem.key})` : ''}`,
            );
          }
          const result = snapshot.manifest.backends.map((entry) => this.entryToDescriptor(entry));
          this.backendDescriptorCache = [...result];
          return result;
        }
        const legacy = await this.readLegacyBackendDescriptors();
        await this.importLegacyDescriptors(legacy);
        return legacy;
      } catch (err) {
        log.warn('[ConfigRepo] reading the backend manifest failed, using legacy descriptor files:', err);
        return this.readLegacyBackendDescriptors();
      }
    }
    return this.readLegacyBackendDescriptors();
  }

  /**
   * Read all backend descriptors from `.meta/backends/*.json` — the pre-manifest
   * location, still used as the import source and as the `legacy` fallback.
   *
   * `/.config/backends/` is intentionally **not** read: leftovers there are
   * plain content and never take part in backend enumeration.
   *
   * If duplicate backends are detected (same type + options but different id),
   * only the first one (sorted by id) is kept and the rest are removed
   * (including their version sidecar files).
   */
  private async readLegacyBackendDescriptors(): Promise<BackendDescriptor[]> {
    const fresh = await this.readBackendDescriptorsFrom(BACKENDS_DIR);

    const items = [...fresh.items];
    const corruptFiles = [...fresh.corruptFiles];

    // Corrupted descriptor files are reported but never deleted here: deleting
    // on one client can destroy a descriptor another client considers valid
    // (see the dedup note below), so this path stays strictly read-only.
    for (const corruptPath of corruptFiles) {
      log.warn(`[ConfigRepo] readAllBackendDescriptors: ignoring unreadable descriptor ${corruptPath}`);
    }

    // Deduplicate: same type + options (stable key) but different id.
    // Keep the one with the earliest mtime (created first).
    //
    // IMPORTANT: this is a READ-TIME filter only. Duplicate descriptor files are
    // never deleted or tombstoned. Each client derives backend ids differently
    // (`gitee`, `Gitee-replica`, `Gitee-primary`, ...), so a destructive "keep one"
    // rule made two clients delete each other's canonical file until the whole
    // backend list disappeared (and then the repo could no longer reach any remote).
    const seen = new Map<string, { desc: BackendDescriptor; mtime: number }>();
    const duplicates: string[] = [];

    for (const item of items) {
      const key = backendDedupKey(item.desc);
      const existing = seen.get(key);
      if (existing) {
        if (item.mtime < existing.mtime) {
          // New one is older — keep it, mark the existing as duplicate
          duplicates.push(existing.desc.id);
          seen.set(key, item);
        } else {
          // Existing is older (or same time) — keep existing, mark new as duplicate
          duplicates.push(item.desc.id);
        }
      } else {
        seen.set(key, item);
      }
    }

    if (duplicates.length > 0) {
      log.log(
        `[ConfigRepo] readAllBackendDescriptors: ignoring ${duplicates.length} duplicate descriptor(s) (kept on disk): ${duplicates.join(', ')}`,
      );
    }

    const result = Array.from(seen.values()).map(i => i.desc);
    // 缓存必须是独立数组：调用方（如 createConfigRepo 的 allBackends）拿着返回数组，
    // 而 writeBackendDescriptor() 会 push 进缓存 —— 直接共用同一个数组会让调用方的
    // 列表凭空多出一项，setupSync 就会为同一个 id 建两次同步对。
    this.backendDescriptorCache = [...result];
    return result;
  }

  /**
   * 把「连得上的凭据」回填到同一端点的重复描述符里。
   *
   * 背景：RemoteStorage 的 `token` 不进 `identityFields`（见 admin 的后端注册），
   * 同一 `href`+`basePath` 只会被当成一个端点；但历史上按 token 判重时，每次
   * 重新授权都会新增一个 `remotestorage-<时间戳>` 描述符，旧描述符仍留在
   * `.meta/backends/` 里。读时去重按 mtime 保留最早的一份，如果那份的 token
   * 已经失效，这个端点就会永远连不上。这里在某个描述符成功建对之后，把它的
   * token 写回同键的其它描述符，保证「留下的那份」凭据是可用的。
   *
   * 只改 token 一个字段，不新增/删除描述符，也不影响 id 与 mtime 之外的内容。
   */
  private async backfillDuplicateBackendCredentials(desc: BackendDescriptor): Promise<void> {
    const options = desc.options as Record<string, unknown> | undefined;
    const mine = options?.token;
    if (typeof mine !== 'string' || mine.length === 0) return;

    const key = backendDedupKey(desc);
    if (this.credentialBackfillDone.has(key)) return;
    this.credentialBackfillDone.add(key);

    let items: { desc: BackendDescriptor; mtime: number }[];
    try {
      items = (await this.readBackendDescriptorsFrom(BACKENDS_DIR)).items;
    } catch (err) {
      log.warn('[ConfigRepo] backfill credentials: read descriptors failed:', err);
      return;
    }

    for (const item of items) {
      if (item.desc.id === desc.id) continue;
      if (backendDedupKey(item.desc) !== key) continue;
      const theirs = (item.desc.options as Record<string, unknown> | undefined)?.token;
      if (typeof theirs !== 'string' || theirs === mine) continue;
      try {
        await this.writeBackendDescriptor({
          ...item.desc,
          options: { ...item.desc.options, token: mine },
        });
        log.log(
          `[ConfigRepo] backfilled working credential into duplicate descriptor `
          + `${item.desc.id} (endpoint ${key})`,
        );
      } catch (err) {
        log.warn(`[ConfigRepo] backfill credentials: write ${item.desc.id} failed:`, err);
      }
    }
  }

  /**
   * 当前会话的秘密解析快照（每个被考察的字段一条）。
   *
   * 只含来源（`kdbx` / `inline`）与回退原因，**不含任何凭据值**；UI 用它解释
   * 「这个后端的 token 现在到底从哪来」。见 `SecretResolution`。
   */
  getSecretResolution(): SecretResolution[] {
    return Array.from(this.secretResolutions.values());
  }

  /**
   * 打开/关闭本配置组的秘密存储（写本机 `.meta/group.json` 的
   * `features.secretStore`，不参与内容同步之外的任何结构变更）。
   *
   * 默认关闭；关闭后再打开不会丢 KDBX 里已有条目（条目只在双写时追加）。
   */
  async enableSecretStoreForGroup(enabled = true): Promise<void> {
    this.assertNotDisposed();
    const identity = await this.ensureGroupIdentity();
    const existing = await readGroupDescriptor(this.cachedFS).catch(() => null);
    const name = existing?.name ?? this.name;
    await writeGroupDescriptor(this.cachedFS, {
      schemaVersion: 2,
      kind: 'config',
      id: CONFIG_GROUP_ID,
      ...(identity.instanceId ? { instanceId: identity.instanceId } : {}),
      profile: this.profile,
      ...(name ? { name } : {}),
      features: { ...(existing?.features ?? CONFIG_GROUP_FEATURES), secretStore: enabled },
    });
    this.secretStoreFeatureOverride = enabled;
  }

  /** 关掉本配置组的秘密存储（等价于 `enableSecretStoreForGroup(false)`）。 */
  async disableSecretStoreForGroup(): Promise<void> {
    await this.enableSecretStoreForGroup(false);
  }

  /** 打开/关闭某个数据组本机的秘密存储（薄包装，开关落在该组自己的 `.meta/group.json`）。 */
  async enableSecretStoreForAppDataGroup(groupId: string, enabled = true): Promise<void> {
    this.assertNotDisposed();
    const group = this.appDataGroups.get(groupId) ?? await this.getAppDataGroupOrThrow(groupId);
    const target = group as AppDataGroupImpl;
    if (typeof target.enableSecretStore !== 'function') {
      throw new Error(`数据组「${groupId}」不支持秘密存储开关（版本不匹配）`);
    }
    await target.enableSecretStore(enabled);
  }

  /** provider 是否注入（组级开关另算）。数据组用它判断「这条路径是否可能存在」。 */
  hasSecretStore(): boolean {
    return this.secretStore !== undefined;
  }

  /**
   * 数据组的解析/双写注入项。
   *
   * `commitVault` 由数据组自己提供 —— 只有它知道本组各个副本的句柄（`dataBackends`），
   * 配置组那套 `commitVaultBytes()` 用的是配置组副本，不能复用。
   */
  dataSecretDeps(
    groupId: string,
    commitVault: (bytes: Uint8Array) => Promise<VaultCommitOutcome>,
  ): SecretResolveDeps {
    return {
      secretStore: this.secretStore,
      vaultKind: 'data',
      strict: this.secretFallbackMode === 'strict',
      onFallback: (record) => this.recordDataSecretFallback(groupId, record),
      commitVault,
    };
  }

  /**
   * 记录一次数据组回退：诊断快照 + `secret:fallback` 事件（`groupKind: 'data'`）。
   *
   * 与配置组同规则：同一 `groupId + backendId + field` 同一 reason 只发一次事件。
   * 数据组的 `BackendSyncState` 由组自己维护，这里不碰。
   */
  recordDataSecretFallback(groupId: string, record: SecretFallbackRecord): void {
    this.secretResolutions.set(`${groupId}:${record.backendId}:${record.field}`, {
      groupId,
      backendId: record.backendId,
      field: record.field,
      source: 'inline',
      reason: record.reason,
    });
    const dedupeKey = `data:${groupId}:${record.backendId}:${record.field}`;
    if (this.lastSecretFallback.get(dedupeKey) === record.reason) return;
    this.lastSecretFallback.set(dedupeKey, record.reason);
    this.emitSyncEvent({
      type: 'secret:fallback',
      groupKind: 'data',
      groupId,
      backendId: record.backendId,
      pairId: 'secret-store',
      timestamp: record.timestamp,
      secret: { field: record.field, reason: record.reason, source: 'inline' },
    });
  }

  /** 把数据组的解析结果写进诊断快照（带 `groupId`，避免与配置组同 id 后端混淆）。 */
  noteSecretResolutions(resolutions: SecretResolution[], groupId?: string): void {
    for (const resolution of resolutions) {
      const stamped = groupId && !resolution.groupId ? { ...resolution, groupId } : resolution;
      this.secretResolutions.set(
        `${stamped.groupId ?? ''}:${stamped.backendId}:${stamped.field}`,
        stamped,
      );
    }
  }

  /** provider 已注入且本组开关打开才算启用；任何一项缺失都按「未启用」处理。 */
  private async isSecretStoreActive(): Promise<boolean> {
    if (!this.secretStore) return false;
    if (this.secretStoreFeatureOverride !== undefined) return this.secretStoreFeatureOverride;
    const descriptor = await readGroupDescriptor(this.cachedFS).catch(() => null);
    return descriptor?.features?.secretStore === true;
  }

  private recordSecretFallback(record: {
    backendId: string;
    field: string;
    reason: SecretFallbackState['reason'];
    timestamp: number;
  }): void {
    this.secretResolutions.set(`${record.backendId}:${record.field}`, {
      backendId: record.backendId,
      field: record.field,
      source: 'inline',
      reason: record.reason,
    });
    const state = this.backendStates.get(record.backendId);
    if (state) {
      state.secretFallback = {
        field: record.field,
        reason: record.reason,
        timestamp: record.timestamp,
      };
    }
    // 同一 backendId + field + reason 只发一次 `secret:fallback`：
    // 每轮读取都会回退，逐轮发事件会把订阅方刷满（计划里明确要求聚合）。
    const dedupeKey = `${record.backendId}:${record.field}`;
    if (this.lastSecretFallback.get(dedupeKey) === record.reason) return;
    this.lastSecretFallback.set(dedupeKey, record.reason);
    this.emitSyncEvent({
      type: 'secret:fallback',
      groupKind: 'config',
      groupId: this.groupId,
      backendId: record.backendId,
      // 回退事件不对应任何同步对；固定值让订阅方可以按 pairId 排除掉它。
      pairId: 'secret-store',
      timestamp: record.timestamp,
      secret: { field: record.field, reason: record.reason, source: 'inline' },
    });
  }

  /** 解析/双写共用的注入项（配置组）。 */
  private secretDeps(): SecretResolveDeps {
    return {
      secretStore: this.secretStore,
      vaultKind: 'config',
      strict: this.secretFallbackMode === 'strict',
      onFallback: (record) => this.recordSecretFallback(record),
      commitVault: (bytes) => this.commitVaultBytes(bytes),
    };
  }

  /**
   * 把 vault 字节直推给本组每个可写副本（不经过同步对：vault 路径固定排除）。
   *
   * 本地主存储也算一个目标 —— 否则关掉所有副本时库里没有任何一份字节。
   */
  private async commitVaultBytes(bytes: Uint8Array): Promise<VaultCommitOutcome> {
    const paths = vaultPaths('config');
    const targets: VaultFsTarget[] = [{ id: this.primaryBackendId, fs: this.cachedFS as any }];
    for (const [id, replica] of this.replicaBackends) {
      targets.push({ id, fs: replica.instance as any, accessMode: 'rw' });
    }
    try {
      const result = await writeVaultToTargets(targets, paths, bytes, { node: this.nodeId });
      return {
        committed: result.committed,
        skipped: result.skipped,
        stale: result.stale.map((s) => ({ id: s.id, code: s.code })),
      };
    } catch (err: any) {
      log.warn('[ConfigRepo] vault 写入失败：', err?.message ?? err);
      return {
        committed: [],
        stale: targets.map((t) => ({ id: t.id, code: 'blob-write-failed' })),
      };
    }
  }

  /**
   * 后端被删除时，把它的 KDBX 条目**软删**（条目标 `deletedAt`），不硬删。
   *
   * 硬删的风险：别的设备上可能还残留这份描述符，同步回来时会带着 `secretRef`
   * 却找不到条目 —— 那等于「凭据凭空消失」，而明文在阶段 1 还在，反而更难解释。
   * 软删保留数据；同一 id 被重新添加时，条目名 `backend/{id}` 可原地复用。
   *
   * 失败只记日志：`removeBackend()` 不能被库的问题阻塞（库没解锁、远端 5xx 都不该
   * 让用户删不掉一个后端）。`commit` 由调用方给 —— 配置组与数据组的 fan-out 目标不同。
   */
  async softDeleteSecretEntry(
    backendId: string,
    commit: (bytes: Uint8Array) => Promise<VaultCommitOutcome>,
  ): Promise<void> {
    if (!this.secretStore) return;
    const name = secretEntryName(backendId);
    try {
      const existing = await this.secretStore.getEntry(name);
      if (!existing) return;
      await this.secretStore.deleteEntry(name, { soft: true });
      const bytes = await this.secretStore.exportBytes();
      if (bytes) await commit(bytes);
    } catch (err: any) {
      log.warn(`[ConfigRepo] 软删 KDBX 条目 ${name} 失败：`, err?.message ?? err);
    }
  }

  /**
   * 描述符上的 ref 在本机库里能不能兑现（条目存在且能读到）。
   *
   * 用来区分开关关着时的两种 ref：
   * - 本机自己迁过、库里还有条目 → 继续走库（附录 B · S37）；
   * - 别的设备同步来的、本机库里没有 → 忽略 ref、用明文 + `unexpected-ref`（S32）。
   */
  private async secretEntryAvailable(rawRef: unknown): Promise<boolean> {
    if (!this.secretStore) return false;
    const ref = parseSecretRef(rawRef);
    if (!ref) return false;
    try {
      return (await this.secretStore.getEntry(ref.entry)) !== null;
    } catch {
      return false;
    }
  }

  /** 解析一个配置组后端的密钥字段（未启用时原样返回 `desc.options`）。 */
  private async resolveConfigBackendOptions(desc: BackendDescriptor): Promise<Record<string, unknown>> {
    if (!(await this.isSecretStoreActive())) {
      if (desc.secretRef === undefined || desc.secretRef === null) return desc.options;
      // 开关关着但有 ref：只有「本机库里确实有这条」才继续走库（关开关不改变已有 ref 的语义），
      // 否则就是别的设备迁过、本机没有 —— 一条都不读，继续用明文，只留 `unexpected-ref`。
      if (!(await this.secretEntryAvailable(desc.secretRef))) {
        for (const field of getSecretFields(desc.type)) {
          const value = desc.options?.[field];
          if (value === undefined || value === null) continue;
          this.recordSecretFallback({
            backendId: desc.id,
            field,
            reason: 'unexpected-ref',
            timestamp: Date.now(),
          });
        }
        return desc.options;
      }
    }
    const result = await resolveSecretOptions(this.secretDeps(), desc);
    for (const resolution of result.resolutions) {
      this.secretResolutions.set(`${resolution.backendId}:${resolution.field}`, resolution);
    }
    return result.options;
  }

  /**
   * 数据组的**只读**解析：描述符带合法 `secretRef` 且宿主注入了 provider 时才走库。
   *
   * 为什么不像配置组那样再看一个「组开关」：数据组目前还没有自己的 vault 提交点
   * （阶段 1 的双写只落在配置组），所以 `secretRef` 的存在本身就是「这个描述符
   * 声明了密钥在库里」的唯一证据；没有 ref 就不留任何回退痕迹，避免给每个数据
   * 后端都刷一条 `not-migrated`。
   */
  private async resolveDataBackendOptionsForRead(
    desc: Pick<AppDataBackendDescriptor, 'id' | 'type' | 'options'> & { secretRef?: unknown },
    groupId?: string,
    stateSink?: (record: SecretFallbackRecord) => void,
  ): Promise<Record<string, unknown>> {
    if (!this.secretStore) {
      // S32（数据组侧）：宿主没注入 provider，但描述符带着别的设备写下的 `secretRef`。
      // 不读库、照常用明文，只留 `unexpected-ref` 告警，免得「装了 provider 的机器改过」
      // 就让没装的机器连不上。
      if (desc.secretRef !== undefined && desc.secretRef !== null) {
        for (const field of getSecretFields(desc.type)) {
          const value = (desc.options ?? {})[field];
          if (value === undefined || value === null) continue;
          const record: SecretFallbackRecord = {
            backendId: desc.id,
            field,
            reason: 'unexpected-ref',
            timestamp: Date.now(),
          };
          this.recordDataSecretFallback(groupId ?? 'unknown', record);
          stateSink?.(record);
        }
      }
      return desc.options;
    }
    if (desc.secretRef === undefined || desc.secretRef === null) return desc.options;
    const deps: SecretResolveDeps = {
      ...this.secretDeps(),
      vaultKind: 'data',
      // 读侧的组归属只有调用方知道：没有 groupId（归属探测）就记到 `unknown`，
      // 也不能走配置组的 `recordSecretFallback()`（那会发 `groupKind: 'config'`）。
      onFallback: (record) => {
        this.recordDataSecretFallback(groupId ?? 'unknown', record);
        stateSink?.(record);
      },
    };
    const result = await resolveSecretOptions(deps, desc);
    this.noteSecretResolutions(result.resolutions, groupId);
    return result.options;
  }

  /**
   * 数据组后端解析（内部入口）：带组归属与组状态出口，供 `AppDataGroupImpl` 使用。
   */
  async resolveAppDataBackendOptionsForGroup(
    desc: AppDataBackendDescriptor,
    groupId: string,
    stateSink?: (record: SecretFallbackRecord) => void,
  ): Promise<Record<string, unknown>> {
    if (desc.accessMode === 'ro' && !backendSupportsAccessMode(desc.type, 'ro')) {
      throw new Error(
        `数据后端「${desc.id}」类型 ${desc.type} 不支持只读模式（accessMode=ro）`,
      );
    }
    const base = await this.resolveAppDataBackendBaseOptions(desc);
    return this.resolveDataBackendOptionsForRead({ ...desc, options: base }, groupId, stateSink);
  }

  /** 双写密钥字段并返回带 `secretRef` 的 descriptor（未启用时原样返回）。 */
  private async dualWriteBackendDescriptor(desc: BackendDescriptor): Promise<BackendDescriptor> {
    if (!(await this.isSecretStoreActive())) return desc;
    try {
      const { descriptor, resolutions } = await dualWriteSecretOptions(this.secretDeps(), desc);
      // 双写成功后这些字段在库里有了副本：记进解析快照，UI 才能看到「来自库」。
      for (const resolution of resolutions) {
        this.secretResolutions.set(`${resolution.backendId}:${resolution.field}`, resolution);
      }
      return descriptor;
    } catch (err) {
      // 库打不开 / 写不进去时绝不阻断描述符落盘：明文仍在，功能退化到「没启用」。
      this.recordSecretFallback({
        backendId: desc.id,
        field: '*',
        reason: secretReasonFromError(err),
        timestamp: Date.now(),
      });
      log.warn(`[ConfigRepo] 秘密双写失败（${desc.id}）：`, (err as Error)?.message ?? err);
      return desc;
    }
  }

  /**
   * Write a single backend descriptor.
   *
   * 权威是清单：先提交清单（内容相同则一次写都不发），再刷新旧版影子文件
   * `.meta/backends/{id}.json` 供老客户端和同步链路过渡期使用。
   */
  async writeBackendDescriptor(descInput: BackendDescriptor): Promise<void> {
    const desc = await this.dualWriteBackendDescriptor(descInput);
    assertValidBackendId(desc.id);
    if (this.backendManifestEnabled) {
      const key = computeBackendKey({ type: desc.type, options: desc.options });
      const kept = await this.commitManifestOps([
        { op: 'put', key, entry: this.descriptorToEntry(desc) },
      ]);
      const winner = kept.get(key);
      if (winner !== undefined && winner !== desc.id) {
        // 同内容不同 id：清单里已经有一条，旧 id 只是别名。不为它再落一个影子文件，
        // 否则「重复描述符」会一轮轮被自己重新造出来。
        log.log(
          `[ConfigRepo] backend "${desc.id}" duplicates "${winner}" (same remote); `
          + 'keeping the existing manifest entry',
        );
        return;
      }
    }
    await this.writeShadowDescriptorFile(desc);

    // Keep the synchronous unified-handle cache in sync.
    const existing = this.backendDescriptorCache.findIndex((b) => b.id === desc.id);
    if (existing >= 0) this.backendDescriptorCache[existing] = { ...desc };
    else this.backendDescriptorCache.push({ ...desc });
  }

  /**
   * 旧版影子文件 `.meta/backends/{id}.json`（+ `.version` 侧车）。
   *
   * 只写字节真的变了的时候。它不再决定身份，删掉/被同步回来都不影响列表 ——
   * 这是「先写清单、再清旧文件」能安全执行的前提。
   */
  private async writeShadowDescriptorFile(desc: BackendDescriptor): Promise<void> {
    const author = `${this.appId}/${this.nodeId}`;
    const text = serializeBackendDescriptor(desc);
    const bytes = new TextEncoder().encode(text);
    const path = this.backendFilePath(desc.id);
    if ((await this.readTextIfExists(path)) !== text) {
      await this.ensureDir(path);
      await this.cachedFS.writeFile(path, bytes);
      const version = await incrementVersion(this.fullFS, path, bytes, author);
      await this.writeVersionSidecar(path, version);
    }
  }

  /**
   * Remove a single backend descriptor: the manifest entry is authoritative,
   * the descriptor files (`.meta/backends/` + legacy `/.config/backends/`) are
   * cleaned up as residue. 不写墓碑 —— 清单里没有这条，文件回来也不会被读。
   */
  async removeBackendDescriptor(id: string): Promise<void> {
    if (this.backendManifestEnabled) {
      const snapshot = await this.readBackendManifest();
      if (!this.isUnusableManifest(snapshot) && snapshot.text !== null) {
        const entry = snapshot.manifest.backends.find((item) => this.entryId(item) === id);
        if (entry) {
          // 权威层没删掉就不能对外宣称删掉了 —— 让调用方看到失败。
          await this.commitManifestOps([{ op: 'delete', key: entry.key }]);
        }
      }
    }
    for (const path of [this.backendFilePath(id), this.legacyBackendFilePath(id)]) {
      try { await this.cachedFS.unlink(path); } catch { /* already gone */ }
      await this.unlinkVersionSidecar(this.cachedFS, path);
    }
    this.backendDescriptorCache = this.backendDescriptorCache.filter((b) => b.id !== id);
  }

  // -----------------------------------------------------------------------
  // IConfigRepo — Meta file access (no chroot)
  // -----------------------------------------------------------------------

  async getBackends(): Promise<BackendsMeta | null> {
    this.assertNotDisposed();
    await this.loadPausedBackends();
    const descriptors = await this.readAllBackendDescriptors();
    // Always include the implicit local IndexedDB primary at the front
    const fullList: BackendDescriptor[] = [
      {
        id: LOCAL_IDB_BACKEND_ID,
        type: this.localPrimaryTypeName,
        options: { storeName: '' }, // actual storeName / path is internal
        description: `Local ${this.localPrimaryTypeName} primary (implicit)`,
      },
      ...descriptors.map((desc) =>
        this.pausedBackendIds.has(desc.id) ? { ...desc, paused: true } : desc,
      ),
    ];
    return { version: 1, backends: fullList };
  }

  async updateBackends(meta: BackendsMeta): Promise<void> {
    this.assertNotDisposed();
    // Filter out the implicit local IndexedDB — it's never stored as a file
    const replicas = meta.backends.filter(b => b.id !== LOCAL_IDB_BACKEND_ID);
    if (replicas.length === 0 && meta.backends.length === 0) {
      return;
    }

    // Ensure backends directory exists
    await this.ensureDir(`${BACKENDS_DIR}/.keep`);

    if (this.backendManifestEnabled) {
      await this.reconcileManifest(replicas);
      return;
    }

    // ---------------------------------------------------------------------
    // 回退路径（globalThis.ZENFS_BACKEND_MANIFEST = 'legacy'）：一后端一文件
    // ---------------------------------------------------------------------
    for (const desc of replicas) {
      await this.writeBackendDescriptor(desc);
    }

    // Remove any backend files that are no longer in the list.
    // Use deleteFile (tombstone) to prevent sync from re-introducing
    // the deleted descriptor from a remote that still has it.
    const keepIds = new Set(replicas.map(b => b.id));
    const current = await this.readLegacyBackendDescriptors();
    for (const desc of current) {
      if (!keepIds.has(desc.id)) {
        const descPath = this.backendFilePath(desc.id);
        try {
          await this.deleteFile(descPath);
        } catch {
          await this.removeBackendDescriptor(desc.id);
        }
      }
    }
  }

  /**
   * 把「期望的后端列表」收敛成一次清单提交 + 一轮影子文件重投影。
   *
   * 提交是差集，不是全量覆盖：目标里有的 put、当前有而目标没有的 delete，
   * 两者合成**一次**写（幂等：已一致时 `changed=false`，一个字节都不发）。
   * 删影子文件用普通 unlink 而非墓碑：清单是权威，被同步回来的孤儿文件没人读。
   */
  private async reconcileManifest(replicas: BackendDescriptor[]): Promise<void> {
    const snapshot = await this.readBackendManifest();
    const usable = !this.isUnusableManifest(snapshot) && snapshot.text !== null;
    const current: BackendDescriptor[] = usable
      ? snapshot.manifest.backends.map((entry) => this.entryToDescriptor(entry))
      : await this.readLegacyBackendDescriptors();

    const target = new Map<BackendKey, ManifestEntry>();
    for (const desc of replicas) {
      target.set(
        computeBackendKey({ type: desc.type, options: desc.options }),
        this.descriptorToEntry(desc),
      );
    }

    const ops: BackendOp<ManifestEntry>[] = [];
    for (const [key, entry] of target) ops.push({ op: 'put', key, entry });
    for (const desc of current) {
      const key = computeBackendKey({ type: desc.type, options: desc.options });
      if (!target.has(key)) ops.push({ op: 'delete', key });
    }

    await this.commitManifestOps(ops);

    // 影子文件按目标列表重投影
    const keepIds = new Set(replicas.map((b) => b.id));
    for (const desc of replicas) {
      await this.writeShadowDescriptorFile(desc);
    }
    for (const desc of current) {
      if (keepIds.has(desc.id)) continue;
      for (const path of [this.backendFilePath(desc.id), this.legacyBackendFilePath(desc.id)]) {
        try { await this.cachedFS.unlink(path); } catch { /* already gone */ }
        await this.unlinkVersionSidecar(this.cachedFS, path);
      }
      this.backendDescriptorCache = this.backendDescriptorCache.filter((b) => b.id !== desc.id);
    }
  }

  // -----------------------------------------------------------------------
  // IConfigRepo — Dynamic Backend Management
  // -----------------------------------------------------------------------

  async addBackend(id: string, type: string, options: Record<string, unknown>, description?: string): Promise<void> {
    this.assertNotDisposed();

    if (id === LOCAL_IDB_BACKEND_ID) {
      throw new Error(`Cannot add backend with reserved ID "${LOCAL_IDB_BACKEND_ID}"`);
    }

    // Check if already exists — by ID AND by type+options
    const existing = await this.readAllBackendDescriptors();
    if (existing.some(b => b.id === id)) {
      throw new Error(`Backend "${id}" already exists. Use removeBackend() first.`);
    }
    // Check for duplicate configuration (same type + options, different ID)
    const newKey = backendDedupKey({ id, type, options });
    const dup = existing.find(b => backendDedupKey(b) === newKey);
    if (dup) {
      throw new Error(
        `Backend "${id}" has the same configuration as existing backend "${dup.id}" (type=${type}). ` +
        `Use removeBackend("${dup.id}") first, or connect with the existing backend's ID.`,
      );
    }

    // Create backend instance, write descriptor, pair and initial sync.
    // 显式「重新添加」同一个 id：把本机的暂停标记一并清掉，否则新加的后端会
    // 立刻又处于暂停态，用户看不到同步。
    await this.loadPausedBackends();
    if (this.pausedBackendIds.delete(id)) {
      await this.savePausedBackends();
    }
    await this.setupReplica(id, type, options, description);
  }

  /**
   * Instantiate a config-sync replica, persist its descriptor, create its
   * sync pair, register lifecycle hooks and run the initial sync/watch.
   * Shared by addBackend() and replaceBackend().
   */
  private async setupReplica(
    id: string,
    type: string,
    options: Record<string, unknown>,
    description?: string,
  ): Promise<string> {
    log.log(`[ConfigRepo] addBackend: creating ${id} (${type})...`);
    const shared = await acquireSharedBackend({ type, options });
    const instance = shared.instance;

    // 先和这个远端对齐清单：新页面第一次连上时本地还没有基线，直接写会让
    // 「只有一条、mtime 最新」的清单覆盖远端已有的后端列表。
    await this.reconcileManifestWith(instance, id);

    const syncable = backendToSyncableFS(instance, `${type}(${id})`);

    // Save descriptor
    const desc: BackendDescriptor = { id, type, options, description };
    await this.writeBackendDescriptor(desc);
    // 清单不走同步：新增的这条要自己推送到这个远端。
    await this.pushManifestTo(instance, id);

    // 身份必须在建对之前定好并绑定这个根：没有 descriptor 时不会算 backendCount，
    // 所以这一步放在写描述符之后。冲突就回滚描述符并报错，绝不把别人的根接进来。
    const owned = await this.bindBackendIdentity(instance, id);
    if (owned === 'conflict') {
      const reason = this.skippedBackends.get(id) ?? '远端根属于另一个同步组';
      try {
        await this.cachedFS.unlink(this.backendFilePath(id));
        await this.unlinkVersionSidecar(this.cachedFS, this.backendFilePath(id));
      } catch { /* best effort */ }
      try { await shared.release(); } catch { /* best effort */ }
      this.skippedBackends.delete(id);
      throw new Error(`无法接入后端 "${id}"：${reason}`);
    }

    // Register as replica with tombstone hooks
    const pair = this.syncEngine.addPair(
      this.fullFS,
      syncable,
      {
        direction: SyncDirection.BiDirectional,
        conflictStrategy: 'source-wins' as any,
        // 本地侧快照缓存键（每个 pair 唯一），走「rev + 变更日志」增量快照。
        snapshotKey: `cfg:${id}`,
        // 墓碑未清理前排除被删路径，避免副本残留复活到本地。
        filter: this.syncFilter,
        preSyncHook: async () => {
          try {
            this.invalidateTombstoneCache();
            // 新建/重建副本时也先把它的墓碑合并进来，免得这次首同步把本地
            // 陈旧副本推上去（见 prefetchReplicaTombstones 的注释）。
            await this.prefetchReplicaTombstones(TOMBSTONE_PREFETCH_INTERVAL_MS);
            this.invalidateTombstoneCache();
            await this.processTombstones();
          } catch (err) {
            log.warn('[ConfigRepo] preSyncHook processTombstones failed:', err);
          }
        },
        postSyncHook: async () => {
          try {
            this.invalidateTombstoneCache();
            await this.processTombstones();
            await this.updateTombstoneConfirmations();
          } catch (err) {
            log.warn('[ConfigRepo] postSyncHook tombstone processing failed:', err);
          }
        },
      },
      '/',
    );

    this.replicaBackends.set(id, { instance, syncable, pairId: pair.pairId, shared });
    this.backendStates.set(id, { backendId: id, pairId: pair.pairId });

    // Register conflict handler
    const conflictHandler: SyncEventHandler = (event: SyncEvent) => {
      this.trackConflictArchive(event);
    };
    this.syncEngine.on(pair.pairId, 'conflict', conflictHandler);
    this.trackSyncErrors(id, pair.pairId);

    log.log(`[ConfigRepo] addBackend: ${id} (${type}) added, sync pair=${pair.pairId}`);

    // Trigger initial sync FIRST (pulls remote-only files, pushes local files).
    // Then start watching. If we watch before syncing, buildInitialSnapshots()
    // caches a merged snapshot without copying, causing syncAll() to skip.
    await this.syncMetaToReplicas();
    this.syncEngine.watch(pair.pairId);
    return pair.pairId;
  }

  async removeBackend(id: string): Promise<void> {
    this.assertNotDisposed();

    if (id === LOCAL_IDB_BACKEND_ID) {
      throw new Error('Cannot remove the local IndexedDB primary backend');
    }

    const replica = this.replicaBackends.get(id);
    // 暂停中的后端也连着远端（只是不跑同步）：删它同样要先把描述符从远端清掉，
    // 否则别的设备的同步对会把这份描述符拉回去，后端就"复活"了。
    const pausedReplica = this.pausedReplicas.get(id);
    // `.meta/backends/{id}.json` is authoritative; `.config/backends/{id}.json`
    // is a legacy residue that is only cleaned up best-effort (it is no longer
    // read, so a failed cleanup cannot resurrect the backend).
    const descPaths = [this.backendFilePath(id), this.legacyBackendFilePath(id)];

    if (replica || pausedReplica) {
      // Backend is actively registered — full cleanup path.
      // 1. Delete the descriptor file on the remote backend DIRECTLY.
      //    This must happen BEFORE removing the sync pair, because once the
      //    sync pair is gone, we can no longer reach the remote through the
      //    normal sync flow. Without this, the remote keeps the file and
      //    another backend's sync pair would pull it back.
      const live = replica ?? pausedReplica!;
      for (const descPath of descPaths) {
        try {
          await live.instance.unlink(descPath);
        } catch { /* not on remote */ }
        await this.unlinkVersionSidecar(live.instance, descPath);
      }

      // 2. 清单是权威：删掉那条条目，文件只是残留。不写墓碑 —— 墓碑要传播
      //    「删除」这个事实，而清单里没有这条已经表达了同一个事实，且不会
      //    误伤别的设备用自己 id 保存的同一份配置。
      await this.removeBackendDescriptor(id);

      // 3. Stop watching and remove sync pair
      this.syncEngine.removePair(live.pairId);
      log.log(`[ConfigRepo] removeBackend: sync pair ${live.pairId} removed`);

      // 3b. KDBX 条目软删：此时副本句柄还在，vault 能推到剩下的副本上。
      //     （顺序不能挪到 dispose 之后 —— 那时已经没有可写的 FS 了。）
      await this.softDeleteSecretEntry(id, (bytes) => this.commitVaultBytes(bytes));

      // 4. Remove from replica map（含暂停的那张表）
      this.replicaBackends.delete(id);
      this.pausedReplicas.delete(id);

      // 5. 交还后端实例（池化实例只减引用，别的 repo 还在用就保留连接）
      if (live.shared) {
        await live.shared.release();
      } else if (live.instance?.dispose) {
        await live.instance.dispose();
      }
    } else {
      // Backend is NOT in replicaBackends — this happens when:
      //   - The backend failed to initialize (e.g. auth error during setupSync)
      //   - A reconnect created a new ConfigRepo that didn't register this backend
      //   - The backend was disabled (enabled === false) and skipped during setupSync
      // 清单条目 + 本地残留一起清掉即可，不需要墓碑。
      log.log(`[ConfigRepo] removeBackend: "${id}" not in replicaBackends, cleaning up descriptor only`);
      await this.removeBackendDescriptor(id);
    }

    // 6. Trigger sync on remaining pairs so the remote cleanup lands.
    this.backendStates.delete(id);
    // 删掉的后端不该留在暂停清单里，否则以后同一 id 被重新添加时会被莫名跳过。
    await this.loadPausedBackends();
    if (this.pausedBackendIds.delete(id)) {
      await this.savePausedBackends();
    }
    this.schedulePostDeleteSync();

    log.log(`[ConfigRepo] removeBackend: ${id} removed (manifest entry deleted, remote files cleaned)`);
  }

  /**
   * Replace a config-sync backend's parameters in place (same id).
   *
   * Probe the new parameters first: if the backend cannot even be created
   * (e.g. missing token), nothing is touched and the error is rethrown.
   * Otherwise the old pair is removed, the descriptor rewritten, and a new
   * pair created against the new target with an initial sync. If that fails,
   * the old descriptor and pair are restored. The descriptor file is never
   * tombstoned, so this never delete-then-recreates it.
   */
  async replaceBackend(
    id: string,
    type: string,
    options: Record<string, unknown>,
    description?: string,
  ): Promise<void> {
    this.assertNotDisposed();
    if (id === LOCAL_IDB_BACKEND_ID) {
      throw new Error('Cannot edit the local IndexedDB primary backend');
    }
    const all = await this.readAllBackendDescriptors();
    const before = all.find((b) => b.id === id);
    if (!before) {
      throw new Error(`Backend "${id}" not found`);
    }

    // Fail before touching the live pair when the new options are invalid.
    const probe = await createBackend({ type, options });
    try { await probe.dispose?.(); } catch { /* best effort */ }

    const newKey = backendDedupKey({ id, type, options });
    const dup = all.find((b) => b.id !== id && backendDedupKey(b) === newKey);
    if (dup) {
      throw new Error(
        `新参数与已有后端「${dup.id}」指向同一远端（类型与参数完全相同），` +
        `请先删除重复后端「${dup.id}」或改用不同参数`,
      );
    }

    // Tear down the old pair (descriptor stays; it is overwritten below).
    // 暂停中的后端也要先拆：它在 pausedReplicas 里照样占着一个远端连接。
    await this.loadPausedBackends();
    const wasPaused = this.pausedBackendIds.has(id);
    const oldReplica = this.replicaBackends.get(id) ?? this.pausedReplicas.get(id);
    if (oldReplica) {
      this.syncEngine.removePair(oldReplica.pairId);
      this.replicaBackends.delete(id);
      this.pausedReplicas.delete(id);
      if (oldReplica.shared) {
        try { await oldReplica.shared.release(); } catch { /* best effort */ }
      } else {
        try { await oldReplica.instance?.dispose?.(); } catch { /* best effort */ }
      }
    }

    try {
      // 暂停态下换参数：`.meta/backends` 该照常更新（那是全体设备共享的拓扑），
      // 但本机仍要保持暂停 —— 先摘掉标记让 setupReplica 正常建对，再重新暂停。
      if (wasPaused) this.pausedBackendIds.delete(id);
      await this.setupReplica(id, type, options, description ?? before.description);
      if (wasPaused) await this.setBackendPaused(id, true);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      log.warn(`[ConfigRepo] replaceBackend: "${id}" failed, rolling back old options:`, err);
      try {
        await this.setupReplica(id, before.type, before.options, before.description);
        if (wasPaused) await this.setBackendPaused(id, true);
      } catch (rollbackErr) {
        log.error(`[ConfigRepo] replaceBackend: rollback for "${id}" ALSO failed:`, rollbackErr);
      }
      throw new Error(`更新后端参数失败：${reason}（已尝试回滚旧参数）`);
    }
  }

  // -----------------------------------------------------------------------
  // IConfigRepo — Group Type
  // -----------------------------------------------------------------------

  private identityPromise: Promise<GroupIdentity> | null = null;

  private async ensureGroupIdentity(kind: SyncGroupKind = 'config', id = CONFIG_GROUP_ID): Promise<GroupIdentity> {
    // setupSync 现在并发校验多个副本：首次身份初始化只能跑一次，
    // 否则并发分支会各自生成不同的 instanceId 并互相覆盖。
    if (!this.identityPromise) {
      this.identityPromise = this.resolveGroupIdentity(kind, id).finally(() => {
        this.identityPromise = null;
      });
    }
    return this.identityPromise;
  }

  /**
   * 本组的同步身份（kind + id + 不可变 instanceId）。
   *
   * 首次调用时若 `.meta/group.json` 里还没有 `instanceId`（老部署），生成一个
   * 并就地写回 —— 只写一次，之后字节相同不再落盘。
   */
  private async resolveGroupIdentity(kind: SyncGroupKind = 'config', id = CONFIG_GROUP_ID): Promise<GroupIdentity> {
    let existingFeatures: GroupDescriptor['features'] | undefined;
    if (!this.instanceId) {
      let existing = null as Awaited<ReturnType<typeof readGroupDescriptor>>;
      try {
        existing = await readGroupDescriptor(this.cachedFS);
      } catch { /* treat as absent */ }
      const known = pickInstanceId(existing);
      existingFeatures = existing?.features ?? CONFIG_GROUP_FEATURES;
      // profile 以显式参数为准；未显式传时沿用描述符里记录的值（老部署没有就是 config）。
      if (!this.profileExplicit && existing?.profile) this.profile = existing.profile.trim() || 'config';

      if (known) {
        this.instanceId = known;
      } else {
        // 本地没有身份 → **先只读收集**各已注册后端根上的 `group.json`，
        // 只有全部为空时才生成一次（见 GROUP-IDENTITY-INIT §3）。
        const collected = await this.collectConfigIdentityCandidates(kind, id);
        this.identityCandidates = collected.candidates;
        const distinct = collected.distinct;

        // 一个后端都没接：身份无意义，先不设。等接入第一个后端（或用户显式设置）
        // 时再按 profile 派生 —— 这正是「本地启动不预置 instanceId」的落地点，
        // 也是新设备能沿用远端老身份（而不是先占一个本地身份）的前提。
        if (!distinct.length && collected.backendCount === 0) {
          this.instanceId = undefined;
          this.configIdentityUnsettled = false;
          log.log(
            `[ConfigRepo] no backend configured — group instanceId left unset (profile "${this.profile}")`,
          );
          existingFeatures = existingFeatures ?? CONFIG_GROUP_FEATURES;
          return {
            kind,
            id,
            instanceId: '',
            ...(this.name ? { name: this.name } : {}),
            ...(existingFeatures ? { features: existingFeatures } : {}),
          };
        }

        // 「有后端但一个都读不到」≠「哪里都没有身份」：这时生成并落盘只会给远端根
        // 引入一个新值，之后必然判成 instance-mismatch。宁可本轮不分配身份，
        // 也不写本地描述符、不碰任何远端（等网络恢复或用户在界面上裁决）。
        if (!distinct.length && collected.backendCount > 0 && collected.readableCount === 0) {
          this.instanceId = undefined;
          this.configIdentityUnsettled = true;
          log.warn(
            `[ConfigRepo] ${collected.backendCount} registered backend(s) but none readable — ` +
              'group instanceId NOT assigned (nothing written, no remote touched)',
          );
          existingFeatures = existingFeatures ?? CONFIG_GROUP_FEATURES;
          return {
            kind,
            id,
            instanceId: '',
            ...(this.name ? { name: this.name } : {}),
            features: existingFeatures,
          };
        }

        const assigned = distinct[0] ?? deriveGroupInstanceId('config', { profile: this.profile });
        this.instanceId = assigned;
        this.configIdentityUnsettled = distinct.length > 1;
        if (this.configIdentityUnsettled) {
          log.warn(
            `[ConfigRepo] config group identity candidates disagree (${distinct.join(' / ')}) — ` +
              `using ${this.instanceId} provisionally, NOT rewriting any root, waiting for the user to decide`,
          );
        }
        if (!distinct.length) {
          log.log(
            `[ConfigRepo] no identity anywhere (local/remote all empty) — ` +
              `derived ${assigned} from profile "${this.profile}"`,
          );
        }
        try {
          await writeGroupDescriptor(this.cachedFS, {
            schemaVersion: 2,
            kind: existing?.kind ?? kind,
            id: existing?.id ?? id,
            instanceId: assigned,
            profile: this.profile,
            ...((existing?.name ?? this.name) ? { name: (existing?.name ?? this.name) as string } : {}),
            features: existing?.features ?? CONFIG_GROUP_FEATURES,
          });
          log.log(`[ConfigRepo] group instanceId assigned: ${assigned} (kind=${existing?.kind ?? kind})`);
        } catch (err) {
          log.warn('[ConfigRepo] failed to persist group instanceId:', err);
        }
      }
    }
    if (!this.identityCandidates.length && this.instanceId) {
      this.identityCandidates = [
        { source: 'local', instanceId: this.instanceId, rootCount: 1, kind, id },
      ];
    }
    return {
      kind,
      id,
      // 身份可能「尚未分配」（已注册的根都读不到时有意不定）——用空串占位，
      // 由 `isValidGroupInstanceId` 判定为无效，调用方据此跳过而不误比对。
      instanceId: this.instanceId ?? '',
      ...(this.name ? { name: this.name } : {}),
      ...(existingFeatures ? { features: existingFeatures } : {}),
    };
  }

  /**
   * 只读收集配置组身份的候选：本地描述符 + 每个已注册后端根的 `group.json`。
   * 只看 `kind` / `id` 与本组一致的根；读失败的根不参与裁决（不猜）。
   */
  private async collectConfigIdentityCandidates(
    kind: SyncGroupKind,
    id: string,
  ): Promise<{
    candidates: IdentityCandidate[];
    distinct: string[];
    /** 已注册的副本后端数（`.meta/backends/` 里真实落盘的描述符）。 */
    backendCount: number;
    /** 其中**确实读到了** `group.json`（含确认空仓库）的根数。 */
    readableCount: number;
  }> {
    const candidates: IdentityCandidate[] = [];
    let local: string | undefined;
    try {
      local = pickInstanceId(await readGroupDescriptor(this.cachedFS));
    } catch { /* 读不到就当没有 */ }
    if (local) {
      candidates.push({ source: 'local', instanceId: local, rootCount: 1, kind, id });
    }

    // 候选来源必须是**真实落盘的** `.meta/backends/`，不能是 backendDescriptorCache：
    // 首次 connect 时该缓存还没 hydrate（createConfigRepo 读描述符用的是 tempRepo），
    // 拿空缓存收集会把「没读」当成「哪里都没身份」，凭空生成 UUID 顶掉远端已有身份，
    // 制造一场必现的同步边界冲突。
    let descriptors: AppDataBackendDescriptor[] = [];
    try {
      descriptors = await this.readAllBackendDescriptors();
    } catch (err) {
      log.warn('[ConfigRepo] collectConfigIdentityCandidates: failed to read .meta/backends:', err);
    }

    let readableCount = 0;
    for (const desc of descriptors) {
      let inst: any;
      try {
        inst = await createBackendWatched(
          { type: desc.type, options: await this.resolveConfigBackendOptions(desc) },
          { what: `配置组后端 ${desc.id} 创建实例` },
        );
      } catch {
        continue;
      }
      try {
        const remote = await withRequestTimeout(
          readGroupDescriptorStrict(inst),
          REMOTE_REQUEST_TIMEOUT_MS,
          `配置组后端 ${desc.id} 读 group.json`,
        );
        // 读到了（哪怕是空仓库 / 别的组）：算「可读」，与「读不到」区分开。
        readableCount += 1;
        if (!remote || remote.kind !== kind || remote.id !== id) continue;
        const value = pickInstanceId(remote);
        if (!value) continue;
        candidates.push({ source: 'remote', backendId: desc.id, instanceId: value, rootCount: 1, kind, id });
      } catch {
        /* 读不到：不参与裁决 */
      } finally {
        try { await inst.dispose?.(); } catch { /* best effort */ }
      }
    }

    const distinct = Array.from(new Set(candidates.map((c) => c.instanceId)));
    for (const c of candidates) {
      c.rootCount = candidates.filter((x) => x.instanceId === c.instanceId).length;
    }
    return { candidates, distinct, backendCount: descriptors.length, readableCount };
  }

  /** 组实例身份（未初始化时先兜底生成并落盘）。 */
  async ensureGroupInstanceId(): Promise<string> {
    return (await this.ensureGroupIdentity()).instanceId;
  }

  /** 组实例身份（同步读取；init 之前可能为 `undefined`）。 */
  getGroupInstanceId(): string | undefined {
    return this.instanceId;
  }

  /** 配置组的身份候选：本地描述符 + 已注册后端根上的值（只读缓存）。 */
  getIdentityCandidates(): IdentityCandidate[] {
    if (this.identityCandidates.length > 0) return this.identityCandidates.map((c) => ({ ...c }));
    if (!this.instanceId) return [];
    return [{ source: 'local', instanceId: this.instanceId, rootCount: 1, kind: 'config', id: CONFIG_GROUP_ID }];
  }

  /**
   * 现场回读各根，重算候选并填充缓存。
   *
   * 缓存只在「初始化时本地没有身份」才被填充；本地已有身份时缓存是空的，
   * 同步 getter 也就只剩一个本地值 —— 界面看不到「本地 6abe… vs 远端 5a52…」
   * 这种真正需要拍板的分歧。所以给界面一个能主动回读的入口。
   */
  async getIdentityCandidatesAsync(): Promise<IdentityCandidate[]> {
    if (!this.instanceId) return [];
    const collected = await this.collectConfigIdentityCandidates('config', CONFIG_GROUP_ID);
    // 本地值始终算一个候选，哪怕读描述符失败（this.instanceId 就是本组身份）。
    if (!collected.candidates.some((c) => c.source === 'local') && this.instanceId) {
      collected.candidates.unshift({
        source: 'local', instanceId: this.instanceId, rootCount: 1, kind: 'config', id: CONFIG_GROUP_ID,
      });
    }
    this.identityCandidates = collected.candidates;
    this.configIdentityUnsettled = collected.distinct.length > 1;
    if (this.configIdentityUnsettled) {
      log.warn(
        `[ConfigRepo] identity candidates disagree (${collected.distinct.join(' / ')}) — ` +
          'left to the user to decide in the UI',
      );
    }
    return this.identityCandidates.map((c) => ({ ...c }));
  }

  /** 候选是否互相矛盾（界面据此要求用户拍板）。 */
  isIdentityUnsettled(): boolean {
    return this.configIdentityUnsettled;
  }

  /**
   * 用户确认后的唯一写入口（配置组）。
   * `rewriteRoots` 为真时把每个副本根的 `/meta/group.json` 统一成该值。
   */
  async setGroupInstanceId(
    instanceId: string,
    options: SetGroupInstanceIdOptions = {},
  ): Promise<SetGroupInstanceIdResult> {
    const roots: GroupInstanceIdRootResult[] = [];
    if (!isValidGroupInstanceId(instanceId)) {
      return { ok: false, reason: '不是合法的 UUID', roots };
    }
    const previous = this.instanceId;
    this.instanceId = instanceId;
    try {
      await writeGroupDescriptor(this.cachedFS, {
        schemaVersion: 2,
        kind: 'config',
        id: CONFIG_GROUP_ID,
        instanceId,
        profile: this.profile,
        ...(this.name ? { name: this.name } : {}),
        features: CONFIG_GROUP_FEATURES,
      });
    } catch (err) {
      this.instanceId = previous;
      return { ok: false, reason: `写本地 .meta/group.json 失败：${(err as Error)?.message ?? String(err)}`, roots };
    }
    this.configIdentityUnsettled = false;

    if (options.rewriteRoots) {
      for (const [id, replica] of this.replicaBackends) {
        const fs = replica.instance;
        if (!fs) continue;
        try {
          let remote: GroupDescriptor | null = null;
          try {
            remote = await readGroupDescriptorStrict(fs);
          } catch (err) {
            roots.push({ backendId: id, ok: false, reason: `读远端失败：${(err as Error)?.message ?? String(err)}` });
            continue;
          }
          if (remote && remote.kind !== 'config') {
            roots.push({ backendId: id, ok: false, reason: `远端是另一个类型（kind=${remote.kind}），不改写` });
            continue;
          }
          const before = pickInstanceId(remote);
          if (before === instanceId) {
            roots.push({ backendId: id, ok: true, ...(before ? { before } : {}) });
            continue;
          }
          await writeGroupDescriptor(fs, {
            schemaVersion: 2,
            kind: 'config',
            id: CONFIG_GROUP_ID,
            instanceId,
            profile: this.profile,
            ...(this.name ? { name: this.name } : {}),
            features: CONFIG_GROUP_FEATURES,
          });
          roots.push({ backendId: id, ok: true, ...(before ? { before } : {}) });
        } catch (err) {
          roots.push({ backendId: id, ok: false, reason: `写远端失败：${(err as Error)?.message ?? String(err)}` });
        }
      }
    }
    return { ok: true, instanceId, roots };
  }

  /**
   * 连接远端前校验归属：属于别的组 → `conflict`（调用方必须跳过、不建同步对）。
   * 老仓库（无 instanceId）会被本组认领。
   */
  private async bindBackendIdentity(
    instance: any,
    backendId: string,
    prefetched?: GroupDescriptor | null,
  ): Promise<'match' | 'claimed' | 'conflict'> {
    try {
      const identity = await this.ensureGroupIdentity();
      const result = await bindRemoteGroupIdentityDetailed(instance, identity, prefetched);
      if (result.state === 'conflict') {
        this.skippedBackends.set(backendId, describeConflict(result));
        this.backendConflicts.set(backendId, {
          backendId,
          reason: describeConflict(result),
          ...(result.conflict ? { conflict: result.conflict } : {}),
          remote: result.remote,
          local: { kind: identity.kind, id: identity.id, instanceId: this.instanceId },
          canAdoptRemoteInstance:
            !!result.remote?.instanceId
            && result.remote.kind === identity.kind
            && result.remote.id === identity.id,
          canRewriteRemoteIdentity: result.remote ? result.remote.kind === identity.kind : false,
          ...(result.unreadable ? { unreadable: true } : {}),
          ...(result.error ? { error: result.error } : {}),
        });
      } else {
        this.skippedBackends.delete(backendId);
        this.backendConflicts.delete(backendId);
      }
      return result.state;
    } catch (err) {
      // 读不到远端描述符（网络/权限）时不能默认放行：跳过比误合并安全。
      log.warn(`[ConfigRepo] identity check failed for backend "${backendId}", skipping it:`, err);
      const message = (err as Error)?.message ?? String(err);
      this.skippedBackends.set(backendId, `归属校验失败：${message}`);
      this.backendConflicts.set(backendId, {
        backendId,
        reason: `归属校验失败：${message}`,
        remote: null,
        local: { kind: 'config', id: CONFIG_GROUP_ID, instanceId: this.instanceId },
        canAdoptRemoteInstance: false,
        canRewriteRemoteIdentity: false,
      });
      return 'conflict';
    }
  }

  /** 因归属他人而被跳过的后端（id → 原因）。 */
  listSkippedBackends(): { backendId: string; reason: string }[] {
    return Array.from(this.skippedBackends, ([backendId, reason]) => ({ backendId, reason }));
  }

  /** 归属冲突的完整信息（配置组也会被别的组占用同一个根）。 */
  listBackendConflicts(): BackendConflictInfo[] {
    return Array.from(this.backendConflicts.values());
  }

  /** 用户确认后解决配置组某个后端的归属冲突。 */
  async resolveBackendConflict(
    backendId: string,
    mode: BackendConflictResolution,
  ): Promise<BackendConflictResolutionResult> {
    const identity = await this.ensureGroupIdentity();
    const desc = (this.backendDescriptorCache ?? []).find((b) => b.id === backendId);
    if (!desc) {
      return { mode, ok: false, reason: `找不到后端 ${backendId}（可能已被删除）` };
    }
    let instance: any;
    try {
      instance = await createBackend({
        type: desc.type,
        options: await this.resolveConfigBackendOptions(desc),
      });
    } catch (err) {
      return { mode, ok: false, reason: `创建后端失败：${(err as Error)?.message ?? String(err)}` };
    }
    try {
      const result = await resolveRemoteIdentity(instance, identity, mode);
      if (!result.ok) return { mode, ok: false, ...(result.reason ? { reason: result.reason } : {}) };
      if (mode === 'adopt-remote-instance' && result.instanceId) {
        this.instanceId = result.instanceId;
        try {
          await writeGroupDescriptor(this.cachedFS, {
            schemaVersion: 2,
            kind: identity.kind,
            id: identity.id,
            instanceId: this.instanceId,
            ...(identity.kind === 'config' ? { profile: this.profile } : {}),
            ...(this.name ? { name: this.name } : {}),
            features: CONFIG_GROUP_FEATURES,
          });
        } catch (err) {
          log.warn('[ConfigRepo] failed to persist adopted instanceId:', err);
        }
      }
      this.backendConflicts.delete(backendId);
      this.skippedBackends.delete(backendId);
      return {
        mode,
        ok: true,
        ...(result.instanceId ? { instanceId: result.instanceId } : {}),
        ...(result.aliasInstanceId ? { aliasInstanceId: result.aliasInstanceId } : {}),
      };
    } catch (err) {
      return { mode, ok: false, reason: `对齐失败：${(err as Error)?.message ?? String(err)}` };
    } finally {
      try { await instance.dispose?.(); } catch { /* best effort */ }
    }
  }

  /**
   * 确保统一组描述符（`.meta/group.json`）就位。
   *
   * **已停写 `group-type` 标记**：`/.config/group-type` 与 `/.meta/group-type`
   * 都不再生成。组类型现在只由描述符的 `kind` 表达，标记仅作旧部署的读取兼容
   * （`getGroupType()`、`probeGroupTypeDetailed()` 的 legacy 分支），遗留文件会被顺手清掉。
   * `type` 参数只为兼容既有调用方保留，不再决定任何写入内容。
   */
  async ensureGroupType(type: SyncGroupType): Promise<void> {
    this.assertNotDisposed();
    log.log(`[ConfigRepo] ensureGroupType(${type}): 只确保 group.json，不写 group-type 标记`);
    // Unified group descriptor (`.meta/group.json`) — written once, for both
    // kinds. Renames update it explicitly; launches must not rewrite it (that
    // would produce needless sync churn).
    const existingDescriptor = await readGroupDescriptor(this.cachedFS);
    if (!existingDescriptor) {
      this.instanceId = deriveGroupInstanceId('config', { profile: this.profile });
      await writeGroupDescriptor(this.cachedFS, {
        schemaVersion: 2,
        kind: 'config',
        id: CONFIG_GROUP_ID,
        instanceId: this.instanceId,
        profile: this.profile,
        ...(this.name ? { name: this.name } : {}),
        features: CONFIG_GROUP_FEATURES,
      });
    } else if (existingDescriptor.schemaVersion !== 2) {
      // One-time upgrade of a legacy descriptor: drop the deprecated
      // `updatedAt` and adopt schemaVersion 2. After this, byte-identical
      // launches never write again.
      const name = existingDescriptor.name ?? this.name;
      await writeGroupDescriptor(this.cachedFS, {
        schemaVersion: 2,
        kind: 'config',
        id: existingDescriptor.id ?? CONFIG_GROUP_ID,
        ...(existingDescriptor.profile ? { profile: existingDescriptor.profile } : {}),
        ...(name ? { name } : {}),
        features: existingDescriptor.features ?? CONFIG_GROUP_FEATURES,
      });
    }
    // 组实例身份：缺失（老部署）时生成一次并写进 `.meta/group.json`，之后不可变。
    const knownInstanceId = pickInstanceId(existingDescriptor);
    if (knownInstanceId) {
      this.instanceId = knownInstanceId;
    } else if (!this.instanceId) {
      this.instanceId = deriveGroupInstanceId('config', { profile: this.profile });
      await writeGroupDescriptor(this.cachedFS, {
        schemaVersion: 2,
        kind: existingDescriptor?.kind ?? 'config',
        id: existingDescriptor?.id ?? CONFIG_GROUP_ID,
        instanceId: this.instanceId,
        profile: this.profile,
        ...((existingDescriptor?.name ?? this.name) ? { name: (existingDescriptor?.name ?? this.name) as string } : {}),
        ...(existingDescriptor?.features ? { features: existingDescriptor.features } : {}),
      });
      log.log(`[ConfigRepo] assigned group instanceId ${this.instanceId} (kind=${existingDescriptor?.kind ?? 'config'}, profile=${this.profile})`);
    }
    log.log('[ConfigRepo] group descriptor ensured');
    // 标记已停写，遗留的那份只剩副作用：配置组同步会把它推回每个远端根，于是
    // 「删掉又被写回」。见即清。
    if (await this.safeExists(this.cachedFS, LEGACY_GROUP_TYPE_FILE)) {
      try {
        await this.cachedFS.unlink(LEGACY_GROUP_TYPE_FILE);
        log.log('[ConfigRepo] removed stale legacy .meta/group-type');
      } catch (err: any) {
        log.warn(`[ConfigRepo] failed to remove legacy .meta/group-type: ${err.message}`);
      }
    }
  }

  /** Read the group-type marker. Returns null if not set (new path, then legacy). */
  async getGroupType(): Promise<SyncGroupType | null> {
    this.assertNotDisposed();
    for (const path of [GROUP_TYPE_FILE, LEGACY_GROUP_TYPE_FILE]) {
      try {
        const raw = await this.cachedFS.readFile(path, 'utf-8');
        const type = (raw as string).trim() as SyncGroupType;
        if (type === 'config-sync' || type === 'data-sync') return type;
      } catch {
        /* try legacy */
      }
    }
    return null;
  }

  // -----------------------------------------------------------------------
  // IConfigRepo — App Data Groups (data-sync groups)
  // -----------------------------------------------------------------------

  /** Path for a single app data group descriptor: .config/app-data-groups/{appId}/{id}.json */
  private appDataGroupFilePath(id: string, appId = this.appId): string {
    return `${APP_DATA_GROUPS_DIR}/${appId}/${id}.json`;
  }

  /** Legacy descriptor path: .meta/app-data-groups/{appId}/{id}.json */
  private legacyAppDataGroupFilePath(id: string, appId = this.appId): string {
    return `${LEGACY_APP_DATA_GROUPS_DIR}/${appId}/${id}.json`;
  }

  /**
   * Write a data-group descriptor to `.config/app-data-groups/` (registration
   * + bootstrap copy). The legacy `.meta/app-data-groups/` mirror is no longer
   * written; it is still read so old layouts keep working.
   *
   * 这份描述符是**引导副本**：它让只有配置组凭据的新设备知道有哪些数据组、
   * 远端在哪。权威定义在数据组自己的 `.meta/backends/`。
   *
   * 幂等：按规范化字节比较，相同则不写；`createdAt` 与磁盘现值取 `min`，
   * 因此时间戳差异不会让两台设备互相覆盖。
   */
  private async writeAppDataGroupDescriptorFile(
    id: string,
    descriptor: AppDataGroupDescriptor,
  ): Promise<void> {
    const existing = await this.readAppDataGroupDescriptor(id);
    const text = serializeAppDataGroupDescriptor(mergeDescriptorCreatedAt(descriptor, existing));
    const bytes = new TextEncoder().encode(text);
    const author = `${this.appId}/${this.nodeId}`;
    const descPath = this.appDataGroupFilePath(id);
    if ((await this.readTextIfExists(descPath)) === text) return;
    await this.ensureDir(descPath);
    await this.cachedFS.writeFile(descPath, bytes);
    const version = await incrementVersion(this.fullFS, descPath, bytes, author);
    await this.writeVersionSidecar(descPath, version);
  }

  /**
   * 应用数据组后端文件目录（平铺，不额外套 `<groupId>.backends/`）：
   * `/.config/app-data-groups/<appId>/backends/`。
   *
   * 归属靠文件内的 `groupId` 字段区分：同一 app 下不同组即使后端 id 相同，
   * 也各用各自的文件，不会在同步时互相覆盖（同一组不同端点同理）。
   */
  private appDataBackendsDirPath(appId = this.appId): string {
    return `${APP_DATA_GROUPS_DIR}/${appId}/backends`;
  }

  private appDataBackendFilePath(backendId: string, appId = this.appId): string {
    return `${this.appDataBackendsDirPath(appId)}/${backendId}.json`;
  }

  /** 读本 app 目录下所有后端文件（忽略损坏/非本格式的文件）。 */
  private async readAppDataBackendFiles(appId = this.appId): Promise<AppDataBackendFileDescriptor[]> {
    const dir = this.appDataBackendsDirPath(appId);
    let entries: string[];
    try {
      entries = await this.cachedFS.readdir(dir);
    } catch {
      return [];
    }
    const out: AppDataBackendFileDescriptor[] = [];
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      try {
        const raw = await this.cachedFS.readFile(`${dir}/${entry}`);
        const parsed = JSON.parse(new TextDecoder().decode(toUint8Array(raw)));
        if (
          parsed &&
          typeof parsed.id === 'string' &&
          typeof parsed.groupId === 'string' &&
          typeof parsed.type === 'string' &&
          parsed.options &&
          typeof parsed.options === 'object'
        ) {
          out.push(parsed as AppDataBackendFileDescriptor);
        }
      } catch { /* skip corrupt */ }
    }
    return out;
  }

  /** 读某个数据组声明的全部后端文件（按 id 去重，先到先得）。 */
  private async readAppDataBackendFilesForGroup(
    groupId: string,
    appId = this.appId,
  ): Promise<AppDataBackendDescriptor[]> {
    const byId = new Map<string, AppDataBackendDescriptor>();
    for (const file of await this.readAppDataBackendFiles(appId)) {
      if (file.groupId !== groupId) continue;
      if (byId.has(file.id)) continue;
      const { groupId: _groupId, ...desc } = file;
      byId.set(file.id, desc);
    }
    return Array.from(byId.values());
  }

  /** 幂等写一个后端文件（`createdAt` 取 min，避免两节点互覆盖时间戳）。 */
  private async writeAppDataBackendFile(
    groupId: string,
    descriptor: AppDataBackendDescriptor,
  ): Promise<void> {
    // 引导副本同样不许带凭据（config 模式）。
    const safe = descriptor.credentialMode === 'config'
      ? { ...descriptor, options: stripAccountFields(descriptor.type, descriptor.options) }
      : descriptor;
    const backendPath = this.appDataBackendFilePath(safe.id);
    let existing: AppDataBackendFileDescriptor | null = null;
    try {
      const raw = await this.cachedFS.readFile(backendPath);
      existing = JSON.parse(new TextDecoder().decode(toUint8Array(raw)));
    } catch { /* first write */ }
    if (existing && existing.groupId !== groupId) {
      // 平铺目录里文件名就是 backend id：别组已占用同一个 id 时不能覆盖，
      // 否则同步时两组会互相改写。新组应使用端点指纹（内含 groupId）作为 id。
      throw new Error(
        `Backend id "${descriptor.id}" is already used by data group "${existing.groupId}" in this app; ` +
        `choose a different backend id`,
      );
    }
    const merged = mergeBackendDescriptor(
      existing ?? undefined,
      { ...safe, groupId } as AppDataBackendDescriptor,
    );
    const text = serializeBackendDescriptor(merged as AppDataBackendFileDescriptor);
    const bytes = new TextEncoder().encode(text);
    if ((await this.readTextIfExists(backendPath)) === text) return;
    await this.ensureDir(backendPath);
    await this.cachedFS.writeFile(backendPath, bytes);
    const version = await incrementVersion(
      this.fullFS,
      backendPath,
      bytes,
      `${this.appId}/${this.nodeId}`,
    );
    await this.writeVersionSidecar(backendPath, version);
  }

  /**
   * 用权威后端列表重写本组的后端文件：缺的补齐、多的删除（删除走墓碑）。
   * 目录是平铺共享的，只处理 `groupId` 属于本组的文件，别组文件不碰。
   */
  private async reconcileAppDataBackendFiles(
    groupId: string,
    backends: AppDataBackendDescriptor[],
  ): Promise<void> {
    const keep = new Set(backends.map(b => b.id));
    for (const desc of backends) {
      await this.writeAppDataBackendFile(groupId, desc);
    }
    for (const file of await this.readAppDataBackendFiles()) {
      if (file.groupId !== groupId) continue;
      if (keep.has(file.id)) continue;
      await this.deleteFile(this.appDataBackendFilePath(file.id));
    }
  }

  /**
   * 读组后端：新布局（独立文件）优先；旧描述符里还带 `backends` 数组时，
   * 迁移成文件并回写描述符（去掉数组），让两种布局收敛到同一种。
   */
  private async resolveAppDataGroupBackends(
    id: string,
    descriptor: AppDataGroupDescriptor | null,
  ): Promise<AppDataBackendDescriptor[]> {
    const files = await this.readAppDataBackendFilesForGroup(id);
    if (files.length > 0) return files;
    const legacy = descriptor?.backends ?? [];
    if (legacy.length === 0) return [];
    for (const desc of legacy) {
      await this.writeAppDataBackendFile(id, desc);
    }
    await this.writeAppDataGroupDescriptorFile(id, descriptor!);
    log.log(`[ConfigRepo] ${id}: 旧描述符后端数组已迁移为 ${legacy.length} 个独立文件`);
    return legacy;
  }

  /**
   * 由端点指纹派生后端 id：同类型 + 同身份参数（不含 token）→ 同 id。
   *
   * 不再混入 groupId：共享同一个远端根的几个应用组，必须落到同一个
   * `.meta/backends/{id}.json`，否则每个组都会把对方的 backend 当自己的候选，
   * 在同一根上建出重复同步对。不同组指向同一端点本来就会被共享根校验拦下，
   * 因此去掉 groupId 不会让非共享组发生文件名碰撞。
   */
  private async deriveAppDataBackendId(
    _groupId: string,
    descriptor: Pick<AppDataBackendDescriptor, 'type' | 'options' | 'accountBackendId' | 'credentialMode'>,
  ): Promise<string> {
    // backendDedupKey 会把 config 模式的账号来源计入指纹：同端点不同账号不会被
    // 派生成同一个文件 id。
    const fingerprint = `${descriptor.type}:${backendDedupKey({ id: '', ...descriptor })}`;
    const hash = (await sha256(new TextEncoder().encode(fingerprint)))
      .replace(/^sha256:/, '')
      .slice(0, 10);
    return `${descriptor.type}-${hash}`;
  }

  /**
   * 规范化一个数据组后端描述符，得到「可以落盘」的形状。
   *
   * `credentialMode: 'config'` 的描述符永远不保存账号字段：这里统一剥离，
   * 保证 `.meta/backends/`、引导副本和 listDeclaredBackends() 都不会带凭据。
   */
  prepareAppDataBackendDescriptor(desc: AppDataBackendDescriptor): AppDataBackendDescriptor {
    if (desc.credentialMode !== 'config') return desc;
    const stripped = stripAccountFields(desc.type, desc.options);
    return stripped === desc.options ? desc : { ...desc, options: stripped };
  }

  /**
   * Resolve the options a data backend must be CONNECTED with.
   *
   * - `credentialMode: 'config'` → borrow account fields from the referenced
   *   config-sync backend at call time. The result is memory-only: callers must
   *   persist the descriptor returned by prepareAppDataBackendDescriptor().
   * - `credentialMode: 'inline'` (default) → legacy behavior: options are used
   *   as-is; an optional `accountBackendId` still merges MISSING account fields.
   */
  async resolveAppDataBackendOptions(
    desc: AppDataBackendDescriptor,
    groupId?: string,
  ): Promise<Record<string, unknown>> {
    if (desc.accessMode === 'ro' && !backendSupportsAccessMode(desc.type, 'ro')) {
      throw new Error(
        `数据后端「${desc.id}」类型 ${desc.type} 不支持只读模式（accessMode=ro）`,
      );
    }
    const base = await this.resolveAppDataBackendBaseOptions(desc);
    // 账号来源解析完之后再过一层秘密存储：库里还没有 ref 时这里原样返回。
    return this.resolveDataBackendOptionsForRead({ ...desc, options: base }, groupId);
  }

  /** 账号来源解析（`credentialMode` / `accountBackendId`），不含秘密存储。 */
  private async resolveAppDataBackendBaseOptions(
    desc: AppDataBackendDescriptor,
  ): Promise<Record<string, unknown>> {
    if (desc.credentialMode === 'config') {
      return this.resolveConfigAccountOptions(desc);
    }
    if (!desc.accountBackendId) {
      return desc.options;
    }
    // Find the referenced config-sync backend's options
    const allBackends = await this.readAllBackendDescriptors();
    const accountBackend = allBackends.find(b => b.id === desc.accountBackendId);
    if (!accountBackend) {
      throw new Error(`Account backend "${desc.accountBackendId}" not found for data backend "${desc.id}"`);
    }
    // Merge account fields from the referenced backend into this backend's options
    return mergeAccountFields(desc.type, accountBackend.options, desc.options);
  }

  /**
   * `credentialMode: 'config'` 的账号解析。
   *
   * 规则（与设计稿一致）：
   * - 必须有 accountBackendId，且在配置同步组里能找到同 id 的后端；
   * - 类型必须一致（不做跨类型字段猜测）；
   * - 必填账号字段在源里不能为空；
   * - 账号字段一律以源为准（覆盖本地残留），其余字段用数据后端自己的。
   * 错误信息只出现 backend id / 字段名，绝不带凭据值。
   */
  private async resolveConfigAccountOptions(desc: AppDataBackendDescriptor): Promise<Record<string, unknown>> {
    const accountBackendId = typeof desc.accountBackendId === 'string' ? desc.accountBackendId.trim() : '';
    if (!accountBackendId) {
      throw new Error(
        `数据后端「${desc.id}」使用 credentialMode=config，但没有指定 accountBackendId（账号来源）`,
      );
    }
    const accountFields = getAccountFields(desc.type);
    if (accountFields.length === 0) {
      throw new Error(
        `数据后端「${desc.id}」（${desc.type}）没有声明 accountFields，` +
        `credentialMode=config 不适用；请改成 inline 或去掉该模式`,
      );
    }

    const findSource = async () =>
      (await this.readAllBackendDescriptors()).find((b) => b.id === accountBackendId);
    let source = await findSource();
    if (!source) {
      // 配置可能刚被其它节点推送过来：强制重读一次再判定。
      source = await findSource();
    }
    if (!source) {
      throw new Error(
        `配置同步组里找不到账号后端「${accountBackendId}」（数据后端「${desc.id}」需要它提供账号）。` +
        `请先连接配置同步组、恢复该账号，或把该后端切换为 inline`,
      );
    }
    if (source.type !== desc.type) {
      throw new Error(
        `数据后端「${desc.id}」的类型是 ${desc.type}，但账号后端「${accountBackendId}」的类型是 ` +
        `${source.type}：credentialMode=config 要求同类型账号`,
      );
    }

    const requiredKeys = new Set(
      (getBackendMetadata(desc.type)?.fields ?? [])
        .filter((f) => f.required && accountFields.includes(f.key))
        .map((f) => f.key),
    );
    const missing = accountFields.filter((field) => {
      const value = source!.options?.[field];
      const empty = value === undefined || value === null || value === '';
      return empty && requiredKeys.has(field);
    });
    if (missing.length > 0) {
      throw new Error(
        `账号后端「${accountBackendId}」缺少必填账号字段：${missing.join(', ')}（数据后端「${desc.id}」）`,
      );
    }

    const resolved = { ...stripAccountFields(desc.type, desc.options) };
    for (const field of accountFields) {
      const value = source.options?.[field];
      if (value !== undefined && value !== null) resolved[field] = value;
    }
    return resolved;
  }

  /**
   * 读一个数据组后端根上的 `.meta/group.json`（只读，不写、不建同步对）。
   *
   * `null` = 空仓库（可以认领）；抛错 = 读不到（调用方必须 fail-closed）。
   * 复用的实例由调用方负责 dispose。
   */
  private async readRemoteGroupDescriptor(
    desc: Pick<AppDataBackendDescriptor, 'id' | 'type' | 'options'>,
    instance?: BackendInstance,
  ): Promise<GroupDescriptor | null> {
    const own = instance ?? await createBackend({
      type: desc.type,
      options: await this.resolveDataBackendOptionsForRead(desc),
    });
    try {
      return await withRequestTimeout(
        readGroupDescriptorStrict(own as any),
        REMOTE_REQUEST_TIMEOUT_MS,
        `数据组后端 ${desc.id} 读 group.json`,
      );
    } finally {
      if (!instance) {
        try { await (own as any)?.dispose?.(); } catch { /* best effort */ }
      }
    }
  }

  /**
   * 同一个远端目录只能归一个组。`.meta/group.json` 里的 `kind`/`id` 就是归属
   * 记录 —— 它与「本地方知不知道这个组」无关，描述符丢了也照样能判定。
   */
  private assertRemoteNotOwnedByOthers(
    remote: GroupDescriptor | null,
    backendId: string,
    ownerId: string,
    options: { allowSharedRoot?: boolean } = {},
  ): void {
    if (!remote) return;
    if (remote.kind === 'data' && remote.id === ownerId) return;
    if (options.allowSharedRoot && remote.kind === 'data') {
      // 共享根候选：是不是合法成员交给绑定阶段判定（alias 命中才建对）。
      return;
    }
    const who = remote.kind === 'data'
      ? `数据组「${remote.id}」${remote.instanceId ? `（instanceId=${remote.instanceId}）` : ''}`
      : `配置同步组（kind=${remote.kind ?? '未知'}${remote.id ? `，id=${remote.id}` : ''}）`;
    throw new Error(
      `后端「${backendId}」指向的远端目录已被${who}占用：同一个远端目录不能归两个组` +
      `（否则两条同步链会互相改写身份、版本与墓碑）。请直接加载该组，或为它改用不同的 basePath/repo`,
    );
  }

  /**
   * Reject two groups pointing at the exact same remote endpoint. Two groups
   * syncing the same files independently would fight over deletions and
   * tombstones (see SYNC-GROUP-UNIFICATION §4.3).
   */
  private async assertNoSharedRemote(
    backends: AppDataBackendDescriptor[],
    ownerId: string,
    options: { allowSharedRoot?: boolean } = {},
  ): Promise<void> {
    const candidates = new Set(backends.map((b) => backendDedupKey(b)));
    if (candidates.size === 0) return;

    for (const backend of await this.readAllBackendDescriptors()) {
      if (candidates.has(backendDedupKey(backend))) {
        throw new Error(
          `数据组「${ownerId}」的后端「${backend.id}」与配置同步组后端指向同一远端` +
          `（类型与参数完全相同），两个组不能共用同一远端目录，请改用不同的 basePath/repo`,
        );
      }
    }

    if (!options.allowSharedRoot) {
      for (const other of await this.listAppDataGroups()) {
        if (other.id === ownerId) continue;
        for (const backend of other.backends) {
          if (candidates.has(backendDedupKey(backend))) {
            throw new Error(
              `数据组「${ownerId}」的后端「${backend.id}」与数据组「${other.id}」的后端` +
              `「${backend.id}」指向同一远端（类型与参数完全相同），请为其中一个组更换 basePath`,
            );
          }
        }
      }
    }

    // 远端归属探测（fail-closed）：上面两轮只看「本地知道的组」，描述符列表为空
    // 或读失败时校验会静默空跑 —— 2026-11-25 线上凭空多出一个同远端组就是这么来
    // 的（描述符丢了，新组照样建成功，之后两个组互相改写 `.meta/group.json`）。
    // 远端根里的 `.meta/group.json` 才是归属的权威记录，所以逐个真读一次：
    // 有主且不是本组 → 拒绝；读不到（且不是「确实不存在」）→ 也拒绝。
    for (const backend of backends) {
      if (backend.type === localPrimaryType('data')) continue; // 本地存储没有远端根
      let instance: BackendInstance;
      try {
        instance = await createBackendWatched(
          {
            type: backend.type,
            options: await this.resolveDataBackendOptionsForRead(backend),
          },
          { what: `数据组后端 ${backend.id} 创建实例（归属探测）` },
        );
      } catch (err) {
        // 实例都建不出来（类型未注册 / 参数不全）：组照旧可以保存，init() 会把
        // 错误挂在该后端上，不会产生同步对 —— 也就不存在两个组抢同一个根。
        log.warn(
          `[ConfigRepo] assertNoSharedRemote: 无法创建后端「${backend.id}」` +
          `（${(err as Error)?.message ?? String(err)}），跳过远端归属探测`,
        );
        continue;
      }
      let remote: GroupDescriptor | null;
      try {
        remote = await this.readRemoteGroupDescriptor(backend, instance);
      } catch (err) {
        if (isMissingDescriptorError(err)) continue; // 目录/文件确实不存在 → 空仓库
        throw new Error(
          `无法读取后端「${backend.id}」的远端 .meta/group.json（${(err as Error)?.message ?? String(err)}）：` +
          `无法判断该远端目录是否已被其它同步组占用，已拒绝创建数据组「${ownerId}」。` +
          `请检查后端参数与网络后重试`,
        );
      } finally {
        try { await instance.dispose?.(); } catch { /* best effort */ }
      }
      this.assertRemoteNotOwnedByOthers(remote, backend.id, ownerId, options);
    }
  }

  async createAppDataGroup(
    id: string,
    backends: AppDataBackendDescriptor[],
    options: {
      name?: string;
      features?: Partial<SyncGroupFeatures>;
      allowSharedRoot?: boolean;
    } = {},
  ): Promise<AppDataGroup> {
    this.assertNotDisposed();

    if (this.appDataGroups.has(id)) {
      throw new Error(`App data group "${id}" already exists. Use removeAppDataGroup() first.`);
    }

    log.log(`[ConfigRepo] createAppDataGroup: creating "${id}" with ${backends.length} backend(s)`);

    // 声明值（可落盘）与运行时值（含账号）分开：credentialMode=config 的后端
    // 只把位置字段写进 `.meta/backends/`，账号在每次连接时现取。
    const declaredBackends: AppDataBackendDescriptor[] = [];
    const resolvedBackends: AppDataBackendDescriptor[] = [];
    for (const desc of backends) {
      // 先规范化（config 模式剥离账号字段），再做 id 派生：派生指纹不应吃到凭据。
      const prepared = this.prepareAppDataBackendDescriptor(desc);
      // UI 自动生成的占位 id（与组 id 相同）改为端点指纹：同一端点在任何节点
      // 都落到同一个文件名；用户显式填写的 id 保持原样，兼容旧配置与测试。
      const backendId = prepared.id === id ? await this.deriveAppDataBackendId(id, prepared) : prepared.id;
      assertValidBackendId(backendId);
      const declared = { ...prepared, id: backendId };
      declaredBackends.push(declared);
      const runtimeOptions = await this.resolveAppDataBackendOptions(declared, id);
      resolvedBackends.push({ ...declared, options: runtimeOptions });
    }

    // Cross-group uniqueness: no two groups may share the same remote endpoint
    // unless the caller explicitly allows a shared root (UI then asks the user
    // to join as an alias after the ownership conflict is surfaced).
    await this.assertNoSharedRemote(resolvedBackends, id, options);

    // 新建组**不再无条件生成**实例身份：已有登记（引导副本）时沿用它的值，
    // 否则留空交给 init() 的「先读后定」流程（见 GROUP-IDENTITY-INIT.zh-CN.md）。
    const registered = await this.readAppDataGroupDescriptor(id).catch(() => null);
    // 显式新建空组时，如果引导副本或后端文件里已经有拓扑（新设备/清空本页后重连），
    // 采用已有拓扑而不是写一份空组：否则 reconcile 会把远端既有后端删掉。
    if (declaredBackends.length === 0 && registered) {
      const existingBackends = await this.resolveAppDataGroupBackends(id, registered);
      if (existingBackends.length > 0) declaredBackends.push(...existingBackends);
    }
    const instanceId = pickInstanceId(registered) ?? undefined;

    // Create the data-sync group implementation. It receives the DECLARED
    // descriptors (no credentials in config mode) and resolves them itself
    // before building pairs, so load-time and write-time share one path.
    const group = new AppDataGroupImpl(
      id,
      this.appId,
      declaredBackends,
      this.pollIntervalMs,
      this,
      // 显式新拓扑：以参数为准并写入 `.meta/backends/`。
      {
        name: options.name,
        features: options.features,
        backendsAreAuthoritative: true,
        instanceId,
      },
    );
    await group.init();

    // Save the **bootstrap copy** to `.config/app-data-groups/{appId}/{id}.json`
    // (+ legacy `.meta/` mirror). The data group's own `.meta/backends/` stays
    // authoritative; this file lets a new device discover the group.
    const descriptor: AppDataGroupDescriptor = {
      id,
      groupType: 'data-sync',
      instanceId: group.getGroupInstanceId() ?? instanceId,
      ...(options.name ? { name: options.name } : {}),
      ...(options.features ? { features: options.features } : {}),
      backends: group.listDeclaredBackends(),
    };
    await this.writeAppDataGroupDescriptorFile(id, descriptor);
    // 真正的新建空组没有既有拓扑可删；不要在这里 reconcile —— 首轮配置同步可能
    // 正在把远端后端文件拉到本地，此时按空列表删除会写墓碑，反过来清空远端。
    if (!(backends.length === 0 && !registered)) {
      await this.reconcileAppDataBackendFiles(id, group.listDeclaredBackends());
    }

    this.appDataGroups.set(id, group);
    log.log(`[ConfigRepo] createAppDataGroup: "${id}" created`);

    return group;
  }

  /**
   * Rewrite an app data group's **bootstrap copy** at
   * `.config/app-data-groups/{appId}/{id}.json` (plus the legacy `.meta/`
   * mirror). The authoritative backend list lives in the data group's own
   * `.meta/backends/`; this file only lets a new device that has nothing but
   * the config group's credentials discover the data groups and their remotes.
   *
   * 幂等：投影字节相同则不写（见 `writeAppDataGroupDescriptorFile`）。
   */
  async updateAppDataGroupDescriptor(
    id: string,
    backends: AppDataBackendDescriptor[],
    meta?: { name?: string; features?: Partial<SyncGroupFeatures>; instanceId?: string },
  ): Promise<void> {
    this.assertNotDisposed();
    // 引导副本也绝不能带凭据：config 模式统一剥离后再写。
    const safeBackends = backends.map((backend) => this.prepareAppDataBackendDescriptor(backend));
    // 保留显示名、能力位与组实例身份：增删后端不能把它们抹掉（实例身份
    // 一旦丢失/被换掉，远端归属校验就会误判成「别人的仓库」）。
    // 唯一例外是 meta.instanceId：用户确认「采用远端身份」后要显式覆盖。
    const existing = await this.readAppDataGroupDescriptor(id);
    const name = meta?.name ?? existing?.name;
    const features = meta?.features ?? existing?.features;
    const liveGroup = this.appDataGroups.get(id);
    const liveInstanceId = liveGroup?.getGroupInstanceId();
    const instanceId = isValidGroupInstanceId(meta?.instanceId)
      ? meta!.instanceId
      : pickInstanceId(existing) ?? (isValidGroupInstanceId(liveInstanceId) ? liveInstanceId : undefined);
    const descriptor: AppDataGroupDescriptor = {
      id,
      groupType: 'data-sync',
      ...(instanceId ? { instanceId } : {}),
      ...(name ? { name } : {}),
      ...(features ? { features } : {}),
      backends: safeBackends,
    };
    // 显式清空后端：这是用户真实意图（移除该组最后一个后端），允许推送空副本。
    if (safeBackends.length === 0) this.explicitEmptyDescriptors.add(id);
    else this.explicitEmptyDescriptors.delete(id);
    await this.writeAppDataGroupDescriptorFile(id, descriptor);
    // 后端本身写在独立文件里：先补齐/删除文件，再推描述符（描述符不再含数组）。
    await this.reconcileAppDataBackendFiles(id, safeBackends);
    // 描述符是「引导副本」：它必须尽快与数据组真实拓扑一致，否则远端会留旧值。
    this.scheduleDescriptorPush();
  }

  /**
   * 合并同一轮内的多次描述符改写，只触发一次配置组 flush。
   *
   * 刻意不 await：addBackend/removeBackend 已经在等后端的首次同步，
   * 再同步等一轮配置组全量 flush 只会让「添加后端」按钮更慢；
   * 这里放到下一轮事件循环推送，失败也只记录日志（poll 仍是兜底）。
   */
  private scheduleDescriptorPush(): void {
    if (this.disposed) return;
    if (this.descriptorPushTimer) return;
    this.descriptorPushTimer = setTimeout(() => {
      this.descriptorPushTimer = undefined;
      if (this.disposed) return;
      void this.flush().catch((err) => {
        log.warn('[ConfigRepo] 引导副本 flush 失败（等待下一轮 poll 兜底）:', err);
      });
    }, 0);
  }

  /**
   * Change a data-sync group's display name only. `id`, backends, local stores
   * and remote data are untouched, so existing sync pairs keep working.
   */
  async updateAppDataGroupName(id: string, name: string): Promise<void> {
    this.assertNotDisposed();
    const normalized = normalizeGroupName(name);
    const existing = await this.readAppDataGroupDescriptor(id);
    if (!existing) {
      throw new Error(`App data group "${id}" not found`);
    }
    // 数据组自己的 `.meta/group.json` 是权威名；先写它，再回刷引导副本。
    const live = this.appDataGroups.get(id);
    if (live) {
      live.name = normalized;
      try {
        await live.writeOwnGroupDescriptor();
      } catch (err) {
        log.warn(`[ConfigRepo] updateAppDataGroupName: "${id}" group.json update failed:`, err);
      }
    }
    const descriptor: AppDataGroupDescriptor = {
      ...existing,
      id,
      groupType: 'data-sync',
      name: normalized,
    };
    await this.writeAppDataGroupDescriptorFile(id, descriptor);
  }

  /**
   * Replace a data-sync backend's parameters in place (same backend id).
   *
   * Changing parameters means switching to a different remote target: the live
   * group is disposed (old pairs torn down), the descriptor is rewritten, and a
   * fresh group instance creates pairs + performs the initial sync. Old remote
   * data is NOT migrated. If the new options cannot be instantiated, nothing is
   * touched; if re-initialisation fails, the old descriptor is restored.
   */
  async replaceAppDataGroupBackend(
    groupId: string,
    backendId: string,
    type: string,
    options: Record<string, unknown>,
    description?: string,
    meta?: { accountBackendId?: string | null; credentialMode?: 'inline' | 'config'; accessMode?: 'rw' | 'ro' },
  ): Promise<AppDataGroup> {
    this.assertNotDisposed();
    assertValidBackendId(backendId);
    const descriptor = await this.readAppDataGroupDescriptor(groupId);
    if (!descriptor) {
      throw new Error(`App data group "${groupId}" not found`);
    }
    // 权威列表优先取数据组自己的声明（描述符只是引导副本，可能落后）。
    const live = this.appDataGroups.get(groupId);
    const declared = live?.listDeclaredBackends()
      ?? await this.resolveAppDataGroupBackends(groupId, descriptor);
    const index = declared.findIndex((b) => b.id === backendId);
    if (index < 0) {
      throw new Error(`Backend "${backendId}" not found in data group "${groupId}"`);
    }

    // Validate the new parameters before disposing the existing pair.
    // 声明值（落盘）与解析值（建实例）分开：config 模式只落位置字段。
    // `meta.accountBackendId === null` 表示显式清掉引用（转回 inline）。
    const base: AppDataBackendDescriptor = {
      ...declared[index],
      type,
      options,
      description: description ?? declared[index].description,
    };
    if (meta?.accountBackendId === null) delete base.accountBackendId;
    else if (meta?.accountBackendId !== undefined) base.accountBackendId = meta.accountBackendId;
    if (meta?.credentialMode !== undefined) base.credentialMode = meta.credentialMode;
    if (meta?.accessMode !== undefined) {
      if (meta.accessMode === 'rw') delete base.accessMode;
      else base.accessMode = meta.accessMode;
    }
    const candidate = this.prepareAppDataBackendDescriptor(base);
    const mergedOptions = await this.resolveAppDataBackendOptions(candidate, groupId);
    const probe = await createBackend({ type, options: mergedOptions });
    // 顺手用这个实例做远端归属探测（不额外建连接）：同一个远端目录不能换给
    // 别的组，否则新参数一挂上就会和原主互相改写身份与墓碑。读不到就保留旧参数。
    let probeRemote: GroupDescriptor | null = null;
    let probeError: unknown = null;
    try {
      if (type !== localPrimaryType('data')) {
        probeRemote = await this.readRemoteGroupDescriptor(
          { id: backendId, type, options: mergedOptions },
          probe,
        );
      }
    } catch (err) {
      probeError = err;
    } finally {
      try { await probe.dispose?.(); } catch { /* best effort */ }
    }
    if (probeError && !isMissingDescriptorError(probeError)) {
      throw new Error(
        `无法读取后端「${backendId}」的远端 .meta/group.json（${(probeError as Error)?.message ?? String(probeError)}）：` +
        `无法判断该远端目录是否已被其它同步组占用，已保留原参数。请检查后端参数与网络后重试`,
      );
    }
    this.assertRemoteNotOwnedByOthers(probeRemote, backendId, groupId);

    const oldBackends = declared.map((b) => ({ ...b }));
    const nextBackends = declared.map((b, i) => (i === index ? candidate : b));
    // 换后端参数不能换掉组身份：沿用现有实例身份（否则远端归属会失效）。
    const descriptorNow = await this.readAppDataGroupDescriptor(groupId);
    const instanceIdFromLive = live?.getGroupInstanceId();
    const instanceId = pickInstanceId(descriptorNow)
      ?? (isValidGroupInstanceId(instanceIdFromLive) ? instanceIdFromLive : undefined);

    const localSecretFeatures = live?.features?.secretStore
      ? { secretStore: live.features.secretStore }
      : undefined;

    if (live) {
      await live.dispose();
      this.appDataGroups.delete(groupId);
    }
    // 本机专属 features（当前只有 `secretStore`）不随引导副本走，重建组时必须显式带过去，
    // 否则换一次后端参数就等于关掉了这个数据组的秘密存储。
    const localFeatures = localSecretFeatures;

    try {
      // 先让数据组写自己的权威定义（`.meta/backends/`），再回刷引导副本。
      const group = new AppDataGroupImpl(
        groupId,
        this.appId,
        nextBackends,
        this.pollIntervalMs,
        this,
        {
          backendsAreAuthoritative: true,
          ...(instanceId ? { instanceId } : {}),
          ...(localFeatures ? { localFeatures } : {}),
        },
      );
      await group.init();
      // 换了参数（含凭据）就重新双写：否则旧 `secretRef` 里的 hash 与新明文永远对不上，
      // 读取会一直回退到明文并刷告警。开关没开时是空操作。
      await group.refreshSecretRefFor(backendId);
      await this.updateAppDataGroupDescriptor(groupId, group.listDeclaredBackends());
      this.appDataGroups.set(groupId, group);
      return group;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      log.warn(`[ConfigRepo] replaceAppDataGroupBackend: "${backendId}" failed, rolling back:`, err);
      try {
        const restored = new AppDataGroupImpl(
          groupId,
          this.appId,
          oldBackends,
          this.pollIntervalMs,
          this,
          {
            backendsAreAuthoritative: true,
            ...(instanceId ? { instanceId } : {}),
            ...(localFeatures ? { localFeatures } : {}),
          },
        );
        await restored.init();
        await this.updateAppDataGroupDescriptor(groupId, restored.listDeclaredBackends());
        this.appDataGroups.set(groupId, restored);
      } catch (rollbackErr) {
        log.error('[ConfigRepo] replaceAppDataGroupBackend: rollback ALSO failed:', rollbackErr);
      }
      throw new Error(`更新后端参数失败：${reason}（已尝试回滚旧参数）`);
    }
  }

  /**
   * 显式在两种凭证来源之间转换一个数据组后端。
   *
   * - `target: 'config'`：剥离自身账号字段，改为引用配置同步组账号（落盘不含凭据）。
   * - `target: 'inline'`：把当前解析出的账号**写入自身 options**（显式迁移，
   *   凭据从此随描述符落盘），并清掉 `accountBackendId`。
   *
   * 两个方向都用 replace 重建同步对（不迁移远端数据，语义与改参数相同）。
   */
  async convertAppDataBackendCredentialMode(
    groupId: string,
    backendId: string,
    target: 'config' | 'inline',
    options: { accountBackendId?: string } = {},
  ): Promise<AppDataGroup> {
    this.assertNotDisposed();
    const descriptor = await this.readAppDataGroupDescriptor(groupId);
    if (!descriptor) {
      throw new Error(`App data group "${groupId}" not found`);
    }
    const live = this.appDataGroups.get(groupId);
    const declared = live?.listDeclaredBackends()
      ?? await this.resolveAppDataGroupBackends(groupId, descriptor);
    const current = declared.find((b) => b.id === backendId);
    if (!current) {
      throw new Error(`Backend "${backendId}" not found in data group "${groupId}"`);
    }

    if (target === 'config') {
      const accountBackendId = options.accountBackendId?.trim();
      if (!accountBackendId) {
        throw new Error('转成引用模式（credentialMode=config）必须指定 accountBackendId');
      }
      if (current.credentialMode === 'config' && current.accountBackendId === accountBackendId) {
        return this.getAppDataGroupOrThrow(groupId);
      }
      const locationOnly = stripAccountFields(current.type, current.options);
      return this.replaceAppDataGroupBackend(
        groupId,
        backendId,
        current.type,
        locationOnly,
        current.description,
        { credentialMode: 'config', accountBackendId },
      );
    }

    if (current.credentialMode !== 'config') {
      return this.getAppDataGroupOrThrow(groupId);
    }
    // 转回 inline 前必须先能解析出账号，否则写进去的是空值。
    const resolved = await this.resolveAppDataBackendOptions(current, groupId);
    return this.replaceAppDataGroupBackend(
      groupId,
      backendId,
      current.type,
      resolved,
      current.description,
      { credentialMode: 'inline', accountBackendId: null },
    );
  }

  /** 取一个已加载的数据组；没有则报错（转换入口用）。 */
  private async getAppDataGroupOrThrow(groupId: string): Promise<AppDataGroup> {
    const existing = this.appDataGroups.get(groupId);
    if (existing) return existing;
    return this.getAppDataGroup(groupId);
  }

  /**
   * 批量转换一个数据组所有后端的凭证来源。
   *
   * 逐个走 `convertAppDataBackendCredentialMode`（每次重建同步对，远端数据不动）；
   * 单个失败只记入 `skipped`，不影响其它后端。类型没有账号字段的后端天然无需转换。
   */
  async convertAppDataGroupCredentialMode(
    groupId: string,
    target: 'config' | 'inline',
    options: {
      accountBackendIdByType?: Record<string, string>;
      backendIds?: string[];
    } = {},
  ): Promise<{ converted: string[]; skipped: Array<{ backendId: string; reason: string }> }> {
    this.assertNotDisposed();
    const descriptor = await this.readAppDataGroupDescriptor(groupId);
    if (!descriptor) {
      throw new Error(`App data group "${groupId}" not found`);
    }
    const live = this.appDataGroups.get(groupId);
    const declared = live?.listDeclaredBackends()
      ?? await this.resolveAppDataGroupBackends(groupId, descriptor);
    const accountBackends = target === 'config' ? await this.listAccountBackends() : [];

    const converted: string[] = [];
    const skipped: Array<{ backendId: string; reason: string }> = [];

    for (const desc of declared) {
      if (options.backendIds && !options.backendIds.includes(desc.id)) continue;
      if (getAccountFields(desc.type).length === 0) continue;

      if (target === 'config') {
        if (desc.credentialMode === 'config' && desc.accountBackendId) continue;
        let accountBackendId = options.accountBackendIdByType?.[desc.type];
        if (!accountBackendId) {
          const sameType = accountBackends.filter((b) => b.type === desc.type);
          if (sameType.length === 1) {
            accountBackendId = sameType[0].id;
          } else {
            skipped.push({
              backendId: desc.id,
              reason: sameType.length === 0
                ? `配置同步组里没有 ${desc.type} 类型的账号后端`
                : `${desc.type} 类型有 ${sameType.length} 个账号后端，请用 accountBackendIdByType 指定`,
            });
            continue;
          }
        }
        try {
          await this.convertAppDataBackendCredentialMode(groupId, desc.id, 'config', { accountBackendId });
          converted.push(desc.id);
        } catch (err) {
          skipped.push({
            backendId: desc.id,
            reason: err instanceof Error ? err.message : String(err),
          });
        }
        continue;
      }

      if (desc.credentialMode !== 'config') continue;
      try {
        await this.convertAppDataBackendCredentialMode(groupId, desc.id, 'inline');
        converted.push(desc.id);
      } catch (err) {
        skipped.push({
          backendId: desc.id,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { converted, skipped };
  }

  /**
   * 让引用模式的后端用上配置组里的最新账号：先全部解析成功，再整体重建同步对。
   *
   * 不做「热替换凭据」：后端实例的凭据在创建时就固定了，只能重建 pair。
   * 整体重建一次即可，不必逐个后端拆装，也避免中途半旧半新。
   */
  async refreshAppDataGroupCredentials(
    groupId: string,
    backendIds?: string[],
  ): Promise<{ refreshed: string[] }> {
    this.assertNotDisposed();
    const descriptor = await this.readAppDataGroupDescriptor(groupId);
    if (!descriptor) {
      throw new Error(`App data group "${groupId}" not found`);
    }
    const live = this.appDataGroups.get(groupId);
    const declared = live?.listDeclaredBackends()
      ?? await this.resolveAppDataGroupBackends(groupId, descriptor);
    const targets = declared.filter((b) =>
      b.credentialMode === 'config'
      && !!b.accountBackendId
      && (!backendIds || backendIds.includes(b.id)));
    if (targets.length === 0) return { refreshed: [] };

    // fail-closed：只要有一个引用的账号现在解析不出来，就什么也不拆。
    for (const target of targets) {
      await this.resolveAppDataBackendOptions(target, groupId);
    }

    const oldBackends = declared.map((b) => ({ ...b }));
    const instanceIdNow = await this.readAppDataGroupDescriptor(groupId);
    const instanceIdFromLive = live?.getGroupInstanceId();
    const instanceId = pickInstanceId(instanceIdNow)
      ?? (isValidGroupInstanceId(instanceIdFromLive) ? instanceIdFromLive : undefined);

    if (live) {
      await live.dispose();
      this.appDataGroups.delete(groupId);
    }
    // 本机专属 features 不随引导副本走，重建组时显式带过去（见 replaceAppDataGroupBackend）。
    const localFeatures = live?.features?.secretStore
      ? { secretStore: live.features.secretStore }
      : undefined;

    try {
      const group = new AppDataGroupImpl(
        groupId,
        this.appId,
        oldBackends,
        this.pollIntervalMs,
        this,
        {
          backendsAreAuthoritative: true,
          ...(instanceId ? { instanceId } : {}),
          ...(localFeatures ? { localFeatures } : {}),
        },
      );
      await group.init();
      await this.updateAppDataGroupDescriptor(groupId, group.listDeclaredBackends());
      this.appDataGroups.set(groupId, group);
      return { refreshed: targets.map((t) => t.id) };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      log.warn(`[ConfigRepo] refreshAppDataGroupCredentials: "${groupId}" failed, rolling back:`, err);
      try {
        const restored = new AppDataGroupImpl(
          groupId,
          this.appId,
          oldBackends,
          this.pollIntervalMs,
          this,
          {
            backendsAreAuthoritative: true,
            ...(instanceId ? { instanceId } : {}),
            ...(localFeatures ? { localFeatures } : {}),
          },
        );
        await restored.init();
        await this.updateAppDataGroupDescriptor(groupId, restored.listDeclaredBackends());
        this.appDataGroups.set(groupId, restored);
      } catch (rollbackErr) {
        log.error('[ConfigRepo] refreshAppDataGroupCredentials: rollback ALSO failed:', rollbackErr);
      }
      throw new Error(`刷新账号失败：${reason}（已尝试恢复原连接）`);
    }
  }

  /**
   * 引用账号是否已过期。只检查**已加载**的组（未加载就没有同步对，谈不上
   * 用着旧账号）；返回空数组即无需处理。
   */
  async getAppDataGroupCredentialStaleness(groupId: string): Promise<CredentialStalenessEntry[]> {
    this.assertNotDisposed();
    const live = this.appDataGroups.get(groupId);
    if (!live?.checkCredentialStaleness) return [];
    return live.checkCredentialStaleness();
  }

  async getConfigSyncGroupDescriptor(): Promise<ConfigSyncGroupDescriptor | null> {    this.assertNotDisposed();
    for (const path of [CONFIG_SYNC_GROUP_FILE, LEGACY_CONFIG_SYNC_GROUP_FILE]) {
      try {
        const raw = await this.cachedFS.readFile(path);
        const parsed = JSON.parse(new TextDecoder().decode(toUint8Array(raw)));
        if (parsed && parsed.groupType === 'config-sync') {
          return parsed as ConfigSyncGroupDescriptor;
        }
      } catch { /* absent — treated as default */ }
    }
    return null;
  }

  /**
   * Change the config-sync group's display name only. Backends, the local
   * store and remote data are untouched.
   */
  async updateConfigSyncGroupDescriptor(patch: { name: string }): Promise<ConfigSyncGroupDescriptor> {
    this.assertNotDisposed();
    const normalized = normalizeGroupName(patch?.name);
    const descriptor: ConfigSyncGroupDescriptor = {
      groupType: 'config-sync',
      name: normalized,
    };
    const bytes = new TextEncoder().encode(JSON.stringify(descriptor, null, 2));
    const author = `${this.appId}/${this.nodeId}`;
    for (const path of [CONFIG_SYNC_GROUP_FILE, LEGACY_CONFIG_SYNC_GROUP_FILE]) {
      await this.ensureDir(path);
      await this.cachedFS.writeFile(path, bytes);
      const version = await incrementVersion(this.fullFS, path, bytes, author);
      await this.writeVersionSidecar(path, version);
    }
    // Keep `.meta/group.json` in sync with the display name.
    const identity = await this.ensureGroupIdentity();
    await writeGroupDescriptor(this.cachedFS, {
      schemaVersion: 2,
      kind: 'config',
      id: CONFIG_GROUP_ID,
      ...(identity.instanceId ? { instanceId: identity.instanceId } : {}),
      profile: this.profile,
      name: normalized,
      features: CONFIG_GROUP_FEATURES,
    });
    return descriptor;
  }

  private async readAppDataGroupDescriptor(id: string): Promise<AppDataGroupDescriptor | null> {
    for (const descPath of [this.appDataGroupFilePath(id), this.legacyAppDataGroupFilePath(id)]) {
      try {
        const raw = await this.cachedFS.readFile(descPath);
        const parsed = JSON.parse(new TextDecoder().decode(toUint8Array(raw)));
        if (parsed && parsed.id === id && parsed.groupType === 'data-sync') {
          return parsed as AppDataGroupDescriptor;
        }
      } catch { /* try next layout */ }
    }
    return null;
  }

  async getAppDataGroup(id: string): Promise<AppDataGroup> {
    this.assertNotDisposed();

    // Return cached instance if available
    const cached = this.appDataGroups.get(id);
    if (cached) return cached;

    // Load from descriptor (new layout first, then legacy)
    const descriptor = await this.readAppDataGroupDescriptor(id);
    if (!descriptor) {
      throw new Error(`App data group "${id}" not found`);
    }
    const backends = await this.resolveAppDataGroupBackends(id, descriptor);
    const group = new AppDataGroupImpl(
      id,
      this.appId,
      backends,
      this.pollIntervalMs,
      this,
      descriptor,
    );
    await group.init({ deferRemote: true });
    this.appDataGroups.set(id, group);
    // 自愈：引导副本可能落后于数据组自己的权威拓扑（历史上改过后端但没回刷、
    // 或两台设备互相覆盖过）。这里按权威列表重写一次（字节相同则不写），
    // 后台建对完成后再补一次，把远端拉回来的 `.meta/backends/` 也算进来。
    await this.syncBootstrapDescriptor(id, group);
    const ready = group.whenBackendsReady?.();
    if (ready) {
      void ready
        .then(() => this.syncBootstrapDescriptor(id, group))
        .catch(() => { /* 后台段失败不影响已返回的实例 */ });
    }
    return group;
  }

  /**
   * 用数据组自己的权威后端列表回刷 `.config/app-data-groups/{appId}/{id}.json`。
   *
   * 只在本地已有声明时执行：新设备首次连接、数据组本地库还是空的时候，
   * 权威列表为空，此时写描述符会把远端已登记的拓扑抹成空组。
   */
  private async syncBootstrapDescriptor(id: string, group: AppDataGroupImpl): Promise<void> {
    try {
      const declared = group.listDeclaredBackends();
      if (declared.length === 0) return;
      await this.updateAppDataGroupDescriptor(id, declared);
    } catch (err) {
      log.warn(`[ConfigRepo] ${id}: 引导副本回刷失败（忽略）:`, err);
    }
  }

  async listAppDataGroups(): Promise<AppDataGroupDescriptor[]> {
    this.assertNotDisposed();
    const byId = new Map<string, AppDataGroupDescriptor>();
    for (const dir of [
      `${APP_DATA_GROUPS_DIR}/${this.appId}`,
      `${LEGACY_APP_DATA_GROUPS_DIR}/${this.appId}`,
    ]) {
      let entries: string[];
      try {
        entries = await this.cachedFS.readdir(dir);
      } catch {
        continue; // this layout has no descriptors yet
      }
      for (const entry of entries) {
        if (!entry.endsWith('.json')) continue;
        const filePath = `${dir}/${entry}`;
        // 目录清单可能比事实旧（缓存按 ETag 复用，删除不会改变 ETag），
        // 于是已删除的描述符会被反复重新读取、每次一个 404 请求。
        // 读到一次 404 就记下来，本会话内不再重试。
        if (this.missingDescriptorFiles.has(filePath)) continue;
        try {
          const raw = await this.cachedFS.readFile(filePath);
          const desc = JSON.parse(new TextDecoder().decode(toUint8Array(raw)));
          if (desc.id && desc.groupType === 'data-sync' && !byId.has(desc.id)) {
            const descriptor = desc as AppDataGroupDescriptor;
            // 兼容旧描述符：数组仍会被解析出来，新布局从独立文件补齐。
            descriptor.backends = await this.resolveAppDataGroupBackends(desc.id, descriptor);
            byId.set(desc.id, descriptor);
          }
        } catch (err) {
          // 只有「确实不存在」才缓存；其它错误（网络/鉴权）下次仍应重试。
          const code = (err as { code?: string } | null)?.code;
          if (code === 'ENOENT' || (err instanceof Error && /not\s*found/i.test(err.message))) {
            this.missingDescriptorFiles.add(filePath);
          }
        }
      }
    }
    return Array.from(byId.values());
  }

  /**
   * 「引导副本只升不降」：本地 `.config/app-data-groups/{appId}/{id}.json` 若声明
   * **0 个后端**，而任何副本上同一路径还带着非空后端列表，就采用远端那份。
   *
   * 为什么必须做：本页「清除同步组配置」后本地库被重建，应用会先建一个只有隐式
   * 本地存储的空 default 组并写下 `backends: []`；配置组后端一接上，首轮双向同步
   * 以本地为准，这份空副本就会把远端登记的真实拓扑抹平（2026-11-24 线上实际发生）。
   *
   * 例外：本会话内用户显式清空后端（`updateAppDataGroupDescriptor(id, [])`）是
   * 真实意图，允许推送空副本，不参与自愈。
   */
  private async healEmptyBootstrapDescriptors(): Promise<void> {
    if (this.replicaBackends.size === 0) return;
    let localDescriptors: AppDataGroupDescriptor[];
    try {
      localDescriptors = await this.listAppDataGroups();
    } catch {
      return;
    }
    for (const descriptor of localDescriptors) {
      if ((descriptor.backends?.length ?? 0) > 0) continue;
      if (this.explicitEmptyDescriptors.has(descriptor.id)) continue;
      const descPath = this.appDataGroupFilePath(descriptor.id);
      const backendsDir = this.appDataBackendsDirPath();
      for (const [replicaId, replica] of this.replicaBackends) {
        let remote: any;
        let remoteBackends: AppDataBackendDescriptor[] = [];
        try {
          const raw = await withRequestTimeout(
            replica.instance.readFile(descPath),
            REMOTE_REQUEST_TIMEOUT_MS,
            `${replicaId} 读取引导副本`,
          );
          remote = JSON.parse(new TextDecoder().decode(toUint8Array(raw)));
          // 新布局：后端在独立文件里，描述符本身不再带数组。
          let entries: string[] = [];
          try {
            entries = await replica.instance.readdir(backendsDir);
          } catch { /* 该副本还没有后端目录 */ }
          for (const entry of entries) {
            if (!entry.endsWith('.json')) continue;
            try {
              const rawFile = await replica.instance.readFile(`${backendsDir}/${entry}`);
              const parsed = JSON.parse(new TextDecoder().decode(toUint8Array(rawFile)));
              if (parsed?.groupId !== descriptor.id) continue;
              const { groupId: _groupId, ...desc } = parsed;
              remoteBackends.push(desc);
            } catch { /* skip corrupt */ }
          }
        } catch {
          continue; // 该副本没这份描述符 / 读不到：换下一个
        }
        if (!remote || remote.id !== descriptor.id || remote.groupType !== 'data-sync') continue;
        if (remoteBackends.length === 0 && Array.isArray(remote.backends)) {
          remoteBackends = remote.backends;
        }
        if (remoteBackends.length === 0) continue;
        await this.writeAppDataGroupDescriptorFile(descriptor.id, {
          id: descriptor.id,
          groupType: 'data-sync',
          ...(remote.instanceId ? { instanceId: remote.instanceId } : {}),
          ...(remote.name ? { name: remote.name } : {}),
          ...(remote.features ? { features: remote.features } : {}),
          backends: remoteBackends,
        });
        await this.reconcileAppDataBackendFiles(descriptor.id, remoteBackends);
        log.warn(
          `[ConfigRepo] ${descriptor.id}: 本地引导副本为空，采用远端拓扑（${remoteBackends.length} 个后端），避免覆盖远端设置`,
        );
        break;
      }
    }
  }

  /**
   * 删除一个数据组的登记（`.config/app-data-groups/{appId}/{id}.json` + 该组
   * 在配置仓的后端描述符）。
   *
   * @param appId 目标登记所属的 appId，默认为本实例的 appId。传其它 appId 时
   *   只删配置仓里那份登记与引导副本，不会（也无法）去 dispose 另一个
   *   appId 实例里的组句柄 —— 调用方应优先走实例注册表，让实例自己刷新。
   */
  async removeAppDataGroup(id: string, appId = this.appId): Promise<void> {
    this.assertNotDisposed();

    if (appId === this.appId) {
      const group = this.appDataGroups.get(id);
      if (group) {
        await group.dispose();
        this.appDataGroups.delete(id);
      }
    }

    // 后端是独立文件：逐个删（每个都写墓碑，远端才会跟着清掉）。
    // 只删本组（group id 匹配）的文件，同目录其它组的后端不碰。
    for (const backend of await this.readAppDataBackendFilesForGroup(id, appId)) {
      const backendPath = this.appDataBackendFilePath(backend.id, appId);
      try {
        await this.deleteFile(backendPath);
      } catch (err) {
        log.log(`[ConfigRepo] removeAppDataGroup: deleteFile failed for backend "${backend.id}" at ${backendPath}:`, err);
        try { await this.cachedFS.unlink(backendPath); } catch { /* already gone */ }
        await this.unlinkVersionSidecar(this.cachedFS, backendPath);
      }
    }

    // Use deleteFile (tombstone) so the deletion propagates to remote
    // replicas (e.g. the config-sync repo on Gitee) and is NOT resurrected
    // by sync pulling the still-existing remote descriptor back.
    for (const descPath of [this.appDataGroupFilePath(id, appId), this.legacyAppDataGroupFilePath(id, appId)]) {
      try {
        await this.deleteFile(descPath);
      } catch (err) {
        log.log(`[ConfigRepo] removeAppDataGroup: deleteFile failed for "${id}" at ${descPath}:`, err);
        try { await this.cachedFS.unlink(descPath); } catch { /* already gone */ }
        await this.unlinkVersionSidecar(this.cachedFS, descPath);
      }
    }
    log.log(`[ConfigRepo] removeAppDataGroup: "${appId}/${id}" removed`);
  }

  async listAccountBackends(): Promise<BackendDescriptor[]> {
    this.assertNotDisposed();
    const allBackends = await this.readAllBackendDescriptors();
    // Only return backends whose type has accountFields declared
    return allBackends.filter(b => getAccountFields(b.type).length > 0);
  }

  private tryParse(content: string): unknown {
    try {
      return JSON.parse(content);
    } catch {
      return content;
    }
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('ConfigRepo has been disposed');
    }
  }
}

// ---------------------------------------------------------------------------
// AppDataGroupImpl — data-sync group implementation
// ---------------------------------------------------------------------------

/**
 * A data-sync group that provides direct file system access for app data.
 *
 * Uses a separate IndexedDB store (or InMemory in Node.js) as local primary,
 * with bi-directional sync to each registered data backend.
 */
/** 阶段 1 的产物：后端实例 + 已读到的远端 `group.json`（`null` = 空仓库）。 */
interface PreparedDataBackend {
  desc: AppDataBackendDescriptor;
  instance: any;
  remote: GroupDescriptor | null;
  readError?: string;
  /** 连接时解析出的运行时 options（含从配置组借来的账号，仅内存）。 */
  runtimeOptions?: Record<string, unknown>;
}

/**
 * 账号字段指纹：把账号值做一次 32 位 FNV-1a 哈希，只用于「变了没有」的判断。
 *
 * 不能直接存原文——`getBackendSyncStates()` 是公开的，存原文等于把凭据泄
 * 出去；哈希不可逆，且对比范围只有同类型同字段。
 */
function accountFingerprint(type: string, options: Record<string, unknown> | undefined): string {
  const fields = getAccountFields(type);
  const payload = fields
    .map((f) => {
      const v = options?.[f];
      return `${f}=${typeof v === 'string' ? v : JSON.stringify(v ?? '')}`;
    })
    .join('\u0001');
  let hash = 0x811c9dc5;
  for (let i = 0; i < payload.length; i += 1) {
    hash ^= payload.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

class AppDataGroupImpl implements AppDataGroup {
  readonly groupId: string;
  readonly appId: string;
  readonly kind = 'data' as const;
  readonly features: SyncGroupFeatures;
  name?: string;
  fs: any;

  private syncEngine: ZenFSSync;
  private localFS: BackendInstance;
  /** 本地主存储的可同步视图；建对外阶段复用，避免重复包裹。 */
  private localSyncable: SyncableFS | null = null;
  /**
   * 后台「建实例 → 定身份 → 建同步对 → 首同步 → watch」的完成信号。
   *
   * `init()` 只做本地部分就返回（本地 fs、墓碑、后端清单、本地身份），远端探测与
   * 建对全部挪到这里：一个不响应的后端不能再把 `getAppDataGroup()` / `connect()`
   * 挂住，UI 打开即可列出组与后端清单。
   */
  private remoteSetupPromise: Promise<void> | null = null;
  private dataBackends: Map<string, { instance: any; syncable: SyncableFS; pairId: string; desc: AppDataBackendDescriptor }> = new Map();
  /**
   * 本机暂停的数据后端。与配置组同一手法：暂停的副本挪出 `dataBackends`，
   * 所有遍历 `dataBackends` 的流程（墓碑目标、确认、状态上报）自动跳过。
   */
  private pausedDataBackends: Map<string, { instance: any; syncable: SyncableFS; pairId: string; desc: AppDataBackendDescriptor }> = new Map();
  /** 本机暂停的后端 id（`dataBackends` + `pausedDataBackends` 的子集）。 */
  private pausedBackendIds = new Set<string>();
  private pausedStateLoaded = false;
  private backendStates: Map<string, BackendSyncState> = new Map();
  /** 解析早于建档的回退记录（见 `noteSecretFallback()`），建档时补进状态。 */
  private pendingSecretFallbacks: Map<string, SecretFallbackState> = new Map();
  private disposed = false;
  /** 同步对事件订阅者，见 `onSyncEvent()`。 */
  private syncEventHandlers = new Set<(event: SyncGroupSyncEvent) => void>();

  /** `.meta/` stores shared with the config-sync group. */
  private tombstones!: TombstoneStore;
  private versions!: VersionStore;
  private conflicts!: ConflictStore;
  private postDeleteTimer?: ReturnType<typeof setTimeout>;
  /**
   * 墓碑路径的同步排除表（与配置组同一套机制）。
   *
   * 保留期内的墓碑路径不参与同步：否则副本上的残留会被当作"远端内容"逐文件
   * 拉回本地，把已删除的目录复活。数组与各同步对共享同一实例（zen-fs-sync
   * 每次检测时实时读取 `filter.excludePrefixes`），原地更新即可生效。
   *
   * 除墓碑外还固定排除 `.meta/group.json`：它是本组的同步身份，只允许身份流程
   * 写入；让普通内容同步搬它，等于让"谁最后写谁赢"决定组身份。
   */
  private static readonly PERMANENT_SYNC_EXCLUSIONS = [
    ...CONFIG_ONLY_PREFIXES,
    GROUP_DESCRIPTOR_FILE,
    // 与配置组一致：冲突归档是本地备份，默认不跨设备同步。
    CONFLICTS_DIR,
    `${CONFLICTS_DIR}/`,
    LEGACY_CONFLICTS_DIR,
    `${LEGACY_CONFLICTS_DIR}/`,
    // 与配置组一致：`.meta/local/` 只在本机成立，不参与内容同步。
    META_LOCAL_DIR,
    `${META_LOCAL_DIR}/`,
    // 数据组密钥库同理（`.meta/secrets.kdbx` 等）：自管提交点，不随内容同步。
    ...vaultPaths('data').excludePrefixes,
  ];
  private readonly tombstoneExcludePrefixes: string[] = [...AppDataGroupImpl.PERMANENT_SYNC_EXCLUSIONS];
  private readonly syncFilter: SyncFilter = { excludePrefixes: this.tombstoneExcludePrefixes };
  /**
   * 只读镜像对专用过滤器：额外把整个 `.meta/` 排除。只读后端不参与墓碑
   * 确认、版本记录与后端清单的写回，这些元数据不应从它拉下来覆盖本地。
   */
  private readonly readOnlyExcludePrefixes: string[] = [
    ...AppDataGroupImpl.PERMANENT_SYNC_EXCLUSIONS,
    META_DIR,
    `${META_DIR}/`,
  ];
  private readonly readOnlySyncFilter: SyncFilter = { excludePrefixes: this.readOnlyExcludePrefixes };
  /** 上次从数据后端预取墓碑的时间戳（节流用，见 prefetchRemoteTombstones）。 */
  private lastTombstonePrefetchAt = 0;

  constructor(
    groupId: string,
    appId: string,
    backends: AppDataBackendDescriptor[],
    pollIntervalMs: number | undefined,
    parent: ConfigRepo,
    descriptor: Pick<AppDataGroupDescriptor, 'name' | 'features'> & {
      /** 组实例身份（来自引导副本或本地 `.meta/group.json`）。 */
      instanceId?: string;
      /**
       * `createAppDataGroup` / `replaceAppDataGroupBackend` 传入的是**显式新拓扑**
       * （例如同一个 groupId 被删除后用不同后端重建），此时以构造参数为准并
       * 覆盖 `.meta/backends/`；普通 `getAppDataGroup` 读取时以磁盘为准。
       */
      backendsAreAuthoritative?: boolean;
      /**
       * 本机专属的 `features`（例如 `secretStore` 开关）。参与本机 `.meta/group.json`
       * 与运行期判断，但**不**进 `_declaredFeatures`，所以不会随引导副本同步出去。
       * 换参数（`replaceAppDataGroupBackend`）会把旧组的这份状态带过来。
       */
      localFeatures?: Partial<SyncGroupFeatures>;
    } = {},
  ) {
    this.groupId = groupId;
    this.appId = appId;
    this.name = descriptor.name;
    this.instanceId = isValidGroupInstanceId(descriptor.instanceId) ? descriptor.instanceId : undefined;
    this.bootstrapInstanceId = this.instanceId;
    this.features = {
      ...DATA_GROUP_DEFAULT_FEATURES,
      ...descriptor.features,
      ...(descriptor.localFeatures ?? {}),
      // Tombstones are the deletion-correctness primitive: always on.
      tombstones: true,
    };
    this.parent = parent;
    this.syncEngine = new ZenFSSync();
    this.localFS = null as any;
    this.fs = null as any;
    this._backends = backends;
    this._pollIntervalMs = pollIntervalMs;
    this._backendsAreAuthoritative = descriptor.backendsAreAuthoritative === true;
    this._declaredFeatures = descriptor.features;
  }

  private parent: ConfigRepo;
  private _backends: AppDataBackendDescriptor[];
  /**
   * 组实例身份（UUID）。同步边界：远端 `.meta/group.json` 的 `instanceId`
   * 不一致就不建同步对，因此不同同步组之间永不互相搬运数据。
   */
  private instanceId?: string;
  /** 引导副本（配置组 `.config/app-data-groups/...`）里登记的实例身份。 */
  private bootstrapInstanceId?: string;
  /** 本地 `.meta/group.json` 里已有的实例身份。 */
  private localInstanceId?: string;
  /**
   * 身份候选（本地 / 引导副本 / 每个远端根）。
   * 只有全部为空时才允许生成新 UUID；互相矛盾时只记录候选，不静默择一。
   */
  private identityCandidates: IdentityCandidate[] = [];
  /** 候选之间存在分歧：界面必须让用户决定，代码不做选择。 */
  private identityUnsettled = false;
  /** 因归属他人而被跳过的后端 id → 原因。 */
  private skippedBackends = new Map<string, string>();
  /** 归属冲突的完整信息（两侧 kind / id / instanceId + 可执行动作）。 */
  private backendConflicts = new Map<string, BackendConflictInfo>();
  private _pollIntervalMs?: number;
  private _backendsAreAuthoritative: boolean;
  /** 引导副本（`.config/` 里的描述符）原有的能力位，用于回刷时不丢信息。 */
  private _declaredFeatures?: Partial<SyncGroupFeatures>;

  /** Local "backend" id used in tombstone bookkeeping. */
  private get localBackendId(): string {
    return `local:${this.groupId}`;
  }

  /** All backend ids that must confirm a tombstone before GC. Read-only mirrors never confirm. */
  private allBackendIds(): string[] {
    return [
      this.localBackendId,
      ...Array.from(this.dataBackends.entries())
        .filter(([, b]) => b.desc.accessMode !== 'ro')
        .map(([id]) => id),
    ];
  }

  private tombstoneTargets(): { id: string; fs: any }[] {
    return [
      { id: this.localBackendId, fs: this.localFS },
      ...Array.from(this.dataBackends.entries())
        .filter(([, b]) => b.desc.accessMode !== 'ro')
        .map(([id, b]) => ({ id, fs: b.instance })),
    ];
  }

  // -------------------------------------------------------------------------
  // Data-group self-description (`.meta/backends/{id}.json`)
  // -------------------------------------------------------------------------

  /**
   * 数据组自己的后端定义是**权威**：`.meta/backends/{id}.json` 随数据组同步，
   * 因此任何设备连上任意一个数据后端都能读到完整拓扑。
   *
   * 引导副本（配置组 `.config/app-data-groups/...` 里的 `backends`）只在
   * 「本地还没有 `.meta/backends/`」时用于首次回填（懒迁移）。
   */
  private async loadBackendDescriptors(): Promise<boolean> {
    if (this._backendsAreAuthoritative) {
      // create / replace：显式新拓扑，直接覆盖磁盘副本。
      await this.persistBackendDescriptors(this._backends);
      return false;
    }

    const stored = await readBackendMetaDescriptors(this.localFS);
    if (stored === null) {
      // 旧版本只把后端写在配置组描述符里 → 首次启动回填，之后以数据组为准。
      await this.persistBackendDescriptors(this._backends);
      return false;
    }

    // 墓碑优先：墓碑存在即视为已删除，即使描述符文件被对端「复活」也不采纳。
    const tombstoned = await this.tombstonedBackendIds();
    const kept: AppDataBackendDescriptor[] = [];
    let pruned = false;
    for (const desc of stored) {
      if (tombstoned.has(desc.id)) {
        await removeBackendMetaDescriptor(this.localFS, desc.id);
        pruned = true;
        continue;
      }
      // 防御：config 模式描述符不该带账号字段。带（旧版本/手工编辑/被别组
      // 写坏）就就地剥掉并回写，避免凭据在本地与远端继续流传。
      if (desc.credentialMode === 'config') {
        const stripped = stripAccountFields(desc.type, desc.options);
        if (stripped !== desc.options) {
          const clean = { ...desc, options: stripped };
          await writeBackendMetaDescriptor(this.localFS, clean);
          kept.push(clean);
          pruned = true;
          continue;
        }
      }
      kept.push(desc);
    }
    // 共享根上不同成员可能用不同 backend id 指向同一个端点。`.meta/backends`
    // 被同步到每个组后，不能让本组建出重复同步对：按端点去重，优先保留本组
    // 引导副本里已有的 id。
    const ownIds = new Set(this._backends.map((b) => b.id));
    const byEndpoint = new Map<string, AppDataBackendDescriptor>();
    for (const desc of kept) {
      const key = backendDedupKey(desc);
      const existing = byEndpoint.get(key);
      if (!existing) {
        byEndpoint.set(key, desc);
        continue;
      }
      if (!ownIds.has(existing.id) && ownIds.has(desc.id)) byEndpoint.set(key, desc);
    }
    this._backends = Array.from(byEndpoint.values());
    return pruned;
  }

  /** Backend ids that currently have a tombstone for `.meta/backends/{id}.json`. */
  private async tombstonedBackendIds(): Promise<Set<string>> {
    const ids = new Set<string>();
    try {
      for (const tombstone of await this.tombstones.list()) {
        if (!tombstone.path.startsWith(`${META_BACKENDS_DIR}/`)) continue;
        const file = tombstone.path.slice(META_BACKENDS_DIR.length + 1);
        if (file.endsWith('.json')) ids.add(file.slice(0, -'.json'.length));
      }
    } catch {
      /* best effort: tombstone listing failures must not block startup */
    }
    return ids;
  }

  /**
   * 把权威列表写回 `.meta/backends/`：只写有差异的条目；不在列表里的旧条目
   * 写墓碑后 `unlink`（墓碑保证对端不会把已删除的后端复活）。
   *
   * 写入前清除同路径的旧墓碑 —— `addBackend` 是显式的「重新添加」。
   */
  private async persistBackendDescriptors(descs: AppDataBackendDescriptor[]): Promise<void> {
    const keep = new Set(descs.map((d) => d.id));
    let tombstones: TombstoneMeta[] | null = null;
    try {
      tombstones = await this.tombstones.list();
    } catch {
      tombstones = null;
    }

    for (const desc of descs) {
      const path = backendMetaFilePath(desc.id);
      const stale = tombstones?.find((t) => t.path === path);
      if (stale) {
        await this.tombstones.remove(stale);
        tombstones = tombstones!.filter((t) => t !== stale);
      }
      // config 模式的后端定义不含账号字段：落盘前再兜底剥离一次（写入路径
      // 不止一处，凭据绝不进 `.meta/backends/`）。
      const clean = desc.credentialMode === 'config'
        ? { ...desc, options: stripAccountFields(desc.type, desc.options) }
        : desc;
      await writeBackendMetaDescriptor(this.localFS, clean);
    }

    for (const old of (await readBackendMetaDescriptors(this.localFS)) ?? []) {
      if (keep.has(old.id)) continue;
      // 只删除“本组上一版拓扑里确实有”的 backend。共享根上别的成员写进
      // `.meta/backends` 的文件不在本组 _backends 里，绝不能在这里删掉——
      // 否则本组一次 create/replace 会把对方的后端定义从远端清掉。
      if (!this._backends.some((b) => b.id === old.id)) continue;
      await this.writeTombstoneFor(backendMetaFilePath(old.id));
      await removeBackendMetaDescriptor(this.localFS, old.id);
    }
  }

  /** 本机这个数据组的秘密存储开关（本会话内显式覆盖；持久值在本机 `.meta/group.json`）。 */
  private secretStoreFeatureOverride?: boolean;

  /**
   * 本机这个数据组是否启用秘密存储。
   *
   * 只认本机 `.meta/group.json`：数据组的引导副本 `features` 会随 `.config/`
   * 同步出去，把开关放那里等于让一台设备打开后所有设备都依赖 provider。
   */
  async isSecretStoreEnabled(): Promise<boolean> {
    if (!this.parent.hasSecretStore()) return false;
    if (this.secretStoreFeatureOverride !== undefined) return this.secretStoreFeatureOverride;
    const local = await readGroupDescriptor(this.localFS).catch(() => null);
    return local?.features?.secretStore === true;
  }

  /**
   * 打开/关闭本机这个数据组的秘密存储。
   *
   * 只写本机 `.meta/group.json`（在同步排除表里，不会同步出去）；`_declaredFeatures`
   * 保持不动，所以回刷引导副本时也不会把这个开关带出去。关闭只停写新 ref，
   * 不删库、不改已有 ref。
   */
  async enableSecretStore(enabled = true): Promise<void> {
    if (this.disposed) throw new Error('DataSyncGroup has been disposed');
    this.secretStoreFeatureOverride = enabled;
    this.features.secretStore = enabled;
    try {
      await this.writeOwnGroupDescriptor();
    } catch (err) {
      log.warn(`[AppDataGroup:${this.groupId}] failed to persist secretStore switch:`, err);
    }
  }

  /** 关掉本机的秘密存储（等价于 `enableSecretStore(false)`）。 */
  async disableSecretStore(): Promise<void> {
    await this.enableSecretStore(false);
  }

  /**
   * 把 vault 字节直推给本组每个可写副本（本地主存储也算一个目标）。
   *
   * 与配置组同一套协议（`vault-sync`）：blob 内容寻址 + manifest 提交点；
   * 只读镜像（`accessMode: 'ro'`）不写、只作读取候选。vault 路径本身在
   * `PERMANENT_SYNC_EXCLUSIONS` 里，所以不走同步对，必须这样直写。
   */
  private async commitDataVaultBytes(bytes: Uint8Array): Promise<VaultCommitOutcome> {
    const paths = vaultPaths('data');
    const targets: VaultFsTarget[] = [{ id: this.localBackendId, fs: this.localFS as any }];
    for (const [id, backend] of this.dataBackends) {
      targets.push({
        id,
        fs: backend.instance as any,
        accessMode: backend.desc.accessMode === 'ro' ? 'ro' : 'rw',
      });
    }
    try {
      const result = await writeVaultToTargets(targets, paths, bytes, { node: this.parent.nodeId });
      return {
        committed: result.committed,
        skipped: result.skipped,
        stale: result.stale.map((s) => ({ id: s.id, code: s.code })),
      };
    } catch (err: any) {
      log.warn(`[AppDataGroup:${this.groupId}] vault 写入失败：`, err?.message ?? err);
      return {
        committed: [],
        stale: targets.map((t) => ({ id: t.id, code: 'blob-write-failed' })),
      };
    }
  }

  /** 回退写进本组的 `BackendSyncState`（UI 常驻提示的数据源）。 */
  private noteSecretFallback(record: SecretFallbackRecord): void {
    const state: SecretFallbackState = {
      field: record.field,
      reason: record.reason,
      timestamp: record.timestamp,
    };
    const existing = this.backendStates.get(record.backendId);
    if (existing) {
      existing.secretFallback = state;
      return;
    }
    // 连接时解析早于 `backendStates` 建档（实例还没建出来），先存着，建档时补上。
    this.pendingSecretFallbacks.set(record.backendId, state);
  }

  /** 数据组的秘密解析/双写注入项（回退同时写本组的 `BackendSyncState`）。 */
  private dataSecretDeps(): SecretResolveDeps {
    const deps = this.parent.dataSecretDeps(this.groupId, (bytes) => this.commitDataVaultBytes(bytes));
    const record = deps.onFallback;
    deps.onFallback = (entry) => {
      record?.(entry);
      this.noteSecretFallback(entry);
    };
    return deps;
  }

  /**
   * 双写密钥字段并返回带 `secretRef` 的描述符；开关未开时原样返回。
   *
   * 顺序沿用 `dualWriteSecretOptions()`：条目 → 提交 vault → 才写 ref。
   * 库打不开 / 写不进去时只留一条回退痕迹，绝不阻断描述符落盘（明文仍在）。
   */
  private async dualWriteDataDescriptor(
    desc: AppDataBackendDescriptor,
  ): Promise<AppDataBackendDescriptor> {
    if (!(await this.isSecretStoreEnabled())) return desc;
    try {
      const { descriptor, resolutions } = await dualWriteSecretOptions(this.dataSecretDeps(), desc);
      this.parent.noteSecretResolutions(resolutions, this.groupId);
      return descriptor as AppDataBackendDescriptor;
    } catch (err) {
      this.parent.recordDataSecretFallback(this.groupId, {
        backendId: desc.id,
        field: '*',
        reason: secretReasonFromError(err),
        timestamp: Date.now(),
      });
      log.warn(`[AppDataGroup:${this.groupId}] 秘密双写失败（${desc.id}）：`, (err as Error)?.message ?? err);
      return desc;
    }
  }

  /**
   * 重新双写某个已声明后端的密钥并改写 `.meta/backends/{id}.json`。
   *
   * 换后端参数（`replaceAppDataGroupBackend`）时用：新凭据要覆盖库里同一 entry 的
   * 值，否则 `secretRef` 里的 hash 永远对不上，读取会一直回退并告警。
   */
  async refreshSecretRefFor(backendId: string): Promise<void> {
    if (!(await this.isSecretStoreEnabled())) return;
    const current = this._backends.find((b) => b.id === backendId);
    if (!current) return;
    const enriched = await this.dualWriteDataDescriptor(current);
    if (enriched === current) return;
    this._backends = this._backends.map((b) => (b.id === backendId ? enriched : b));
    const live = this.dataBackends.get(backendId);
    if (live) live.desc = enriched;
    try {
      await writeBackendMetaDescriptor(this.localFS, enriched);
    } catch (err) {
      log.warn(`[AppDataGroup:${this.groupId}] failed to rewrite ${backendId} with secretRef:`, err);
    }
  }

  /** Write this group's own `.meta/group.json` (idempotent: identical bytes → no write). */
  async writeOwnGroupDescriptor(): Promise<void> {
    // 没有身份时**不要**顺手生成一个：空组（还没配任何后端）不需要身份，
    // 提前落一个随机 UUID 反而会让“首次接入一个已有身份的远端根”变成冲突。
    // 已有的 `features` 先读出来合并：本机开关（如 `secretStore`）只存在这个文件里，
    // 用构造参数默认值整份覆盖等于换一次参数就把开关关掉。
    const existing = await readGroupDescriptor(this.localFS).catch(() => null);
    await writeGroupDescriptor(this.localFS, {
      schemaVersion: 2,
      kind: 'data',
      id: this.groupId,
      ...(this.instanceId ? { instanceId: this.instanceId } : {}),
      ...(this.name ? { name: this.name } : {}),
      features: { ...(existing?.features ?? {}), ...this.features },
    });
  }

  /** 本组实例身份（初始化后可用）。 */
  getGroupInstanceId(): string | undefined {
    return this.instanceId;
  }

  /** 因归属他人而被跳过的后端（id → 原因）。 */
  listSkippedBackends(): { backendId: string; reason: string }[] {
    return Array.from(this.skippedBackends, ([backendId, reason]) => ({ backendId, reason }));
  }

  /**
   * 连接数据后端前的归属校验。
   *
   * - `match`：远端 `.meta/group.json` 的 `instanceId` 与本组一致 → 建同步对；
   * - `claimed`：远端是老仓库（无身份）→ 本组认领并写入，再建同步对；
   * - `conflict`：远端属于另一个同步组（或类型不符 / 读不到）→ 跳过，
   *   **绝不建立同步对**，因此跨组数据不会被搬运。
   */
  private async checkBackendOwnership(
    instance: any,
    backendId: string,
    prefetched?: GroupDescriptor | null,
    readError?: string,
    readOnly = false,
  ): Promise<'match' | 'claimed' | 'conflict'> {
    if (readError) {
      const reason = `远端 group.json 读不到：${readError}`;
      this.skippedBackends.set(backendId, reason);
      this.backendConflicts.set(backendId, {
        backendId,
        reason,
        conflict: 'unreadable',
        remote: null,
        local: { kind: 'data', id: this.groupId, instanceId: this.instanceId },
        canAdoptRemoteInstance: false,
        canRewriteRemoteIdentity: false,
        unreadable: true,
        error: readError,
      });
      return 'conflict';
    }
    // 只读镜像后端：绝不允许认领 / alias / 改写远端身份。远端必须已经存在
    // 与本组一致的 group.json，否则直接判定冲突（而不是尝试写一个一定会被
    // 403 拒绝的认领）。
    if (readOnly) {
      const remote = prefetched ?? null;
      if (!remote) {
        const reason = '只读后端远端没有本组 group.json（只读模式不会认领远端）';
        this.skippedBackends.set(backendId, reason);
        this.backendConflicts.set(backendId, {
          backendId,
          reason,
          conflict: 'unreadable',
          remote: null,
          local: { kind: 'data', id: this.groupId, instanceId: this.instanceId },
          canAdoptRemoteInstance: false,
          canRewriteRemoteIdentity: false,
          unreadable: true,
        });
        return 'conflict';
      }
      if (remote.kind !== 'data' || remote.id !== this.groupId) {
        const reason = `只读后端远端属于另一个组（kind=${remote.kind} id=${remote.id}）`;
        this.skippedBackends.set(backendId, reason);
        this.backendConflicts.set(backendId, {
          backendId,
          reason,
          conflict: remote.kind !== 'data' ? 'kind-mismatch' : 'id-mismatch',
          remote,
          local: { kind: 'data', id: this.groupId, instanceId: this.instanceId },
          canAdoptRemoteInstance: false,
          canRewriteRemoteIdentity: false,
          canJoinSharedRoot: false,
        });
        return 'conflict';
      }
      if (!isValidGroupInstanceId(remote.instanceId)) {
        const reason = '只读后端远端 group.json 没有实例身份（只读模式无法认领）';
        this.skippedBackends.set(backendId, reason);
        this.backendConflicts.set(backendId, {
          backendId,
          reason,
          conflict: 'instance-mismatch',
          remote,
          local: { kind: 'data', id: this.groupId, instanceId: this.instanceId },
          canAdoptRemoteInstance: false,
          canRewriteRemoteIdentity: false,
          canJoinSharedRoot: false,
        });
        return 'conflict';
      }
      if (this.instanceId && remote.instanceId !== this.instanceId) {
        const reason = '只读后端远端的实例身份与本组不一致（只读模式不改写远端）';
        this.skippedBackends.set(backendId, reason);
        this.backendConflicts.set(backendId, {
          backendId,
          reason,
          conflict: 'instance-mismatch',
          remote,
          local: { kind: 'data', id: this.groupId, instanceId: this.instanceId },
          canAdoptRemoteInstance: true,
          canRewriteRemoteIdentity: false,
          canJoinSharedRoot: false,
        });
        return 'conflict';
      }
      this.skippedBackends.delete(backendId);
      this.backendConflicts.delete(backendId);
      return 'match';
    }
    if (!this.instanceId) {
      this.skippedBackends.set(backendId, '本组尚未分配 instanceId，已跳过该后端');
      this.backendConflicts.set(backendId, {
        backendId,
        reason: '本组尚未分配 instanceId，已跳过该后端',
        remote: null,
        local: { kind: 'data', id: this.groupId, instanceId: undefined },
        canAdoptRemoteInstance: false,
        canRewriteRemoteIdentity: false,
      });
      return 'conflict';
    }
    try {
      const identity: GroupIdentity = {
        kind: 'data',
        id: this.groupId,
        instanceId: this.instanceId,
        ...(this.appId ? { appId: this.appId } : {}),
        ...(this.name ? { name: this.name } : {}),
        features: this.features,
      };
      const result = await bindRemoteGroupIdentityDetailed(instance, identity, prefetched);
      if (result.state === 'conflict') {
        this.skippedBackends.set(backendId, describeConflict(result));
        this.backendConflicts.set(backendId, {
          backendId,
          reason: describeConflict(result),
          ...(result.conflict ? { conflict: result.conflict } : {}),
          remote: result.remote,
          local: { kind: 'data', id: this.groupId, instanceId: this.instanceId },
          // 只对齐 instanceId：要求 kind 与 id 都相同（同一个逻辑组，只有身份不同）。
          canAdoptRemoteInstance:
            !!result.remote?.instanceId
            && result.remote.kind === 'data'
            && result.remote.id === this.groupId,
          // 改写远端：要求 kind 相同（组 id 不同才需要它，代价是动了共享的远端根）。
          canRewriteRemoteIdentity: result.remote ? result.remote.kind === 'data' : false,
          canJoinSharedRoot:
            result.remote?.kind === 'data'
            && isValidGroupInstanceId(result.remote.instanceId)
            && isValidGroupInstanceId(this.instanceId)
            && (result.conflict === 'id-mismatch' || result.conflict === 'instance-mismatch'),
          ...(result.unreadable ? { unreadable: true } : {}),
          ...(result.error ? { error: result.error } : {}),
        });
        log.warn(
          `[AppDataGroup:${this.groupId}] backend "${backendId}" belongs to another sync group — sync pair skipped`,
        );
      } else {
        this.skippedBackends.delete(backendId);
        this.backendConflicts.delete(backendId);
      }
      return result.state;
    } catch (err) {
      log.warn(`[AppDataGroup:${this.groupId}] ownership check failed for "${backendId}":`, err);
      const message = (err as Error)?.message ?? String(err);
      this.skippedBackends.set(backendId, `归属校验失败：${message}`);
      this.backendConflicts.set(backendId, {
        backendId,
        reason: `归属校验失败：${message}`,
        remote: null,
        local: { kind: 'data', id: this.groupId, instanceId: this.instanceId },
        canAdoptRemoteInstance: false,
        canRewriteRemoteIdentity: false,
      });
      return 'conflict';
    }
  }

  /** 归属冲突的完整信息（UI 直接展示两侧身份，不用猜）。 */
  listBackendConflicts(): BackendConflictInfo[] {
    return Array.from(this.backendConflicts.values());
  }

  /**
   * 阶段 2–3：把候选摊开，再决定本组身份。
   *
   * 硬边界（`kind` 不同 / `id` 不同 / 读不到）不参与裁决；已有身份按
   * 「引导副本 > 本地描述符」沿用；只有**全部候选为空**时才生成一次 UUID；
   * 候选互相矛盾时只标 `identityUnsettled`，绝不自动择一、也不改写任何远端。
   */
  private finalizeIdentity(prepared: PreparedDataBackend[]): void {
    const candidates: IdentityCandidate[] = [];
    const remoteCounts = new Map<string, number>();

    for (const p of prepared) {
      const remote = p.remote;
      if (!remote || remote.kind !== 'data' || remote.id !== this.groupId) continue;
      const value = pickInstanceId(remote);
      if (!value) continue;
      remoteCounts.set(value, (remoteCounts.get(value) ?? 0) + 1);
      candidates.push({
        source: 'remote',
        backendId: p.desc.id,
        instanceId: value,
        rootCount: 1,
        kind: remote.kind,
        id: remote.id,
      });
    }

    if (this.bootstrapInstanceId) {
      candidates.unshift({
        source: 'bootstrap',
        instanceId: this.bootstrapInstanceId,
        rootCount: 1,
        kind: 'data',
        id: this.groupId,
      });
    }
    if (this.localInstanceId && this.localInstanceId !== this.bootstrapInstanceId) {
      candidates.splice(this.bootstrapInstanceId ? 1 : 0, 0, {
        source: 'local',
        instanceId: this.localInstanceId,
        rootCount: 1,
        kind: 'data',
        id: this.groupId,
      });
    }
    for (const c of candidates) {
      c.rootCount = Math.max(1, remoteCounts.get(c.instanceId) ?? 0);
    }
    this.identityCandidates = candidates;

    const distinct = Array.from(new Set(candidates.map((c) => c.instanceId)));

    if (!this.instanceId) {
      const provisional = this.bootstrapInstanceId ?? this.localInstanceId ?? distinct[0];
      if (provisional) {
        this.instanceId = provisional;
      } else if (prepared.length > 0) {
        // 有远端根（哪怕全为空）才需要身份去认领它们 —— 按 appId + groupId
        // 确定性派生：任何设备为同一个数据组算出的都是同一个值，谁先到都能
        // 直接认领，不需要「先到者赢」的竞态处理。
        this.instanceId = deriveGroupInstanceId('data', {
          appId: this.appId,
          groupId: this.groupId,
        });
        log.log(
          `[AppDataGroup:${this.groupId}] no identity anywhere (local / bootstrap / remote all empty) — ` +
            `derived ${this.instanceId} from appId+groupId`,
        );
      } else {
        // 一个后端都没有：身份无意义，先不设；首个后端加入时再决定。
        log.log(`[AppDataGroup:${this.groupId}] no backends configured — instanceId left unset`);
      }
    }

    this.identityUnsettled =
      distinct.length > 1 || (distinct.length === 1 && !!this.instanceId && distinct[0] !== this.instanceId);
    if (this.identityUnsettled) {
      log.warn(
        `[AppDataGroup:${this.groupId}] identity candidates disagree (${distinct.join(' / ')}; ` +
          `this group uses ${this.instanceId}) — NOT auto-picking, waiting for the user to decide`,
      );
    }
  }

  /** 本组身份的全部候选（含每个远端根）。 */
  getIdentityCandidates(): IdentityCandidate[] {
    return this.identityCandidates.map((c) => ({ ...c }));
  }

  /** 候选之间是否互相矛盾（界面据此提示“请选择实例 ID”）。 */
  isIdentityUnsettled(): boolean {
    return this.identityUnsettled;
  }

  /**
   * 用户确认后的唯一写入口：把本组身份设成指定值。
   *
   * 只由用户触发（界面二次确认）。`rewriteRoots` 为真时，一并把本组所有
   * `kind` / `id` 相同的远端根统一成该值，并逐根回报结果；`kind` / `id` 不同
   * 的根一律不改写。
   */
  async setGroupInstanceId(
    instanceId: string,
    options: SetGroupInstanceIdOptions = {},
  ): Promise<SetGroupInstanceIdResult> {
    const roots: GroupInstanceIdRootResult[] = [];
    if (!isValidGroupInstanceId(instanceId)) {
      return { ok: false, reason: '不是合法的 UUID', roots };
    }

    this.instanceId = instanceId;
    this.identityUnsettled = false;
    try {
      await this.writeOwnGroupDescriptor();
    } catch (err) {
      const reason = (err as Error)?.message ?? String(err);
      return { ok: false, reason: `写本地 .meta/group.json 失败：${reason}`, roots };
    }
    try {
      await this.parent.updateAppDataGroupDescriptor(this.groupId, this._backends ?? [], {
        name: this.name,
        features: this._declaredFeatures,
        instanceId,
      });
    } catch (err) {
      log.warn(`[AppDataGroup:${this.groupId}] failed to update bootstrap descriptor instanceId:`, err);
    }

    if (options.rewriteRoots) {
      for (const desc of this._backends ?? []) {
        if (desc.accessMode === 'ro') {
          roots.push({ backendId: desc.id, ok: false, reason: '只读镜像后端不改写远端身份' });
          continue;
        }
        let inst: any;
        try {
          // config 模式的账号在连接时现取（声明里没有凭据）。
          const runtimeOptions = await this.parent.resolveAppDataBackendOptionsForGroup(desc, this.groupId, (record) => this.noteSecretFallback(record));
          inst = await createBackend({ type: desc.type, options: runtimeOptions });
        } catch (err) {
          roots.push({ backendId: desc.id, ok: false, reason: `创建后端失败：${(err as Error)?.message ?? String(err)}` });
          continue;
        }
        try {
          let remote: GroupDescriptor | null = null;
          try {
            remote = await readGroupDescriptorStrict(inst);
          } catch (err) {
            roots.push({ backendId: desc.id, ok: false, reason: `读远端失败：${(err as Error)?.message ?? String(err)}` });
            continue;
          }
          if (remote && (remote.kind !== 'data' || remote.id !== this.groupId)) {
            roots.push({
              backendId: desc.id,
              ok: false,
              reason: `远端是另一个组（kind=${remote.kind} id=${remote.id}），不改写`,
            });
            continue;
          }
          const before = pickInstanceId(remote);
          if (before === instanceId) {
            roots.push({ backendId: desc.id, ok: true, ...(before ? { before } : {}) });
            continue;
          }
          await writeGroupDescriptor(inst, {
            schemaVersion: 2,
            kind: 'data',
            id: this.groupId,
            instanceId,
            ...(this.name ? { name: this.name } : {}),
            features: this.features,
          });
          roots.push({ backendId: desc.id, ok: true, ...(before ? { before } : {}) });
          log.log(`[AppDataGroup:${this.groupId}] root "${desc.id}" identity rewritten to ${instanceId}`);
        } catch (err) {
          roots.push({ backendId: desc.id, ok: false, reason: `写远端失败：${(err as Error)?.message ?? String(err)}` });
        } finally {
          try { await inst.dispose?.(); } catch { /* best effort */ }
        }
      }
    }

    for (const [id, c] of Array.from(this.backendConflicts.entries())) {
      if (c.remote?.instanceId === instanceId) {
        this.backendConflicts.delete(id);
        this.skippedBackends.delete(id);
      }
    }
    return { ok: true, instanceId, roots };
  }

  /**
   * 用户确认后解决归属冲突。
   *
   * - `adopt-remote-instance`：只把本地 instanceId 对齐成远端值（本地库名、
   *   引导副本路径都不变），随后重写 `.meta/group.json` 与引导副本。
   * - `rewrite-remote-identity`：把远端 `group.json` 改写成本组的 kind/id/
   *   instanceId。会影响到共享该远端根的其它副本，调用方必须先警告用户。
   *
   * 成功后冲突记录被移除；调用方应重新连接（本组需要重新 init 才能建对）。
   */
  async resolveBackendConflict(
    backendId: string,
    mode: BackendConflictResolution,
  ): Promise<BackendConflictResolutionResult> {
    if (!this.instanceId) {
      return { mode, ok: false, reason: '本组尚未分配 instanceId，无法对齐' };
    }
    const desc = this._backends?.find((b) => b.id === backendId);
    if (!desc) {
      return { mode, ok: false, reason: `找不到后端 ${backendId}（可能已被删除）` };
    }
    let instance: any;
    try {
      const runtimeOptions = await this.parent.resolveAppDataBackendOptionsForGroup(desc, this.groupId, (record) => this.noteSecretFallback(record));
      instance = await createBackend({ type: desc.type, options: runtimeOptions });
    } catch (err) {
      return { mode, ok: false, reason: `创建后端失败：${(err as Error)?.message ?? String(err)}` };
    }
    try {
      const identity: GroupIdentity = {
        kind: 'data',
        id: this.groupId,
        instanceId: this.instanceId,
        ...(this.appId ? { appId: this.appId } : {}),
        ...(this.name ? { name: this.name } : {}),
        features: this.features,
      };
      const result: IdentityResolutionResult = await resolveRemoteIdentity(instance, identity, mode);
      if (!result.ok) return { mode, ok: false, ...(result.reason ? { reason: result.reason } : {}) };

      if (mode === 'adopt-remote-instance' && result.instanceId) {
        this.instanceId = result.instanceId;
        // 本地记录：`.meta/group.json` + 引导副本（后者决定新页面/新标签认到什么身份）。
        await this.writeOwnGroupDescriptor();
        try {
          await this.parent.updateAppDataGroupDescriptor(this.groupId, this._backends ?? [], {
            name: this.name,
            features: this._declaredFeatures,
            instanceId: this.instanceId,
          });
        } catch (err) {
          log.warn(`[AppDataGroup:${this.groupId}] failed to update bootstrap descriptor instanceId:`, err);
        }
      }
      this.backendConflicts.delete(backendId);
      this.skippedBackends.delete(backendId);
      return {
        mode,
        ok: true,
        ...(result.instanceId ? { instanceId: result.instanceId } : {}),
        ...(result.aliasInstanceId ? { aliasInstanceId: result.aliasInstanceId } : {}),
      };
    } catch (err) {
      return { mode, ok: false, reason: `对齐失败：${(err as Error)?.message ?? String(err)}` };
    } finally {
      try { await instance.dispose?.(); } catch { /* best effort */ }
    }
  }

  /**
   * 初始化组实例。
   *
   * - 默认（`deferRemote: false`）：本地 + 远端全部就绪才返回，语义与旧版一致。
   * - `deferRemote: true`：本地 fs / 墓碑 / 后端清单就绪即返回，远端探测、定身份、
   *   建对、首同步交给 `whenBackendsReady()`；用于「打开页面先看到组」的加载路径。
   */
  async init(opts: { deferRemote?: boolean } = {}): Promise<void> {
    // Create local primary backend (Folder on Node, IndexedDB on browser).
    //
    // Each data group gets its own store: the legacy/default group keeps
    // `data/{appId}` (and `zen-fs-config-data-{appId}`) untouched, while every
    // other group is isolated by groupId — Node: `data/{appId}/{groupId}`,
    // browser: `zen-fs-config-data-{appId}-{groupId}`. Lazy migration: no copy,
    // no move, no deletion.
    // 本地主存储不可用（IndexedDB 记录丢失 / EIO）是**可识别、可修复**的状态，
    // 不能被降级成「组不存在」：抛出带原始 cause 的专用错误，由 UI 提示并重建。
    const storeName = dataGroupLocalStoreName(this.appId, this.groupId);
    // 布局：有远端后端的组，本地库只是副本 → path-keyed 新库（没有 inode 表）；
    // 一个远端后端都没有的组，本地库是唯一一份 → 保持老布局，绝不换库。
    const dataLayout =
      this.parent.dataLocalLayout === 'auto'
        ? this._backends.length > 0
          ? ('path' as const)
          : ('storefs' as const)
        : this.parent.dataLocalLayout;
    // 本地主存储实际 backend 类型（`IndexedDBPath` / `IndexedDB` / `Folder` …）：
    // 决定要不要跑历史残留巡检（path-keyed 库从不写 `.keep` / `.mtime`）。
    let localPrimaryTypeName = '';
    try {
      const localPrimary = await resolveLocalPrimary(this.appId, 'data', {
        groupId: this.groupId,
        layout: dataLayout,
        ...(this.groupId === 'default'
          ? {}
          : { idbStoreName: storeName }),
      });
      localPrimaryTypeName = localPrimary.type;
      this.localFS = await createBackend(localPrimary);
    } catch (err) {
      if (isLocalStorageUnavailableError(err)) {
        throw new LocalStorageUnavailableError({
          appId: this.appId,
          groupId: this.groupId,
          storeName,
          cause: err,
        });
      }
      // 其它失败（例如后端类型未注册）也保留原始 message / code，不再只说一句概括。
      const detail = summarizeError(err);
      const wrapped = new Error(
        `Failed to create local primary for data group "${this.groupId}"` +
          ` (${[detail.name, detail.code, detail.message].filter(Boolean).join(': ')})`,
        { cause: err },
      );
      throw wrapped;
    }

    // 历史泄漏巡检（`.mtime` sidecar / `.keep` 占位）：只有**可能残留**的本地
    // 布局才跑。path-keyed 副本库（IndexedDBPath）从不写这两类文件（实测数据组
    // path 库 3,000 key 里各 0 条），全树扫一遍等于每次刷新白花几千次
    // readdir + stat。需要兜底时用 `scanLocalPlaceholders: true` 或公开的
    // `purgeKeepFiles()` / `purgeMtimeSidecars()`。
    const scanPlaceholders = decidePlaceholderScan({
      primaryType: localPrimaryTypeName,
      scan: this.parent.scanLocalPlaceholders,
    });

    if (scanPlaceholders.mtime) {
      try {
        const purged = await purgeMtimeSidecars(this.localFS);
        if (purged.removed.length > 0) {
          log.warn(
            `[AppDataGroup:${this.groupId}] purged ${purged.removed.length} leaked .mtime sidecar(s):`,
            purged.removed,
          );
        }
      } catch (err: any) {
        log.warn(`[AppDataGroup:${this.groupId}] .mtime purge failed:`, err?.message ?? err);
      }
    }

    if (scanPlaceholders.keep) {
      try {
        const purgedKeep = await purgeKeepFiles(this.localFS);
        if (purgedKeep.removed.length > 0) {
          log.warn(
            `[AppDataGroup:${this.groupId}] purged ${purgedKeep.removed.length} leaked .keep placeholder(s):`,
            purgedKeep.removed,
          );
        }
      } catch (err: any) {
        log.warn(`[AppDataGroup:${this.groupId}] .keep purge failed:`, err?.message ?? err);
      }
    }

    this.localSyncable = backendToSyncableFS(this.localFS, `local(${this.groupId})`);

    // Unified `.meta/` metadata area (tombstones / versions / conflicts).
    // `/.config/` stays hidden: a data group never owns config payload.
    this.tombstones = new TombstoneStore(this.localFS, this.localBackendId);
    this.versions = new VersionStore(this.localFS, `${this.appId}/${this.groupId}`);
    this.conflicts = new ConflictStore(this.localFS, this.appId, `${this.groupId}`, this.versions);
    // 建同步对之前先把已有墓碑路径填进排除表，避免首次同步就把残留拉回来。
    try {
      this.refreshSyncExclusions(await this.tombstones.list());
    } catch (err) {
      log.warn(`[AppDataGroup:${this.groupId}] failed to load tombstones for exclusions:`, err);
    }

    // `.meta/backends/` 是数据组的**权威后端定义**：优先读自身副本；目录缺失
    // （旧版本从未写过）时用配置组的引导描述符回填一次，之后一律以数据组为准。
    let backendsChanged = false;
    try {
      backendsChanged = await this.loadBackendDescriptors();
    } catch (err) {
      log.warn(`[AppDataGroup:${this.groupId}] failed to load .meta/backends:`, err);
      this._backends = this._backends ?? [];
    }

    // 身份收集（只读，不落盘）：本地 `.meta/group.json` 里的值只是候选之一。
    // 优先级：引导副本（构造函数注入）> 本地描述符；两者都没有时留空，
    // 等远端根的候选读完再决定（见 §3 阶段 1–3）。
    try {
      const existing = await readGroupDescriptor(this.localFS);
      this.localInstanceId = pickInstanceId(existing);
      if (this.localInstanceId) {
        log.log(`[AppDataGroup:${this.groupId}] local group.json instanceId=${this.localInstanceId}`);
      }
    } catch (err) {
      log.warn(`[AppDataGroup:${this.groupId}] failed to read local group.json:`, err);
    }
    if (!this.instanceId && this.localInstanceId) {
      this.instanceId = this.localInstanceId;
    }

    // The app-facing view no longer hides `.meta/` wholesale — tools (and
    // debug UI) need to read `.meta/backends`, `.meta/group.json` etc. Instead
    // it is **visible but guarded**:
    //   · `.config/` stays hidden (config-sync territory, never data content),
    //   · the live sync ledgers (`tombstones` / `versions` / `conflicts`) are
    //     read-only,
    //   · the *legacy* archives (`/.meta/.deleted`, `/.meta/.conflicts`) are
    //     NOT protected any more: nothing reads them since the ledger moved to
    //     `/.meta/tombstones`, so keeping them out of the read-only list only
    //     left every user stuck with dead files they could not clean up.
    //   · `.meta/group.json` (group identity) is writable only with an explicit
    //     `{ confirm: true }` — tools may edit it after warning the user.
    // Deletes still go through the tombstone-aware path (onUnlink/onRmdir),
    // and writes to normal data record versions when the feature is on.
    this.fs = createChrootFS(this.localFS, '/', {
      hiddenPrefixes: [CONFIG_DIR],
      readOnlyPrefixes: [
        TOMBSTONES_DIR,
        VERSIONS_DIR,
        CONFLICTS_DIR,
      ],
      confirmPrefixes: [GROUP_DESCRIPTOR_FILE],
      onWrite: async (path, data) => {
        // Sync bookkeeping carries no versions; only user data does.
        if (path.startsWith(`${META_DIR}/`) || path === META_DIR) return;
        // 写回已删除的路径 = 撤销删除意图：先清墓碑（含被删祖先目录），再记版本。
        await this.clearTombstonesForWrite(path);
        await this.recordVersion(path, data);
      },
      onUnlink: (path) => this.deleteFile(path),
      onRmdir: (path) => this.deleteFile(path),
    });

    // Deduplicate backends pointing to the same endpoint — keep the oldest.
    // Fixes the case where a data-sync backend is registered twice (e.g. as a
    // fixed `*-primary` id AND a dynamically generated `remotestorage-<ts>` id),
    // which otherwise creates two sync pairs to the same remote and causes
    // redundant/looping PUTs.
    const { kept, removed } = dedupeAppDataBackends(this._backends);
    if (removed.length > 0) {
      log.warn(
        `[AppDataGroup:${this.groupId}] dedupe: removing ${removed.length} duplicate backend(s) ` +
        `(${removed.map(b => b.id).join(', ')}) — keeping ${kept.map(b => b.id).join(', ')}`,
      );
      this._backends = kept;
      backendsChanged = true;
    }

    // 权威列表变化（去重 / 墓碑裁剪）→ 先落数据组，再回刷引导副本。
    if (backendsChanged) {
      try {
        await this.persistBackendDescriptors(this._backends);
        await this.parent.updateAppDataGroupDescriptor(this.groupId, this._backends, {
          name: this.name,
          features: this._declaredFeatures,
        });
      } catch (err) {
        log.warn(`[AppDataGroup:${this.groupId}] failed to persist backend topology:`, err);
      }
    }

    // 本地部分到这里就完整了（本地 fs / 墓碑 / 后端清单 / 本地身份）。
    // 远端探测与建对可放后台（deferRemote）：加载路径先让调用方拿到组，再等
    // whenBackendsReady()；创建路径保持旧的「全部就绪才返回」语义。
    // 本机暂停清单：必须在建对之前读进内存，runRemoteSetup 才会跳过它。
    await this.loadPausedBackends();

    this.remoteSetupPromise = this.runRemoteSetup().catch((err) => {
      log.error(`[AppDataGroup:${this.groupId}] background remote setup failed:`, err);
    });
    if (opts.deferRemote) return;
    await this.remoteSetupPromise;
  }

  /** 远端身份校验 / 建对 / 首同步的完成信号。未启动时用缓存的已 resolve promise，
   *  保证同一个组多次调用返回同一实例（调用方可以用 Promise 相等判断是否已登记）。 */
  whenBackendsReady(): Promise<void> {
    if (!this.remoteSetupPromise) this.remoteSetupPromise = Promise.resolve();
    return this.remoteSetupPromise;
  }

  /**
   * 检查引用模式后端的账号是否在连接后变过。
   *
   * 判定靠连接时记下的账号指纹（不可逆）；解析失败也算过期（fail-closed），
   * 因为下一次重连一定会失败，UI 需要提前提示而不是等同步报错。
   */
  async checkCredentialStaleness(): Promise<CredentialStalenessEntry[]> {
    const out: CredentialStalenessEntry[] = [];
    for (const desc of this._backends) {
      if (desc.credentialMode !== 'config' || !desc.accountBackendId) continue;
      const recorded = this.backendStates.get(desc.id)?.credentialFingerprint;
      try {
        const runtime = await this.parent.resolveAppDataBackendOptionsForGroup(desc, this.groupId, (record) => this.noteSecretFallback(record));
        const current = accountFingerprint(desc.type, runtime);
        if (recorded && current !== recorded) {
          out.push({
            backendId: desc.id,
            accountBackendId: desc.accountBackendId,
            reason: '引用的账号已变更，需要刷新连接',
          });
        }
      } catch (err) {
        out.push({
          backendId: desc.id,
          accountBackendId: desc.accountBackendId,
          reason: `引用的账号已无法解析：${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
    return out;
  }

  /**
   * 后台远端阶段：建实例（并发 + 逐项超时）→ 定身份 → 写 group.json → 建同步对 →
   * 首同步 → watch。内部兜住所有错误（失败落 backendStates），不会 reject。
   */
  /**
   * 为一个数据后端建同步对。
   *
   * `accessMode: 'ro'` 时方向反过来：远端作为 source、本地作为 target，
   * 走 OneWay。target 的 `unlink` 被包成 no-op —— 本地多出来、远端没有的
   * 文件一律不删（只读镜像不替用户删本地数据），远端删除也不会传播到本地
   * （远端删除由墓碑预取那一套单独处理）。
   */
  private addDataPair(
    desc: AppDataBackendDescriptor,
    instance: any,
    localSyncable: SyncableFS,
    syncable: SyncableFS,
  ): { pairId: string; syncable: SyncableFS } {
    const readOnly = desc.accessMode === 'ro';
    if (readOnly) {
      if (!backendSupportsAccessMode(desc.type, 'ro')) {
        throw new Error(`后端类型 ${desc.type} 不支持只读模式（accessMode=ro）`);
      }
      // 用原型继承而不是对象展开：SyncableFS 的方法/能力可能挂在原型上
      // （非 own 属性），展开会丢掉 readdir/stat/createSnapshot。
      const target: SyncableFS = Object.create(localSyncable);
      target.unlink = async () => { /* 只读镜像：不删本地文件 */ };
      const pair = this.syncEngine.addPair(syncable, target, {
        direction: SyncDirection.OneWay,
        conflictStrategy: 'source-wins' as any,
        pollIntervalMs: this._pollIntervalMs,
        // 本地侧（target）快照缓存键：增量快照，避免每轮全量 walk。
        snapshotKey: `data:${desc.id}:ro`,
        filter: this.readOnlySyncFilter,
        // 只读对不跑墓碑写流程（既不确认、也不写远端墓碑）。
        preSyncHook: async () => {},
        postSyncHook: async () => {},
      }, '/');
      log.log(
        `[AppDataGroup:${this.groupId}] read-only mirror ${desc.id} (${desc.type}) connected, pair=${pair.pairId}`,
      );
      return { pairId: pair.pairId, syncable };
    }

    const pair = this.syncEngine.addPair(localSyncable, syncable, {
      direction: SyncDirection.BiDirectional,
      conflictStrategy: 'source-wins' as any,
      pollIntervalMs: this._pollIntervalMs,
      // 本地侧（source）快照缓存键：增量快照，避免每轮全量 walk。
      snapshotKey: `data:${desc.id}`,
      // 数据组里多是「整份重写」的登记表（drive-registry / 书签 / 平台清单）。
      // 某个客户端只认识自己那几条时会把整份文档按自己的视图重建再写回，
      // 它的文档是另一端的真子集、mtime 又更新 —— 按 source-wins 会把另一端
      // 独有的条目整批抹掉。开启后按键取并集，条目级删除走文档的 `deleted` 账本。
      mergeStaleSubsetDocs: true,
      // `.meta/` is intentionally NOT excluded: tombstones and versions must
      // sync, otherwise deletions resurrect on other devices. Conflict archives
      // (`.meta/conflicts`) are the exception — they stay local by default
      // (see PERMANENT_SYNC_EXCLUSIONS).
      // 但要排除"当前墓碑指向的路径"（与配置组同一张表，实时生效）。
      filter: this.syncFilter,
      preSyncHook: async () => {
        await this.runTombstonePass('preSync');
      },
      postSyncHook: async () => {
        await this.runTombstonePass('postSync');
        await this.confirmTombstones();
      },
    }, '/');
    return { pairId: pair.pairId, syncable };
  }

  private async runRemoteSetup(): Promise<void> {
    const localSyncable = this.localSyncable;
    if (this.disposed || !localSyncable) return;

    // ---- 阶段 1：只读收集 —— 建实例、读每个远端根的 `group.json`（不写）----
    // 并发 + 逐项超时：串行时一个挂住的后端会把整组拖到「后端数 × 超时」。
    const prepared: PreparedDataBackend[] = [];
    await Promise.all(this._backends.map(async (desc) => {
      // 本机暂停：不建实例、不读远端，零请求。状态里只标「暂停」不标错误。
      if (this.pausedBackendIds.has(desc.id)) {
        this.backendStates.set(desc.id, { backendId: desc.id });
        log.log(`[AppDataGroup:${this.groupId}] skipping paused backend (this device only): ${desc.id}`);
        return;
      }
      let instance: any;
      try {
        // credentialMode=config 的后端描述符不含账号：连接前从配置同步组现取
        // （解析结果只在内存里，绝不回写描述符）。
        const runtimeOptions = await this.parent.resolveAppDataBackendOptionsForGroup(desc, this.groupId, (record) => this.noteSecretFallback(record));
        instance = await createBackendWatched(
          { type: desc.type, options: runtimeOptions },
          {
            what: `数据组后端 ${desc.id} 创建实例`,
            onProgress: (info) => this.recordBackendProgress(desc.id, info),
          },
        );
        let remote: GroupDescriptor | null = null;
        let readError: string | undefined;
        try {
          remote = await withRequestTimeout(
            readGroupDescriptorStrict(instance),
            REMOTE_REQUEST_TIMEOUT_MS,
            `数据组后端 ${desc.id} 读 group.json`,
          );
        } catch (err) {
          readError = (err as Error)?.message ?? String(err);
          log.warn(`[AppDataGroup:${this.groupId}] failed to read remote group.json of "${desc.id}":`, err);
        }
        prepared.push({ desc, instance, remote, readError, runtimeOptions });
      } catch (err: any) {
        try { await instance?.dispose?.(); } catch { /* best effort */ }
        const message = err instanceof Error ? err.message : String(err);
        this.backendStates.set(desc.id, {
          backendId: desc.id,
          error: { message, timestamp: Date.now() },
        });
        log.error(`[AppDataGroup:${this.groupId}] Failed to create backend ${desc.id} (${desc.type}):`, err);
      }
    }));

    // 已销毁：收掉刚建出来的实例，不往已释放的引擎上挂 pair。
    if (this.disposed) {
      for (const item of prepared) {
        try { await item.instance.dispose?.(); } catch { /* best effort */ }
      }
      return;
    }

    // ---- 阶段 2–3：硬边界 + 定身份（候选全空才生成一次；不一致只记录）----
    this.finalizeIdentity(prepared);

    // ---- 阶段 4：落盘一次（字节相同不写）----
    try {
      await this.writeOwnGroupDescriptor();
    } catch (err) {
      log.warn(`[AppDataGroup:${this.groupId}] failed to write .meta/group.json:`, err);
    }

    if (this.disposed) {
      for (const item of prepared) {
        try { await item.instance.dispose?.(); } catch { /* best effort */ }
      }
      return;
    }

    // ---- 阶段 6：建同步对（消费已读快照，不再重复读远端）----
    for (const item of prepared) {
      const desc = item.desc;
      const instance = item.instance;
      try {
        // 同步边界：这个远端根属于另一个同步组 → 跳过，不建同步对。
        const owned = await this.checkBackendOwnership(
          instance, desc.id, item.remote, item.readError, desc.accessMode === 'ro',
        );
        if (owned === 'conflict') {
          try { await instance.dispose?.(); } catch { /* best effort */ }
          continue;
        }

        const syncable = backendToSyncableFS(instance, `${desc.type}(${desc.id})`);
        const pair = this.addDataPair(desc, instance, localSyncable, syncable);
        this.dataBackends.set(desc.id, { instance, syncable, pairId: pair.pairId, desc });
        this.backendStates.set(desc.id, {
          backendId: desc.id,
          pairId: pair.pairId,
          ...(desc.credentialMode === 'config'
            ? { credentialFingerprint: accountFingerprint(desc.type, item.runtimeOptions) }
            : {}),
        });

        // Pair events (`sync:start` / `sync:end` / `sync:error` / `conflict`)
        // are wired by trackSyncErrors().
        this.trackSyncErrors(desc.id, pair.pairId);
        // NOTE: Don't watch yet — sync first, then watch (same pattern as ConfigRepo)
        log.log(`[AppDataGroup:${this.groupId}] backend ${desc.id} (${desc.type}) connected, pair=${pair.pairId}`);
      } catch (err: any) {
        const message = err instanceof Error ? err.message : String(err);
        // Keep the descriptor (it is still in _backends), but record that no
        // pair exists for it so callers can surface it instead of silently
        // showing fewer pairs than backends.
        this.backendStates.set(desc.id, {
          backendId: desc.id,
          error: { message, timestamp: Date.now() },
        });
        log.error(`[AppDataGroup:${this.groupId}] Failed to create backend ${desc.id} (${desc.type}):`, err);
      }
    }

    if (this.disposed) return;

    // Initial sync — pull data from remote backends (before watching)
    try {
      await this.syncEngine.syncAll();
    } catch (err) {
      log.warn(`[AppDataGroup:${this.groupId}] Initial sync failed:`, err);
    }

    if (this.disposed) return;
    // Now start watching — snapshots will reflect the synced state
    this.syncEngine.watchAll();
  }

  getSyncStatuses(): Map<string, SyncPairStatus> {
    return this.syncEngine.getStatusAll();
  }

  /** 订阅同步对事件；返回取消订阅函数。见 `SyncGroupSyncEvent`。 */
  onSyncEvent(handler: (event: SyncGroupSyncEvent) => void): () => void {
    this.syncEventHandlers.add(handler);
    return () => { this.syncEventHandlers.delete(handler); };
  }

  private emitSyncEvent(event: SyncGroupSyncEvent): void {
    for (const handler of this.syncEventHandlers) {
      try {
        handler(event);
      } catch (err) {
        log.warn(`[AppDataGroup:${this.groupId}] sync event handler failed:`, err);
      }
    }
  }

  async flush(): Promise<SyncResult[]> {
    // 后台建对可能还没完成：等它结束再同步，否则 flush 跑在 0 个 pair 上。
    await this.whenBackendsReady();
    // Delete tombstoned files everywhere BEFORE syncing, so a remote copy
    // cannot be seen as "newer" and win.
    await this.runTombstonePass('flush-pre');
    const results = await this.syncEngine.syncAll();
    await this.runTombstonePass('flush-post');
    await this.confirmTombstones();
    try {
      await this.tombstones.gc(this.allBackendIds(), this.tombstoneTargets());
    } catch (err) {
      log.warn(`[AppDataGroup:${this.groupId}] tombstone GC failed:`, err);
    }
    return Array.from(results.values());
  }

  getBackendSyncStates(): Map<string, BackendSyncState> {
    return new Map(this.backendStates);
  }

  /**
   * 记录一次建实例进展（供 UI 显示「预载 318/532」/「拉取远端树」）。
   * 只写 progress，不动 pairId / error（见 ConfigRepo.recordBackendProgress）。
   */
  private recordBackendProgress(backendId: string, info: BackendProgress): void {
    const current = this.backendStates.get(backendId) ?? { backendId };
    this.backendStates.set(backendId, {
      ...current,
      progress: { ...info, at: Date.now() },
    });
  }

  /** Mirror per-pair `sync:error` into `getBackendSyncStates()` (see ConfigRepo). */
  private trackSyncErrors(backendId: string, pairId: string): void {
    this.syncEngine.on(pairId, 'sync:start', (event) => {
      this.emitSyncEvent({
        type: 'sync:start',
        groupKind: 'data',
        groupId: this.groupId,
        backendId,
        pairId,
        timestamp: event.timestamp ?? Date.now(),
      });
    });
    this.syncEngine.on(pairId, 'conflict', (event) => {
      // Archive is a diagnostic side effect; the event itself must always be
      // observable, even when conflict archiving is disabled for this group.
      if (this.features.conflicts) {
        this.archiveConflict(event).catch((err) => {
          log.warn(`[AppDataGroup:${this.groupId}] conflict archive failed:`, err);
        });
      }
      this.emitSyncEvent({
        type: 'conflict',
        groupKind: 'data',
        groupId: this.groupId,
        backendId,
        pairId,
        timestamp: event.timestamp ?? Date.now(),
        conflict: event.conflict,
      });
    });
    this.syncEngine.on(pairId, 'sync:error', (event) => {
      const error = event.error;
      const message = error instanceof Error ? error.message : String(error ?? 'sync failed');
      this.backendStates.set(backendId, {
        backendId,
        pairId,
        error: {
          message,
          timestamp: Date.now(),
        },
      });
      this.emitSyncEvent({
        type: 'sync:error',
        groupKind: 'data',
        groupId: this.groupId,
        backendId,
        pairId,
        timestamp: event.timestamp ?? Date.now(),
        error: message,
      });
    });
    this.syncEngine.on(pairId, 'sync:end', (event) => {
      const current = this.backendStates.get(backendId);
      if (current?.error) this.backendStates.set(backendId, { backendId, pairId });
      this.emitSyncEvent({
        type: 'sync:end',
        groupKind: 'data',
        groupId: this.groupId,
        backendId,
        pairId,
        timestamp: event.timestamp ?? Date.now(),
        result: event.result,
      });
    });
  }

  // -----------------------------------------------------------------------
  // Unified SyncGroupHandle — deletion & metadata (data groups)
  // -----------------------------------------------------------------------

  /** Record a version entry when `features.versions` is on. */
  private async recordVersion(path: string, data: any): Promise<void> {
    if (!this.features.versions) return;
    try {
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : toUint8Array(data);
      await this.versions.record(path, bytes);
    } catch (err) {
      log.warn(`[AppDataGroup:${this.groupId}] version record failed for ${path}:`, err);
    }
  }

  /** Delete tombstoned files on local + every connected backend before/after sync. */
  private async runTombstonePass(stage: string): Promise<void> {
    try {
      // 先合并远端墓碑：数据组的墓碑同样是被同步的文件，若等到同步拉下来，
      // 本轮快照比对已经把本地陈旧副本当成「新增」推回远端了（删除复活）。
      await this.prefetchRemoteTombstones(TOMBSTONE_PREFETCH_INTERVAL_MS);
      await this.tombstones.process(this.tombstoneTargets());
      // 墓碑集合变了 → 同步排除表跟着更新（与配置组 refreshSyncExclusions 同规则）。
      this.refreshSyncExclusions(await this.tombstones.list());
    } catch (err) {
      log.warn(`[AppDataGroup:${this.groupId}] ${stage} tombstone pass failed:`, err);
    }
  }

  /**
   * 把各数据后端上的墓碑合并进本地 `.meta/tombstones/`。
   *
   * 与配置组的 `ConfigRepo.prefetchReplicaTombstones` 同一目的、同一合并规则：
   * 远端删除意图优先于本地副本，先合并再让 `process()` 清掉陈旧数据，避免
   * 「本地有、别处已删」的文件被这一轮同步写回后端。
   */
  private async prefetchRemoteTombstones(minIntervalMs = 0): Promise<void> {
    if (this.disposed || this.dataBackends.size === 0) return;
    const now = Date.now();
    if (minIntervalMs > 0 && now - this.lastTombstonePrefetchAt < minIntervalMs) return;
    this.lastTombstonePrefetchAt = now;

    let local: TombstoneMeta[];
    try {
      local = await this.tombstones.list();
    } catch {
      return;
    }
    const byPath = new Map<string, TombstoneMeta>(local.map((t) => [t.path, t]));
    let changed = false;

    for (const [backendId, backend] of this.dataBackends) {
      let remote: TombstoneMeta[];
      try {
        remote = await readTombstonesFromFs(backend.instance, (message) =>
          log.warn(`[AppDataGroup:${this.groupId}] prefetch tombstones (${backendId}): ${message}`));
      } catch (err) {
        log.warn(`[AppDataGroup:${this.groupId}] prefetch tombstones from ${backendId} failed:`, err);
        continue;
      }

      for (const tombstone of remote) {
        if (!tombstone.path) continue;
        const prev = byPath.get(tombstone.path);
        if (!prev) {
          byPath.set(tombstone.path, tombstone);
          await this.tombstones.write(tombstone);
          changed = true;
          continue;
        }
        const merged: TombstoneMeta = {
          ...prev,
          deletedAt: Math.min(prev.deletedAt, tombstone.deletedAt),
          confirmedBy: Array.from(new Set([...prev.confirmedBy, ...tombstone.confirmedBy])),
        };
        if (isDirectoryTombstone(tombstone) && !isDirectoryTombstone(prev)) {
          merged.type = 'directory';
        }
        const dirty =
          merged.deletedAt !== prev.deletedAt ||
          merged.confirmedBy.length !== prev.confirmedBy.length ||
          (merged.type === 'directory' && prev.type !== 'directory');
        if (!dirty) continue;
        byPath.set(tombstone.path, merged);
        await this.tombstones.write(merged);
        changed = true;
      }
    }

    if (changed) {
      this.refreshSyncExclusions(await this.tombstones.list());
      log.log(`[AppDataGroup:${this.groupId}] prefetchRemoteTombstones: merged remote tombstones`);
    }
  }

  /**
   * 把当前墓碑路径写进同步排除表（原地更新共享数组）。
   *
   * 目录墓碑的 `${path}/` 前缀是故意的：整棵树已删除，保留期内任何子路径都不
   * 参与同步。注意**不能**为 `.keep` 占位排除父目录，否则真实数据会被一起挡掉。
   */
  private refreshSyncExclusions(tombstones: TombstoneMeta[]): void {
    this.tombstoneExcludePrefixes.length = AppDataGroupImpl.PERMANENT_SYNC_EXCLUSIONS.length;
    this.readOnlyExcludePrefixes.length = AppDataGroupImpl.PERMANENT_SYNC_EXCLUSIONS.length + 2;
    for (const tombstone of tombstones) {
      if (!tombstone.path) continue;
      this.tombstoneExcludePrefixes.push(tombstone.path, `${tombstone.path}/`);
      this.readOnlyExcludePrefixes.push(tombstone.path, `${tombstone.path}/`);
    }
  }

  /**
   * 写入成功即撤销该路径（及其被删祖先目录）上的墓碑。
   *
   * 与配置组同一语义：墓碑是删除意图，重新写入是更强的意图；只靠 mtime 判定
   * 要等下一轮 tombstone pass 才解除排除，期间写入既不参与同步又可能被再删。
   */
  private async clearTombstonesForWrite(filePath: string): Promise<void> {
    try {
      const tombstones = await this.tombstones.list();
      const normalized = normalizeTombstonePath(filePath);
      const affected = tombstones.filter((t) => {
        if (!t.path) return false;
        if (t.path === normalized) return true;
        return isDirectoryTombstone(t) && normalized.startsWith(`${t.path}/`);
      });
      if (affected.length === 0) return;

      for (const tombstone of affected) await this.tombstones.remove(tombstone);
      this.refreshSyncExclusions(await this.tombstones.list());
      log.log(
        `[AppDataGroup:${this.groupId}] cleared ${affected.length} tombstone(s) on write: ${normalized}`,
      );
    } catch (err) {
      log.warn(
        `[AppDataGroup:${this.groupId}] clear tombstones on write failed for ${filePath}:`,
        err,
      );
    }
  }

  private async confirmTombstones(): Promise<void> {
    try {
      // 传 targets（id + fs）：只有本轮 process() 现场核对过"确实不存在"的
      // 目标才会被写进 confirmedBy —— 与配置组的保守语义一致。
      await this.tombstones.confirm(this.tombstoneTargets());
    } catch (err) {
      log.warn(`[AppDataGroup:${this.groupId}] tombstone confirmations failed:`, err);
    }
  }

  /** Write a tombstone for `path`. Records metadata only — it never creates the path. */
  private async writeTombstoneFor(path: string, type?: TombstoneType): Promise<void> {
    await this.tombstones.write({
      path: normalizeTombstonePath(path),
      deletedAt: Date.now(),
      deletedBy: this.localBackendId,
      confirmedBy: [this.localBackendId],
      ...(type ? { type } : {}),
    });
  }

  /**
   * Delete a data file with a tombstone in `.meta/tombstones/`.
   * The tombstone is synced (`.meta/` is no longer excluded), so the deletion
   * survives restarts and reaches other devices instead of being resurrected.
   */
  async deleteFile(path: string): Promise<void> {
    if (this.disposed) throw new Error('DataSyncGroup has been disposed');
    const normalized = path.startsWith('/') ? path : `/${path}`;
    if (
      normalized === CONFIG_DIR ||
      normalized.startsWith(`${CONFIG_DIR}/`) ||
      (normalized === META_DIR || normalized.startsWith(`${META_DIR}/`)) &&
        !isDeletableLegacyMetaPath(normalized)
    ) {
      throw new Error(`Cannot delete metadata path "${normalized}"`);
    }

    // 目录：一条目录墓碑代替逐文件墓碑。应用墓碑时由 `purgeTombstonedTree`
    // 按树清理（本地库 + 每个后端），隐藏的 `.keep` / `.keep.mtime` 占位也在
    // 清理范围内，因此这里不再枚举目录、也不再为每个子目录写占位墓碑。
    if (await isDirectoryPath(this.localFS, normalized)) {
      await this.writeTombstoneFor(normalized, 'directory');
      await purgeTombstonedTree(this.localFS, normalized);
      this.schedulePostDeleteSync();
      log.log(`[AppDataGroup:${this.groupId}] deleteFile(directory): ${normalized} (single directory tombstone)`);
      return;
    }

    await this.writeTombstoneFor(normalized);

    try {
      await this.localFS.unlink(normalized);
    } catch {
      // Already gone — the tombstone is still valid.
    }

    const versionPath = this.versions.pathFor(normalized);
    if (versionPath) {
      try {
        await this.localFS.unlink(versionPath);
      } catch {
        // No version record — fine.
      }
    }

    // Drop the backend-internal mtime sidecar on the local store as well (older
    // builds leaked `<file>.mtime` into it). Remote backends remove it inside
    // their own remove() path; a leftover sidecar would outlive its data file.
    if (!isMtimeSidecar(normalized)) {
      try {
        await this.localFS.unlink(`${normalized}.mtime`);
      } catch {
        // No sidecar — fine.
      }
    }

    this.schedulePostDeleteSync();
  }

  private schedulePostDeleteSync(): void {
    if (this.postDeleteTimer) return;
    this.postDeleteTimer = setTimeout(() => {
      this.postDeleteTimer = undefined;
      void this.runTombstonePass('postDelete');
    }, 300);
  }

  async listConflicts(): Promise<ConflictArchive[]> {
    return this.conflicts.list();
  }

  async resolveConflict(conflictId: string, mergedContent: unknown): Promise<void> {
    const content = typeof mergedContent === 'string'
      ? mergedContent
      : JSON.stringify(mergedContent, null, 2);
    await this.conflicts.resolve(conflictId, content);
    try {
      await this.syncEngine.syncAll();
    } catch (err) {
      log.warn(`[AppDataGroup:${this.groupId}] sync after conflict resolve failed:`, err);
    }
  }

  readConflictBackup(conflictId: string, fileType: 'source' | 'target' | 'resolved'): Promise<string> {
    return this.conflicts.readBackup(conflictId, fileType);
  }

  purgeMtimeSidecars(options: { root?: string; dryRun?: boolean } = {}): Promise<MtimePurgeResult> {
    return purgeMtimeSidecars(this.localFS, options as PurgeMtimeOptions);
  }

  purgeKeepFiles(options: { root?: string; dryRun?: boolean } = {}): Promise<KeepPurgeResult> {
    return purgeKeepFiles(this.localFS, options as PurgeKeepOptions);
  }

  async rename(name: string): Promise<void> {
    await this.parent.updateAppDataGroupName(this.groupId, name);
    this.name = name.trim();
  }

  private async archiveConflict(event: SyncEvent): Promise<void> {
    const conflict = event.conflict;
    if (!conflict) return;
    await this.conflicts.archive(
      {
        path: conflict.path,
        sourceContent: conflict.sourceContent,
        targetContent: conflict.targetContent,
        ...(conflict.resolvedWith ? { resolvedWith: conflict.resolvedWith } : {}),
      },
      event.timestamp,
    );
  }

  /**
   * 动态加入第一个后端时的身份定夺（只在 `instanceId` 为空时执行）。
   * 顺序：本地 `.meta/group.json` → 该远端根已有身份 → 确定性派生。
   * 已有随机身份的老组因此会被沿用，不会因为「后加后端」被换成派生值。
   */
  private async ensureIdentityForNewBackend(instance: any): Promise<void> {
    if (this.instanceId) return;
    let candidate: string | undefined;
    try {
      candidate = pickInstanceId(await readGroupDescriptor(this.localFS));
    } catch { /* absent */ }
    if (!candidate) {
      try {
        const remote = await readGroupDescriptorStrict(instance);
        if (remote?.kind === 'data' && remote.id === this.groupId) {
          candidate = pickInstanceId(remote);
        }
      } catch { /* 读不到：不猜，按派生兜底（绑定阶段会再判一次） */ }
    }
    if (!candidate) {
      candidate = deriveGroupInstanceId('data', { appId: this.appId, groupId: this.groupId });
    }
    this.instanceId = candidate;
    try {
      await writeGroupDescriptor(this.localFS, {
        schemaVersion: 2,
        kind: 'data',
        id: this.groupId,
        instanceId: candidate,
        ...(this.name ? { name: this.name } : {}),
        features: this.features,
      });
    } catch (err) {
      log.warn(`[AppDataGroup:${this.groupId}] failed to persist first-backend instanceId:`, err);
    }
  }

  async addBackend(
    id: string,
    type: string,
    options: Record<string, unknown>,
    description?: string,
    meta?: { accountBackendId?: string; credentialMode?: 'inline' | 'config'; accessMode?: 'rw' | 'ro' },
  ): Promise<void> {
    if (this.disposed) throw new Error('DataSyncGroup has been disposed');
    // 后台建对可能与 addBackend 竞争：等它先完成，避免同一后端建出两个 pair。
    await this.whenBackendsReady();
    assertValidBackendId(id);
    // 显式重新添加 = 清掉本机暂停标记，否则新后端一加就又是暂停态。
    await this.loadPausedBackends();
    if (this.pausedBackendIds.delete(id)) {
      await this.savePausedBackends();
    }
    if (this.dataBackends.has(id)) {
      throw new Error(`Backend "${id}" already exists in data group "${this.groupId}"`);
    }

    log.log(`[AppDataGroup:${this.groupId}] addBackend: creating ${id} (${type})...`);
    // 声明值（落盘、不含凭据）与运行值（含账号）分开。
    const declared: AppDataBackendDescriptor = this.parent.prepareAppDataBackendDescriptor({
      id,
      type,
      options,
      description,
      ...(meta?.accountBackendId !== undefined ? { accountBackendId: meta.accountBackendId } : {}),
      ...(meta?.credentialMode !== undefined ? { credentialMode: meta.credentialMode } : {}),
      ...(meta?.accessMode !== undefined ? { accessMode: meta.accessMode } : {}),
    });
    const runtimeOptions = await this.parent.resolveAppDataBackendOptionsForGroup(declared, this.groupId, (record) => this.noteSecretFallback(record));
    const instance = await createBackend({ type, options: runtimeOptions });

    // 第一次加后端才定身份：先看本地描述符，再看这个根是否已有身份（老组的随机值
    // 必须沿用），都没有才按 appId+groupId 派生。定完先绑根，冲突就不建对。
    await this.ensureIdentityForNewBackend(instance);
    const owned = await this.checkBackendOwnership(instance, id, undefined, undefined, declared.accessMode === 'ro');
    if (owned === 'conflict') {
      const info = this.backendConflicts.get(id);
      if (info?.canJoinSharedRoot) {
        // 共享根候选：保留后端声明，但先不建同步对。UI 会读取
        // listBackendConflicts() 并提示用户是否 join-shared-root；用户确认后
        // 写 alias，再刷新页面重新连接。若直接抛错回滚，用户就没有这个入口。
        const desc: AppDataBackendDescriptor = { ...declared, createdAt: Date.now() };
        this._backends = [...this._backends.filter((b) => b.id !== id), desc];
        try {
          const stale = (await this.tombstones.list()).find((t) => t.path === backendMetaFilePath(id));
          if (stale) await this.tombstones.remove(stale);
          await writeBackendMetaDescriptor(this.localFS, desc);
        } catch (err) {
          log.warn(`[AppDataGroup:${this.groupId}] addBackend: failed to persist shared-root candidate ${id}:`, err);
        }
        try {
          await this.parent.updateAppDataGroupDescriptor(this.groupId, this._backends, {
            name: this.name,
            features: this._declaredFeatures,
          });
        } catch (err) {
          log.warn(`[AppDataGroup:${this.groupId}] addBackend: failed to update bootstrap for ${id}:`, err);
        }
        try { await instance.dispose?.(); } catch { /* best effort */ }
        log.warn(
          `[AppDataGroup:${this.groupId}] backend ${id} kept as shared-root candidate — ` +
          `waiting for user to confirm join-shared-root`,
        );
        return;
      }
      const reason = this.skippedBackends.get(id) ?? '远端根属于另一个同步组';
      try { await instance.dispose?.(); } catch { /* best effort */ }
      this.skippedBackends.delete(id);
      throw new Error(`无法接入后端 "${id}"：${reason}`);
    }

    const syncable = backendToSyncableFS(instance, `${type}(${id})`);

    const localSyncable = backendToSyncableFS(this.localFS, `local(${this.groupId})`);
    const pair = this.addDataPair(declared, instance, localSyncable, syncable);

    let desc: AppDataBackendDescriptor = { ...declared, createdAt: Date.now() };
    this.dataBackends.set(id, { instance, syncable, pairId: pair.pairId, desc });
    this.backendStates.set(id, {
      backendId: id,
      pairId: pair.pairId,
      ...(declared.credentialMode === 'config'
        ? { credentialFingerprint: accountFingerprint(type, runtimeOptions) }
        : {}),
      ...(this.pendingSecretFallbacks.has(id)
        ? { secretFallback: this.pendingSecretFallbacks.get(id) }
        : {}),
    });
    this.pendingSecretFallbacks.delete(id);
    this.trackSyncErrors(id, pair.pairId);
    this._backends = [...this._backends.filter(b => b.id !== id), desc];
    log.log(`[AppDataGroup:${this.groupId}] addBackend: ${id} (${type}) connected, pair=${pair.pairId}`);

    // 秘密存储：把密钥写进库并直推到本组每个副本（含刚接入的这一个），
    // 成功后才带着 `secretRef` 落描述符。失败只留回退痕迹，描述符照常落盘。
    const enriched = await this.dualWriteDataDescriptor(desc);
    if (enriched !== desc) {
      desc = enriched;
      const live = this.dataBackends.get(id);
      if (live) live.desc = enriched;
      this._backends = this._backends.map((b) => (b.id === id ? enriched : b));
    }

    // 先写数据组自己的权威定义（`.meta/backends/{id}.json`），再让新 pair 首同步，
    // 这样对端在拉取数据时已经能读到完整拓扑。
    try {
      // 重新添加同一 id 是显式动作：先清掉旧墓碑，再写权威定义。
      const stale = (await this.tombstones.list()).find((t) =>
        t.path === backendMetaFilePath(id),
      );
      if (stale) await this.tombstones.remove(stale);
      await writeBackendMetaDescriptor(this.localFS, desc);
    } catch (err) {
      log.warn(`[AppDataGroup:${this.groupId}] addBackend: failed to write .meta/backends/${id}.json:`, err);
    }

    // Initial sync FIRST, then watch (same pattern as ConfigRepo.addBackend)
    try {
      await this.syncEngine.sync(pair.pairId);
    } catch (err) {
      log.warn(`[AppDataGroup:${this.groupId}] addBackend: initial sync failed for ${id}:`, err);
    }
    this.syncEngine.watch(pair.pairId);

    // 再回刷引导副本（配置组 `.config/app-data-groups`）。投影字节相同则不写。
    // Use _backends (not listBackends()) so descriptors that failed to connect
    // stay listed (and can be fixed/removed) instead of being silently dropped.
    await this.parent.updateAppDataGroupDescriptor(this.groupId, this._backends, {
      name: this.name,
      features: this._declaredFeatures,
    });
  }

  async removeBackend(id: string): Promise<void> {
    if (this.disposed) throw new Error('DataSyncGroup has been disposed');
    // 同上：后台建对完成后再摘 pair，避免摘掉之后又被后台重新挂上。
    await this.whenBackendsReady();
    const backend = this.dataBackends.get(id);
    const pausedBackend = this.pausedDataBackends.get(id);
    const desc = this._backends.find(b => b.id === id);
    if (!backend && !pausedBackend && !desc) {
      throw new Error(`Backend "${id}" not found in data group "${this.groupId}"`);
    }

    // 数据组权威定义：墓碑 + unlink。墓碑让对端删除同名副本，避免「删除被复活」。
    // 必须在这个后端还挂着 pair 时跑一次墓碑 pass —— 否则它自己远端上的
    // `.meta/backends/{id}.json` 副本会留下来，下次连上又会被拉回来。
    // 暂停中的后端同样连着远端（只是不跑同步），所以处理方式一样。
    await this.writeTombstoneFor(backendMetaFilePath(id));
    await this.runTombstonePass('removeBackend');
    await removeBackendMetaDescriptor(this.localFS, id);

    if (backend) {
      this.syncEngine.removePair(backend.pairId);
      this.dataBackends.delete(id);
    }
    if (pausedBackend) {
      this.syncEngine.removePair(pausedBackend.pairId);
      this.pausedDataBackends.delete(id);
    }

    // KDBX 条目软删（S35）：数据组的条目也要清，否则同一 id 重新添加时会读到
    // 上一轮的旧凭据。放在摘掉 pair / 移出 `dataBackends` 之后 —— vault 只需推给
    // 本组**剩下**的副本，不必再写给正要离开的那个后端。
    await this.parent.softDeleteSecretEntry(id, (bytes) => this.commitDataVaultBytes(bytes));
    // 删掉的后端不该留在暂停清单里。
    await this.loadPausedBackends();
    if (this.pausedBackendIds.delete(id)) {
      await this.savePausedBackends();
    }
    this.backendStates.delete(id);
    this._backends = this._backends.filter(b => b.id !== id);

    // 再回刷引导副本（投影字节相同则不写）。
    await this.parent.updateAppDataGroupDescriptor(this.groupId, this._backends, {
      name: this.name,
      features: this._declaredFeatures,
    });

    const instance = backend?.instance ?? pausedBackend?.instance;
    if (instance?.dispose) {
      await instance.dispose();
    }

    log.log(`[AppDataGroup:${this.groupId}] removeBackend: ${id} removed`);
  }

  listBackends(): AppDataBackendDescriptor[] {
    return Array.from(this.dataBackends.values()).map((b) =>
      this.pausedBackendIds.has(b.desc.id) ? { ...b.desc, paused: true } : b.desc,
    );
  }

  /**
   * 声明式后端列表：以数据组自己的 `.meta/backends/` 为准，包含暂时连接失败的条目。
   * 这才是权威列表；`listBackends()` 只是「当前已连接」的视图。
   */
  listDeclaredBackends(): AppDataBackendDescriptor[] {
    return this._backends.map((desc) =>
      this.pausedBackendIds.has(desc.id) ? { ...desc, paused: true } : { ...desc },
    );
  }

  // -------------------------------------------------------------------------
  // Pause / resume a backend on THIS device
  // -------------------------------------------------------------------------

  /** 读本组的 `.meta/local/paused-backends.json`（幂等）。 */
  private async loadPausedBackends(): Promise<void> {
    if (this.pausedStateLoaded) return;
    this.pausedStateLoaded = true;
    try {
      const raw = await this.localFS.readFile(PAUSED_BACKENDS_FILE);
      const text = new TextDecoder().decode(toUint8Array(raw));
      const parsed = JSON.parse(text) as { ids?: unknown };
      if (Array.isArray(parsed?.ids)) {
        for (const id of parsed.ids) {
          if (typeof id === 'string' && id) this.pausedBackendIds.add(id);
        }
      }
      if (this.pausedBackendIds.size > 0) {
        log.log(`[AppDataGroup:${this.groupId}] paused backends on this device: ${[...this.pausedBackendIds].join(',')}`);
      }
    } catch (err) {
      if (!isNotFoundError(err)) {
        log.warn(`[AppDataGroup:${this.groupId}] failed to read paused-backends.json, assuming none paused:`, err);
      }
    }
  }

  private async savePausedBackends(): Promise<void> {
    try {
      await ensureParentDir(this.localFS as any, PAUSED_BACKENDS_FILE);
      const body = JSON.stringify(
        { schemaVersion: 1, ids: [...this.pausedBackendIds].sort() },
        null,
        2,
      );
      await writeFileOverwrite(this.localFS as any, PAUSED_BACKENDS_FILE, body);
    } catch (err) {
      log.warn(`[AppDataGroup:${this.groupId}] failed to persist paused-backends.json:`, err);
    }
  }

  /**
   * 暂停 / 恢复某个数据后端在本机的同步。见 `SyncGroupHandle.setBackendPaused`。
   */
  async setBackendPaused(id: string, paused: boolean): Promise<void> {
    if (this.disposed) throw new Error('DataSyncGroup has been disposed');
    await this.whenBackendsReady();
    await this.loadPausedBackends();
    const declared = this._backends.find((b) => b.id === id);
    if (!declared && !this.dataBackends.has(id) && !this.pausedDataBackends.has(id)) {
      throw new Error(`Backend "${id}" not found in data group "${this.groupId}"`);
    }

    if (paused) {
      if (this.pausedBackendIds.has(id)) return;
      this.pausedBackendIds.add(id);
      await this.savePausedBackends();

      const backend = this.dataBackends.get(id);
      if (backend) {
        this.syncEngine.pausePair(backend.pairId);
        this.dataBackends.delete(id);
        this.pausedDataBackends.set(id, backend);
        this.backendStates.set(id, { backendId: id });
      }
      log.log(`[AppDataGroup:${this.groupId}] backend "${id}" paused on this device`);
      return;
    }

    if (!this.pausedBackendIds.has(id)) return;
    this.pausedBackendIds.delete(id);
    await this.savePausedBackends();

    const backend = this.pausedDataBackends.get(id);
    if (backend) {
      this.pausedDataBackends.delete(id);
      this.dataBackends.set(id, backend);
      this.syncEngine.resumePair(backend.pairId);
      this.backendStates.set(id, { backendId: id, pairId: backend.pairId });
      // 恢复即对账：引擎暂停时清了快照，这一轮把暂停期间的差异整个比一遍。
      try {
        await this.syncEngine.sync(backend.pairId);
      } catch (err) {
        log.warn(`[AppDataGroup:${this.groupId}] resume sync for "${id}" failed:`, err);
      }
      this.syncEngine.watch(backend.pairId);
      log.log(`[AppDataGroup:${this.groupId}] backend "${id}" resumed, full reconcile done`);
      return;
    }

    // 本机启动时它就是暂停的 → 从没建过 pair，现在按声明重新接一次。
    const desc = declared ?? this._backends.find((b) => b.id === id);
    if (desc) await this.connectOneDataBackend(desc);
  }

  /**
   * 只连一个数据后端（不含描述符落盘/回刷引导副本），
   * 供「暂停恢复时本机还没有 pair」的场景使用。
   */
  private async connectOneDataBackend(desc: AppDataBackendDescriptor): Promise<void> {
    let instance: any;
    try {
      const runtimeOptions = await this.parent.resolveAppDataBackendOptionsForGroup(desc, this.groupId, (record) => this.noteSecretFallback(record));
      instance = await createBackendWatched(
        { type: desc.type, options: runtimeOptions },
        {
          what: `数据组后端 ${desc.id} 创建实例`,
          onProgress: (info) => this.recordBackendProgress(desc.id, info),
        },
      );
      const owned = await this.checkBackendOwnership(
        instance, desc.id, undefined, undefined, desc.accessMode === 'ro',
      );
      if (owned === 'conflict') {
        try { await instance.dispose?.(); } catch { /* best effort */ }
        return;
      }
      const localSyncable = this.localSyncable
        ?? backendToSyncableFS(this.localFS, `local(${this.groupId})`);
      const syncable = backendToSyncableFS(instance, `${desc.type}(${desc.id})`);
      const pair = this.addDataPair(desc, instance, localSyncable, syncable);
      this.dataBackends.set(desc.id, { instance, syncable, pairId: pair.pairId, desc });
      this.backendStates.set(desc.id, {
        backendId: desc.id,
        pairId: pair.pairId,
        ...(desc.credentialMode === 'config'
          ? { credentialFingerprint: accountFingerprint(desc.type, runtimeOptions) }
          : {}),
      });
      this.trackSyncErrors(desc.id, pair.pairId);
      try {
        await this.syncEngine.sync(pair.pairId);
      } catch (err) {
        log.warn(`[AppDataGroup:${this.groupId}] resume initial sync failed for ${desc.id}:`, err);
      }
      this.syncEngine.watch(pair.pairId);
      log.log(`[AppDataGroup:${this.groupId}] backend ${desc.id} reconnected after resume, pair=${pair.pairId}`);
    } catch (err: any) {
      try { await instance?.dispose?.(); } catch { /* best effort */ }
      const message = err instanceof Error ? err.message : String(err);
      this.backendStates.set(desc.id, {
        backendId: desc.id,
        error: { message, timestamp: Date.now() },
      });
      log.error(`[AppDataGroup:${this.groupId}] failed to reconnect ${desc.id} after resume:`, err);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    // 后台阶段会自己检查 disposed 并收掉已建实例；这里等它退干净再销毁引擎。
    try { await this.remoteSetupPromise; } catch { /* 内部已兜住 */ }
    this.syncEventHandlers.clear();
    if (this.postDeleteTimer) {
      clearTimeout(this.postDeleteTimer);
      this.postDeleteTimer = undefined;
    }
    this.syncEngine.dispose();
    for (const [_id, backend] of this.dataBackends) {
      if (backend.instance?.dispose) {
        await backend.instance.dispose();
      }
    }
    this.dataBackends.clear();
    for (const [_id, backend] of this.pausedDataBackends) {
      if (backend.instance?.dispose) {
        await backend.instance.dispose();
      }
    }
    this.pausedDataBackends.clear();
  }
}

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

function toUint8Array(raw: any): Uint8Array {
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (raw instanceof Uint8Array) return raw;
  if (typeof raw === 'string') return new TextEncoder().encode(raw);
  // Node.js Buffer is a subclass of Uint8Array, so the check above covers it.
  // Fall back to Buffer.isBuffer only when Buffer exists (Node.js).
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return new Uint8Array(raw);
}

// ---------------------------------------------------------------------------
// createConfigRepo — Factory Function
// ---------------------------------------------------------------------------

export async function createConfigRepo(
  appId: string,
  options: ConfigRepoOptions = {},
): Promise<IConfigRepo> {
  // -------------------------------------------------------------------
  // Step 0: Phase timing — connect() 的阻塞耗时全部在这个工厂里，必须可观测
  // -------------------------------------------------------------------
  const nowMs = (): number =>
    typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now();
  const connectStartedAt = nowMs();
  const phase = (name: string, extra?: string): void => {
    const ms = Math.round(nowMs() - connectStartedAt);
    log.log(`[connect-timing] ${name}: ${ms}ms${extra ? ` (${extra})` : ''}`);
    // 同一份阶段同时打成 mark，外部探针（zip-browser 的 perf-probe）才能把
    // 连接段这 2~3 秒拆到具体步骤，而不是只看总时长。
    perfMark(`zb:boot:cfg-${name}`);
  };
  phase('start');
  // -------------------------------------------------------------------
  // Step 1: Create the local primary backend (IndexedDB on browser, Folder on Node)
  // -------------------------------------------------------------------
  const localPrimary = await resolveLocalPrimary(appId, 'config', {
    idbStoreName: options.idbStoreName,
    folderPath: options.folderPath,
    layout: options.localLayout,
  });
  log.log(`[createConfigRepo] Creating local primary (type: ${localPrimary.type})...`);
  perfMark('zb:boot:cfg-local-resolved');

  const primaryInstance = await createBackend(localPrimary);
  perfMark('zb:boot:cfg-local-mounted');
  phase('local-primary');

  const cachedFS = primaryInstance;

  // -------------------------------------------------------------------
  // Step 1b: Purge leaked .mtime sidecars from the local primary
  //
  // Older builds copied backend-internal `.mtime` sidecars into the local
  // store. Sync ignores them, so they would otherwise linger forever and
  // warn on every walk. Local-only operation, safe to run on every start.
  // -------------------------------------------------------------------
  // path-keyed 本地副本库从不写 `.keep` / `.mtime`，巡检只会白花 IDB 请求；
  // `scanLocalPlaceholders` 可以整体覆盖这个按布局的默认。
  const configScanPlaceholders = decidePlaceholderScan({
    primaryType: localPrimary.type,
    scan: options.scanLocalPlaceholders,
    mtime: options.purgeMtimeSidecars === false ? false : undefined,
    keep: options.purgeKeepFiles === false ? false : undefined,
  });

  if (configScanPlaceholders.mtime) {
    try {
      const purged = await purgeMtimeSidecars(cachedFS);
      if (purged.removed.length > 0) {
        log.warn(
          `[createConfigRepo] purged ${purged.removed.length} leaked .mtime sidecar(s) from local primary:`,
          purged.removed,
        );
      }
    } catch (err: any) {
      log.warn(`[createConfigRepo] .mtime purge failed:`, err?.message ?? err);
    }
  }

  // -------------------------------------------------------------------
  // Step 1c: Purge leaked `.keep` placeholders from the local primary
  //
  // Older builds copied backend-internal `.keep` placeholders (used to keep
  // empty directories alive on Git/RemoteStorage backends) into the local
  // store. Sync ignores them now, so they would otherwise linger forever.
  // `/.meta/backends/.keep` is protected. Local-only, safe every start.
  // -------------------------------------------------------------------
  if (configScanPlaceholders.keep) {
    try {
      const purged = await purgeKeepFiles(cachedFS);
      if (purged.removed.length > 0) {
        log.warn(
          `[createConfigRepo] purged ${purged.removed.length} leaked .keep placeholder(s) from local primary:`,
          purged.removed,
        );
      }
    } catch (err: any) {
      log.warn(`[createConfigRepo] .keep purge failed:`, err?.message ?? err);
    }
  }
  phase('local-purge');

  // Cache is enabled by default for replica backends (Gitee, RemoteStorage,
  // etc.) using IdbCacheStore. The local IndexedDB primary is not cached.
  // Pass { cache: false } to disable, or { cache: { storeType: 'MemoryCacheStore' } }
  // for session-only caching.
  const cacheOptions: CacheOptions | undefined =
    options.cache === false ? undefined : (options.cache ?? {});

  // -------------------------------------------------------------------
  // Step 2: Ensure /.meta/ directory exists
  // -------------------------------------------------------------------
  try {
    await primaryInstance.mkdir(META_DIR);
    log.log(`[createConfigRepo] /.meta/ ready`);
  } catch (err: any) {
    // EEXIST / File exists is expected on every launch after the first —
    // the directory was already created. Suppress to avoid log noise.
    const msg = err.message || '';
    if (msg.includes('File exists') || msg.includes('EEXIST') || (err as { code?: string }).code === 'EEXIST') {
      // /.meta/ already exists — this is the normal case after first run
    } else {
      log.error(`[createConfigRepo] Failed to ensure /.meta/:`, err.message);
    }
  }

  // -------------------------------------------------------------------
  // Step 2b: Ensure the unified group descriptor (`/.meta/group.json`)
  // -------------------------------------------------------------------
  // `group-type` 标记（`/.config/group-type`、legacy `/.meta/group-type`）已停写：
  // 组类型只由描述符的 `kind` 表达。标记仅保留读取兼容，遗留文件见即清 ——
  // 它会被配置组同步推回每个远端根（线上 golf-admin 根上「删了又复活」的
  // config-sync 就是它）。
  // 先看这个根自己的声明。本地主根永远是本应用的配置组存储，所以这里的
  // `kind=data` 只可能是「别的组把它的 .meta/group.json 同步过来了」造成的
  // 污染（线上 admin 就是这么被一台数据组根覆盖的）。这种情况就地纠正回
  // config，并保留已有 instanceId；真正的拒绝放在「把某个远端根接进配置组」
  // 的地方（Step 5b / addBackend），那才是会污染远端的分支。
  const declaredIdentity = await readGroupDescriptor(primaryInstance);
  if (declaredIdentity?.kind === 'data') {
    log.warn(
      `[createConfigRepo] local primary carries a data-group descriptor (id=${declaredIdentity.id ?? '?'}) —`
      + ' rewriting it back to kind=config (its .meta/group.json was overwritten by sync)',
    );
    await writeGroupDescriptor(primaryInstance, {
      schemaVersion: 2,
      kind: 'config',
      id: CONFIG_GROUP_ID,
      // 只纠正 kind/id，instanceId 原样保留：换身份必须由用户拍板，
      // 初始化阶段不得顺手派生新 UUID（那会给远端根引入第三个值）。
      ...(isValidGroupInstanceId(declaredIdentity.instanceId)
        ? { instanceId: declaredIdentity.instanceId }
        : {}),
      profile: declaredIdentity.profile?.trim() || options.profile?.trim() || 'config',
      ...(declaredIdentity.name ? { name: declaredIdentity.name } : {}),
      features: CONFIG_GROUP_FEATURES,
    });
  }
  // `/.config/` 目录仍按布局保留（配置专属元数据都落在里面），但不再往里写
  // group-type 标记 —— 目录本身是布局契约，标记是历史遗留。
  try {
    await primaryInstance.mkdir(CONFIG_DIR);
  } catch {
    /* 已存在 —— 正常情况 */
  }
  try {
    // 统一描述符（`.meta/group.json`）由身份流程按需写入，这里只清遗留标记。
    // 初始化**不预置身份**：本组还一个后端都没接时不该凭空派生一个 instanceId，
    // 否则新设备 / 清过本地库的客户端一打开就带着一个随机身份，同步上去后会把
    // 远端根的身份顶掉。身份在「接入第一个后端」「用户显式设置」「沿用远端已有
    // 身份」时才由 ensureGroupIdentity / 身份流程写入。
    // 遗留标记（`.config/group-type` 与旧布局 `.meta/group-type`）见即清：
    // 类型已由描述符承载，标记既是冗余，又会被配置组同步推回各个远端根
    // （线上那台 golf-admin 根上「删了又复活」的 config-sync 就是它）。
    for (const stale of [`${CONFIG_DIR}/group-type`, `${META_DIR}/group-type`]) {
      try {
        await primaryInstance.unlink(stale);
        log.log(`[createConfigRepo] removed stale ${stale}`);
      } catch {
        /* 不存在 —— 正常情况 */
      }
    }
  } catch (err: any) {
    log.warn(`[createConfigRepo] Failed to write group metadata:`, err.message);
  }
  phase('local-meta');

  // -------------------------------------------------------------------
  // Step 3: Create temp repo for meta operations (nodeId not yet known)
  // -------------------------------------------------------------------
  const tempRepo = new ConfigRepo(
    appId, '', LOCAL_IDB_BACKEND_ID, cachedFS, createSerializerChain(), undefined, options.syncPollIntervalMs, cacheOptions, options.profile,
  );

  // -------------------------------------------------------------------
  // Step 4: Migrate from legacy backends.json if it exists
  // -------------------------------------------------------------------
  const oldBackendsMeta = await tempRepo.readMetaFile<BackendsMeta>(BACKENDS_FILE);
  if (oldBackendsMeta && oldBackendsMeta.backends?.length > 0) {
    log.log(`[createConfigRepo] Migrating ${oldBackendsMeta.backends.length} backend(s) from backends.json to individual files...`);
    await tempRepo.ensureDir(`${BACKENDS_DIR}/.keep`);
    for (const desc of oldBackendsMeta.backends) {
      // Skip the local primary — it's implicit (always id LOCAL_IDB_BACKEND_ID)
      if (desc.id === LOCAL_IDB_BACKEND_ID) {
        log.log(`[createConfigRepo] Skipping local backend ${desc.id} during migration`);
        continue;
      }
      await tempRepo.writeBackendDescriptor(desc);
    }
    // Delete legacy file + version sidecar
    try { await cachedFS.unlink(BACKENDS_FILE); } catch { /* ignore */ }
    {
      const vPath = versionPathFor(BACKENDS_FILE);
      if (vPath) { try { await cachedFS.unlink(vPath); } catch { /* ignore */ } }
    }
    log.log(`[createConfigRepo] Migration complete`);
  }

  // -------------------------------------------------------------------
  // Step 5: Read all backends ONCE (used for both duplicate check and setupSync)
  // -------------------------------------------------------------------
  let allBackends = await tempRepo.readAllBackendDescriptors();

  // -------------------------------------------------------------------
  // Step 5b: If backendInfo is provided, add as replica (if not present)
  // -------------------------------------------------------------------
  if (options.backendInfo) {
    const replicaId = options.primaryBackendId || `${options.backendInfo.type}-replica`;
    const hasReplica = allBackends.some(b => b.id === replicaId);
    // Also check for duplicate configuration (same type + options, different ID)
    const newKey = backendDedupKey({
      id: replicaId,
      type: options.backendInfo.type,
      options: options.backendInfo.options,
    });
    const dupConfig = allBackends.find(b => backendDedupKey(b) === newKey);
    if (!hasReplica && !dupConfig) {
      await tempRepo.writeBackendDescriptor({
        id: replicaId,
        type: options.backendInfo.type,
        options: options.backendInfo.options,
      });
      log.log(`[createConfigRepo] Added replica backend: ${replicaId} (${options.backendInfo.type})`);
      // Append to the array instead of re-reading from disk
      allBackends = [...allBackends, { id: replicaId, type: options.backendInfo.type, options: options.backendInfo.options }];
    } else if (dupConfig) {
      log.log(`[createConfigRepo] Replica with same config already registered as "${dupConfig.id}", skipping`);
    } else {
      log.log(`[createConfigRepo] Replica ${replicaId} already registered`);
    }
  }

  log.log(`[createConfigRepo] Replica backends: ${allBackends.map(b => b.id).join(', ') || '(none)'}`);
  phase('descriptors', `backends=${allBackends.length}`);

  // -------------------------------------------------------------------
  // Step 7: Determine nodeId
  // nodeId is the caller's responsibility to persist (e.g. localStorage).
  // We no longer read/write /nodes/.node-id to avoid sync conflicts.
  // -------------------------------------------------------------------
  let nodeId = options.nodeId;
  if (!nodeId) {
    nodeId = `node-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    log.log(`[createConfigRepo] Generated nodeId: ${nodeId}`);
  }

  // -------------------------------------------------------------------
  // Step 8: Create final ConfigRepo and set up sync
  // -------------------------------------------------------------------
  const serializer = createSerializerChain(options.serializer);
  const repo = new ConfigRepo(
    appId,
    nodeId,
    LOCAL_IDB_BACKEND_ID,
    cachedFS,
    serializer,
    options.onConflict,
    options.syncPollIntervalMs,
    cacheOptions,
    options.profile,
    { store: options.secretStore, fallback: options.secretFallback },
  );
  repo.localPrimaryTypeName = localPrimary.type;
  repo.dataLocalLayout = options.dataLocalLayout ?? 'auto';
  repo.scanLocalPlaceholders = options.scanLocalPlaceholders;

  // Hydrate the unified handle's display name from the descriptor.
  try {
    const nameDescriptor = await repo.getConfigSyncGroupDescriptor();
    if (nameDescriptor?.name) repo.name = nameDescriptor.name;
  } catch { /* name is optional */ }

  // Load config cache from local IndexedDB (fast, no network) — 本地操作，
  // 与副本无关：先加载，defer 模式下 connect 返回时就能直接读配置。
  await repo.load();
  phase('load');

  // -------------------------------------------------------------------
  // Step 8a: defer 模式 —— 只返回本地可用的 repo，副本的事全放后台。
  // -------------------------------------------------------------------
  if (options.deferReplicaSetup !== false) {
    repo.startReplicaSetupInBackground(
      allBackends,
      LOCAL_IDB_BACKEND_ID,
      options.syncPollIntervalMs,
      options.prefetchedRemote,
      {
        migrateVersionSidecars: options.migrateVersionSidecars !== false,
        versionMigrationMarker: options.versionMigrationMarker,
        scheduleVersionMigration: options.scheduleVersionMigration,
      },
    );
    phase('return', 'replicas pending');
    return repo;
  }

  await repo.setupSync(allBackends, LOCAL_IDB_BACKEND_ID, options.syncPollIntervalMs, options.prefetchedRemote);
  phase('setupSync', `replicas=${allBackends.length}`);

  // Step 8b: Migrate legacy `.x.version` sidecars to the new `<name>.version`
  // naming. Runs locally (rename) and on every replica (delete residual), so
  // existing version history is preserved and the old dotfile copies disappear
  // from both ends instead of being re-pulled by sync.
  if (options.migrateVersionSidecars !== false) {
    try {
      if (options.scheduleVersionMigration) {
        options.scheduleVersionMigration(repo.createVersionMigrationCursor(options.versionMigrationMarker));
      } else {
        const mig = await repo.migrateLegacyVersionSidecars(options.versionMigrationMarker);
        if (mig.renamed.length === 0 && mig.deleted.length === 0 && mig.remoteDeleted.length === 0) {
          log.log('[createConfigRepo] no legacy version sidecars to migrate');
        }
      }
    } catch (err: any) {
      log.warn(`[createConfigRepo] version sidecar migration failed:`, err?.message ?? err);
    }
  }
  phase('version-migrate');

  // Step 8c: Initial sync + dedup cycle — run in BACKGROUND to avoid
  // blocking the caller. The sync engine's watchAll() will start
  // monitoring for changes once the initial sync completes.
  // flush() and dispose() will await this if called before it finishes.
  if (repo.replicaCount > 0) {
    log.log('[createConfigRepo] Starting background initial sync + dedup...');
    repo.startBackgroundSync();
  }

  // Sync to replicas in the background — watchers are already running,
  // so this just speeds up the initial push. Don't block the caller.
  repo.syncMetaToReplicas().catch((err) => {
    log.error('[createConfigRepo] background syncMetaToReplicas failed:', err);
  });

  phase('ready', 'background sync started');
  return repo;
}

/**
 * 若 `path` 是侧车（`<file>.mtime` / `<file>.version` / `<file>.version.mtime`），
 * 返回它所属的数据文件路径；不是侧车返回 null。
 *
 * 用于墓碑处理时判断侧车是否“仍被现存数据文件使用”：是则绝不能先删后重建，
 * 否则每轮同步都会给同一个文件产生一对 delete/create 提交。
 */
function sidecarOwnerPath(path: string): string | null {
  let owner: string | null = null;
  if (path.endsWith('.mtime')) owner = path.slice(0, -'.mtime'.length);
  else if (path.endsWith('.version')) owner = path.slice(0, -'.version'.length);
  if (owner && owner.endsWith('.version')) owner = owner.slice(0, -'.version'.length);
  return owner === '' ? null : owner;
}
