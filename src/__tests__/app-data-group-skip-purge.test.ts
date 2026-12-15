import { describe, it, expect, vi, beforeAll } from 'vitest';
import { registerBackend, createBackend } from '../backend-registry';

/**
 * 数据组构造时是否还跑"历史泄漏巡检"。
 *
 * 目的：证明确实有一条路径完全不扫本地树（否则每次刷新都会白扫
 * readdir + stat 几千次），并且这个开关是从 CreateConfigRepoOptions 一路
 * 传到数据组构造点的，不是只写在某个函数里没人用。
 */

const purgeCalls = { keep: 0, mtime: 0 };

vi.mock('../keep-cleanup', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../keep-cleanup')>();
  return {
    ...actual,
    purgeKeepFiles: async () => {
      purgeCalls.keep += 1;
      return { scanned: 0, removed: [], failed: [] };
    },
  };
});

vi.mock('../mtime-cleanup', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../mtime-cleanup')>();
  return {
    ...actual,
    purgeMtimeSidecars: async () => {
      purgeCalls.mtime += 1;
      return { scanned: 0, removed: [], failed: [] };
    },
  };
});

const { createConfigRepo } = await import('../config-repo');

beforeAll(() => {
  registerBackend('IndexedDB', async (options) => {
    return createBackend({
      type: 'InMemory',
      options: { label: `mock-idb-${options.storeName ?? Date.now()}-${Math.random()}` },
    });
  });
});

function resetCalls() {
  purgeCalls.keep = 0;
  purgeCalls.mtime = 0;
}

describe('数据组启动时的残留巡检开关', () => {
  it('默认下数据组仍扫一遍（老布局兜底）', async () => {
    const repo = await createConfigRepo('test-scan-default', { nodeId: 'node-scan-1' });
    resetCalls();

    await repo.createAppDataGroup('g-default', [
      { id: 'b1', type: 'InMemory', options: { label: 'scan-b1' } },
    ]);

    expect(purgeCalls.keep).toBeGreaterThan(0);
    expect(purgeCalls.mtime).toBeGreaterThan(0);
    await repo.dispose();
  });

  it('scanLocalPlaceholders: false 时数据组一次都不扫', async () => {
    const repo = await createConfigRepo('test-scan-off', {
      nodeId: 'node-scan-2',
      scanLocalPlaceholders: false,
    });
    resetCalls();

    await repo.createAppDataGroup('g-off', [
      { id: 'b1', type: 'InMemory', options: { label: 'scan-b2' } },
    ]);

    expect(purgeCalls.keep).toBe(0);
    expect(purgeCalls.mtime).toBe(0);
    await repo.dispose();
  });
});
