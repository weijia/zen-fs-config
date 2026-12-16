/**
 * zen-fs-config — 秘密存储基础件（阶段 1：KDBX 跟组同步 · 双写 · 可回退）
 *
 * 本模块只放「接口 + 纯函数」：provider（zen-fs-secrets-keepass）实现 `SecretStore`，
 * 转输出现在 `vault-sync.ts`，两者的约定都在这里定死，避免各写一半。
 *
 * 设计要点（详见 agent-todo task-013）：
 * - 只给「密钥」字段建引用；`owner / repo / href / baseUrl / username` 这类身份字段不进去。
 * - `hash` 只用于「明文与 KDBX 是否一致」的变更检测（FNV-1a 32，与 `accountFingerprint` 同思路），
 *   **不是安全校验**：它可直接由明文算出，不能用来防篡改。
 * - 任何回退都必须有 reason；没有 reason 的「来源不明」是非法的。
 * - 错误信息、事件、异常一律不带凭据值与主密码。
 */

// ---------------------------------------------------------------------------
// Provider 接口（核心包只认这个，不引 kdbx 依赖）
// ---------------------------------------------------------------------------

/** 一条秘密条目的读取结果：字段名 → 值（已解密），外加库内更新时间。 */
export interface SecretStoreEntry {
  fields: Record<string, string>;
  /** 条目在 KDBX 里的更新时间（ms），用于 `vault-ahead` 判断。 */
  updatedAt: number;
}

/** 写入结果：`changed=false` 表示值没变、库没被改写（幂等，避免 fan-out 风暴）。 */
export interface SecretPutResult {
  updatedAt: number;
  changed: boolean;
}

/**
 * 密钥库 provider。`zen-fs-secrets-keepass` 的 `KeepassSecretStore` 结构与之一致。
 * 所有方法都可能抛 provider 自己的错误（`{ name: 'SecretStoreError', code }`）。
 */
export interface SecretStore {
  getEntry(name: string): Promise<SecretStoreEntry | null>;
  putEntry(name: string, fields: Record<string, string>): Promise<SecretPutResult>;
  deleteEntry(name: string, options?: { soft?: boolean }): Promise<void>;
  listEntries(): Promise<string[]>;
  /** 有改动时返回新的库字节；无改动返回 `null`（不要每次读取都重写 vault）。 */
  exportBytes(): Promise<Uint8Array | null>;
  /** 库身份指纹（KDBX UUID 派生），用于检出「整库被换掉」（附录 B S39）。 */
  identityFingerprint(): string;
}

// ---------------------------------------------------------------------------
// 引用（descriptor 上的 secretRef）
// ---------------------------------------------------------------------------

/** 单个字段的变更检测值：`fnv1a32(明文值)` 的 8 位 hex。 */
export interface SecretRefField {
  hash: string;
}

/**
 * `secretRef`：指向「哪个 vault 的哪个条目」以及各字段的变更检测值。
 *
 * - `vault` 只写稳定路径（`/.config/secrets.kdbx` / `/.meta/secrets.kdbx`），
 *   实际字节在 `secrets/blobs/<digest>.kdbx`，引用不直接指向 blob —— 否则每次写入都要改 descriptor。
 * - `entry` 命名 `backend/{backendId}`，一条目对应一个后端。
 */
export interface SecretRef {
  vault: string;
  entry: string;
  fields: Record<string, SecretRefField>;
  /** 最近一次写入 ref 的时间（ms）；用于与条目时间比较。 */
  updatedAt?: number;
}

/** 带持久化回退痕迹的每后端状态（`BackendSyncState.secretFallback`）。 */
export interface SecretFallbackState {
  field: string;
  reason: SecretFallbackReason;
  timestamp: number;
}

// ---------------------------------------------------------------------------
// 回退原因与观测
// ---------------------------------------------------------------------------

/** 回退到明文的原因（都不含凭据值）。 */
export type SecretFallbackReason =
  | 'vault-missing'
  | 'vault-unreadable'
  | 'vault-corrupt'
  | 'vault-unsupported'
  | 'vault-timeout'
  | 'vault-digest-mismatch'
  | 'vault-diverged'
  | 'vault-revision-collision'
  | 'vault-rollback-blocked'
  | 'vault-write-failed'
  | 'entry-missing'
  | 'field-empty'
  | 'field-invalid'
  | 'hash-mismatch'
  | 'vault-ahead'
  | 'not-migrated'
  | 'unexpected-ref';

/** 凭据最终来源：`kdbx` 或明文（`inline`）。 */
export type SecretSource = 'kdbx' | 'inline';

/** `getSecretResolution()` 的单项结果：只有来源与原因，没有值。 */
export interface SecretResolution {
  groupId?: string;
  backendId: string;
  field: string;
  source: SecretSource;
  reason?: SecretFallbackReason;
  vault?: string;
  entry?: string;
}

/** provider 的错误码（与 zen-fs-secrets-keepass 的 `SecretStoreErrorCode` 一致）。 */
export type SecretStoreErrorCode =
  | 'ECREDLOCKED'
  | 'EBADPASS'
  | 'EVAULTCORRUPT'
  | 'EKDXUNSUPPORTED'
  | 'ETIMEOUT'
  | 'EFIELDINVALID';

/**
 * 把 provider 错误翻译成回退 reason。
 *
 * 只按 `code` 判断，不 import provider（核心包不能依赖它）；无法识别的一律按
 * `vault-unreadable` 处理 —— 宁可保守回退，也不静默当作「没有公开密」。
 */
export function secretReasonFromError(err: unknown): SecretFallbackReason {
  const code = typeof err === 'object' && err !== null
    ? (err as { code?: unknown }).code
    : undefined;
  switch (code) {
    case 'ECREDLOCKED':
    case 'EBADPASS':
      return 'vault-unreadable';
    case 'EVAULTCORRUPT':
      return 'vault-corrupt';
    case 'EKDXUNSUPPORTED':
      return 'vault-unsupported';
    case 'ETIMEOUT':
      return 'vault-timeout';
    case 'EFIELDINVALID':
      return 'field-invalid';
    default:
      return 'vault-unreadable';
  }
}

/**
 * strict 模式下回退会抛这个错（`secretFallback: 'strict'`）。
 *
 * 消息里只出现 backendId / entry / field / reason：调用方会把异常打到日志里，
 * 带上任何值都等于泄漏。
 */
export class SecretFallbackError extends Error {
  readonly code = 'ESECRETFALLBACK' as const;
  readonly reason: SecretFallbackReason;
  readonly backendId?: string;
  readonly entry?: string;
  readonly field: string;

  constructor(detail: {
    reason: SecretFallbackReason;
    field: string;
    backendId?: string;
    entry?: string;
  }) {
    super(
      `secret fallback (${detail.reason}) for field "${detail.field}"`
        + (detail.backendId ? ` of backend "${detail.backendId}"` : '')
        + (detail.entry ? ` (entry "${detail.entry}")` : ''),
    );
    this.name = 'SecretFallbackError';
    this.reason = detail.reason;
    this.field = detail.field;
    this.backendId = detail.backendId;
    this.entry = detail.entry;
  }
}

export function isSecretFallbackError(err: unknown): err is SecretFallbackError {
  return err instanceof SecretFallbackError
    || (typeof err === 'object' && err !== null
      && (err as { name?: unknown }).name === 'SecretFallbackError'
      && (err as { code?: unknown }).code === 'ESECRETFALLBACK');
}

// ---------------------------------------------------------------------------
// 纯函数：字段 hash / 引用解析 / 路径
// ---------------------------------------------------------------------------

/** FNV-1a 32 的输出形态：8 位小写 hex。 */
export const SECRET_HASH_PATTERN = /^[0-9a-f]{8}$/;

/**
 * 明文值的变更检测 hash（FNV-1a 32）。
 *
 * 与 `config-repo.ts` 里的 `accountFingerprint` 同一套算法，保证「同一字段同一值
 * 在两处算出来的 hash 一致」。**不是**安全哈希：能从明文反推方向唯一，不能防篡改。
 */
export function hashSecretValue(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** 同步组的 vault 路径族。`excludePrefixes` 要原样加进该组的同步排除表（精确前缀）。 */
export interface VaultPaths {
  kind: 'config' | 'data';
  /** `secretRef.vault` 用的稳定路径。 */
  vault: string;
  /** manifest（唯一提交点）。 */
  manifest: string;
  /** 不可变 blob 目录，文件名是内容 digest。 */
  blobDir: string;
  /** 必须排除在普通同步对之外的路径前缀。 */
  excludePrefixes: string[];
}

const CONFIG_VAULT_PATHS: VaultPaths = {
  kind: 'config',
  vault: '/.config/secrets.kdbx',
  manifest: '/.config/secrets.kdbx.json',
  blobDir: '/.config/secrets/blobs',
  excludePrefixes: ['/.config/secrets', '/.config/secrets.kdbx.json'],
};

const DATA_VAULT_PATHS: VaultPaths = {
  kind: 'data',
  vault: '/.meta/secrets.kdbx',
  manifest: '/.meta/secrets.kdbx.json',
  blobDir: '/.meta/secrets/blobs',
  excludePrefixes: ['/.meta/secrets', '/.meta/secrets.kdbx.json'],
};

export function vaultPaths(kind: 'config' | 'data'): VaultPaths {
  return kind === 'config' ? CONFIG_VAULT_PATHS : DATA_VAULT_PATHS;
}

/** 由稳定 vault 路径反推它属于哪种组；不认识返回 null。 */
export function vaultKindOf(vault: string): 'config' | 'data' | null {
  if (vault === CONFIG_VAULT_PATHS.vault) return 'config';
  if (vault === DATA_VAULT_PATHS.vault) return 'data';
  return null;
}

/** 条目名：`backend/{backendId}`。不允许斜杠之外的路径穿越。 */
export const SECRET_ENTRY_PREFIX = 'backend/';

export function secretEntryName(backendId: string): string {
  if (!backendId || backendId.includes('/') || backendId.includes('..')) {
    throw new InvalidSecretEntryNameError(backendId);
  }
  return `${SECRET_ENTRY_PREFIX}${backendId}`;
}

export class InvalidSecretEntryNameError extends Error {
  constructor(backendId: string) {
    super(`invalid backend id for secret entry: "${backendId}"`);
    this.name = 'InvalidSecretEntryName';
  }
}

/** 从条目名反推后端 id；不符合 `backend/{id}` 返回 null。 */
export function backendIdFromEntryName(entry: string): string | null {
  if (!entry.startsWith(SECRET_ENTRY_PREFIX)) return null;
  const id = entry.slice(SECRET_ENTRY_PREFIX.length);
  if (!id || id.includes('/')) return null;
  return id;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const ENTRY_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/(?:[A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;

/**
 * 校验并归一化 descriptor 上的 `secretRef`。
 *
 * 读侧一律走这个函数：字段缺失、hash 形态不对、vault 不属于已知路径的引用，
 * 都返回 `null`（调用方按 `unexpected-ref` 处理），绝不半信半疑地用一半。
 */
export function parseSecretRef(value: unknown): SecretRef | null {
  if (!isPlainObject(value)) return null;
  const vault = value.vault;
  const entry = value.entry;
  const fields = value.fields;
  const updatedAt = value.updatedAt;

  if (typeof vault !== 'string' || vaultKindOf(vault) === null) return null;
  if (typeof entry !== 'string' || !ENTRY_NAME_PATTERN.test(entry)) return null;
  if (!isPlainObject(fields)) return null;

  const normalizedFields: Record<string, SecretRefField> = {};
  const names = Object.keys(fields);
  if (names.length === 0) return null;
  for (const name of names) {
    const field = fields[name];
    if (!isPlainObject(field)) return null;
    const hash = field.hash;
    if (typeof hash !== 'string') return null;
    const lower = hash.toLowerCase();
    if (!SECRET_HASH_PATTERN.test(lower)) return null;
    normalizedFields[name] = { hash: lower };
  }

  if (updatedAt !== undefined && !(typeof updatedAt === 'number' && Number.isFinite(updatedAt))) {
    return null;
  }

  return updatedAt === undefined
    ? { vault, entry, fields: normalizedFields }
    : { vault, entry, fields: normalizedFields, updatedAt };
}

/** 序列化 ref（字段按名字排序，保证跨设备字节一致）。 */
export function serializeSecretRef(ref: SecretRef): string {
  const fields: Record<string, SecretRefField> = {};
  for (const name of Object.keys(ref.fields).sort()) {
    fields[name] = { hash: ref.fields[name].hash };
  }
  return JSON.stringify({
    vault: ref.vault,
    entry: ref.entry,
    ...(ref.updatedAt === undefined ? {} : { updatedAt: ref.updatedAt }),
    fields,
  }, null, 2);
}
