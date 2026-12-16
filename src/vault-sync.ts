/**
 * zen-fs-config — vault 传输（阶段 1）
 *
 * KDBX 字节不进普通同步对（同步引擎的冲突门是「mtime 相同 + size 不同」，
 * KDBX 每次重写 mtime 都变 → 会静默 source-wins 覆盖整库）。这里用
 * **不可变 blob + manifest 指针提交** 把它挂在已有同步组上：
 *
 *   /.config/secrets/blobs/<digest>.kdbx   （配置组；写了就不再改）
 *   /.config/secrets.kdbx.json             （唯一提交点，明文、不含秘密）
 *
 * 数据组对应 `/.meta/secrets/...`。读写都用组内副本句柄直读直写（fan-out），
 * 只读副本（`accessMode: 'ro'`）只作读取候选，绝不写。
 *
 * 写入顺序（不能反）：
 *   1) blob（幂等：同名 digest 已存在则跳过）→ 2) 回读校验 digest
 *   → 3) 写 manifest（该副本本次提交生效）→ 4) 记录 committed / stale。
 *
 * 读取顺序：
 *   1) 各副本 manifest 里取 `revision` 最大、且 blob digest 校验通过的一份；
 *   2) 该 blob 缺失则用 `prevDigest` 回退一代，再试下一个副本；
 *   3) 全部失败返回 `null`（调用方按 allow/strict 处理回退）。
 */

import { sha256 } from './version';
import type { VaultPaths } from './secret-store';

// ---------------------------------------------------------------------------
// 目标与类型
// ---------------------------------------------------------------------------

/** 组内一个副本的直读写句柄（`replicaBackends` / `dataBackends` 里现成的那种）。 */
export interface VaultFsTarget {
  id: string;
  fs: VaultFileSystem;
  /** `ro` 只读镜像：不写 blob / manifest，只作读取候选。 */
  accessMode?: 'rw' | 'ro';
}

/** 只需要这几个方法；后端实例（zen-fs 的 FileSystem 形状）天然满足。 */
export interface VaultFileSystem {
  readFile(path: string): Promise<unknown>;
  writeFile(path: string, data: Uint8Array): Promise<unknown>;
  mkdir?(path: string, options?: { recursive?: boolean }): Promise<unknown>;
  stat?(path: string): Promise<unknown>;
  exists?(path: string): Promise<boolean>;
}

/** `(updatedAt, node, seq)` — 不用整数 generation，避免两台设备同时算出 N+1。 */
export interface VaultRevision {
  updatedAt: number;
  node: string;
  /** 同一 `(ms, node)` 内再次写入时递增（S07 多标签页并发）。 */
  seq: number;
}

/** manifest 内容：只是指针，不含任何秘密。 */
export interface VaultManifest {
  version: 1;
  vault: string;
  revision: VaultRevision;
  digest: string;
  prevDigest?: string;
  identity?: string;
}

export interface VaultWriteOptions {
  node: string;
  /** 可控时钟（测试用）。 */
  now?: () => number;
  timeoutMs?: number;
  /** 上一代 digest；不传则从各副本 manifest 里取当前最大。 */
  previousDigest?: string;
  identity?: string;
  /** 允许用更旧的 revision 覆盖（默认禁止，见 S20）。 */
  force?: boolean;
}

export interface VaultWriteResult {
  digest: string;
  revision: VaultRevision;
  blobPath: string;
  manifestText: string;
  /** 成功提交（blob + manifest 都通过回读）的副本。 */
  committed: string[];
  /** 写入或回读失败的副本。 */
  stale: Array<{ id: string; code: VaultWriteErrorCode; message: string }>;
  /** 只读副本（未被写入）。 */
  skipped: string[];
  /** 本地已有更新的 revision，拒绝降级（S20）。 */
  rollbackBlocked: boolean;
}

export type VaultWriteErrorCode =
  | 'blob-write-failed'
  | 'blob-digest-mismatch'
  | 'manifest-write-failed';

export interface VaultReadOptions {
  timeoutMs?: number;
  now?: () => number;
  /** 时钟超前判定阈值（默认 5 分钟）。 */
  clockSkewMs?: number;
}

export interface VaultReadResult {
  bytes: Uint8Array;
  digest: string;
  manifest: VaultManifest;
  /** 取自哪个副本。 */
  sourceId: string;
  /** 是否靠 `prevDigest` 回退了一代（S17）。 */
  usedPrev: boolean;
  /** 同 revision 不同 digest（S19）；非空表示调用方应视为异常并回退明文。 */
  collisions: Array<{ revision: VaultRevision; digests: string[] }>;
  /** 两份合法 manifest 的 prevDigest 互不相指（S18）。 */
  diverged: boolean;
  /** 选中的 manifest 时间戳超前本机时钟（S21）。 */
  clockSkew: boolean;
}

// ---------------------------------------------------------------------------
// Manifest 编解码 / 比较
// ---------------------------------------------------------------------------

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
export const VAULT_MANIFEST_VERSION = 1;

export function vaultBlobPath(paths: VaultPaths, digest: string): string {
  const hex = digest.replace(/^sha256:/, '');
  return `${paths.blobDir}/${hex}.kdbx`;
}

export function compareVaultRevision(a: VaultRevision, b: VaultRevision): number {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? -1 : 1;
  if (a.node !== b.node) return a.node < b.node ? -1 : 1;
  if (a.seq !== b.seq) return a.seq < b.seq ? -1 : 1;
  return 0;
}

export function formatVaultRevision(revision: VaultRevision): string {
  return `${revision.updatedAt}:${revision.node}#${revision.seq}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 校验 manifest；任何字段不合规都返回 `null`（宁可当作没有，也不半信半疑）。 */
export function decodeVaultManifest(raw: unknown): VaultManifest | null {
  const text = typeof raw === 'string' ? raw : new TextDecoder().decode(asBytes(raw));
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (parsed.version !== VAULT_MANIFEST_VERSION) return null;
  if (typeof parsed.vault !== 'string') return null;
  const revision = parsed.revision;
  if (!isPlainObject(revision)) return null;
  const updatedAt = revision.updatedAt;
  const node = revision.node;
  const seq = revision.seq;
  if (!(typeof updatedAt === 'number' && Number.isFinite(updatedAt))) return null;
  if (typeof node !== 'string' || node.length === 0) return null;
  if (!(typeof seq === 'number' && Number.isInteger(seq) && seq >= 0)) return null;
  const digest = parsed.digest;
  if (typeof digest !== 'string' || !DIGEST_PATTERN.test(digest)) return null;
  const prevDigest = parsed.prevDigest;
  if (prevDigest !== undefined && (typeof prevDigest !== 'string' || !DIGEST_PATTERN.test(prevDigest))) {
    return null;
  }
  const identity = parsed.identity;
  if (identity !== undefined && typeof identity !== 'string') return null;

  return {
    version: VAULT_MANIFEST_VERSION,
    vault: parsed.vault,
    revision: { updatedAt, node, seq },
    digest,
    ...(prevDigest === undefined ? {} : { prevDigest }),
    ...(identity === undefined ? {} : { identity }),
  };
}

export function encodeVaultManifest(manifest: VaultManifest): string {
  const ordered = {
    version: manifest.version,
    vault: manifest.vault,
    revision: {
      updatedAt: manifest.revision.updatedAt,
      node: manifest.revision.node,
      seq: manifest.revision.seq,
    },
    digest: manifest.digest,
    ...(manifest.prevDigest === undefined ? {} : { prevDigest: manifest.prevDigest }),
    ...(manifest.identity === undefined ? {} : { identity: manifest.identity }),
  };
  return JSON.stringify(ordered, null, 2);
}

// ---------------------------------------------------------------------------
// 低层工具
// ---------------------------------------------------------------------------

function asBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof data === 'string') return new TextEncoder().encode(data);
  return new Uint8Array(data as ArrayLike<number>);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number | undefined, label: string): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function ensureDir(fs: VaultFileSystem, dir: string): Promise<void> {
  if (!fs.mkdir) return;
  // 逐级 mkdir：部分后端（StoreFS / 隔离 FS）不支持 recursive，只传一层会 ENOENT。
  let current = '';
  for (const part of dir.split('/').filter(Boolean)) {
    current += `/${part}`;
    try {
      await fs.mkdir(current, { recursive: true });
    } catch {
      // 已存在 / 该后端忽略 options：继续往上建，真正的错误留给 writeFile 暴露。
    }
  }
}

async function fileExists(fs: VaultFileSystem, path: string): Promise<boolean> {
  if (typeof fs.exists === 'function') {
    try {
      return Boolean(await fs.exists(path));
    } catch {
      return false;
    }
  }
  if (typeof fs.stat === 'function') {
    try {
      await fs.stat(path);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function dirnameOf(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx <= 0 ? '/' : path.slice(0, idx);
}

/** 读取某个副本的 manifest；不存在 / 损坏一律 `null`。 */
export async function readVaultManifest(
  target: VaultFsTarget,
  paths: VaultPaths,
  options?: { timeoutMs?: number },
): Promise<VaultManifest | null> {
  try {
    const raw = await withTimeout(target.fs.readFile(paths.manifest), options?.timeoutMs, `${target.id} read manifest`);
    return decodeVaultManifest(asBytes(raw));
  } catch {
    return null;
  }
}

/** 各副本 manifest 里 revision 最大的那条（不校验 blob，用于拿 `prevDigest`）。 */
export async function readLatestVaultManifest(
  targets: VaultFsTarget[],
  paths: VaultPaths,
  options?: { timeoutMs?: number },
): Promise<VaultManifest | null> {
  let best: VaultManifest | null = null;
  for (const target of targets) {
    const manifest = await readVaultManifest(target, paths, options);
    if (!manifest) continue;
    if (!best || compareVaultRevision(manifest.revision, best.revision) > 0) best = manifest;
  }
  return best;
}

async function readVerifiedBlob(
  target: VaultFsTarget,
  paths: VaultPaths,
  digest: string,
  timeoutMs: number | undefined,
): Promise<Uint8Array | null> {
  try {
    const raw = await withTimeout(
      target.fs.readFile(vaultBlobPath(paths, digest)),
      timeoutMs,
      `${target.id} read blob`,
    );
    const bytes = asBytes(raw);
    const actual = await sha256(bytes);
    return actual === digest ? bytes : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 写：blob → 回读校验 → manifest
// ---------------------------------------------------------------------------

/**
 * 把 vault 字节 fan-out 到组内各 rw 副本。
 *
 * 所有副本都失败也**不抛错**：返回 `stale` 让调用方标记告警、继续用明文
 * （阶段 1 的兼容承诺）。只有「本地已有更新 revision」时用 `rollbackBlocked`
 * 拒绝降级（S20），调用方可用 `force` 覆盖（例如确认远端回滚后重建）。
 */
export async function writeVaultToTargets(
  targets: VaultFsTarget[],
  paths: VaultPaths,
  bytes: Uint8Array,
  options: VaultWriteOptions,
): Promise<VaultWriteResult> {
  const now = options.now ?? (() => Date.now());
  const digest = await sha256(bytes);
  const latest = await readLatestVaultManifest(targets, paths, { timeoutMs: options.timeoutMs });
  const previousDigest = options.previousDigest ?? latest?.digest;

  const updatedAt = now();
  let seq = 0;
  if (latest && latest.revision.updatedAt === updatedAt && latest.revision.node === options.node) {
    seq = latest.revision.seq + 1;
  }
  const revision: VaultRevision = { updatedAt, node: options.node, seq };

  const manifest: VaultManifest = {
    version: VAULT_MANIFEST_VERSION,
    vault: paths.vault,
    revision,
    digest,
    ...(previousDigest === undefined || previousDigest === digest ? {} : { prevDigest: previousDigest }),
    ...(options.identity === undefined ? {} : { identity: options.identity }),
  };
  const manifestText = encodeVaultManifest(manifest);
  const blobPath = vaultBlobPath(paths, digest);
  const manifestDir = dirnameOf(paths.manifest);

  const result: VaultWriteResult = {
    digest,
    revision,
    blobPath,
    manifestText,
    committed: [],
    stale: [],
    skipped: [],
    rollbackBlocked: false,
  };

  // S20：本地/某副本已有更新的 revision，默认拒绝降级。
  if (latest && compareVaultRevision(latest.revision, revision) > 0 && !options.force) {
    result.rollbackBlocked = true;
    return result;
  }

  for (const target of targets) {
    if (target.accessMode === 'ro') {
      result.skipped.push(target.id);
      continue;
    }

    let staleCode: VaultWriteErrorCode | null = null;
    let staleMessage = '';

    try {
      await ensureDir(target.fs, paths.blobDir);
      await ensureDir(target.fs, manifestDir);

      const attempt = async (): Promise<void> => {
        if (!(await fileExists(target.fs, blobPath))) {
          await target.fs.writeFile(blobPath, bytes);
        }
        const readBack = await readVerifiedBlob(target, paths, digest, options.timeoutMs);
        if (!readBack) throw new Error('blob digest mismatch after write');
      };

      try {
        await withTimeout(attempt(), options.timeoutMs, `${target.id} write blob`);
      } catch {
        // S08：写失败重试 1 次，仍失败只把该副本标 stale。
        await withTimeout(attempt(), options.timeoutMs, `${target.id} write blob (retry)`);
      }
    } catch (err) {
      staleCode = err instanceof Error && err.message.includes('digest mismatch')
        ? 'blob-digest-mismatch'
        : 'blob-write-failed';
      staleMessage = err instanceof Error ? err.message : String(err);
    }

    if (!staleCode) {
      try {
        await withTimeout(
          (async () => {
            await target.fs.writeFile(paths.manifest, new TextEncoder().encode(manifestText));
            const verify = await readVaultManifest(target, paths, { timeoutMs: options.timeoutMs });
            if (!verify || verify.digest !== digest) throw new Error('manifest read-back mismatch');
          })(),
          options.timeoutMs,
          `${target.id} write manifest`,
        );
      } catch (err) {
        staleCode = 'manifest-write-failed';
        staleMessage = err instanceof Error ? err.message : String(err);
      }
    }

    if (staleCode) {
      result.stale.push({ id: target.id, code: staleCode, message: staleMessage });
    } else {
      result.committed.push(target.id);
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// 读：选最大可校验 revision，失败按 prevDigest 回退一代
// ---------------------------------------------------------------------------

interface VerifiedCandidate {
  sourceId: string;
  manifest: VaultManifest;
  digest: string;
  bytes: Uint8Array;
  usedPrev: boolean;
}

/**
 * 从各副本读出一份可用 vault 字节。
 *
 * 返回 `null` 表示「这个组里没有任何可校验的 vault」——调用方按
 * `vault-missing` / `vault-digest-mismatch` 处理回退，不要把它当成空库。
 */
export async function readVaultFromTargets(
  targets: VaultFsTarget[],
  paths: VaultPaths,
  options?: VaultReadOptions,
): Promise<VaultReadResult | null> {
  const candidates: VerifiedCandidate[] = [];
  const seenRevisions: Array<{ revision: VaultRevision; digests: string[] }> = [];

  for (const target of targets) {
    const manifest = await readVaultManifest(target, paths, { timeoutMs: options?.timeoutMs });
    if (!manifest) continue;

    let candidate: VerifiedCandidate | null = null;
    const blob = await readVerifiedBlob(target, paths, manifest.digest, options?.timeoutMs);
    if (blob) {
      candidate = { sourceId: target.id, manifest, digest: manifest.digest, bytes: blob, usedPrev: false };
    } else if (manifest.prevDigest) {
      const prev = await readVerifiedBlob(target, paths, manifest.prevDigest, options?.timeoutMs);
      if (prev) {
        candidate = { sourceId: target.id, manifest, digest: manifest.prevDigest, bytes: prev, usedPrev: true };
      }
    }
    if (candidate) candidates.push(candidate);
  }

  if (candidates.length === 0) return null;

  let chosen = candidates[0];
  for (const candidate of candidates) {
    if (compareVaultRevision(candidate.manifest.revision, chosen.manifest.revision) > 0) chosen = candidate;
  }

  // S19：同 revision 出现不同 digest —— 不静默选一份，交给调用方按异常处理。
  for (const candidate of candidates) {
    const existing = seenRevisions.find(
      (entry) => compareVaultRevision(entry.revision, candidate.manifest.revision) === 0,
    );
    if (existing) {
      if (!existing.digests.includes(candidate.digest)) existing.digests.push(candidate.digest);
    } else {
      seenRevisions.push({ revision: candidate.manifest.revision, digests: [candidate.digest] });
    }
  }
  const collisions = seenRevisions.filter((entry) => entry.digests.length > 1);

  // S18：两份合法 manifest 的 prevDigest 互不相指（各自指向第三代）→ 真分叉。
  const distinct = candidates.filter((candidate) => candidate.digest !== chosen.digest);
  const diverged = distinct.some((candidate) => {
    const otherPrev = candidate.manifest.prevDigest;
    const chosenPrev = chosen.manifest.prevDigest;
    return otherPrev !== undefined && chosenPrev !== undefined
      && otherPrev !== chosenPrev
      && otherPrev !== chosen.digest
      && chosenPrev !== candidate.digest;
  });

  const now = options?.now ?? (() => Date.now());
  const skewMs = options?.clockSkewMs ?? 5 * 60 * 1000;
  const clockSkew = chosen.manifest.revision.updatedAt > now() + skewMs;

  return {
    bytes: chosen.bytes,
    digest: chosen.digest,
    manifest: chosen.manifest,
    sourceId: chosen.sourceId,
    usedPrev: chosen.usedPrev,
    collisions,
    diverged,
    clockSkew,
  };
}

/** 组内副本的当前 vault 摘要（用于幂等判断：没变就不重写）。 */
export async function readVaultDigest(
  targets: VaultFsTarget[],
  paths: VaultPaths,
  options?: { timeoutMs?: number },
): Promise<string | null> {
  const read = await readVaultFromTargets(targets, paths, { timeoutMs: options?.timeoutMs });
  return read?.digest ?? null;
}
