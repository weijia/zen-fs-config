/**
 * 「⚠ 未建立同步对」的手动恢复入口（`retryBackend`）。
 *
 * 背景：建对是一次性动作（建实例 → 校验归属 → 建对 → 首同步 → watch），
 * 失败后既不建 pair、也不进同步循环 —— 网络恢复后没有任何东西会再推一次。
 * `retryBackend(id)` 就是那一推。语义锁：
 *  1. 描述符在、但没有 pair（`getBackendSyncStates()[id].pairId` 为空）时，
 *     重试会重新建对并连上；
 *  2. 已有 pair 时是空操作（不重建、不换 pairId）；
 *  3. 描述符不存在 / 本机暂停 → reject，不静默成功、也不偷偷恢复暂停；
 *  4. 重试失败照常把原因写进状态位（UI 才有得显示，用户才有得再点）。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { registerBackend, createBackend } from '../backend-registry';
import { createConfigRepo } from '../config-repo';

const failuresLeft = new Map<string, number>();

beforeAll(() => {
  registerBackend('FlakyRemote', async (options) => {
    const opts = options as { label?: string; failTimes?: number };
    const label = String(opts.label ?? 'default');
    const left = failuresLeft.get(label) ?? (opts.failTimes ?? 0);
    if (left > 0) {
      failuresLeft.set(label, left - 1);
      throw new Error('Failed to fetch');
    }
    return createBackend({ type: 'InMemory', options: { label: `flaky-${label}` } });
  }, {
    type: 'FlakyRemote',
    label: 'Flaky',
    icon: 'F',
    fields: [],
    defaultOptions: {},
    identityFields: ['label'],
  } as any);
});

const unique = (prefix: string) => `${prefix}-${Math.random().toString(36).slice(2, 8)}`;

describe('配置组 retryBackend', () => {
  it('addBackend 建对失败会把原因记进状态位（UI 才有得显示）', async () => {
    const label = unique('cfg-fail');
    const repo = await createConfigRepo(`fs-retry-${label}`, { nodeId: `n-${label}` });

    await expect(
      repo.addBackend('flaky-cfg', 'FlakyRemote', { label, failTimes: 1 }),
    ).rejects.toThrow('Failed to fetch');

    const state = repo.getBackendSyncStates().get('flaky-cfg');
    expect(state?.pairId).toBeUndefined();
    expect(state?.error?.message).toContain('Failed to fetch');

    await repo.dispose();
  });

  it('描述符在、没有 pair 时重试一次连上，再重试是空操作', async () => {
    const label = unique('cfg-retry');
    const repo = await createConfigRepo(`fs-retry-${label}`, { nodeId: `n-${label}` });

    // 造出「描述符已落盘、但本机没有同步对」的状态：和「首轮连不上」后的现场一致。
    const desc = { id: 'flaky-cfg', type: 'FlakyRemote', options: { label } };
    await (repo as any).writeBackendDescriptor(desc);
    (repo as any).backendDescriptorCache.push(desc);
    expect(repo.getBackendSyncStates().get('flaky-cfg')?.pairId).toBeUndefined();

    await repo.retryBackend!('flaky-cfg');
    const ok = repo.getBackendSyncStates().get('flaky-cfg');
    expect(ok?.pairId).toBeTruthy();
    expect(ok?.error).toBeUndefined();

    const pairId = ok!.pairId;
    await repo.retryBackend!('flaky-cfg');
    expect(repo.getBackendSyncStates().get('flaky-cfg')?.pairId).toBe(pairId);

    await repo.dispose();
  });

  it('重试仍失败时把新原因写回状态位并 reject', async () => {
    const label = unique('cfg-still-down');
    const repo = await createConfigRepo(`fs-retry-${label}`, { nodeId: `n-${label}` });

    const desc = { id: 'still-down', type: 'FlakyRemote', options: { label, failTimes: 1 } };
    await (repo as any).writeBackendDescriptor(desc);
    (repo as any).backendDescriptorCache.push(desc);

    await expect(repo.retryBackend!('still-down')).rejects.toThrow('Failed to fetch');
    expect(repo.getBackendSyncStates().get('still-down')?.error?.message).toContain('Failed to fetch');

    await repo.dispose();
  });

  it('描述符不存在时如实报错，不静默成功', async () => {
    const label = unique('cfg-missing');
    const repo = await createConfigRepo(`fs-retry-${label}`, { nodeId: `n-${label}` });
    await expect(repo.retryBackend!('no-such-backend')).rejects.toThrow('没有描述符');
    await repo.dispose();
  });

  it('本机暂停的后端不因重试被悄悄恢复', async () => {
    const label = unique('cfg-paused');
    const repo = await createConfigRepo(`fs-retry-${label}`, { nodeId: `n-${label}` });
    await repo.addBackend('b-paused', 'InMemory', { label: `${label}-inner` });
    await (repo as any).setBackendPaused('b-paused', true);
    await expect(repo.retryBackend!('b-paused')).rejects.toThrow('暂停');
    await repo.dispose();
  });
});

describe('数据组 retryBackend', () => {
  it('描述符在、没有 pair 时重试一次连上', async () => {
    const label = unique('data-retry');
    const repo = await createConfigRepo(`fs-retry-${label}`, { nodeId: `n-${label}` });
    const group = await repo.createAppDataGroup('g-retry', []);
    // 数据组要先有一个后端才会定下 instanceId（决定远端根路径），否则任何后端都接不进来。
    await group.addBackend('base', 'InMemory', { label: `${label}-base` });

    // 同「首轮连不上」的现场：描述符留在组拓扑里，但本机没建成同步对。
    (group as any)._backends.push({
      id: 'flaky-data',
      type: 'FlakyRemote',
      options: { label },
      createdAt: Date.now(),
    });
    expect(group.getBackendSyncStates().get('flaky-data')?.pairId).toBeUndefined();

    await group.retryBackend!('flaky-data');
    const ok = group.getBackendSyncStates().get('flaky-data');
    expect(ok?.pairId).toBeTruthy();
    expect(ok?.error).toBeUndefined();

    await repo.dispose();
  });

  it('重试仍失败时把原因写回状态位并 reject', async () => {
    const label = unique('data-down');
    const repo = await createConfigRepo(`fs-retry-${label}`, { nodeId: `n-${label}` });
    const group = await repo.createAppDataGroup('g-down', []);
    await group.addBackend('base', 'InMemory', { label: `${label}-base` });
    (group as any)._backends.push({
      id: 'still-down',
      type: 'FlakyRemote',
      options: { label, failTimes: 1 },
      createdAt: Date.now(),
    });

    await expect(group.retryBackend!('still-down')).rejects.toThrow('Failed to fetch');
    expect(group.getBackendSyncStates().get('still-down')?.error?.message).toContain('Failed to fetch');

    await repo.dispose();
  });
});
