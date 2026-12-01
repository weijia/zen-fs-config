import { describe, it, expect } from 'vitest';
import {
  hasBackend,
  listBackends,
  getBackendMetadata,
  createBackend,
  registerWebdavBackend,
} from '../backend-registry';

/**
 * WebDAV 核心预注册（FR6）
 *
 * `zen-fs-webdav` 是可选 peer 依赖：未安装时 `type: 'WebDAV'` 依然应当被
 * 注册（开箱即用），只有在真正 `createBackend()` 时才给出清晰的安装提示。
 */
describe('WebDAV core pre-registration', () => {
  it('FR6.1: WebDAV is registered out of the box', () => {
    expect(hasBackend('WebDAV')).toBe(true);
    expect(listBackends()).toContain('WebDAV');
  });

  it('FR6.3: WebDAV metadata is available for dynamic UI forms', () => {
    const meta = getBackendMetadata('WebDAV');
    expect(meta).toBeDefined();
    expect(meta?.type).toBe('WebDAV');
    const keys = (meta?.fields ?? []).map(f => f.key);
    expect(keys).toContain('baseUrl');
    expect(keys).toContain('username');
    expect(keys).toContain('password');
    expect(keys).toContain('token');
    // baseUrl 必填
    expect(meta?.fields.find(f => f.key === 'baseUrl')?.required).toBe(true);
    // 默认选项齐备，UI 表单可直接初始化
    expect(meta?.defaultOptions).toMatchObject({ baseUrl: '', username: '', password: '', token: '' });
  });

  it('FR6.3b: accountFields / identityFields are declared', () => {
    const meta = getBackendMetadata('WebDAV');
    expect(meta?.accountFields ?? []).toEqual(expect.arrayContaining(['username', 'password', 'token']));
    // identity = endpoint：同一 URL 视为同一副本
    expect(meta?.identityFields).toEqual(['baseUrl']);
  });

  it('FR6.4: unloadable zen-fs-webdav yields a clear hint (incl. bundler subpath)', async () => {
    // 本仓库开发依赖里装了 zen-fs-webdav，因此这里用「loader 必然失败」来模拟
    // 未安装 / 打包器解析失败两种情况：错误信息必须点名包名并给出可操作建议。
    registerWebdavBackend(async () => {
      throw new TypeError('Failed to resolve module specifier "zen-fs-webdav"');
    });
    try {
      await expect(
        createBackend({ type: 'WebDAV', options: { baseUrl: 'https://dav.example.com/' } }),
      ).rejects.toThrow(/zen-fs-webdav/);
      await expect(
        createBackend({ type: 'WebDAV', options: { baseUrl: 'https://dav.example.com/' } }),
      ).rejects.toThrow(/zen-fs-config\/backends\/webdav/);
    } finally {
      // 还原内置懒加载，避免污染同进程内的其它用例
      registerWebdavBackend();
    }
  });

  it('FR6.4b: other backends remain unaffected', () => {
    expect(hasBackend('InMemory')).toBe(true);
    expect(hasBackend('IndexedDB')).toBe(true);
    expect(hasBackend('GitHub')).toBe(true);
    expect(hasBackend('Gitee')).toBe(true);
    expect(hasBackend('RemoteStorage')).toBe(true);
  });
});
