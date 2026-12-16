import { describe, expect, it } from 'vitest';
import {
  getSecretFields,
  registerGithubBackend,
  registerRemoteStorageBackend,
  registerWebdavBackend,
} from '../backend-registry';
import { hashSecretValue, isSecretFallbackError, type SecretFallbackState } from '../secret-store';
import { dualWriteSecretOptions, resolveSecretOptions } from '../secret-resolve';
import type { BackendDescriptor } from '../types';
import { createFakeSecretStore } from './helpers/fake-secret-store';

// 只需要 metadata（字段类型 / accountFields），后端实现加载器给个永不调用的桩。
const unusedLoader = () => Promise.reject(new Error('unused backend module loader'));
registerGithubBackend(unusedLoader);
registerWebdavBackend(unusedLoader);
registerRemoteStorageBackend(unusedLoader);

const rawDescriptor = (overrides: Partial<BackendDescriptor> = {}): BackendDescriptor => ({
  id: 'b1',
  type: 'GitHub',
  options: { owner: 'weijia', repo: 'demo', token: 'secret-value' },
  ...overrides,
});

describe('getSecretFields：只挑密钥字段', () => {
  it('github / webdav / remotestorage 各自只取 password 型账号字段', () => {
    expect(getSecretFields('GitHub')).toEqual(['token']);
    expect(getSecretFields('WebDAV')).toEqual(['password', 'token']);
    expect(getSecretFields('RemoteStorage')).toEqual(['token']);
    // InMemory 后端没有密钥字段
    expect(getSecretFields('InMemory')).toEqual([]);
  });
});

describe('resolveSecretOptions：读取有条件优先', () => {
  it('没有 secretRef 时按 not-migrated 回退，值沿用明文', async () => {
    const fallbacks: SecretFallbackState[] = [];
    const store = createFakeSecretStore();
    const result = await resolveSecretOptions(
      { secretStore: store, vaultKind: 'config', onFallback: (r) => fallbacks.push({ field: r.field, reason: r.reason, timestamp: r.timestamp }) },
      rawDescriptor(),
    );
    expect(result.options.token).toBe('secret-value');
    expect(result.resolutions).toHaveLength(1);
    expect(result.resolutions[0]).toMatchObject({ field: 'token', source: 'inline', reason: 'not-migrated' });
    expect(fallbacks[0].reason).toBe('not-migrated');
  });

  it('双写后解析走 kdbx，且改写入参不污染原始 descriptor', async () => {
    const store = createFakeSecretStore();
    const descriptor = rawDescriptor();
    const writes = await dualWriteSecretOptions({ secretStore: store, vaultKind: 'config' }, descriptor);

    expect(writes.descriptor.secretRef?.entry).toBe('backend/b1');
    expect(writes.descriptor.secretRef?.vault).toBe('/.config/secrets.kdbx');
    expect(writes.descriptor.secretRef?.fields.token.hash).toBe(hashSecretValue('secret-value'));

    const resolved = await resolveSecretOptions({ secretStore: store, vaultKind: 'config' }, writes.descriptor);
    expect(resolved.resolutions[0]).toMatchObject({ field: 'token', source: 'kdbx', entry: 'backend/b1' });
    expect(resolved.options.token).toBe('secret-value');
    // 原始对象未被改写
    expect(descriptor.options.token).toBe('secret-value');
    expect(descriptor.secretRef).toBeUndefined();
  });

  it('明文改过（hash 不一致）→ 用明文并记 hash-mismatch', async () => {
    const store = createFakeSecretStore();
    const descriptor = rawDescriptor();
    const writes = await dualWriteSecretOptions({ secretStore: store, vaultKind: 'config' }, descriptor);

    const changed = { ...writes.descriptor, options: { ...writes.descriptor.options, token: 'rotated-value' } };
    const resolved = await resolveSecretOptions({ secretStore: store, vaultKind: 'config' }, changed);
    expect(resolved.options.token).toBe('rotated-value');
    expect(resolved.resolutions[0]).toMatchObject({ source: 'inline', reason: 'hash-mismatch' });
  });

  it('条目被删 → entry-missing；条目字段为空 → field-empty', async () => {
    const store = createFakeSecretStore({ entries: { 'backend/b1': { token: 'secret-value' } } });
    const descriptor = rawDescriptor({
      secretRef: {
        vault: '/.config/secrets.kdbx',
        entry: 'backend/b1',
        fields: { token: { hash: hashSecretValue('secret-value') } },
      },
    });

    const emptyStore = createFakeSecretStore();
    const missing = await resolveSecretOptions({ secretStore: emptyStore, vaultKind: 'config' }, descriptor);
    expect(missing.resolutions[0].reason).toBe('entry-missing');
    expect(missing.options.token).toBe('secret-value');

    const emptyFieldStore = createFakeSecretStore({ entries: { 'backend/b1': { token: '' } } });
    const empty = await resolveSecretOptions({ secretStore: emptyFieldStore, vaultKind: 'config' }, descriptor);
    expect(empty.resolutions[0].reason).toBe('field-empty');
  });

  it('provider 抛 ECREDLOCKED → vault-unreadable，仍可用明文', async () => {
    const store = createFakeSecretStore({ throwOnGet: 'ECREDLOCKED' });
    const descriptor = rawDescriptor({
      secretRef: {
        vault: '/.config/secrets.kdbx',
        entry: 'backend/b1',
        fields: { token: { hash: hashSecretValue('secret-value') } },
      },
    });
    const resolved = await resolveSecretOptions({ secretStore: store, vaultKind: 'config' }, descriptor);
    expect(resolved.resolutions[0]).toMatchObject({ source: 'inline', reason: 'vault-unreadable' });
    expect(resolved.options.token).toBe('secret-value');
  });

  it('库里值与明文值不一致 → hash-mismatch（不静默用库）', async () => {
    const store = createFakeSecretStore({ entries: { 'backend/b1': { token: 'other-value' } } });
    const descriptor = rawDescriptor({
      secretRef: {
        vault: '/.config/secrets.kdbx',
        entry: 'backend/b1',
        fields: { token: { hash: hashSecretValue('secret-value') } },
      },
    });
    const resolved = await resolveSecretOptions({ secretStore: store, vaultKind: 'config' }, descriptor);
    expect(resolved.resolutions[0]).toMatchObject({ source: 'inline', reason: 'hash-mismatch' });
    expect(resolved.options.token).toBe('secret-value');
  });

  it('strict 模式下任何回退都抛 ESECRETFALLBACK，且消息不含值', async () => {
    const store = createFakeSecretStore();
    try {
      await resolveSecretOptions({ secretStore: store, vaultKind: 'config', strict: true }, rawDescriptor());
      throw new Error('should not reach');
    } catch (err) {
      expect(isSecretFallbackError(err)).toBe(true);
      const message = (err as Error).message;
      expect(message).toContain('not-migrated');
      expect(message).toContain('token');
      expect(message).not.toContain('secret-value');
    }
  });

  it('未注入 provider 时完全不介入（不回退、不留痕）', async () => {
    const fallbacks: unknown[] = [];
    const result = await resolveSecretOptions(
      { vaultKind: 'config', onFallback: (r) => fallbacks.push(r) },
      rawDescriptor(),
    );
    expect(result.options).toEqual({ owner: 'weijia', repo: 'demo', token: 'secret-value' });
    expect(result.resolutions).toEqual([]);
    expect(fallbacks).toEqual([]);
  });

  it('secretRef 形态非法 → unexpected-ref', async () => {
    const store = createFakeSecretStore({
      entries: { 'backend/b1': { token: 'secret-value' } },
    });
    const descriptor = rawDescriptor({ secretRef: { vault: '/etc/passwd', entry: 'backend/b1', fields: {} } });
    const resolved = await resolveSecretOptions({ secretStore: store, vaultKind: 'config' }, descriptor);
    expect(resolved.resolutions[0].reason).toBe('unexpected-ref');
  });
});

describe('dualWriteSecretOptions：双写与提交顺序', () => {
  it('vault 提交失败时不写 secretRef，并记 vault-write-failed', async () => {
    const store = createFakeSecretStore();
    const fallbacks: string[] = [];
    const result = await dualWriteSecretOptions(
      {
        secretStore: store,
        vaultKind: 'data',
        onFallback: (r) => fallbacks.push(r.reason),
        commitVault: async () => ({ committed: [], stale: [{ id: 'a', code: 'manifest-write-failed' }] }),
      },
      rawDescriptor(),
    );
    expect(result.descriptor.secretRef).toBeUndefined();
    expect(fallbacks).toEqual(['vault-write-failed']);
  });

  it('提交成功时 secretRef 指向 data 组路径；没有密钥字段描述符原样返回', async () => {
    const store = createFakeSecretStore();
    const ok = await dualWriteSecretOptions(
      { secretStore: store, vaultKind: 'data', commitVault: async () => ({ committed: ['a'] }) },
      rawDescriptor(),
    );
    expect(ok.descriptor.secretRef?.vault).toBe('/.meta/secrets.kdbx');
    expect(ok.resolutions.map((r) => r.field)).toEqual(['token']);

    const plain = await dualWriteSecretOptions(
      { secretStore: store, vaultKind: 'data' },
      rawDescriptor({ type: 'InMemory', options: { label: 'x' } }),
    );
    expect(plain.descriptor.secretRef).toBeUndefined();
    expect(plain.descriptor).toBeDefined();
  });

  it('第二次写同样的明文是幂等的：库不变、不导出字节', async () => {
    const store = createFakeSecretStore();
    const deps = { secretStore: store, vaultKind: 'config' as const, now: () => 5000 };
    await dualWriteSecretOptions(deps, rawDescriptor());
    const exportsAfterFirst = store.exportCount();
    await dualWriteSecretOptions(deps, rawDescriptor());
    expect(store.exportCount()).toBe(exportsAfterFirst + 1); // 只多读一次，仍然是 null
    expect(store.raw().get('backend/b1')?.fields.token).toBe('secret-value');
  });

  it('写条目时保留条目里其它已存在字段（不因只给了 token 就删掉别的）', async () => {
    const store = createFakeSecretStore({ entries: { 'backend/b1': { token: 'old', password: 'keep-me' } } });
    await dualWriteSecretOptions({ secretStore: store, vaultKind: 'config' }, rawDescriptor());
    const fields = store.raw().get('backend/b1')?.fields ?? {};
    expect(fields.password).toBe('keep-me');
    expect(fields.token).toBe('secret-value');
  });
});
