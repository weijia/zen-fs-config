/**
 * 数据组后端的秘密解析（只读）：描述符带合法 `secretRef` 时才从库里取值。
 *
 * 覆盖三件事：
 * - 没有 `secretRef` → 一次都不碰库（不给每个数据后端刷 `not-migrated`）；
 * - `secretRef` 合法且 hash 一致 → 用库里的值（`source: 'kdbx'`），明文仍留在 options 副本里；
 * - 库里被改过 → `hash-mismatch` 回退明文，解析快照里能看到 reason。
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { createConfigRepo } from '../config-repo';
import { registerBackend, createBackend } from '../backend-registry';
import { vaultPaths, hashSecretValue, type SecretResolution } from '../secret-store';
import { createFakeSecretStore } from './helpers/fake-secret-store';

const seen: Record<string, unknown>[] = [];

beforeAll(() => {
  registerBackend('IndexedDB', async (options) => {
    return createBackend({
      type: 'InMemory',
      options: { label: `mock-idb-${options.storeName ?? Date.now()}` },
    });
  });

  registerBackend('DataVaultDemo', async (options) => {
    seen.push({ ...options });
    return createBackend({
      type: 'InMemory',
      options: { label: `data-vault-${options.repo ?? 'x'}` },
    });
  }, {
    type: 'DataVaultDemo',
    label: 'Data Vault Demo',
    icon: '🗄️',
    fields: [
      { key: 'password', label: 'Password', type: 'password', required: true },
      { key: 'repo', label: 'Repo', type: 'text', required: true },
    ],
    identityFields: ['repo'],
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
  return `data-secret-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

interface RepoLike {
  resolveAppDataBackendOptions(desc: unknown): Promise<Record<string, unknown>>;
  getSecretResolution(): SecretResolution[];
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

const PLACE = 'backend/data-vault-1';
const OPTIONS = { password: 'hunter2', repo: 'notes' };

function descriptor(ref?: unknown): any {
  return {
    id: 'data-1',
    type: 'DataVaultDemo',
    options: { ...OPTIONS },
    ...(ref === undefined ? {} : { secretRef: ref }),
  };
}

function refWith(hash: string, updatedAt = 1): unknown {
  return {
    vault: vaultPaths('data').vault,
    entry: PLACE,
    fields: { password: { hash } },
    updatedAt,
  };
}

describe('数据组秘密解析', () => {
  it('没有 secretRef 时不碰库、不留回退痕迹', async () => {
    const store = createFakeSecretStore();
    const repo = await makeRepo('no-ref', store);
    const resolved = await repo.resolveAppDataBackendOptions(descriptor());
    expect(resolved.password).toBe('hunter2');
    expect(store.raw().size).toBe(0);
    expect(repo.getSecretResolution()).toHaveLength(0);
  });

  it('secretRef 合法且库里 hash 一致 → 用库里的值', async () => {
    const store = createFakeSecretStore({ entries: { [PLACE]: { password: 'hunter2' } } });
    const repo = await makeRepo('hit', store);
    const resolved = await repo.resolveAppDataBackendOptions(
      descriptor(refWith(hashSecretValue('hunter2'))),
    );
    expect(resolved.password).toBe('hunter2');
    const resolutions = repo.getSecretResolution();
    expect(resolutions).toHaveLength(1);
    expect(resolutions[0]).toMatchObject({ backendId: 'data-1', field: 'password', source: 'kdbx' });
  });

  it('库里被改成别的值且条目比 ref 新 → vault-ahead 回退明文并留 reason', async () => {
    const store = createFakeSecretStore({ entries: { [PLACE]: { password: 'tampered' } } });
    const repo = await makeRepo('tampered', store);
    const resolved = await repo.resolveAppDataBackendOptions(
      descriptor(refWith(hashSecretValue('hunter2'))),
    );
    expect(resolved.password).toBe('hunter2');
    const resolutions = repo.getSecretResolution();
    expect(resolutions[0]).toMatchObject({
      backendId: 'data-1',
      field: 'password',
      source: 'inline',
      reason: 'vault-ahead',
    });
  });

  it('库里值与 ref 不一致但条目更旧（库没跟上）→ hash-mismatch', async () => {
    const store = createFakeSecretStore({ entries: { [PLACE]: { password: 'tampered' } } });
    const repo = await makeRepo('stale-vault', store);
    const resolved = await repo.resolveAppDataBackendOptions(
      descriptor(refWith(hashSecretValue('hunter2'), Number.MAX_SAFE_INTEGER)),
    );
    expect(resolved.password).toBe('hunter2');
    expect(repo.getSecretResolution()[0]).toMatchObject({
      backendId: 'data-1',
      field: 'password',
      source: 'inline',
      reason: 'hash-mismatch',
    });
  });

  it('secretRef 形态不合法 → unexpected-ref（只留痕，仍用明文）', async () => {
    const store = createFakeSecretStore();
    const repo = await makeRepo('bad-ref', store);
    const resolved = await repo.resolveAppDataBackendOptions(descriptor({ entry: PLACE }));
    expect(resolved.password).toBe('hunter2');
    const resolutions = repo.getSecretResolution();
    expect(resolutions[0]).toMatchObject({ field: 'password', source: 'inline', reason: 'unexpected-ref' });
  });
});
