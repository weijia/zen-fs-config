import { describe, expect, it } from 'vitest';
import {
  SECRET_HASH_PATTERN,
  SecretFallbackError,
  backendIdFromEntryName,
  hashSecretValue,
  isSecretFallbackError,
  parseSecretRef,
  secretEntryName,
  secretReasonFromError,
  serializeSecretRef,
  vaultKindOf,
  vaultPaths,
  InvalidSecretEntryNameError,
} from '../secret-store';

describe('secret-store 基础件（阶段 1）', () => {
  it('hashSecretValue 是 8 位 hex 的 FNV-1a 32，值变即变', () => {
    const a = hashSecretValue('abc');
    expect(a).toBe('1a47e90b');
    expect(a).toMatch(SECRET_HASH_PATTERN);
    expect(hashSecretValue('abd')).not.toBe(a);
    expect(hashSecretValue('')).toMatch(SECRET_HASH_PATTERN);
    // 中文也稳定（按 code unit 计算，不做归一化）
    expect(hashSecretValue('令牌')).toBe(hashSecretValue('令牌'));
  });

  it('parseSecretRef 只接受形态完整的引用，并把 hash 归一成小写', () => {
    const valid = parseSecretRef({
      vault: '/.config/secrets.kdbx',
      entry: 'backend/gitee-main',
      fields: { token: { hash: '1A47E90B' } },
      updatedAt: 1700000000000,
    });
    expect(valid).toEqual({
      vault: '/.config/secrets.kdbx',
      entry: 'backend/gitee-main',
      fields: { token: { hash: '1a47e90b' } },
      updatedAt: 1700000000000,
    });

    expect(parseSecretRef(null)).toBeNull();
    expect(parseSecretRef('kdbx://x')).toBeNull();
    expect(parseSecretRef({ vault: '/tmp/x.kdbx', entry: 'backend/a', fields: { token: { hash: '1a47e90b' } } })).toBeNull();
    expect(parseSecretRef({ vault: '/.config/secrets.kdbx', entry: 'gitee-main', fields: { token: { hash: '1a47e90b' } } })).toBeNull();
    expect(parseSecretRef({ vault: '/.config/secrets.kdbx', entry: 'backend/a', fields: {} })).toBeNull();
    expect(parseSecretRef({ vault: '/.config/secrets.kdbx', entry: 'backend/a', fields: { token: { hash: 'zzzz' } } })).toBeNull();
    expect(parseSecretRef({ vault: '/.config/secrets.kdbx', entry: 'backend/a', fields: { token: { hash: '1a47e90b' } }, updatedAt: 'now' })).toBeNull();
  });

  it('两个组的 vault 路径固定，并且都要求精确排除前缀', () => {
    expect(vaultPaths('config')).toMatchObject({
      vault: '/.config/secrets.kdbx',
      manifest: '/.config/secrets.kdbx.json',
      blobDir: '/.config/secrets/blobs',
    });
    expect(vaultPaths('data')).toMatchObject({
      vault: '/.meta/secrets.kdbx',
      manifest: '/.meta/secrets.kdbx.json',
      blobDir: '/.meta/secrets/blobs',
    });
    expect(vaultPaths('config').excludePrefixes).toContain('/.config/secrets');
    expect(vaultPaths('data').excludePrefixes).toContain('/.meta/secrets');
    expect(vaultKindOf('/.config/secrets.kdbx')).toBe('config');
    expect(vaultKindOf('/.meta/secrets.kdbx')).toBe('data');
    expect(vaultKindOf('/.config/other.kdbx')).toBeNull();
  });

  it('条目命名固定为 backend/{id}，并能反推', () => {
    expect(secretEntryName('gitee-main')).toBe('backend/gitee-main');
    expect(backendIdFromEntryName('backend/gitee-main')).toBe('gitee-main');
    expect(backendIdFromEntryName('other/gitee-main')).toBeNull();
    expect(() => secretEntryName('a/b')).toThrow(InvalidSecretEntryNameError);
    expect(() => secretEntryName('../evil')).toThrow(InvalidSecretEntryNameError);
  });

  it('provider 错误码按固定表翻译成回退 reason', () => {
    expect(secretReasonFromError({ name: 'SecretStoreError', code: 'ECREDLOCKED' })).toBe('vault-unreadable');
    expect(secretReasonFromError({ name: 'SecretStoreError', code: 'EBADPASS' })).toBe('vault-unreadable');
    expect(secretReasonFromError({ name: 'SecretStoreError', code: 'EVAULTCORRUPT' })).toBe('vault-corrupt');
    expect(secretReasonFromError({ name: 'SecretStoreError', code: 'EKDXUNSUPPORTED' })).toBe('vault-unsupported');
    expect(secretReasonFromError({ name: 'SecretStoreError', code: 'ETIMEOUT' })).toBe('vault-timeout');
    expect(secretReasonFromError({ name: 'SecretStoreError', code: 'EFIELDINVALID' })).toBe('field-invalid');
    expect(secretReasonFromError(new Error('boom'))).toBe('vault-unreadable');
  });

  it('SecretFallbackError 只带定位信息，不带凭据值', () => {
    const planted = 'ghp_SUPERSECRETVALUE';
    const err = new SecretFallbackError({
      reason: 'hash-mismatch',
      field: 'token',
      backendId: 'gitee-main',
      entry: 'backend/gitee-main',
    });
    expect(isSecretFallbackError(err)).toBe(true);
    expect(err.reason).toBe('hash-mismatch');
    expect(err.message).toContain('token');
    expect(err.message).toContain('gitee-main');
    expect(err.message).not.toContain(planted);
  });

  it('serializeSecretRef 字段按名字排序，跨设备字节一致', () => {
    const ref = {
      vault: '/.meta/secrets.kdbx',
      entry: 'backend/webdav-a',
      fields: { token: { hash: 'aaaaaaaa' }, password: { hash: 'bbbbbbbb' } },
    };
    expect(JSON.parse(serializeSecretRef(ref)).fields).toEqual({
      password: { hash: 'bbbbbbbb' },
      token: { hash: 'aaaaaaaa' },
    });
    expect(serializeSecretRef(ref)).toBe(serializeSecretRef({
      vault: ref.vault,
      entry: ref.entry,
      fields: { password: { hash: 'bbbbbbbb' }, token: { hash: 'aaaaaaaa' } },
    }));
  });
});
