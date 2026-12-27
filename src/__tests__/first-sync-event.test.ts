/**
 * 首轮同步（元数据落地）改为「后台跑 + 事件/状态位告知」的行为锁。
 *
 * 语义变更点：`addBackend()` 不再等首轮同步跑完（上千文件的仓库要跑上千秒，
 * 把对话框卡在那儿没有意义）。于是：
 *  1. 返回即可用：`getBackendSyncStates()[id].firstSync` 立刻有值（pending）；
 *  2. 结束（成功或失败）时发一次 `backend:ready`，状态位同步改成 done / error；
 *  3. 失败也要把 watch 打开 —— 旧实现首同步一抛错就连 watch 一起跳过，
 *     那个后端再也不会自己同步；
 *  4. 想恢复旧语义的调用方显式 `waitForBackendsReady()`。
 *
 * 「不阻塞」用门闸证明：远端 root 的 `readdir` 被挂住（同步在走树时才会调它，
 * 建实例/写清单都不调），只要 addBackend 还在 await 首同步，它就永远返回不了。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { registerBackend, createBackend, type BackendInstance } from '../backend-registry';
import { createConfigRepo } from '../config-repo';
import type { SyncGroupSyncEvent, BackendFirstSyncState } from '../types';

interface Gate {
  promise: Promise<void>;
  release: () => void;
}

const gates = new Map<string, Gate>();

function makeGate(): Gate {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

/** 门闸后端：把 InMemory 包一层，只在同步走树（readdir 根目录）时挂住。 */
function gated(base: BackendInstance, gate: Gate): BackendInstance {
  const wrapped: BackendInstance = Object.create(base);
  wrapped.readdir = async (path: string, opts?: any) => {
    if (path === '/') {
      // 兜底：门闸忘了放行也不要挂死整个测试（真实实现里这是无限的）。
      await Promise.race([gate.promise, new Promise((r) => setTimeout(r, 3_000))]);
    }
    return (base as any).readdir(path, opts);
  };
  return wrapped;
}

beforeAll(() => {
  registerBackend('GateRemote', async (options) => {
    const key = String((options as any).label ?? 'default');
    const base = await createBackend({ type: 'InMemory', options: { label: `gate-${key}` } });
    const gate = gates.get(key);
    return gate ? gated(base, gate) : base;
  }, {
    type: 'GateRemote',
    label: 'Gate',
    icon: 'G',
    fields: [],
    defaultOptions: {},
    identityFields: ['label'],
  } as any);
});

function collectEvents(target: any): SyncGroupSyncEvent[] {
  const seen: SyncGroupSyncEvent[] = [];
  target.onSyncEvent?.((event: SyncGroupSyncEvent) => { seen.push(event); });
  return seen;
}

function readyEvents(events: SyncGroupSyncEvent[]): SyncGroupSyncEvent[] {
  return events.filter((e) => e.type === 'backend:ready');
}

describe('addBackend 不再阻塞首轮同步', () => {
  it('返回时 firstSync 是 pending，结束后变 done 且只发一次 backend:ready', async () => {
    const label = `gate-ok-${Math.random().toString(36).slice(2, 8)}`;
    const gate = makeGate();
    gates.set(label, gate);

    const repo = await createConfigRepo(`fs-gate-${label}`, { nodeId: 'n-gate-ok' });
    const events = collectEvents(repo);

    // 旧语义（await 首同步）下这行永远等不到：同步第一步就被门闸挂住。
    await repo.addBackend('gate-b1', 'GateRemote', { label });

    expect(repo.getBackendSyncStates().get('gate-b1')?.firstSync?.state).toBe('pending');
    expect(readyEvents(events)).toEqual([]);

    gate.release();
    const [state] = await repo.waitForBackendsReady!('gate-b1');
    expect(state.state).toBe('done');

    const ready = readyEvents(events);
    expect(ready).toHaveLength(1);
    expect(ready[0]).toMatchObject({
      backendId: 'gate-b1',
      groupKind: 'config',
      firstSync: { state: 'done' },
    });
    // 状态位和事件说同一件事，轮询型/晚订阅的消费方也能读到
    expect(repo.getBackendSyncStates().get('gate-b1')?.firstSync).toMatchObject({ state: 'done' });

    await repo.dispose();
  });

  it('首同步整轮失败：状态位记 error、事件照发、watch 仍然打开', async () => {
    const label = `gate-fail-${Math.random().toString(36).slice(2, 8)}`;
    const repo = await createConfigRepo(`fs-gate-${label}`, { nodeId: 'n-gate-fail' });
    const events = collectEvents(repo);

    // 整轮失败在真实世界里来自 pair 本身（例如建对过程中对端被删、实例被释放）：
    // 这里直接把引擎的 sync 换成拒绝，锁定「失败也走事件 + 不关 watch」这条分支。
    const engine = (repo as any).syncEngine;
    const original = engine.sync.bind(engine);
    let calls = 0;
    engine.sync = async () => {
      calls += 1;
      throw new Error('模拟首同步整轮失败');
    };

    try {
      await repo.addBackend('gate-b2', 'GateRemote', { label });
      const [state] = await repo.waitForBackendsReady!('gate-b2');
      expect(calls).toBe(1);
      expect(state.state).toBe('error');
      expect(state.message).toContain('整轮失败');
    } finally {
      engine.sync = original;
    }

    const ready = readyEvents(events);
    expect(ready).toHaveLength(1);
    expect(ready[0].firstSync?.state).toBe('error');

    // 关键：失败不等于「这个后端废了」——watch 必须开着，之后照常轮询。
    const pairId = repo.getBackendSyncStates().get('gate-b2')?.pairId;
    expect(pairId).toBeTruthy();
    expect(repo.getSyncStatuses().get(pairId!)?.watching).toBe(true);

    await repo.dispose();
  });

  it('首同步已经结束时，waitForBackendsReady 回读状态位而不是卡住', async () => {
    const label = `gate-replay-${Math.random().toString(36).slice(2, 8)}`;
    const gate = makeGate();
    gates.set(label, gate);
    const repo = await createConfigRepo(`fs-gate-${label}`, { nodeId: 'n-gate-replay' });
    await repo.addBackend('gate-b3', 'GateRemote', { label });
    gate.release();
    await repo.waitForBackendsReady!('gate-b3');

    const again: BackendFirstSyncState[] = await repo.waitForBackendsReady!('gate-b3');
    expect(again).toEqual([expect.objectContaining({ state: 'done' })]);

    await repo.dispose();
  });
});

describe('数据组的 addBackend 同样走事件', () => {
  it('返回即 pending，结束后 done 且事件的 groupKind 是 data', async () => {
    const label = `gate-data-${Math.random().toString(36).slice(2, 8)}`;
    const gate = makeGate();
    gates.set(label, gate);

    const repo = await createConfigRepo(`fs-gate-${label}`, { nodeId: 'n-gate-data' });
    const group = await repo.createAppDataGroup(`g-${label}`, []);
    const events = collectEvents(group);

    await group.addBackend('data-b1', 'GateRemote', { label });
    expect(group.getBackendSyncStates().get('data-b1')?.firstSync?.state).toBe('pending');

    gate.release();
    const [state] = await group.waitForBackendsReady!('data-b1');
    expect(state.state).toBe('done');

    const ready = readyEvents(events);
    expect(ready).toHaveLength(1);
    expect(ready[0]).toMatchObject({
      backendId: 'data-b1',
      groupKind: 'data',
      firstSync: { state: 'done' },
    });

    await repo.dispose();
  });
});
