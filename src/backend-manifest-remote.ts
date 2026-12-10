/**
 * zen-fs-config — 把各后端包成 `RevisionedTextStore`
 *
 * 清单要「读令牌 → 条件写」，令牌具体是什么由后端决定，这一层负责把
 * 各家的原生能力翻译成同一对 `read` / `write`：
 *
 * | 后端 | 令牌 | 条件写的原子性 |
 * | --- | --- | --- |
 * | Gitee | blob `sha` | 原子（Contents API 带 sha，不匹配即 409） |
 * | RemoteStorage | HTTP `ETag` | 原子（`If-Match` / `If-None-Match: *`） |
 * | 任意 FS | 内容哈希 | **非原子**（读-比-写，只保证内容幂等） |
 *
 * 非原子那一档不假装安全：并发窗口里可能有人的写入被覆盖，所以调用方拿到
 * `atomic: false` 时只能在单写者场景使用。
 */

import { fnv1a64 } from './backend-key';
import { ManifestConflictError, type RevisionedTextStore } from './backend-manifest';

const enc = new TextEncoder();
const dec = new TextDecoder();

function conflict(message: string): never {
  throw new ManifestConflictError(message);
}

// ---------------------------------------------------------------------------
// Gitee：token = blob sha
// ---------------------------------------------------------------------------

export interface GiteeContentsApi {
  getFileSha(path: string): Promise<string | null>;
  getRaw(path: string): Promise<Uint8Array>;
  createFile(path: string, content: Uint8Array, message?: string): Promise<string>;
  updateFile(path: string, content: Uint8Array, sha?: string, message?: string): Promise<string>;
  deleteFile(path: string, sha?: string, message?: string): Promise<void>;
}

function isNotFound(err: unknown): boolean {
  const status = (err as { status?: number; httpStatus?: number } | null)?.status
    ?? (err as { httpStatus?: number } | null)?.httpStatus;
  return status === 404;
}

/**
 * Gitee 适配器。
 *
 * `updateFile` 的 sha 就是前置条件：sha 过期时 Gitee 返回 409/400，这里统一
 * 翻译成 `ManifestConflictError`，让上层重读重放。
 */
export function giteeTextStore(api: GiteeContentsApi): RevisionedTextStore {
  return {
    async read(path) {
      const sha = await api.getFileSha(path).catch((err) => {
        if (isNotFound(err)) return null;
        throw err;
      });
      if (!sha) return null;
      const bytes = await api.getRaw(path);
      return { text: dec.decode(bytes), token: sha };
    },

    async write(path, text, token) {
      const bytes = enc.encode(text);
      try {
        if (token === null) {
          const sha = await api.createFile(path, bytes, `Create ${path}`);
          return { token: sha };
        }
        const sha = await api.updateFile(path, bytes, token, `Update ${path}`);
        return { token: sha };
      } catch (err) {
        // sha 不匹配 / 文件已存在 → 冲突而不是失败。
        if (isNotFound(err)) conflict(`gitee: ${path} disappeared while writing`);
        conflict(`gitee: ${path} write rejected: ${(err as Error)?.message ?? String(err)}`);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// RemoteStorage：token = ETag
// ---------------------------------------------------------------------------

export interface RemoteStorageStoreOptions {
  /** 例如 `https://storage.5apps.com/weijia/` */
  href: string;
  token: string;
  /** 例如 `/app_data/configs` */
  basePath?: string;
  fetchImpl?: typeof fetch;
}

function joinUrl(href: string, basePath: string | undefined, path: string): string {
  const root = href.replace(/\/+$/, '');
  const base = (basePath ?? '').replace(/^\/+|\/+$/g, '');
  const rel = path.replace(/^\/+/, '');
  return [root, base, rel].filter(Boolean).join('/');
}

/**
 * RemoteStorage 适配器。
 *
 * `If-None-Match: *` = 「仅当不存在时创建」；`If-Match: <etag>` = 「仅当还是这个
 * 版本时覆盖」。两者都以 412 表达冲突，正好对上清单的语义。
 */
export function remoteStorageTextStore(options: RemoteStorageStoreOptions): RevisionedTextStore {
  const doFetch = options.fetchImpl ?? fetch;
  const url = (path: string) => joinUrl(options.href, options.basePath, path);
  const headers = (extra: Record<string, string> = {}) => ({
    Authorization: `Bearer ${options.token}`,
    'Content-Type': 'text/plain; charset=utf-8',
    ...extra,
  });

  return {
    async read(path) {
      const res = await doFetch(url(path), { method: 'GET', headers: headers() });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`remotestorage read ${path}: HTTP ${res.status}`);
      return { text: await res.text(), token: res.headers.get('ETag') ?? '' };
    },

    async write(path, text, token) {
      const res = await doFetch(url(path), {
        method: 'PUT',
        headers: headers(token === null ? { 'If-None-Match': '*' } : { 'If-Match': token }),
        body: text,
      });
      if (res.status === 412 || res.status === 409) {
        conflict(`remotestorage: ${path} precondition failed (HTTP ${res.status})`);
      }
      if (!res.ok) throw new Error(`remotestorage write ${path}: HTTP ${res.status}`);
      return { token: res.headers.get('ETag') ?? '' };
    },
  };
}

// ---------------------------------------------------------------------------
// 任意 FS：token = 内容哈希（非原子）
// ---------------------------------------------------------------------------

/** `RevisionedTextStore` 用得到的那一小撮 FS 能力。 */
export interface TextFileSystem {
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
}

/**
 * 兜底适配器：没有原生版本的绑定，只能「读-比-写」。
 *
 * - 令牌就是内容哈希，因此同一份内容重写不会产生任何变化（幂等）；
 * - 但「读到写」之间不是原子的，靠 `atomic: false` 明确告诉上层别在多写者
 *   场景依赖它。
 */
export function fsTextStore(fs: TextFileSystem): RevisionedTextStore {
  return {
    async read(path) {
      try {
        const bytes = await fs.readFile(path);
        const text = dec.decode(bytes);
        return { text, token: `fnv:${fnv1a64(text)}` };
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    },

    async write(path, text, token) {
      const current = await this.read(path);
      // 前置条件先判：「仅当不存在时创建」在已存在时必须冲突，
      // 哪怕内容一模一样 —— 否则两个都以为是「自己创建」的写者会互相覆盖。
      if (token === null && current !== null) conflict(`fs: ${path} already exists`);
      if (token !== null && (current === null || current.token !== token)) {
        conflict(`fs: ${path} changed underneath (expected ${token}, got ${current?.token ?? 'missing'})`);
      }
      // 内容没变就是无操作：令牌原样返回，调用方据此知道 revision 不必递增。
      if (current && current.text === text) return { token: current.token };
      await fs.writeFile(path, enc.encode(text));
      return { token: `fnv:${fnv1a64(text)}` };
    },
  };
}

export interface TypedRevisionedTextStore extends RevisionedTextStore {
  /** `false` 表示条件写是非原子的（读-比-写），只能单写者使用。 */
  atomic: boolean;
  kind: 'gitee' | 'remotestorage' | 'fs-weak';
}

/** 判断一个适配器是否提供原子条件写，供上层决定能否多写者使用。 */
export function storeIsAtomic(store: TypedRevisionedTextStore): boolean {
  return store.atomic;
}

export function tagGiteeStore(store: RevisionedTextStore): TypedRevisionedTextStore {
  return Object.assign(store, { atomic: true, kind: 'gitee' as const });
}

export function tagRemoteStorageStore(store: RevisionedTextStore): TypedRevisionedTextStore {
  return Object.assign(store, { atomic: true, kind: 'remotestorage' as const });
}

export function tagFsStore(store: RevisionedTextStore): TypedRevisionedTextStore {
  return Object.assign(store, { atomic: false, kind: 'fs-weak' as const });
}
