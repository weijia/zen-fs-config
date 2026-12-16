/**
 * 故障注入用的 FS 包装：把后端实例（InMemory 等）包一层，按需让
 * blob 写 / manifest 写 / 回读失败（对应附录 B S08、S10、S11）。
 *
 * 用 Proxy 而不是展开：后端实例的方法依赖 `this`（StoreFS / InMemory 都是
 * class），展开会把方法拆成未绑定的函数；Proxy 只覆盖 5 个关键方法，
 * 其余（readdir / unlink / rename …）原样绑回 inner。
 */
import type { VaultFileSystem } from '../../vault-sync';

export interface FlakyVaultOptions {
  /** 写 blob 时抛错（模拟写入途中失败 / 超时）。 */
  failBlobWrites?: boolean;
  /** 写 manifest 时抛错（模拟只写成功部分副本）。 */
  failManifestWrites?: boolean;
  /** 回读 blob 时返回错字节（模拟瞬断 / 校验失败）。 */
  failReadBack?: boolean;
  /** 只在第一次写 blob 时失败，重试能成功（模拟 S08 的重试 1 次）。 */
  failFirstBlobWriteOnly?: boolean;
}

export function wrapFlakyVaultFs(inner: any, options: FlakyVaultOptions = {}): VaultFileSystem {
  let blobWriteCount = 0;

  const readFile = async (path: string) => {
    const data = await inner.readFile(path);
    if (options.failReadBack && path.includes('/secrets/blobs/')) {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayLike<number>);
      const corrupted = new Uint8Array(bytes.length);
      corrupted.set(bytes);
      if (corrupted.length > 0) corrupted[0] = (corrupted[0] + 1) & 0xff;
      return corrupted;
    }
    return data;
  };

  const writeFile = async (path: string, data: Uint8Array) => {
    if (path.includes('/secrets/blobs/')) {
      blobWriteCount += 1;
      const shouldFail = options.failBlobWrites
        || (options.failFirstBlobWriteOnly && blobWriteCount === 1);
      if (shouldFail) throw new Error('flaky: blob write failed');
    }
    if (path.endsWith('secrets.kdbx.json') && options.failManifestWrites) {
      throw new Error('flaky: manifest write failed');
    }
    return inner.writeFile(path, data);
  };

  const overrides: Record<string, (...args: any[]) => any> = {
    readFile,
    writeFile,
    mkdir: (path: string, opts?: { recursive?: boolean }) => inner.mkdir?.(path, opts),
    stat: (path: string) => inner.stat?.(path),
    exists: (path: string) => inner.exists?.(path),
  };

  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && prop in overrides) return overrides[prop];
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as VaultFileSystem;
}

let seqCounter = 0;

/** 每个用例一份独立的内存后端，label 里带计数器避免跨用例污染。 */
export function uniqueLabel(prefix: string): string {
  seqCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${seqCounter}`;
}
