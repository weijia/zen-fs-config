/**
 * zen-fs-config — Backend Key (content-addressed identity)
 *
 * 后端描述符的主键不再是「文件名」，而是**由其身份字段算出来的内容键**：
 *
 *     <slug>#<hash12>
 *     gitee:weijia432/configs@master#a1b2c3d4e5f6
 *
 * 规则（与 BACKEND-KEY.zh-CN.md 的不变量一一对应）：
 *
 *   1. 键只由 `type` + 该类型的 `identityFields` 决定；`id` / `label` /
 *      `description` / `createdAt` 不参与（键不含自身，避免自指）。
 *   2. 同一身份字段必须算出同一个键：键序无关、多余非身份字段无关、
 *      `baseUrl` 空与显式默认值等价。
 *   3. 键可解析：`parseBackendKey()` 能拆回 slug 与 hash，用于自校验。
 *   4. 状态变更只认 `put` / `delete` 两种幂等操作：同一份内容写两次、
 *      删除一个不存在的键，都必须返回 changed=false。
 */

import { getBackendMetadata } from './backend-registry';

/** 一条后端键。形如 `gitee:owner/repo@branch#a1b2c3d4e5f6`。 */
export type BackendKey = string;

export interface BackendKeyInput {
  type: string;
  options?: Record<string, unknown>;
  description?: string;
  createdAt?: number;
}

/** 幂等操作：按键覆盖 / 按键删除。 */
export type BackendOp<T extends object = Record<string, unknown>> =
  | { op: 'put'; key: BackendKey; entry: T }
  | { op: 'delete'; key: BackendKey };

export interface ApplyOpsResult<T extends object> {
  state: Record<BackendKey, T>;
  /** 状态是否真的变了；false 表示这一批操作全是无操作（可直接跳过提交）。 */
  changed: boolean;
}

// ---------------------------------------------------------------------------
// 归一化
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 逐 code unit 比较，不用 localeCompare。 */
function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 递归按键升序的稳定序列化（与 canonical-json 的规则保持同一语义）。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort(compareKeys);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/**
 * 只保留该类型的身份字段，并做端点归一化。
 *
 * 与 `config-repo.ts` 里的 `identityOptions()` 保持同一语义：没有声明
 * `identityFields` 的类型退化为整份 options（兼容未注册的自定义后端）。
 */
export function identityOptions(
  type: string,
  options: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const fields = getBackendMetadata(type)?.identityFields;
  const raw = isPlainObject(options) ? options : {};
  if (!fields || fields.length === 0) return raw as Record<string, unknown>;

  const subset: Record<string, unknown> = {};
  for (const field of fields) {
    if (raw[field] !== undefined) subset[field] = raw[field];
  }

  // Gitee / GitHub：空 baseUrl 与显式默认端点等价，并去掉尾部斜杠。
  if (type === 'Gitee' || type === 'GitHub') {
    const defaultEndpoint = type === 'Gitee' ? 'https://gitee.com/api/v5' : 'https://api.github.com';
    const value = raw['baseUrl'];
    const normalized = typeof value === 'string' && value.trim() !== '' ? value : defaultEndpoint;
    subset['baseUrl'] = normalized.replace(/\/+$/, '');
  }

  // RemoteStorage：href 与 basePath 的尾斜杠只是书写差异，不影响指向。
  if (type === 'RemoteStorage') {
    const href = subset['href'];
    if (typeof href === 'string') subset['href'] = href.replace(/\/+$/, '');
    const basePath = subset['basePath'];
    if (typeof basePath === 'string' && basePath.trim() !== '') {
      const trimmed = basePath.replace(/\/+$/, '');
      subset['basePath'] = trimmed === '' ? '/' : trimmed;
    }
  }

  return subset;
}

// ---------------------------------------------------------------------------
// 哈希
// ---------------------------------------------------------------------------

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

/**
 * FNV-1a 64-bit，输出 16 位小写 hex。
 *
 * 纯 JS、同步、跨环境一致（浏览器 / Node / 测试运行时结果相同）；这里不需要
 * 密码学强度，只需要「同内容同值、不同内容极大概率不同值」。
 */
export function fnv1a64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let hash = FNV_OFFSET;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * FNV_PRIME) & MASK_64;
  }
  return hash.toString(16).padStart(16, '0');
}

// ---------------------------------------------------------------------------
// 键
// ---------------------------------------------------------------------------

const SLUG_MAX = 48;

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._@/:-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return cleaned.length > SLUG_MAX ? cleaned.slice(0, SLUG_MAX) : cleaned;
}

function hostOf(href: string): string {
  const match = /^[a-z]+:\/\/([^/]+)/i.exec(href);
  return match ? match[1] : href;
}

function joinPath(...parts: Array<unknown>): string {
  return parts
    .filter((p): p is string => typeof p === 'string' && p.trim() !== '')
    .map((p) => p.replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .join('/');
}

/** 人可读段：只用于辨认，不参与唯一性判定。 */
export function slugOf(desc: BackendKeyInput): string {
  const identity = identityOptions(desc.type, desc.options);
  const pick = (field: string): string => {
    const value = identity[field];
    return typeof value === 'string' ? value.trim() : '';
  };

  let slug: string;
  switch (desc.type) {
    case 'Gitee':
    case 'GitHub': {
      const repo = joinPath(pick('owner'), pick('repo'));
      const branch = pick('branch') || 'master';
      slug = `${desc.type.toLowerCase()}:${repo || 'repo'}@${branch}`;
      break;
    }
    case 'RemoteStorage': {
      const href = pick('href');
      const basePath = pick('basePath');
      slug = `remotestorage:${href ? hostOf(href) : 'unknown'}${basePath ? '/' + basePath.replace(/^\/+|\/+$/g, '') : ''}`;
      break;
    }
    case 'Folder':
      slug = `folder:${pick('path') || pick('basePath') || 'local'}`;
      break;
    case 'IndexedDB':
    case 'IndexedDBPath':
      slug = `${desc.type.toLowerCase()}:${pick('storeName') || 'default'}`;
      break;
    default: {
      const storeName = pick('storeName') || pick('storePath') || '';
      slug = storeName ? `${desc.type.toLowerCase()}:${storeName}` : desc.type.toLowerCase();
    }
  }

  return sanitizeSlug(slug) || 'backend';
}

/**
 * 计算后端键：`<slug>#<hash12>`。
 *
 * hash 的输入**只有** `type` 与归一化后的身份字段 —— 不包含 id、label、
 * description、createdAt，因此这些字段怎么改都不会换键。
 */
export function computeBackendKey(desc: BackendKeyInput): BackendKey {
  const identity = identityOptions(desc.type, desc.options);
  const material = stableStringify({ type: desc.type, identity });
  const hash = fnv1a64(material).slice(0, 12);
  return `${slugOf(desc)}#${hash}`;
}

export interface ParsedBackendKey {
  slug: string;
  hash: string;
}

/** 拆解键；格式不对返回 null（调用方据此判定“脏数据”）。 */
export function parseBackendKey(key: string): ParsedBackendKey | null {
  if (typeof key !== 'string') return null;
  const at = key.lastIndexOf('#');
  if (at <= 0) return null;
  const slug = key.slice(0, at);
  const hash = key.slice(at + 1);
  if (!/^[0-9a-f]{6,16}$/.test(hash)) return null;
  return { slug, hash };
}

/** 自校验：键里的 hash 与内容重算结果是否一致。 */
export function verifyBackendKey(key: BackendKey, desc: BackendKeyInput): boolean {
  const parsed = parseBackendKey(key);
  if (!parsed) return false;
  return key === computeBackendKey(desc);
}

// ---------------------------------------------------------------------------
// 去重
// ---------------------------------------------------------------------------

export interface DedupeCandidate {
  key: BackendKey;
  /** 更早创建的赢；相等时按 legacyId 字典序，保证与输入顺序无关。 */
  createdAt?: number;
  legacyId?: string;
}

export interface DedupeResult {
  kept: BackendKey[];
  /**
   * 被合并掉的条目 → 保留的键，用于迁移引用。
   * `from` 是旧标识（历史 id），不是键本身。
   */
  merged: Array<{ from: string; into: BackendKey }>;
}

function preferCandidate(a: DedupeCandidate, b: DedupeCandidate): DedupeCandidate {
  const aCreated = a.createdAt ?? Number.POSITIVE_INFINITY;
  const bCreated = b.createdAt ?? Number.POSITIVE_INFINITY;
  if (aCreated !== bCreated) return aCreated < bCreated ? a : b;
  const aId = a.legacyId ?? a.key;
  const bId = b.legacyId ?? b.key;
  return aId <= bId ? a : b;
}

/**
 * 同一个键出现多次（历史数据里“内容相同、旧 id 不同”）时，确定性地保留一条。
 * 结果与输入顺序无关。
 */
export function dedupeBackends(candidates: DedupeCandidate[]): DedupeResult {
  const groups = new Map<BackendKey, DedupeCandidate[]>();
  for (const candidate of candidates) {
    const list = groups.get(candidate.key);
    if (list) list.push(candidate);
    else groups.set(candidate.key, [candidate]);
  }

  const kept: BackendKey[] = [];
  const merged: Array<{ from: string; into: BackendKey }> = [];

  for (const [key, list] of groups) {
    const winner = list.reduce(preferCandidate);
    kept.push(key);
    for (const other of list) {
      if (other === winner) continue;
      merged.push({ from: other.legacyId ?? other.key, into: key });
    }
  }

  kept.sort(compareKeys);
  merged.sort((a, b) => compareKeys(a.from, b.from));
  return { kept, merged };
}

// ---------------------------------------------------------------------------
// 状态变更（幂等）
// ---------------------------------------------------------------------------

function sameEntry(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

/**
 * 应用一批操作到状态上。
 *
 * - `put`：内容与现有条目逐字节相同 → 视为无操作；
 * - `delete`：键不存在 → 视为成功且无操作；
 * - 操作顺序不影响结果（同一键的最后一次 put 生效，delete 是终态）。
 *
 * 返回 `changed=false` 表示这整批操作可以直接跳过提交 —— 这正是「重试安全」
 * 与「幂等」在类型层面的落点。
 */
export function applyBackendOps<T extends object>(
  state: Record<BackendKey, T>,
  ops: BackendOp<T>[],
): ApplyOpsResult<T> {
  let next: Record<BackendKey, T> = { ...state };
  let changed = false;

  for (const op of ops) {
    if (op.op === 'put') {
      const current = next[op.key];
      if (current !== undefined && sameEntry(current, op.entry)) continue;
      next[op.key] = op.entry;
      changed = true;
    } else {
      if (!(op.key in next)) continue;
      delete next[op.key];
      changed = true;
    }
  }

  if (!changed) return { state, changed: false };

  // 输出按键升序，保证同一状态的不同到达顺序序列化后完全一致。
  const sorted: Record<BackendKey, T> = {};
  for (const key of Object.keys(next).sort(compareKeys)) sorted[key] = next[key];
  next = sorted;
  return { state: next, changed: true };
}

/** 两组键的差集：远端新增 / 远端删除。 */
export function diffBackendKeys(
  previous: Iterable<BackendKey>,
  next: Iterable<BackendKey>,
): { added: BackendKey[]; removed: BackendKey[] } {
  const before = new Set(previous);
  const after = new Set(next);
  const added: BackendKey[] = [];
  const removed: BackendKey[] = [];
  for (const key of after) if (!before.has(key)) added.push(key);
  for (const key of before) if (!after.has(key)) removed.push(key);
  return { added: added.sort(compareKeys), removed: removed.sort(compareKeys) };
}
