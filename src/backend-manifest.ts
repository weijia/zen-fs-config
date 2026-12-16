/**
 * zen-fs-config — Backend Manifest（单写者提交 + 幂等）
 *
 * 后端描述符不再以「每个后端一个文件」的形式参与文件同步，而是存在**一份
 * 清单**里：
 *
 *     .meta/backends.manifest.json
 *     { "version": 2, "revision": 7, "updatedAt": 1699999999999,
 *       "backends": [ { "key": "gitee:o/r@master#a1b2c3d4e5f6", "type": "Gitee", ... } ] }
 *
 * 三条硬约束：
 *
 *   1. **不新增接口、不认识后端**：只用 ZenFS 已有的 `readFile` / `writeFile`
 *      （外加可选 `stat` 只为记录），不引入 token / ETag / sha 之类的专用能力，
 *      也不写 `if (type === 'Gitee')`。任何后端只要能读写文件就能承载清单。
 *   2. **提交幂等**：内容没变就不写（`committed=false`）；重试同一批操作不会
 *      产生第二次写入，也不会让 revision 无端增长。
 *   3. **写后校验替代条件写**：写完立刻读回，逐条核对自己的 ops 是否落地；
 *      没落地说明中间被别人覆盖过，重读整份清单、只重放自己的 ops 再来一次。
 *
 * 过渡期：`projectLegacyFiles()` 把清单投影成旧版客户端认识的
 * `.meta/backends/{id}.json` 影子文件，保证老客户端仍能读到后端列表。
 */

import { applyBackendOps, computeBackendKey, parseBackendKey, stableStringify, type BackendKey, type BackendOp } from './backend-key';
import { parseSecretRef, type SecretRef } from './secret-store';

export const MANIFEST_PATH = '.meta/backends.manifest.json';
export const MANIFEST_VERSION = 2;

/** 写入没有生效（被别的写入覆盖，或者远端回读不到自己的内容）。 */
export class ManifestConflictError extends Error {
  constructor(message = 'manifest write not confirmed') {
    super(message);
    this.name = 'ManifestConflictError';
  }
}

/**
 * 清单需要的文件能力 —— 就是 ZenFS 已有的 `readFile` / `writeFile`。
 *
 * 刻意只有一个结构子集：不引入 token、不要 `getRevision`、不区分后端类型。
 * `config-repo` 里的 `cachedFS`、副本的 `SyncableFS`、测试里的内存实现都直接满足。
 */
export interface ManifestFileSystem {
  readFile(path: string): Promise<Uint8Array | ArrayBuffer | string>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function toText(raw: Uint8Array | ArrayBuffer | string): string {
  if (typeof raw === 'string') return raw;
  if (raw instanceof Uint8Array) return textDecoder.decode(raw);
  return textDecoder.decode(new Uint8Array(raw));
}

function isMissing(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  if (code === 'ENOENT') return true;
  const status = (err as { status?: number; httpStatus?: number } | null)?.status
    ?? (err as { httpStatus?: number } | null)?.httpStatus;
  return status === 404;
}

export interface ManifestEntry {
  key: BackendKey;
  /**
   * 旧版文件名 id（`gitee`、`Gitee-replica`、`remote-1`…）。
   *
   * 身份是 `key`（内容指纹），这里只保留旧 id 供**引用**用：组描述符里的
   * `accountBackendId`、UI 路由、影子文件名都还按旧 id 走。没有它，一次迁移
   * 会把所有引用一起打断，而引用是可以继续用的别名，不值得为此改一圈调用方。
   */
  legacyId?: string;
  type: string;
  options: Record<string, unknown>;
  accountBackendId?: string;
  credentialMode?: string;
  accessMode?: string;
  description?: string;
  createdAt?: number;
  /**
   * 密钥引用（`secretRef`）。清单是权威，字段必须随条目一起存/读，
   * 否则重载或换设备后「这个后端的密钥存在库里哪一条」就丢了。
   */
  secretRef?: SecretRef;
}

export interface BackendManifest {
  version: number;
  revision: number;
  updatedAt?: number;
  backends: ManifestEntry[];
}

/** 解析出的清单 + 被隔离的坏条目（不参与任何写回）。 */
export interface ParsedManifest {
  manifest: BackendManifest;
  problems: Array<{ index?: number; key?: string; reason: string }>;
}

export function emptyManifest(): BackendManifest {
  return { version: MANIFEST_VERSION, revision: 0, backends: [] };
}

// ---------------------------------------------------------------------------
// 序列化（判定「是否需要写」就是比较这份投影字节）
// ---------------------------------------------------------------------------

const ENTRY_ORDER = [
  'key',
  'legacyId',
  'type',
  'options',
  'accountBackendId',
  'credentialMode',
  'accessMode',
  'description',
  'createdAt',
  'secretRef',
] as const;

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value === null || typeof value !== 'object') return value;
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort(compareKeys)) {
    if (obj[key] === undefined) continue;
    out[key] = sortDeep(obj[key]);
  }
  return out;
}

function orderedEntry(entry: ManifestEntry): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of ENTRY_ORDER) {
    const value = (entry as unknown as Record<string, unknown>)[field];
    if (value === undefined) continue;
    out[field] = field === 'options' ? sortDeep(value) : value;
  }
  return out;
}

/** 规范字节：字段定序、backends 按 key 升序、options 递归键序、2 空格缩进。 */
export function serializeManifest(manifest: BackendManifest): string {
  const entries = [...manifest.backends]
    .sort((a, b) => compareKeys(a.key, b.key))
    .map(orderedEntry);
  const doc: Record<string, unknown> = {
    version: manifest.version ?? MANIFEST_VERSION,
    revision: manifest.revision ?? 0,
  };
  if (manifest.updatedAt !== undefined) doc.updatedAt = manifest.updatedAt;
  doc.backends = entries;
  return JSON.stringify(doc, null, 2);
}

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 旧 id 会变成 `.meta/backends/{id}.json` 的单段文件名。 */
function isSafeLegacyId(id: string): boolean {
  if (id.length === 0 || id.length > 200) return false;
  if (id.includes('/') || id.includes('\\') || id.includes('\0')) return false;
  return id !== '.' && id !== '..';
}

/**
 * 容错解析。
 *
 * 坏条目只被隔离（进 `problems`），绝不因为一条脏数据丢掉整份清单 —— 否则
 * 一次半截写入会让所有设备看不到任何后端，连修复入口都没有。
 */
export function parseManifest(text: string): ParsedManifest {
  const problems: ParsedManifest['problems'] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { manifest: emptyManifest(), problems: [{ reason: `invalid json: ${String(err)}` }] };
  }
  if (!isPlainObject(raw)) {
    return { manifest: emptyManifest(), problems: [{ reason: 'manifest is not an object' }] };
  }

  const revision = typeof raw['revision'] === 'number' && Number.isFinite(raw['revision']) ? raw['revision'] : 0;
  const version = typeof raw['version'] === 'number' ? raw['version'] : MANIFEST_VERSION;
  const updatedAt = typeof raw['updatedAt'] === 'number' ? raw['updatedAt'] : undefined;
  const list = raw['backends'];
  if (!Array.isArray(list)) {
    if (list !== undefined) problems.push({ reason: 'backends is not an array' });
    return { manifest: { version, revision, updatedAt, backends: [] }, problems };
  }

  const byKey = new Map<BackendKey, ManifestEntry>();

  list.forEach((item, index) => {
    if (!isPlainObject(item)) {
      problems.push({ index, reason: 'entry is not an object' });
      return;
    }
    const type = item['type'];
    if (typeof type !== 'string' || type.trim() === '') {
      problems.push({ index, reason: 'missing type' });
      return;
    }
    const options = isPlainObject(item['options']) ? (item['options'] as Record<string, unknown>) : {};
    const statedKey = typeof item['key'] === 'string' ? item['key'] : '';
    const derivedKey = computeBackendKey({ type, options });

    // 键必须与内容一致：不一致说明条目被手改过或算键规则变了，
    // 不能猜「哪个才是对的」，直接隔离，等下一次显式迁移处理。
    if (statedKey !== derivedKey) {
      problems.push({
        index,
        key: statedKey || undefined,
        reason: `key mismatch (stated=${statedKey || '<none>'}, derived=${derivedKey})`,
      });
      return;
    }

    const entry: ManifestEntry = { key: derivedKey, type, options };
    for (const field of ['accountBackendId', 'credentialMode', 'accessMode', 'description'] as const) {
      const value = item[field];
      if (typeof value === 'string') entry[field] = value;
    }
    // 旧 id 只作引用/文件名用，必须是单段安全文件名；不合法就丢弃，
    // 由调用方回落到 legacyIdOf(key) 派生的 id。
    const legacyId = item['legacyId'];
    if (typeof legacyId === 'string' && isSafeLegacyId(legacyId)) entry.legacyId = legacyId;
    if (typeof item['createdAt'] === 'number') entry.createdAt = item['createdAt'];
    // 引用只在形态合法时保留：坏 ref 当作「没有引用」，解析侧回落明文即可，
    // 不能因为一条坏引用把整条后端条目隔离掉。
    if (item['secretRef'] !== undefined) {
      const ref = parseSecretRef(item['secretRef']);
      if (ref) entry.secretRef = ref;
    }

    const existing = byKey.get(derivedKey);
    if (!existing) {
      byKey.set(derivedKey, entry);
      return;
    }
    // 同键重复：保留 createdAt 更早的一条（与 backend-key 的去重规则一致）。
    const keepNew = (entry.createdAt ?? Number.POSITIVE_INFINITY) < (existing.createdAt ?? Number.POSITIVE_INFINITY);
    problems.push({ index, key: derivedKey, reason: 'duplicate key (merged)' });
    if (keepNew) byKey.set(derivedKey, entry);
  });

  const backends = [...byKey.values()].sort((a, b) => compareKeys(a.key, b.key));
  return { manifest: { version, revision, updatedAt, backends }, problems };
}

// ---------------------------------------------------------------------------
// 读取 / 提交
// ---------------------------------------------------------------------------

export interface ManifestSnapshot {
  manifest: BackendManifest;
  /** 读到时的原始文本；`null` 表示这份清单还不存在。 */
  text: string | null;
  problems: ParsedManifest['problems'];
}

export async function readManifest(fs: ManifestFileSystem, path = MANIFEST_PATH): Promise<ManifestSnapshot> {
  let text: string;
  try {
    text = toText(await fs.readFile(path));
  } catch (err) {
    if (isMissing(err)) return { manifest: emptyManifest(), text: null, problems: [] };
    throw err;
  }
  const parsed = parseManifest(text);
  return { manifest: parsed.manifest, text, problems: parsed.problems };
}

export interface CommitResult {
  committed: boolean;
  manifest: BackendManifest;
  /** 实际尝试次数（0 表示第一次就判定为无操作）。 */
  attempts: number;
  problems: ParsedManifest['problems'];
}

export interface CommitOptions {
  path?: string;
  maxRetries?: number;
  /** 时钟注入，便于测试断言 updatedAt。 */
  now?: () => number;
  /** 每次写后校验失败、准备重读重放时回调。 */
  onConflict?: (attempt: number) => void;
  /**
   * 提交前的整份清单校验（唯一键、引用完整性、零后端策略…）。
   * 抛错即中止，不写远端。
   */
  validate?: (manifest: BackendManifest) => void;
}

function entriesToState(entries: ManifestEntry[]): Record<BackendKey, ManifestEntry> {
  const state: Record<BackendKey, ManifestEntry> = {};
  for (const entry of entries) state[entry.key] = entry;
  return state;
}

/**
 * 写后校验：把「刚写下去的 ops 是否真的在远端」逐条核对一遍。
 *
 * 这一步替代了条件写。它不能消除并发窗口，但能把「我的写入被覆盖」变成
 * **可观测的事实**，从而重试；而不是静默丢掉一条 backend。
 */
export function opsLanded(
  readBack: BackendManifest,
  ops: BackendOp<ManifestEntry>[],
): boolean {
  const state = entriesToState(readBack.backends);
  for (const op of ops) {
    if (op.op === 'put') {
      const actual = state[op.key];
      if (!actual) return false;
      if (stableStringify(actual) !== stableStringify(op.entry)) return false;
    } else if (op.key in state) {
      return false;
    }
  }
  return true;
}

/**
 * 把一批幂等操作提交到清单。
 *
 * - 内容未变 → `committed: false`，**不产生写请求**，revision 不变；
 * - 写完读回、自己的 ops 没全落地 → 重读整份清单、只重放本次 ops、再写，
 *   最多 `maxRetries` 次；
 * - 次数耗尽 → 抛错，并保留最后一次读到的远端状态（调用方据此报冲突）。
 *
 * 全程只用 `readFile` / `writeFile`：不新增接口，也不针对任何后端类型。
 */
export async function commitBackendOps(
  fs: ManifestFileSystem,
  ops: BackendOp<ManifestEntry>[],
  options: CommitOptions = {},
): Promise<CommitResult> {
  const path = options.path ?? MANIFEST_PATH;
  const maxRetries = options.maxRetries ?? 5;
  const now = options.now ?? (() => Date.now());

  let lastProblems: ParsedManifest['problems'] = [];

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const snapshot = await readManifest(fs, path);
    lastProblems = snapshot.problems;
    const applied = applyBackendOps<ManifestEntry>(entriesToState(snapshot.manifest.backends), ops);

    if (!applied.changed) {
      return { committed: false, manifest: snapshot.manifest, attempts: attempt, problems: snapshot.problems };
    }

    const next: BackendManifest = {
      version: MANIFEST_VERSION,
      revision: snapshot.manifest.revision + 1,
      updatedAt: now(),
      backends: Object.values(applied.state),
    };
    options.validate?.(next);

    await fs.writeFile(path, textEncoder.encode(serializeManifest(next)));

    // 读回校验：只有「自己的 ops 确实在远端」才算提交成功。
    const readBack = await readManifest(fs, path);
    if (opsLanded(readBack.manifest, ops)) {
      return { committed: true, manifest: readBack.manifest, attempts: attempt, problems: snapshot.problems };
    }

    if (attempt === maxRetries) {
      throw new ManifestConflictError(
        `manifest write not confirmed after ${attempt + 1} attempts (${ops.length} ops)`,
      );
    }
    options.onConflict?.(attempt + 1);
    // 重读后只重放本次 ops —— 别人的条目在 snapshot 里，会原样保留。
  }

  throw new ManifestConflictError(`manifest commit retries exhausted (problems: ${lastProblems.length})`);
}

// ---------------------------------------------------------------------------
// 过渡期：旧文件 ↔ 清单
// ---------------------------------------------------------------------------

export interface LegacyDescriptor {
  id: string;
  type: string;
  options?: Record<string, unknown>;
  description?: string;
  createdAt?: number;
  secretRef?: SecretRef;
}

export interface MergeDescriptorResult {
  manifest: BackendManifest;
  /** 旧 id → 新键；用于改写 group 里对旧 id 的引用。 */
  aliases: Array<{ from: string; into: BackendKey }>;
  /** 因「内容相同」被并掉的旧 id。 */
  dropped: string[];
}

/**
 * 把旧版 `*.json` 描述符并入清单。
 *
 * 旧 id 只是别名，不再决定身份：内容相同的两个文件收敛成一条，返回的
 * `aliases` 让调用方把「引用旧 id」的地方改成引用新键。
 */
export function mergeLegacyDescriptors(
  manifest: BackendManifest,
  descriptors: LegacyDescriptor[],
): MergeDescriptorResult {
  const byKey = new Map<BackendKey, ManifestEntry>();
  for (const entry of manifest.backends) byKey.set(entry.key, entry);

  const aliases: MergeDescriptorResult['aliases'] = [];
  const dropped: string[] = [];

  for (const desc of descriptors) {
    const key = computeBackendKey({ type: desc.type, options: desc.options });
    aliases.push({ from: desc.id, into: key });

    const existing = byKey.get(key);
    if (existing) {
      dropped.push(desc.id);
      // createdAt 取更早者，保证两端收敛到同一个值，不会来回覆盖。
      const earlier = Math.min(existing.createdAt ?? Number.POSITIVE_INFINITY, desc.createdAt ?? Number.POSITIVE_INFINITY);
      if (Number.isFinite(earlier)) existing.createdAt = earlier;
      continue;
    }

    const entry: ManifestEntry = {
      key,
      legacyId: desc.id,
      type: desc.type,
      options: (desc.options ?? {}) as Record<string, unknown>,
    };
    if (desc.description) entry.description = desc.description;
    if (desc.createdAt !== undefined) entry.createdAt = desc.createdAt;
    if (desc.secretRef) entry.secretRef = desc.secretRef;
    byKey.set(key, entry);
  }

  const backends = [...byKey.values()].sort((a, b) => compareKeys(a.key, b.key));
  return {
    manifest: { version: MANIFEST_VERSION, revision: manifest.revision, updatedAt: manifest.updatedAt, backends },
    aliases,
    dropped,
  };
}

/** 键 → 合法的旧版文件名 id（不含 `/`、`\`、`..`，可作单段文件名）。 */
export function legacyIdOf(key: BackendKey): string {
  const parsed = parseBackendKey(key);
  const slug = (parsed?.slug ?? key).replace(/[^A-Za-z0-9._@-]+/g, '-').replace(/^-+|-+$/g, '');
  const hash = parsed?.hash ?? 'nokey';
  return `${slug || 'backend'}-${hash}`;
}

export interface ShadowFile {
  path: string;
  id: string;
  descriptor: LegacyDescriptor;
}

/**
 * 清单 → 旧版影子文件。
 *
 * 旧客户端只认 `.meta/backends/{id}.json`，过渡期按清单投影出这些文件；
 * 反向（影子文件 → 清单）只在清单缺失时才做一次性导入，之后清单是唯一权威。
 */
export function projectLegacyFiles(manifest: BackendManifest, dir = '.meta/backends'): ShadowFile[] {
  return manifest.backends.map((entry) => {
    const id = entry.legacyId ?? legacyIdOf(entry.key);
    const descriptor: LegacyDescriptor = {
      id,
      type: entry.type,
      options: entry.options,
    };
    if (entry.description) descriptor.description = entry.description;
    if (entry.createdAt !== undefined) descriptor.createdAt = entry.createdAt;
    if (entry.secretRef) descriptor.secretRef = entry.secretRef;
    return { path: `${dir}/${id}.json`, id, descriptor };
  });
}

/** 供断言「同一份清单两次投影完全一致」用。 */
export function shadowFingerprint(files: ShadowFile[]): string {
  return stableStringify(
    [...files].sort((a, b) => compareKeys(a.path, b.path)).map((f) => ({ path: f.path, descriptor: f.descriptor })),
  );
}
