/**
 * backend-pool 单元测试 —— 副本后端实例共享的引用计数语义。
 *
 * 目标（对应 BACKEND-KEY.zh-CN.md 第 9 节 E1–E8）：
 *   E1 同一条后端（不同 id / label）→ 同一个实例，工厂只调用一次
 *   E2 参数不同（token / basePath）→ 不同实例，互不影响
 *   E3 引用计数：先释放的一方不销毁实例，最后一个释放才 dispose
 *   E4 归零后再 acquire → 新建实例（不复用已销毁的）
 *   E5 并发 acquire → 只有一个创建 Promise
 *   E6 创建失败 → 不进池、不残留，下一次 acquire 可重试成功
 *   E7 key 稳定：options 键顺序无关、展示字段被剔除
 *   E8 release 幂等：重复调用只减一次
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { registerBackend } from '../backend-registry';
import {
  acquireSharedBackend,
  backendPoolKey,
  backendPoolStats,
  resetBackendPool,
} from '../backend-pool';

interface Counters {
  created: number;
  disposed: number;
  failNext: number;
}

const counters: Counters = { created: 0, disposed: 0, failNext: 0 };

registerBackend('PoolTest', async (options) => {
  if (counters.failNext > 0) {
    counters.failNext -= 1;
    throw new Error('boom');
  }
  counters.created += 1;
  const id = counters.created;
  return {
    label: `pool-test-${id}`,
    options,
    alive: true,
    async dispose() {
      counters.disposed += 1;
      (this as any).alive = false;
    },
  } as any;
});

beforeEach(() => {
  counters.created = 0;
  counters.disposed = 0;
  counters.failNext = 0;
});

afterEach(async () => {
  await resetBackendPool();
});

const DESC = { type: 'PoolTest', options: { owner: 'o', repo: 'r', branch: 'master', token: 't1' } };

describe('E1 同一条后端共享一个实例', () => {
  it('id/label 不同但参数相同 → 同一个实例，工厂只调用一次', async () => {
    const a = await acquireSharedBackend(DESC);
    const b = await acquireSharedBackend({
      type: 'PoolTest',
      options: { ...DESC.options, label: '另一个展示名' },
    });

    expect(a.instance).toBe(b.instance);
    expect(a.reused).toBe(false);
    expect(b.reused).toBe(true);
    expect(counters.created).toBe(1);
  });
});

describe('E2 参数不同不共享', () => {
  it('token 不同 → 两个实例', async () => {
    const a = await acquireSharedBackend(DESC);
    const b = await acquireSharedBackend({
      type: 'PoolTest',
      options: { ...DESC.options, token: 't2' },
    });

    expect(a.instance).not.toBe(b.instance);
    expect(counters.created).toBe(2);
  });

  it('basePath 不同 → 两个实例', async () => {
    await acquireSharedBackend(DESC);
    await acquireSharedBackend({ type: 'PoolTest', options: { ...DESC.options, basePath: '/x' } });
    expect(counters.created).toBe(2);
  });
});

describe('E3 引用计数', () => {
  it('先释放的一方不销毁实例，最后一个释放才 dispose', async () => {
    const a = await acquireSharedBackend(DESC);
    const b = await acquireSharedBackend(DESC);

    await a.release();
    expect(counters.disposed).toBe(0);
    // 另一个持有者仍然可用
    expect((b.instance as any).alive).toBe(true);

    await b.release();
    expect(counters.disposed).toBe(1);
    expect(backendPoolStats()).toHaveLength(0);
  });
});

describe('E4 归零后重新创建', () => {
  it('全部释放后再 acquire → 新实例，不是被销毁的那个', async () => {
    const a = await acquireSharedBackend(DESC);
    const first = a.instance;
    await a.release();

    const b = await acquireSharedBackend(DESC);
    expect(b.instance).not.toBe(first);
    expect(b.reused).toBe(false);
    expect(counters.created).toBe(2);
    // 旧实例只被销毁一次
    expect(counters.disposed).toBe(1);
  });
});

describe('E5 并发 acquire', () => {
  it('同时 acquire 同一后端 → 工厂只调用一次', async () => {
    const [a, b, c] = await Promise.all([
      acquireSharedBackend(DESC),
      acquireSharedBackend(DESC),
      acquireSharedBackend(DESC),
    ]);

    expect(counters.created).toBe(1);
    expect(a.instance).toBe(b.instance);
    expect(b.instance).toBe(c.instance);

    await a.release();
    await b.release();
    expect(counters.disposed).toBe(0);
    await c.release();
    expect(counters.disposed).toBe(1);
  });
});

describe('E6 创建失败可重试', () => {
  it('失败不进池，下一次 acquire 重新尝试并成功', async () => {
    counters.failNext = 1;

    await expect(acquireSharedBackend(DESC)).rejects.toThrow('boom');
    expect(backendPoolStats()).toHaveLength(0);

    const handle = await acquireSharedBackend(DESC);
    expect(handle.reused).toBe(false);
    expect(counters.created).toBe(1);
    await handle.release();
    expect(counters.disposed).toBe(1);
  });
});

describe('E7 key 稳定性', () => {
  it('options 键顺序无关', () => {
    const k1 = backendPoolKey({ type: 'PoolTest', options: { a: 1, b: 2 } });
    const k2 = backendPoolKey({ type: 'PoolTest', options: { b: 2, a: 1 } });
    expect(k1).toBe(k2);
  });

  it('展示字段不参与身份', () => {
    const base = { owner: 'o', repo: 'r' };
    const k1 = backendPoolKey({ type: 'PoolTest', options: base });
    const k2 = backendPoolKey({
      type: 'PoolTest',
      options: { ...base, label: 'x', description: 'y', createdAt: 1 },
    });
    expect(k1).toBe(k2);
  });

  it('凭据参与身份', () => {
    const k1 = backendPoolKey({ type: 'PoolTest', options: { token: 'a' } });
    const k2 = backendPoolKey({ type: 'PoolTest', options: { token: 'b' } });
    expect(k1).not.toBe(k2);
  });

  it('key 形如 <type>#<hash12>，且不含明文 token', () => {
    const key = backendPoolKey(DESC);
    expect(key).toMatch(/^PoolTest#[0-9a-f]{12}$/);
    expect(key).not.toContain('t1');
  });
});

describe('E8 release 幂等', () => {
  it('重复 release 只减一次引用', async () => {
    const a = await acquireSharedBackend(DESC);
    const b = await acquireSharedBackend(DESC);

    await a.release();
    await a.release();
    await a.release();

    // b 还在，实例不能被销毁
    expect(counters.disposed).toBe(0);
    expect((b.instance as any).alive).toBe(true);

    await b.release();
    expect(counters.disposed).toBe(1);
  });
});

describe('诊断', () => {
  it('stats 反映引用数', async () => {
    const a = await acquireSharedBackend(DESC);
    const b = await acquireSharedBackend(DESC);
    const stats = backendPoolStats();
    expect(stats).toHaveLength(1);
    expect(stats[0].refs).toBe(2);
    expect(stats[0].ready).toBe(true);
    await a.release();
    await b.release();
    expect(backendPoolStats()).toHaveLength(0);
  });
});
