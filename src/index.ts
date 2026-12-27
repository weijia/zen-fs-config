/**
 * zen-fs-config
 *
 * Distributed configuration management library built on ZenFS, zen-fs-cache, and zen-fs-sync.
 *
 * See DESIGN.md for full architecture and design documentation.
 */

// Factory & main class
export { createConfigRepo, ConfigRepo, LOCAL_IDB_BACKEND_ID } from './config-repo';

// Node.js local persistent backend (Folder) — self-registers on import
export { resolveLocalPrimary, localPrimaryType, isBrowserEnv, FolderStore, registerFolderBackend } from './folder-backend';

// 本地数据组存储不可用：可识别的错误类型 + 重建（删库）原语
export {
  LOCAL_STORAGE_UNAVAILABLE,
  LocalStorageUnavailableError,
  isLocalStorageUnavailableError,
  dataGroupLocalStoreName,
  deleteDataGroupLocalStore,
} from './errors';
export type {
  LocalStorageUnavailableDetails,
  LocalStoreDeletionResult,
} from './errors';

// 清除本页同步组配置（配置组 + 全部数据组的本地库 + 指定 storage 键）
export {
  purgeLocalSyncConfig,
  localSyncStoreNames,
  deleteIndexedDbStore,
} from './local-purge';
export type {
  PurgeLocalSyncConfigOptions,
  PurgeLocalSyncConfigResult,
} from './local-purge';

// 组身份（同步边界）：冲突详情与用户确认后的对齐动作
export {
  bindRemoteGroupIdentity,
  bindRemoteGroupIdentityDetailed,
  resolveRemoteIdentity,
  summarizeIdentity,
  shortInstanceId,
  newGroupInstanceId,
  deriveGroupInstanceId,
  isValidGroupInstanceId,
} from './group-identity';
export type {
  DerivedIdentityInput,
  GroupIdentity,
  IdentityBindingResult,
  IdentityConflictReason,
  IdentityResolutionMode,
  IdentityResolutionResult,
  RemoteIdentitySnapshot,
  RemoteIdentityState,
} from './group-identity';

// Unified connect entry point — the single recommended external entry.
// Data-sync groups are always managed by a config-sync repo (decision A / T5);
// the standalone `createDataSyncGroup` factory is deprecated and NOT exported.
export {
  connect,
  probeGroupTypeDetailed,
  NeedsInitError,
  RemoteUnreachableError,
} from './connect';
export type { GroupProbeState, GroupProbeResult } from './connect';

// Public V2 API — small app-facing surface on top of the same connection.
export {
  connectV2,
  connectionToAppRepo,
  getUiConnection,
  ConnectV2Error,
  ConnectFailedError,
  ConfigNotReadyError,
  InvalidBackendError,
  BackendAlreadyExistsError,
  BackendEndpointConflictError,
  BackendIdentityError,
  DataGroupCreateError,
  DataGroupBackendError,
  DataGroupNotFoundError,
  DataGroupOperationError,
} from './api-v2';
export type {
  AppRepo,
  DataGroup,
  DataGroupInfo,
  DataBackendInput,
  AddBackendResult,
  DataGroupSyncEvent,
  DataGroupSyncProgress,
  DataGroupSyncResult,
  DataGroupFlushResult,
  ConfigBackendInput,
  ConnectV2Options,
  UiConnection,
} from './api-v2';

// Backend registry
export { registerBackend, unregisterBackend, createBackend, hasBackend, listBackends, getBackendMetadata, listBackendMetadata, getAccountFields, getSecretFields, mergeAccountFields, stripAccountFields, backendSupportsAccessMode, wrapZenFSFileSystem } from './backend-registry';

// 内容寻址的后端身份 + 单写者提交的清单（见 BACKEND-KEY.zh-CN.md）。
export {
  applyBackendOps,
  computeBackendKey,
  dedupeBackends,
  diffBackendKeys,
  fnv1a64,
  identityOptions,
  parseBackendKey,
  slugOf,
  stableStringify,
  verifyBackendKey,
} from './backend-key';
export type { BackendKey, BackendKeyInput, BackendOp, DedupeResult } from './backend-key';
export {
  acquireSharedBackend,
  backendPoolKey,
  backendPoolStats,
  poolOptionsOf,
  resetBackendPool,
} from './backend-pool';
export type { PoolDescriptor, SharedBackendHandle } from './backend-pool';
export {
  withProgressWatchdog,
  describeProgress,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_HARD_CAP_MS,
} from './progress-watchdog';
export type { BackendProgress, BackendProgressPhase, BackendCreateContext } from './progress-watchdog';
export {
  MANIFEST_PATH,
  MANIFEST_VERSION,
  ManifestConflictError,
  commitBackendOps,
  emptyManifest,
  legacyIdOf,
  mergeLegacyDescriptors,
  parseManifest,
  projectLegacyFiles,
  readManifest,
  serializeManifest,
  shadowFingerprint,
} from './backend-manifest';
export type {
  BackendManifest,
  CommitResult,
  LegacyDescriptor,
  ManifestEntry,
  ManifestSnapshot,
  ParsedManifest,
  ShadowFile,
} from './backend-manifest';
export type { BackendFactory, BackendInstance, BackendMetadata, BackendParamDef } from './backend-registry';

// inode 发号防护：给 IndexedDB（或任何基于 StoreFS 的 store）补上官方 `allocId` 钩子，
// 避免 `_populate` 中断后靠 max(_paths)+2 推导导致的 inode 撞号。
export { withAllocId, attachAllocId, openStoreDb, INO_BLOCK } from './idb-alloc';

// 按路径存文件的本地后端（见 IDB-PATH-FS.zh-CN.md）。不做迁移：本地库一律
// 视为可丢弃的副本，新库为空就由上层从远端全量拉一次。
export { IdbPathFS, openPathDb, PATH_STORE, normalizePath, fileKeyOf, dirKeyOf, DIR_MODE, FILE_MODE } from './idb-path-fs';

// 可选后端的注册函数 + 规范元数据。
// 打包宿主可以调用 `registerGiteeBackend(() => import('zen-fs-gitee'))` 自行接入，
// 或直接 `import 'zen-fs-config/backends/gitee'`（内部就是同一件事）；
// 元数据从这里导出，保证宿主不会另抄一份字段 / identityFields。
export {
  registerGithubBackend,
  registerGiteeBackend,
  registerRemoteStorageBackend,
  registerWebdavBackend,
  GITHUB_BACKEND_METADATA,
  GITEE_BACKEND_METADATA,
  REMOTESTORAGE_BACKEND_METADATA,
  WEBDAV_BACKEND_METADATA,
} from './backend-registry';
export type { BackendModuleLoader } from './backend-registry';

// Serializers
export { createSerializerChain, configKeyToFilePath, getExtension } from './serializer';

// Version management
export { versionPathFor, legacyVersionPathFor, sha256, readVersion, writeVersion, incrementVersion, verifyOrRepairVersion } from './version';

// mtime sidecar cleanup (local primary only)
export { purgeMtimeSidecars, isMtimeSidecar } from './mtime-cleanup';
export type { PurgeableFS, PurgeMtimeOptions, MtimePurgeResult } from './mtime-cleanup';

// .keep placeholder cleanup (local primary only)
export { purgeKeepFiles, isKeepFile } from './keep-cleanup';
export type { PurgeKeepOptions, KeepPurgeResult } from './keep-cleanup';

// Version sidecar migration (legacy `.x.version` → `<name>.version`)
export { migrateVersionSidecars, createVersionSidecarMigration } from './version-migration';
export type {
  MigrateLocalFS,
  MigrateReplicaFS,
  VersionMigrationCursor,
  VersionMigrationMarker,
  VersionMigrationOptions,
  VersionMigrationResult,
  VersionMigrationStepResult,
} from './version-migration';

// Unified sync-group metadata layout (`.meta/`, `.config/`)
export {
  META_DIR,
  GROUP_DESCRIPTOR_FILE,
  TOMBSTONES_DIR,
  ALIASES_DIR,
  LEGACY_TOMBSTONES_DIR,
  VERSIONS_DIR,
  CONFLICTS_DIR,
  LEGACY_CONFLICTS_DIR,
  CONFIG_DIR,
  DATA_GROUP_DEFAULT_FEATURES,
  readGroupDescriptor,
  writeGroupDescriptor,
  readGroupAlias,
  readGroupAliases,
  writeGroupAlias,
  groupAliasFilePath,
  encodeMetaPath,
  TombstoneStore,
  VersionStore,
  ConflictStore,
} from './group-meta';

// 秘密存储（阶段 1：KDBX 跟组同步 · 双写 · 可回退）。见 agent-todo task-013。
export {
  SECRET_HASH_PATTERN,
  SECRET_ENTRY_PREFIX,
  SecretFallbackError,
  backendIdFromEntryName,
  hashSecretValue,
  isSecretFallbackError,
  parseSecretRef,
  secretEntryName,
  secretReasonFromError,
  serializeSecretRef,
  vaultKindOf,
  vaultPaths,
  InvalidSecretEntryNameError,
} from './secret-store';
export type {
  SecretFallbackReason,
  SecretFallbackState,
  SecretPutResult,
  SecretRef,
  SecretRefField,
  SecretResolution,
  SecretSource,
  SecretStore,
  SecretStoreEntry,
  SecretStoreErrorCode,
  VaultPaths,
} from './secret-store';
export {
  VAULT_MANIFEST_VERSION,
  compareVaultRevision,
  decodeVaultManifest,
  encodeVaultManifest,
  formatVaultRevision,
  readLatestVaultManifest,
  readVaultDigest,
  readVaultFromTargets,
  readVaultManifest,
  vaultBlobPath,
  writeVaultToTargets,
} from './vault-sync';
export type {
  VaultFileSystem,
  VaultFsTarget,
  VaultManifest,
  VaultReadOptions,
  VaultReadResult,
  VaultRevision,
  VaultWriteErrorCode,
  VaultWriteOptions,
  VaultWriteResult,
} from './vault-sync';
export { dualWriteSecretOptions, resolveSecretOptions } from './secret-resolve';
export type {
  SecretDescriptorLike,
  SecretDualWriteResult,
  SecretFallbackRecord,
  SecretResolveDeps,
  SecretResolveResult,
  VaultCommitOutcome,
} from './secret-resolve';

// All types
export type {
  BackendDescriptor,
  BackendsMeta,
  VersionMeta,
  TombstoneMeta,
  ConflictArchive,
  ConflictInfo,
  ConfigSerializer,
  CacheOptions,
  ConfigRepoOptions,
  IConfigRepo,
  SyncGroupType,
  SyncGroupKind,
  SyncGroupFeatures,
  SyncGroupHandle,
  ConfigSyncGroupHandle,
  GroupDescriptor,
  GroupAliasDescriptor,
  AppDataBackendDescriptor,
  AppDataGroupDescriptor,
  AppDataGroup,
  ConfigSyncGroupDescriptor,
  BackendSyncState,
  BackendFirstSyncState,
  ConnectOptions,
  ConnectResult,
  ReplicaSetupSummary,
  SyncGroupSyncEvent,
  BackendConflictReason,
  BackendConflictInfo,
  BackendConflictResolution,
  BackendConflictResolutionResult,
  IdentityCandidateSource,
  IdentityCandidate,
  SetGroupInstanceIdOptions,
  SetGroupInstanceIdResult,
  GroupInstanceIdRootResult,
} from './types';

// Re-export SyncResult and SyncPairStatus from zen-fs-sync for convenience
export type { SyncResult, SyncPairStatus } from 'zen-fs-sync';

// 数据组选择（跨 app 通用：候选枚举 / 解析 / 本机偏好 / 补建默认组）
export {
  listDataGroupCandidates,
  collectDataGroupCandidates,
  resolveDataGroup,
  ensureDataGroup,
  groupHasPath,
  getPreferredDataGroupId,
  setPreferredDataGroupId,
  isLocalBackendType,
  DATA_GROUP_PREFERENCE_PREFIX,
} from './data-group-selection';
export type {
  DataGroupCandidate,
  DataGroupSource,
  ResolveDataGroupOptions,
  EnsureDataGroupOptions,
  EnsureDataGroupResult,
  PreferenceOptions,
  PreferenceStorage,
} from './data-group-selection';
