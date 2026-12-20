/**
 * 建实例的「无进展看门狗」（progress-watchdog.ts）。
 *
 * 锁住的不变量：
 * - W1 判据是「多久没动静」、不是「总共花了多久」：一个跑得比 idleMs 久得多、
 *   但一直在报进展的任务，必须成功（旧的定长 15s 超时正是在这里误杀手机上的 Gitee）；
 * - W2 真的沉默超过 idleMs → 失败，且 message 说清「无进展 Ns（最后进展：…）」；
 * - W3 判失败时 signal 必须已经 aborted（后端据此停止下载）；
 * - W4 hardCap 只作最终保护：即使一直报进展，超过上限也停；
 * - W5 任务自身 reject 的原样传播，不被看门狗改写。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  withProgressWatchdog,
  describeProgress,
  type BackendProgress,
} from '../progress-watchdog';

const IDLE = 1_000;

afterEach(() => {
  vi.useRealTimers();
});

/** 推进假时钟并让出微任务队列。 */
async function tick(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

describe('withProgressWatchdog', () => {
  it('W1: 总耗时远超 idleMs，但一直有进展 → 成功', async () => {
    vi.useFakeTimers();
    const reports: BackendProgress[] = [];

    const promise = withProgressWatchdog<number>(
      async (report) => {
        // 总共 90 个时间片 = 90 * (IDLE/2)，即 45 倍 idleMs
        for (let i = 0; i < 90; i += 1) {
          await new Promise<void>((resolve) => setTimeout(resolve, IDLE / 2));
          report({ phase: 'preload', done: i + 1, total: 90 });
        }
        return 90;
      },
      { what: '数据组后端 gitee 创建实例', idleMs: IDLE, onProgress: (info) => reports.push(info) },
    );

    await tick(IDLE * 60); // 跑到结论之前先走完（90 * 500ms = 45s）
    await expect(promise).resolves.toBe(90);
    expect(reports.length).toBe(90);
    expect(reports.at(-1)).toEqual({ phase: 'preload', done: 90, total: 90 });
  });

  it('W2/W3: 报了几次后彻底沉默 → 失败，message 带最后进展，signal 已 abort', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;

    const promise = withProgressWatchdog<never>(
      async (report, sig) => {
        signal = sig;
        report({ phase: 'tree' });
        report({ phase: 'preload', done: 3, total: 532 });
        return new Promise<never>(() => { /* 永远不返回：模拟卡住的下游 */ });
      },
      { what: '数据组后端 gitee 创建实例', idleMs: IDLE },
    );

    // 立刻挂一个 catch，避免 reject 在断言之前被当成 unhandled。
    const settled = promise.then(
      (v) => ({ ok: true as const, v }),
      (e: Error) => ({ ok: false as const, e }),
    );

    await tick(IDLE - 1);
    expect(signal?.aborted).toBe(false);

    await tick(1);
    const result = await settled;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.e.message).toContain('无进展 1s');
      expect(result.e.message).toContain('预载内容 3/532');
    }
    expect(signal?.aborted).toBe(true);
  });

  it('W4: 一直有进展也会被 hardCap 兜住', async () => {
    vi.useFakeTimers();
    const promise = withProgressWatchdog<never>(
      async (report) => {
        for (;;) {
          await new Promise<void>((resolve) => setTimeout(resolve, IDLE / 2));
          report({ phase: 'preload', done: 1, total: 999_999 });
        }
      },
      { what: '数据组后端 gitee 创建实例', idleMs: IDLE, hardCapMs: IDLE * 4 },
    );
    const settled = promise.then(
      () => ({ ok: true as const }),
      (e: Error) => ({ ok: false as const, e }),
    );

    await tick(IDLE * 4 + 10);
    const result = await settled;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.e.message).toContain('超过总时长上限');
  });

  it('W5: 任务自身的错误原样传播', async () => {
    vi.useFakeTimers();
    const promise = withProgressWatchdog<never>(
      async (report) => {
        report({ phase: 'cache' });
        throw new Error('401 Unauthorized');
      },
      { what: '数据组后端 gitee 创建实例', idleMs: IDLE },
    );
    await expect(promise).rejects.toThrow('401 Unauthorized');
  });

  it('describeProgress: 阶段文案与「一直没有进展」兜底', () => {
    expect(describeProgress(undefined)).toBe('一直没有收到进展信号');
    expect(describeProgress({ phase: 'cache' })).toBe('读本地缓存');
    expect(describeProgress({ phase: 'tree' })).toBe('拉取远端树');
    expect(describeProgress({ phase: 'preload', done: 318, total: 532 })).toBe('预载内容 318/532');
    expect(describeProgress({ phase: 'preload', done: 7 })).toBe('预载内容 7');
    expect(describeProgress({ phase: 'other', detail: '握手' })).toBe('握手');
  });
});
