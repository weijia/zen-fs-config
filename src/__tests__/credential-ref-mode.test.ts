import { describe, it, expect, beforeAll } from 'vitest';
import { createConfigRepo } from '../config-repo';
import { registerBackend, createBackend } from '../backend-registry';

/** 每次构造收到的 options，用来断言「连接时确实拿到了账号」。 */
const seenOptions: Record<string, unknown>[] = [];

beforeAll(() => {
  registerBackend('IndexedDB', async (options) => {
    return createBackend({
      type: 'InMemory',
      options: { label: `mock-idb-${options.storeName ?? Date.now()}` },
    });
  });

  registerBackend('TestCredBackend', async (options) => {
    seenOptions.push({ ...options });
    return createBackend({
      type: 'InMemory',
      options: { label: `cred-${options.repo ?? 'x'}-${options.token ? 'with-token' : 'no-token'}` },
    });
  }, {
    type: 'TestCredBackend',
    label: 'Credential Test',
    icon: '🧪',
    fields: [
      { key: 'token', label: 'Token', type: 'password', required: true },
      { key: 'owner', label: 'Owner', type: 'text', required: true },
      { key: 'repo', label: 'Repo', type: 'text', required: true },
    ],
    identityFields: ['owner', 'repo'],
    defaultOptions: {},
    accountFields: ['token', 'owner'],
  });
});

const ACCOUNT = { token: 'secret-token', owner: 'vivian', repo: 'notes' };

describe('credentialMode: config（数据组后端引用配置组账号）', () => {
  it('落盘的描述符不包含账号字段，连接时从配置组现取', async () => {
    seenOptions.length = 0;
    const repo = await createConfigRepo('test-cred-app1', { nodeId: 'test-node' });
    await repo.addBackend('acct-1', 'TestCredBackend', { ...ACCOUNT });
    const group = await repo.createAppDataGroup('g1', [
      {
        id: 'd1',
        type: 'TestCredBackend',
        options: { repo: 'notes' },
        credentialMode: 'config',
        accountBackendId: 'acct-1',
      },
    ]);

    const raw = await group.fs.promises.readFile('/.meta/backends/d1.json', 'utf8') as string;
    const stored = JSON.parse(raw);
    expect(stored.credentialMode).toBe('config');
    expect(stored.accountBackendId).toBe('acct-1');
    expect(stored.options).toEqual({ repo: 'notes' });
    expect(Object.keys(stored.options)).not.toContain('token');
    expect(Object.keys(stored.options)).not.toContain('owner');

    await group.whenBackendsReady?.();
    const got = seenOptions.find((o) => o.repo === 'notes');
    expect(got).toBeTruthy();
    expect(got!.token).toBe(ACCOUNT.token);
    expect(got!.owner).toBe(ACCOUNT.owner);

    // 引导副本同样不带账号
    const meta = await repo.listAppDataGroups();
    const entry = meta.find((g) => g.id === 'g1');
    expect(entry?.backends?.[0]?.options).toEqual({ repo: 'notes' });

    await repo.dispose();
  });

  it('inline 行为保持不变（账号写在自有 options 里）', async () => {
    const repo = await createConfigRepo('test-cred-app2', { nodeId: 'test-node' });
    const group = await repo.createAppDataGroup('g2', [
      { id: 'd2', type: 'TestCredBackend', options: { ...ACCOUNT } },
    ]);
    const raw = await group.fs.promises.readFile('/.meta/backends/d2.json', 'utf8') as string;
    const stored = JSON.parse(raw);
    expect(stored.credentialMode).toBeUndefined();
    expect(stored.options.token).toBe(ACCOUNT.token);
    await repo.dispose();
  });

  it('找不到账号后端时 fail-closed 且错误里不带凭据值', async () => {
    const repo = await createConfigRepo('test-cred-app3', { nodeId: 'test-node' });
    await expect(
      repo.createAppDataGroup('g3', [
        {
          id: 'd3',
          type: 'TestCredBackend',
          options: { repo: 'notes' },
          credentialMode: 'config',
          accountBackendId: 'missing-acct',
        },
      ]),
    ).rejects.toThrow(/missing-acct/);
    await repo.dispose();
  });

  it('同端点不同账号（Gitee owner 场景）不会被去重合并', async () => {
    const repo = await createConfigRepo('test-cred-app4', { nodeId: 'test-node' });
    await repo.addBackend('acct-a', 'TestCredBackend', { token: 'ta', owner: 'alice', repo: 'notes' });
    await repo.addBackend('acct-b', 'TestCredBackend', { token: 'tb', owner: 'bob', repo: 'notes' });
    const group = await repo.createAppDataGroup('g4', [
      {
        id: 'd-a',
        type: 'TestCredBackend',
        options: { repo: 'notes' },
        credentialMode: 'config',
        accountBackendId: 'acct-a',
      },
      {
        id: 'd-b',
        type: 'TestCredBackend',
        options: { repo: 'notes' },
        credentialMode: 'config',
        accountBackendId: 'acct-b',
      },
    ]);
    expect(group.listDeclaredBackends().map((b) => b.id).sort()).toEqual(['d-a', 'd-b']);
    await repo.dispose();
  });

  it('显式转换：inline → config 后落盘无凭据，config → inline 后凭据落盘', async () => {
    const repo = await createConfigRepo('test-cred-app5', { nodeId: 'test-node' });
    await repo.addBackend('acct-1', 'TestCredBackend', { ...ACCOUNT });
    let group = await repo.createAppDataGroup('g5', [
      { id: 'd5', type: 'TestCredBackend', options: { ...ACCOUNT, repo: 'notes-d5' } },
    ]);
    expect((await repo.getBackends())?.backends.find((b) => b.id === 'acct-1')).toBeTruthy();

    group = await repo.convertAppDataBackendCredentialMode('g5', 'd5', 'config', {
      accountBackendId: 'acct-1',
    });
    const declared = group.listDeclaredBackends().find((b) => b.id === 'd5')!;
    expect(declared.credentialMode).toBe('config');
    expect(declared.accountBackendId).toBe('acct-1');
    expect(Object.keys(declared.options)).not.toContain('token');
    expect(declared.options.repo).toBe('notes-d5');

    group = await repo.convertAppDataBackendCredentialMode('g5', 'd5', 'inline');
    const back = group.listDeclaredBackends().find((b) => b.id === 'd5')!;
    expect(back.credentialMode).toBe('inline');
    expect(back.accountBackendId).toBeUndefined();
    expect(back.options.token).toBe(ACCOUNT.token);
    expect(back.options.owner).toBe(ACCOUNT.owner);

    await repo.dispose();
  });
});
