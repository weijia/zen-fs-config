import { describe, it, expect, beforeAll } from 'vitest';
import { createConfigRepo } from '../config-repo';
import { registerBackend, createBackend } from '../backend-registry';

/** 每次构造收到的 options，用来断言「重连时确实拿到了新账号」。 */
const seenOptions: Record<string, unknown>[] = [];

beforeAll(() => {
  registerBackend('IndexedDB', async (options) => {
    return createBackend({
      type: 'InMemory',
      options: { label: `mock-idb-${options.storeName ?? Date.now()}` },
    });
  });

  registerBackend('TestRefreshBackend', async (options) => {
    seenOptions.push({ ...options });
    return createBackend({
      type: 'InMemory',
      options: { label: `refresh-${options.repo ?? 'x'}-${options.token ? 'with-token' : 'no-token'}` },
    });
  }, {
    type: 'TestRefreshBackend',
    label: 'Refresh Test',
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

const ACCOUNT = { token: 'token-v1', owner: 'vivian', repo: 'notes' };

describe('引用账号变更后的 stale 检测与显式刷新', () => {
  it('账号变更后报告 stale，refresh 后用上新账号；无变更时不误报', async () => {
    seenOptions.length = 0;
    const repo = await createConfigRepo('test-refresh-app1', { nodeId: 'test-node' });
    await repo.addBackend('acct-1', 'TestRefreshBackend', { ...ACCOUNT });
    const group = await repo.createAppDataGroup('g1', [
      {
        id: 'd1',
        type: 'TestRefreshBackend',
        options: { repo: 'notes' },
        credentialMode: 'config',
        accountBackendId: 'acct-1',
      },
    ]);
    await group.whenBackendsReady?.();

    const initial = seenOptions.find((o) => o.repo === 'notes' && o.token === 'token-v1');
    expect(initial).toBeTruthy();

    // 刚连上、账号没变：不应报告 stale
    expect(await repo.getAppDataGroupCredentialStaleness('g1')).toEqual([]);

    await repo.replaceBackend('acct-1', 'TestRefreshBackend', { ...ACCOUNT, token: 'token-v2' });

    const stale = await repo.getAppDataGroupCredentialStaleness('g1');
    expect(stale.map((s) => s.backendId)).toEqual(['d1']);
    // 报告里不能出现凭据值
    expect(JSON.stringify(stale)).not.toContain('token-v2');

    const result = await repo.refreshAppDataGroupCredentials('g1');
    expect(result.refreshed).toEqual(['d1']);
    expect(seenOptions.some((o) => o.repo === 'notes' && o.token === 'token-v2')).toBe(true);
    expect(await repo.getAppDataGroupCredentialStaleness('g1')).toEqual([]);

    await repo.dispose();
  });

  it('账号被删掉后 stale 报告「无法解析」，refresh fail-closed 不拆旧连接', async () => {
    const repo = await createConfigRepo('test-refresh-app2', { nodeId: 'test-node' });
    await repo.addBackend('acct-2', 'TestRefreshBackend', { ...ACCOUNT, repo: 'notes2' });
    const group = await repo.createAppDataGroup('g2', [
      {
        id: 'd2',
        type: 'TestRefreshBackend',
        options: { repo: 'notes2' },
        credentialMode: 'config',
        accountBackendId: 'acct-2',
      },
    ]);
    await group.whenBackendsReady?.();

    await repo.removeBackend('acct-2');

    const stale = await repo.getAppDataGroupCredentialStaleness('g2');
    expect(stale).toHaveLength(1);
    expect(stale[0].reason).toContain('无法解析');

    await expect(repo.refreshAppDataGroupCredentials('g2')).rejects.toThrow(/acct-2/);
    // 旧连接仍在（fail-closed 不拆）
    expect(group.getBackendSyncStates().get('d2')?.pairId).toBeTruthy();

    await repo.dispose();
  });
});

describe('批量转换凭证来源', () => {
  it('全部转引用：同类型账号后端唯一时自动配对；再全部转回 inline', async () => {
    const repo = await createConfigRepo('test-refresh-app3', { nodeId: 'test-node' });
    await repo.addBackend('acct-3', 'TestRefreshBackend', { ...ACCOUNT, repo: 'notes3' });
    await repo.createAppDataGroup('g3', [
      { id: 'd3a', type: 'TestRefreshBackend', options: { ...ACCOUNT, repo: 'notes3-a' } },
      { id: 'd3b', type: 'TestRefreshBackend', options: { ...ACCOUNT, repo: 'notes3-b' } },
    ]);

    const toConfig = await repo.convertAppDataGroupCredentialMode('g3', 'config');
    expect(toConfig.converted.sort()).toEqual(['d3a', 'd3b']);
    expect(toConfig.skipped).toEqual([]);

    const group = await repo.getAppDataGroup('g3');
    for (const b of group.listDeclaredBackends()) {
      expect(b.credentialMode).toBe('config');
      expect(Object.keys(b.options)).not.toContain('token');
    }

    const toInline = await repo.convertAppDataGroupCredentialMode('g3', 'inline');
    expect(toInline.converted.sort()).toEqual(['d3a', 'd3b']);
    const afterInline = await repo.getAppDataGroup('g3');
    for (const b of afterInline.listDeclaredBackends()) {
      expect(b.credentialMode).toBe('inline');
      expect(b.options.token).toBe(ACCOUNT.token);
    }

    await repo.dispose();
  });

  it('同类型账号后端有多个且未指定映射时跳过并给出原因', async () => {
    const repo = await createConfigRepo('test-refresh-app4', { nodeId: 'test-node' });
    await repo.addBackend('acct-4a', 'TestRefreshBackend', { ...ACCOUNT, token: 'ta', repo: 'notes4' });
    await repo.addBackend('acct-4b', 'TestRefreshBackend', { ...ACCOUNT, token: 'tb', repo: 'notes4-alt' });
    await repo.createAppDataGroup('g4', [
      { id: 'd4', type: 'TestRefreshBackend', options: { ...ACCOUNT, repo: 'notes4-d' } },
    ]);

    const result = await repo.convertAppDataGroupCredentialMode('g4', 'config');
    expect(result.converted).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].backendId).toBe('d4');
    expect(result.skipped[0].reason).toContain('accountBackendIdByType');

    const explicit = await repo.convertAppDataGroupCredentialMode('g4', 'config', {
      accountBackendIdByType: { TestRefreshBackend: 'acct-4b' },
    });
    expect(explicit.converted).toEqual(['d4']);
    await repo.dispose();
  });
});
