/**
 * zen-fs-config — Write trace (path watchlist)
 *
 * 目的：回答「这个文件到底是谁写的」。所有后端写入最终都经过
 * `wrapZenFSFileSystem()` 的 `writeFile` / `writeFileWithMtime`，所以把打点挂在
 * 那一层，就能覆盖 SyncPair、墓碑确认、应用层直写（如 zip-browser 的
 * drive-cache-store）等全部路径，不依赖任何调用栈或模块名。
 *
 * 开关（默认关闭，按路径子串白名单）：
 *   localStorage.setItem('debug:wtrace', 'drive-registry.json')
 *   localStorage.setItem('debug:wtrace', '1')            // 全部文件（会很多）
 *   Node: DEBUG_WTRACE=drive-registry.json
 * 实例标签（区分同一文件被两个页面/标签写）：
 *   localStorage.setItem('debug:wtrace:tag', 'admin')     // 缺省为每次加载的随机 4 位
 *
 * 输出一行，字段固定顺序，便于 grep 与逐位比对：
 *   [wtrace] tag=admin backend=weijia432/folders op=writeFile
 *            path=/drive-registry.json bytes=2103 fnv=3f9a1c22 mtime=none->now(...) at=...
 *
 * `mtime=none->now(...)` 就是「调用方没给 mtime，被包装层 touch(now)」的签名；
 * `mtime=1796...` 是显式传入的值，与 gitee 提交信息里的 `(mtime=...)` 逐位相等。
 */

const WTRACE_KEY = 'debug:wtrace';
const WTRACE_TAG_KEY = 'debug:wtrace:tag';
const WTRACE_ENV = 'DEBUG_WTRACE';

let cachedTag: string | null = null;

function readLocalStorage(key: string): string | null {
  try {
    const ls = (globalThis as any)?.localStorage;
    if (ls && typeof ls.getItem === 'function') return ls.getItem(key);
  } catch {
    /* ignore */
  }
  return null;
}

function readEnv(): string | null {
  try {
    const env = (globalThis as any)?.process?.env;
    if (env && typeof env[WTRACE_ENV] === 'string') return env[WTRACE_ENV];
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * 解析白名单。返回 `['*']` 表示全量，空数组表示关闭。
 * 每次调用都重新读，改 localStorage 立即生效，不用刷新页面。
 */
function watchPatterns(): string[] {
  const raw = readLocalStorage(WTRACE_KEY) ?? readEnv();
  if (!raw) return [];
  const value = String(raw).trim();
  if (!value || value === '0') return [];
  if (value === '1' || value === '*' || value.toLowerCase() === 'all') return ['*'];
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 是否已开启（供调用方在热点路径上提前短路，避免无谓的 hash 计算）。 */
export function isWriteTraceEnabled(): boolean {
  return watchPatterns().length > 0;
}

/** 当前实例标签：localStorage 里配的（每次实时读，改了立即生效），否则本次加载的随机 4 位。 */
export function getWriteTraceTag(): string {
  const configured = (readLocalStorage(WTRACE_TAG_KEY) ?? '').trim();
  if (configured) return configured;
  if (cachedTag === null) cachedTag = Math.random().toString(36).slice(2, 6);
  return cachedTag;
}

/** FNV-1a 32 位，用来在不打印正文的前提下区分「这次写的是哪一份内容」。 */
function fnv1a(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function toBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof data === 'string') return new TextEncoder().encode(data);
  try {
    return new Uint8Array(data as ArrayLike<number>);
  } catch {
    return new Uint8Array(0);
  }
}

function fmtTime(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) {
    const now = Date.now();
    return `none->now(${now}@${new Date(now).toISOString()})`;
  }
  return `${ms}@${new Date(ms).toISOString()}`;
}

/** 最近 3 帧调用栈（压缩后是 chunk:line:col，用于区分不同调用点）。 */
function callerFrames(): string {
  try {
    const stack = new Error().stack;
    if (!stack) return '';
    return stack
      .split('\n')
      .slice(2, 5)
      .map((line) => line.trim().replace(/^at\s+/, ''))
      .filter(Boolean)
      .join(' <- ')
      .slice(0, 240);
  } catch {
    return '';
  }
}

/**
 * 打一条写入轨迹。`mtime` 传 `undefined` 表示调用方没给（包装层会用 now）。
 */
export function traceWrite(
  backend: string,
  op: 'writeFile' | 'writeFileWithMtime',
  path: string,
  data: string | Uint8Array | ArrayBuffer,
  mtime?: number,
): void {
  const patterns = watchPatterns();
  if (patterns.length === 0) return;
  if (!patterns.some((p) => p === '*' || path.includes(p))) return;

  const bytes = toBytes(data);
  const frames = callerFrames();
  const line =
    `tag=${getWriteTraceTag()} backend=${backend} op=${op} path=${path} ` +
    `bytes=${bytes.byteLength} fnv=${fnv1a(bytes)} mtime=${fmtTime(mtime)}` +
    (frames ? ` at=${frames}` : '');

  try {
    console.log(`[wtrace] ${line}`);
  } catch {
    /* ignore */
  }
}