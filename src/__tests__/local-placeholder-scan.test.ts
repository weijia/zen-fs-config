import { describe, it, expect } from 'vitest';
import { decidePlaceholderScan } from '../local-placeholder-scan';

/**
 * `.keep` / `.mtime` 残留巡检的开关判定。
 *
 * 事实依据：`.keep` 是"存不了空目录"的后端（Git / RemoteStorage）自己的占位
 * 机制，`.mtime` 是它们自己的 sidecar；path-keyed 本地副本库（`IndexedDBPath`）
 * 两者都不写，永远扫不到东西 —— 实测数据组 path 库 3,000 个 key 里 `.keep`
 * 与 `.mtime` 各 0 条。所以这个"历史泄漏清理"只在老布局上保留。
 */

describe('decidePlaceholderScan', () => {
  it('path-keyed 本地库默认不扫', () => {
    expect(decidePlaceholderScan({ primaryType: 'IndexedDBPath' })).toEqual({
      keep: false,
      mtime: false,
    });
  });

  it('老布局默认照扫（历史泄漏可能还在）', () => {
    for (const primaryType of ['IndexedDB', 'Folder', 'InMemory']) {
      expect(decidePlaceholderScan({ primaryType })).toEqual({ keep: true, mtime: true });
    }
  });

  it('scan:true 可以强制扫 path 库（手工兜底）', () => {
    expect(decidePlaceholderScan({ primaryType: 'IndexedDBPath', scan: true })).toEqual({
      keep: true,
      mtime: true,
    });
  });

  it('scan:false 一律不扫', () => {
    expect(decidePlaceholderScan({ primaryType: 'IndexedDB', scan: false })).toEqual({
      keep: false,
      mtime: false,
    });
  });

  it('keep / mtime 可以单独覆盖', () => {
    expect(decidePlaceholderScan({ primaryType: 'IndexedDBPath', keep: true })).toEqual({
      keep: true,
      mtime: false,
    });
    expect(decidePlaceholderScan({ primaryType: 'IndexedDB', mtime: false })).toEqual({
      keep: true,
      mtime: false,
    });
  });
});
