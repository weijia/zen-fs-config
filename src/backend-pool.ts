/**
 * backend-pool.ts — 副本后端实例共享池
 *
 * 背景：一个 `ConfigRepo` 对应一个 appId，admin 打开多个 app 的数据组时会同时
 * 存在多个 repo。它们读的是**同一份后端描述符**（同一个 Gitee 仓库、同一个
 * token、同一个 basePath），却各自 `createBackend()` 出一个实例：各自一份树
 * 索引、各自一次 `git/trees?recursive=1`。打开页面时的请求数因此随 repo 数量
 * 线性放大。
 *
 * 这里做的事情只有一件：把「按后端身份创建实例」变成「按后端身份引用计数」。
 *
 * - 身份 = `type` + `options`（剔除纯展示字段）的稳定序列化哈希；
 *   凭据（token）参与身份 → token 轮换天然得到新实例，旧实例归零后释放。
 * - 引用计数归零才真正 `dispose()`，避免一个 repo 关掉把别人的连接拆了。
 * - 并发 acquire 合并到同一个创建 Promise，不会同时建两份。
 * - 创建失败不缓存，下一次 acquire 会重试。
 *
 * 刻意不做的事：不改任何后端接口、不按后端类型分支、不共享本地主库
 * （本地主库的 storeName 由 appId 决定，本来就不同键）。
 */

import { createBackend } from './backend-registry';
import type { BackendProgress } from './progress-watchdog';
import { fnv1a64, stableStringify } from './backend-key';
import { createLogger } from './logger';

const log = createLogger('backend-pool');

/**
 * 纯展示 / 纯 UI 状态字段：不参与身份，保证「同一条后端、不同 id 或 label」
 * 能落到同一个实例上。语义字段（token、owner、repo、branch、basePath、
 * storeName、path…）一个都不剔除。
 */
const VOLATILE_OPTION_KEYS = new Set([
  'label',
  'description',
  'createdAt',
  'updatedAt',
  'lastUsedAt',
  'enabled',
]);

export interface PoolDescriptor {
  type: string;
  options?: Record<string, unknown>;
}

export interface SharedBackendHandle {
  /** 池内身份键（类型 + 参数哈希），可用于日志与缓存命名空间。 */
  readonly key: string;
  readonly instance: any;
  /** true 表示复用了已有实例，false 表示本次新建。 */
  readonly reused: boolean;
  /** 幂等：重复调用只减一次引用。 */
  release(): Promise<void>;
}

interface PoolEntry {
  key: string;
  refs: number;
  promise: Promise<any>;
  instance?: any;
  /**
   * 建实例期间的进展订阅者：正在等这个实例的每个 acquire 都收一份。
   * 建完后清空（之后的实例不再有「进展」这回事）。
   */
  listeners: Set<(info: BackendProgress) => void>;
}

const pool = new Map<string, PoolEntry>();

/** 去掉展示字段后的参数快照（键已排序，值原样保留）。 */
export function poolOptionsOf(options?: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!options) return out;
  for (const key of Object.keys(options).sort()) {
    if (VOLATILE_OPTION_KEYS.has(key)) continue;
    out[key] = options[key];
  }
  return out;
}

/** 后端身份键：`<type>#<hash12>`。哈希只覆盖 type 与语义参数。 */
export function backendPoolKey(desc: PoolDescriptor): string {
  const normalized = stableStringify({
    type: desc.type,
    options: poolOptionsOf(desc.options),
  });
  return `${desc.type}#${fnv1a64(normalized).slice(0, 12)}`;
}

/**
 * 取得一个共享的后端实例（没有就创建）。调用方必须在用完后 `release()`，
 * 通常是 repo / 同步组销毁、或摘掉这个副本的时候。
 *
 * `options.onProgress` 会收到建实例期间的进展事件（池内同一实例的多个等待者
 * 各收一份）：无进展看门狗靠它判断「还在推进」。
 */
export async function acquireSharedBackend(
  desc: PoolDescriptor,
  options?: { onProgress?: (info: BackendProgress) => void },
): Promise<SharedBackendHandle> {
  const key = backendPoolKey(desc);
  let entry = pool.get(key);
  const reused = !!entry;

  if (!entry) {
    const created: PoolEntry = {
      key,
      refs: 0,
      // 先占位再赋值：并发第二个 acquire 拿到的是同一个 Promise。
      promise: Promise.resolve(null),
      listeners: new Set(),
    };
    created.promise = (async () => {
      try {
        const instance = await createBackend(
          { type: desc.type, options: desc.options ?? {} },
          {
            onProgress: (info) => {
              for (const listener of Array.from(created.listeners)) {
                try {
                  listener(info);
                } catch {
                  /* 单个订阅者出错不影响创建 */
                }
              }
            },
          },
        );
        created.instance = instance;
        created.listeners.clear();
        log(`[pool] created ${key}`);
        return instance;
      } catch (err) {
        // 创建失败不留空壳：下一个 acquire 重新尝试。
        created.listeners.clear();
        if (pool.get(key) === created) pool.delete(key);
        throw err;
      }
    })();
    pool.set(key, created);
    entry = created;
  }

  const captured = entry;
  captured.refs += 1;
  const listener = options?.onProgress;
  if (listener) captured.listeners.add(listener);

  let instance: any;
  try {
    instance = await captured.promise;
  } catch (err) {
    // 失败的那次不占引用。
    if (listener) captured.listeners.delete(listener);
    captured.refs = Math.max(0, captured.refs - 1);
    throw err;
  }

  let released = false;
  const handle: SharedBackendHandle = {
    key,
    instance,
    reused,
    release: async () => {
      if (released) return;
      released = true;
      if (listener) captured.listeners.delete(listener);
      captured.refs = Math.max(0, captured.refs - 1);
      if (captured.refs > 0) {
        log(`[pool] release ${key} → refs=${captured.refs}`);
        return;
      }
      // 先摘除再销毁：期间新来的 acquire 会建一个全新实例，不会拿到将死的这个。
      if (pool.get(key) === captured) pool.delete(key);
      try {
        // 创建失败时 instance 为空，什么都不用销毁。
        const target = captured.instance;
        if (target && typeof target.dispose === 'function') await target.dispose();
        log(`[pool] disposed ${key} (refs=0)`);
      } catch (err) {
        log(`[pool] dispose ${key} failed:`, err);
      }
    },
  };

  log(`[pool] acquire ${key} → refs=${captured.refs}${reused ? ' (reused)' : ' (new)'}`);
  return handle;
}

/** 诊断用：当前池内条目与引用数（不返回实例本身）。 */
export function backendPoolStats(): Array<{ key: string; refs: number; ready: boolean }> {
  return Array.from(pool.values()).map((entry) => ({
    key: entry.key,
    refs: entry.refs,
    ready: !!entry.instance,
  }));
}

/** 仅测试用：把所有条目释放干净。 */
export async function resetBackendPool(): Promise<void> {
  const entries = Array.from(pool.values());
  pool.clear();
  for (const entry of entries) {
    entry.refs = 0;
    try {
      const instance = await entry.promise.catch(() => null);
      if (instance && typeof instance.dispose === 'function') await instance.dispose();
    } catch {
      /* best effort */
    }
  }
}
