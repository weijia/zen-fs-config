/**
 * 增量快照方法的透传。
 *
 * 教训（真实数据）：`backendToSyncableFS` 只转发白名单方法，`getRev`/
 * `readChangesSince`/`readAux`/`writeAux` 一旦漏掉，zen-fs-sync 就认为本地后端
 * 「不支持增量」，每轮同步仍然把 2,650 个文件全量 stat 一遍（实测每轮
 * 350 readdir + 5,650 stat），任何上层优化都不会生效。
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('@zenfs/core', () => ({
  resolveMountConfig: vi.fn(),
  InMemory: class FakeInMemory {},
}));

import { backendToSyncableFS } from '../adapters';
import { wrapWithCache } from '../cache-wrapper';

function fakeLocalBackend() {
  return {
    async readdir() {
      return [];
    },
    async readFile() {
      return new Uint8Array();
    },
    async writeFile() {},
    async unlink() {},
    async stat() {
      return { mode: 0o100644, size: 0, mtimeMs: 0 };
    },
    async mkdir() {},
    async exists() {
      return false;
    },
    getRev: () => 42,
    readChangesSince: (rev: number) => ({ rev: 43, paths: [`/p${rev}`], truncated: false }),
    readAux: (key: string) => ({ key }),
    writeAux: (key: string, value: unknown) => ({ key, value }),
  } as any;
}

describe('增量快照方法的透传', () => {
  it('backendToSyncableFS 转发 getRev / readChangesSince / readAux / writeAux', async () => {
    const syncable: any = backendToSyncableFS(fakeLocalBackend(), 'local');
    expect(typeof syncable.getRev).toBe('function');
    expect(await syncable.getRev()).toBe(42);
    expect(await syncable.readChangesSince(1)).toEqual({ rev: 43, paths: ['/p1'], truncated: false });
    expect(await syncable.readAux('k')).toEqual({ key: 'k' });
    expect(await syncable.writeAux('k', 1)).toEqual({ key: 'k', value: 1 });
  });

  it('后端没有这些方法时不伪造（远端后端不该出现）', () => {
    const plain: any = {
      async readdir() {
        return [];
      },
      async readFile() {
        return new Uint8Array();
      },
      async writeFile() {},
      async unlink() {},
      async stat() {
        return { mode: 0o100644, size: 0, mtimeMs: 0 };
      },
      async mkdir() {},
      async exists() {
        return false;
      },
    };
    const syncable: any = backendToSyncableFS(plain, 'remote');
    expect(syncable.getRev).toBeUndefined();
    expect(syncable.readChangesSince).toBeUndefined();
    expect(syncable.readAux).toBeUndefined();
    expect(syncable.writeAux).toBeUndefined();
  });

  it('wrapWithCache 也不吞掉这四个方法', async () => {
    const backend = fakeLocalBackend();
    const wrapped: any = wrapWithCache(backend, 'test', {
      storeType: 'MemoryCacheStore',
    } as any);
    expect(typeof wrapped.getRev).toBe('function');
    expect(await wrapped.getRev()).toBe(42);
    expect(await wrapped.readChangesSince(2)).toEqual({ rev: 43, paths: ['/p2'], truncated: false });
    expect(await wrapped.readAux('x')).toEqual({ key: 'x' });
  });
});
