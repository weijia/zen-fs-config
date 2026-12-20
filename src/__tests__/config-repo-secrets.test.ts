/**
 * ConfigRepo 的秘密存储接线：双写、解析优先级、回退留痕、组开关、同步排除。
 *
 * 用内存 provider 替身（不引 kdbx），只验库层是否按阶段 1 的约定接线：
 * - 未注入 provider → 整条链路不介入；
 * - 注入但 `features.secretStore` 关着 → 同样不介入；
 * - 打开后 addBackend → 条目写进库、vault 字节落到 `.config/secrets*`、描述符带 `secretRef`；
 * - 解析时 hash 一致才用库里的值，任何异常都回退明文并留 reason；
 * - 密钥库路径进同步排除表。
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { createConfigRepo } from '../config-repo';
import { registerBackend, createBackend } from '../backend-registry';
import { vaultPaths, hashSecretValue, type SecretRef, type SecretResolution } from '../secret-store';
import { createFakeSecretStore } from './helpers/fake-secret-store';

/** 每次实例化收到的 options —— 用来断言「连接时拿到的是哪一份凭据」。 */
const seen: Record<string, unknown>[] = [];

beforeAll(() => {
  registerBackend('IndexedDB', async (options) => {
    return createBackend({
      type: 'InMemory',
      options: { label: `mock-idb-${options.storeName ?? Date.now()}` },
    });
  });

  registerBackend('VaultDemo', async (options) => {
    seen.push({ ...options });
    return createBackend({
      type: 'InMemory',
      options: { label: `vault-demo-${options.repo ?? 'x'}-${options.password ? 'with-pass' : 'no-pass'}` },
    });
  }, {
    type: 'VaultDemo',
    label: 'Vault Demo',
    icon: '🔐',
    fields: [
      { key: 'password', label: 'Password', type: 'password', required: true },
      { key: 'owner', label: 'Owner', type: 'text', required: true },
      { key: 'repo', label: 'Repo', type: 'text', required: true },
    ],
    identityFields: ['owner', 'repo'],
    defaultOptions: {},
    accountFields: ['password'],
  });
});

const CLEANUPS: Array<() => Promise<void>> = [];

afterEach(async () => {
  seen.length = 0;
  while (CLEANUPS.length) {
    const fn = CLEANUPS.pop()!;
    try { await fn(); } catch { /* best effort */ }
  }
});

function uniqueApp(tag: string): string {
  return `cfg-secret-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

const OPTIONS = { password: 'hunter2', owner: 'vivian', repo: 'notes' };

interface RepoLike {
  addBackend(id: string, type: string, options: Record<string, unknown>): Promise<void>;
  removeBackend(id: string): Promise<void>;
  enableSecretStoreForGroup(enabled?: boolean): Promise<void>;
  disableSecretStoreForGroup(): Promise<void>;
  getSecretResolution(): SecretResolution[];
  backendDescriptorCache: unknown[];
  cachedFS: { readFile(path: string): Promise<Uint8Array> };
  tombstoneExcludePrefixes: string[];
  resolveConfigBackendOptions(desc: unknown): Promise<Record<string, unknown>>;
  dispose(): Promise<void>;
}

async function makeRepo(tag: string, secretStore?: ReturnType<typeof createFakeSecretStore>): Promise<RepoLike> {
  const repo = await createConfigRepo(uniqueApp(tag), {
    nodeId: 'node-a',
    ...(secretStore ? { secretStore } : {}),
  }) as unknown as RepoLike;
  CLEANUPS.push(() => repo.dispose());
  return repo;
}

function descriptorOf(repo: RepoLike, id: string): any {
  return (repo.backendDescriptorCache as any[]).find((b) => b.id === id);
}

function resolutionOf(repo: RepoLike, backendId: string, field: string) {
  return repo.getSecretResolution().find((r) => r.backendId === backendId && r.field === field);
}

describe('ConfigRepo 秘密存储接线', () => {
  it('未注入 provider：addBackend 不产生 secretRef，明文照旧', async () => {
    const repo = await makeRepo('noprovider');
    await repo.addBackend('vault-1', 'VaultDemo', { ...OPTIONS });

    const desc = descriptorOf(repo, 'vault-1');
    expect(desc.secretRef).toBeUndefined();
    expect(desc.options).toMatchObject(OPTIONS);
    // 连接用的是入参明文（阶段 1 明文权威）
    expect(seen.at(-1)?.password).toBe('hunter2');
    expect(repo.getSecretResolution()).toEqual([]);
  });

  it('注入 provider 但本组开关未打开：整条链路不介入', async () => {
    const store = createFakeSecretStore();
    const repo = await makeRepo('switchoff', store);
    await repo.addBackend('vault-2', 'VaultDemo', { ...OPTIONS });

    expect(descriptorOf(repo, 'vault-2').secretRef).toBeUndefined();
    expect(store.raw().size).toBe(0);
    expect(store.exportCount()).toBe(0);
    expect(repo.getSecretResolution()).toEqual([]);
  });

  it('打开本组开关后：条目进库、vault 落盘、描述符带 secretRef', async () => {
    const store = createFakeSecretStore();
    const repo = await makeRepo('switchon', store);

    await repo.enableSecretStoreForGroup();
    await repo.addBackend('vault-3', 'VaultDemo', { ...OPTIONS });

    const desc = descriptorOf(repo, 'vault-3');
    const ref = desc.secretRef as SecretRef;
    expect(ref).toBeTruthy();
    expect(ref.vault).toBe(vaultPaths('config').vault);
    expect(ref.entry).toBe('backend/vault-3');
    expect(ref.fields.password.hash).toBe(hashSecretValue('hunter2'));
    // 明文仍在（阶段 1 不删明文）
    expect(desc.options.password).toBe('hunter2');

    // 条目内容与库字节落盘（manifest 是唯一提交点）
    expect(store.raw().get('backend/vault-3')?.fields.password).toBe('hunter2');
    const manifest = await repo.cachedFS.readFile(vaultPaths('config').manifest);
    expect(new TextDecoder().decode(manifest)).toContain('"version"');

    // 双写时记录的解析结果：来源是库
    expect(resolutionOf(repo, 'vault-3', 'password')?.source).toBe('kdbx');

    // 清单是权威：secretRef 必须真的落进 `.meta/backends.manifest.json`，
    // 否则换设备/重载后「密钥在哪一条」就丢了。
    const manifestBytes = await repo.cachedFS.readFile('/.meta/backends.manifest.json');
    expect(new TextDecoder().decode(manifestBytes)).toContain('"secretRef"');
  });

  it('解析走库：hash 一致时用库里的值', async () => {
    const store = createFakeSecretStore();
    const repo = await makeRepo('resolve', store);
    await repo.enableSecretStoreForGroup();
    await repo.addBackend('vault-4', 'VaultDemo', { ...OPTIONS });

    const resolved = await repo.resolveConfigBackendOptions(descriptorOf(repo, 'vault-4'));
    expect(resolved.password).toBe('hunter2');
    expect(resolutionOf(repo, 'vault-4', 'password')).toMatchObject({
      source: 'kdbx',
      backendId: 'vault-4',
      field: 'password',
    });
  });

  it('库被改过（hash 不一致）：回退明文并留 reason，不带值', async () => {
    const store = createFakeSecretStore();
    const repo = await makeRepo('fallback', store);
    await repo.enableSecretStoreForGroup();
    await repo.addBackend('vault-5', 'VaultDemo', { ...OPTIONS });

    // 模拟「库里那份被换掉了」
    await store.putEntry('backend/vault-5', { password: 'tampered' });

    const resolved = await repo.resolveConfigBackendOptions(descriptorOf(repo, 'vault-5'));
    expect(resolved.password).toBe('hunter2');
    expect(resolutionOf(repo, 'vault-5', 'password')).toMatchObject({
      source: 'inline',
      reason: 'hash-mismatch',
    });
    const dump = JSON.stringify(repo.getSecretResolution());
    expect(dump).not.toContain('tampered');
    expect(dump).not.toContain('hunter2');
  });

  it('provider 写失败：addBackend 仍成功，不写 secretRef，回退留痕', async () => {
    const store = createFakeSecretStore({ throwOnPut: 'ECREDLOCKED' });
    const repo = await makeRepo('putfail', store);
    await repo.enableSecretStoreForGroup();

    await repo.addBackend('vault-6', 'VaultDemo', { ...OPTIONS });

    expect(descriptorOf(repo, 'vault-6').secretRef).toBeUndefined();
    expect(seen.at(-1)?.password).toBe('hunter2');
    const entry = repo.getSecretResolution().find((r) => r.backendId === 'vault-6');
    expect(entry).toMatchObject({ source: 'inline', reason: 'vault-unreadable' });
  });

  it('关掉开关后不再双写（KDBX 里已有条目保留）', async () => {
    const store = createFakeSecretStore();
    const repo = await makeRepo('toggle', store);
    await repo.enableSecretStoreForGroup();
    await repo.addBackend('vault-7', 'VaultDemo', { ...OPTIONS });
    expect(store.raw().has('backend/vault-7')).toBe(true);

    await repo.disableSecretStoreForGroup();
    await repo.addBackend('vault-8', 'VaultDemo', { ...OPTIONS, owner: 'vivian2' });

    expect(descriptorOf(repo, 'vault-8').secretRef).toBeUndefined();
    expect(store.raw().has('backend/vault-8')).toBe(false);
    expect(store.raw().has('backend/vault-7')).toBe(true);
  });

  it('库里被直接改过（条目比 ref 新）→ 回退明文并标 vault-ahead', async () => {
    // 条目时间戳用「未来时间」，模拟另一台设备只写了 KDBX / 有人手工编辑了库：
    // 明文才是阶段 1 的权威，这份改动会被忽略，但必须留常驻提示（S30，唯一有损场景）。
    const store = createFakeSecretStore({ now: () => Date.now() + 60_000 });
    const repo = await makeRepo('vault-ahead', store);
    await repo.enableSecretStoreForGroup();
    await repo.addBackend('vault-11', 'VaultDemo', { ...OPTIONS });

    await store.putEntry('backend/vault-11', { password: 'edited-in-vault' });

    const resolved = await repo.resolveConfigBackendOptions(descriptorOf(repo, 'vault-11'));
    expect(resolved.password).toBe('hunter2');
    expect(resolutionOf(repo, 'vault-11', 'password')).toMatchObject({
      source: 'inline',
      reason: 'vault-ahead',
    });
  });

  it('密钥库路径进配置组同步排除表', async () => {
    const repo = await makeRepo('exclusions');
    for (const prefix of vaultPaths('config').excludePrefixes) {
      expect(repo.tombstoneExcludePrefixes).toContain(prefix);
    }
  });

  it('删后端：KDBX 条目软删（保留字段 + deletedAt），描述符与条目解耦', async () => {
    const store = createFakeSecretStore();
    const repo = await makeRepo('remove-soft', store);
    await repo.enableSecretStoreForGroup();
    await repo.addBackend('vault-9', 'VaultDemo', { ...OPTIONS });
    expect(store.raw().get('backend/vault-9')?.fields.password).toBe('hunter2');

    const exportsBefore = store.exportCount();
    await repo.removeBackend('vault-9');

    // 软删而不是硬删：字段还在，只多 deletedAt。
    const entry = store.raw().get('backend/vault-9');
    expect(entry).toBeTruthy();
    expect(entry?.fields.password).toBe('hunter2');
    expect(entry?.deletedAt).toBeGreaterThan(0);
    // 删完要重推一次 vault（别的副本上那份还标着「未删」）。
    expect(store.exportCount()).toBeGreaterThan(exportsBefore);
    // 描述符没了，但库里不产生空库 / 抛错。
    expect(descriptorOf(repo, 'vault-9')).toBeUndefined();
  });

  it('删后端时 provider 抛错：removeBackend 仍然成功（库的问题不能挡住删后端）', async () => {
    const store = createFakeSecretStore();
    const repo = await makeRepo('remove-fail', store);
    await repo.enableSecretStoreForGroup();
    await repo.addBackend('vault-10', 'VaultDemo', { ...OPTIONS });

    // 让 getEntry 抛「库没解锁」
    (store as any).getEntry = async () => {
      const err = new Error('locked');
      (err as any).code = 'ECREDLOCKED';
      throw err;
    };
    await expect(repo.removeBackend('vault-10')).resolves.toBeUndefined();
    expect(store.raw().get('backend/vault-10')?.deletedAt).toBeUndefined();
    expect(descriptorOf(repo, 'vault-10')).toBeUndefined();
  });
});
