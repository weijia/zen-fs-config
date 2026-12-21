/**
 * 阶段 1 的兼容与生命周期用例（附录 C · S32 / S33 / S37 / S42）。
 *
 * 这四条都不是「功能」，而是「别的设备 / 旧版本 / 关掉开关之后会怎样」：
 * - S32：本组没开开关，描述符却带别的设备同步来的 `secretRef` → 不读库、用明文、留 `unexpected-ref`；
 * - S33：开了开关，但某后端还没有 ref（部分迁移）→ 明文照用，`not-migrated` 不是错误，字节不变；
 * - S37：关掉开关后重连 → 不再写新 ref，已有 ref 仍走库，vault 不删；
 * - S42：不认 `secretRef` 的旧读取路径 → 明文照常可用，vault 不在同步对里被来回推。
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { createConfigRepo } from '../config-repo';
import { registerBackend, createBackend } from '../backend-registry';
import { vaultPaths, hashSecretValue, type SecretResolution } from '../secret-store';
import { createFakeSecretStore } from './helpers/fake-secret-store';

beforeAll(() => {
  registerBackend('IndexedDB', async (options) => {
    return createBackend({
      type: 'InMemory',
      options: { label: `mock-idb-${options.storeName ?? Date.now()}` },
    });
  });

  registerBackend('CompatDemo', async () => {
    return createBackend({ type: 'InMemory', options: { label: `compat-${Date.now()}` } });
  }, {
    type: 'CompatDemo',
    label: 'Compat Demo',
    icon: '🧩',
    fields: [
      { key: 'password', label: 'Password', type: 'password', required: true },
      { key: 'repo', label: 'Repo', type: 'text', required: true },
      { key: 'owner', label: 'Owner', type: 'text', required: true },
    ],
    identityFields: ['repo'],
    defaultOptions: {},
    accountFields: ['password'],
  });
});

const CLEANUPS: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (CLEANUPS.length) {
    const fn = CLEANUPS.pop()!;
    try { await fn(); } catch { /* best effort */ }
  }
});

function uniqueApp(tag: string): string {
  return `compat-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

const OPTIONS = { password: 'hunter2', repo: 'r1', owner: 'vivian' };

interface RepoLike {
  addBackend(id: string, type: string, options: Record<string, unknown>): Promise<void>;
  enableSecretStoreForGroup(enabled?: boolean): Promise<void>;
  disableSecretStoreForGroup(): Promise<void>;
  getSecretResolution(): SecretResolution[];
  backendDescriptorCache: unknown[];
  cachedFS: { readFile(path: string): Promise<Uint8Array>; exists?(path: string): Promise<boolean> };
  tombstoneExcludePrefixes: string[];
  resolveConfigBackendOptions(desc: unknown): Promise<Record<string, unknown>>;
  resolveAppDataBackendOptions(desc: unknown): Promise<Record<string, unknown>>;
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

/** 手搓一个「别的设备写的」描述符：ref 合法、hash 也对，本机就是没开开关。 */
function foreignDescriptor(repo: RepoLike, id: string, options = OPTIONS) {
  const desc = descriptorOf(repo, id);
  return {
    ...desc,
    secretRef: {
      vault: vaultPaths('config').vault,
      entry: `backend/${id}`,
      fields: { password: { hash: hashSecretValue(String(options.password)) } },
      updatedAt: Date.now(),
    },
  };
}

describe('阶段 1 兼容与生命周期', () => {
  it('T-S32 关着开关但描述符带 ref：本机库里没有这条 → 用明文、留 unexpected-ref', async () => {
    // 别的设备开了开关、把 ref 写进了描述符并同步过来；本机没有这条条目。
    const store = createFakeSecretStore({
      entries: { 'backend/other': { password: 'from-other-device' } },
    });
    const repo = await makeRepo('s32', store);
    await repo.disableSecretStoreForGroup();
    await repo.addBackend('v-1', 'CompatDemo', { ...OPTIONS });

    const resolved = await repo.resolveConfigBackendOptions(foreignDescriptor(repo, 'v-1'));
    expect(resolved.password).toBe('hunter2'); // 明文，不是库里的值

    const rec = repo.getSecretResolution().find((r) => r.backendId === 'v-1');
    expect(rec).toMatchObject({ source: 'inline', reason: 'unexpected-ref' });
    expect(JSON.stringify(repo.getSecretResolution())).not.toContain('from-other-device');
  });

  it('T-S33 开着开关但后端没有 ref：明文照用，reason 是 not-migrated', async () => {
    const store = createFakeSecretStore();
    const repo = await makeRepo('s33', store);
    // 先在没有开关（= 没有 ref）的时候写一条，再把开关打开
    await repo.addBackend('v-2', 'CompatDemo', { ...OPTIONS });
    expect(descriptorOf(repo, 'v-2').secretRef).toBeUndefined();
    const before = new TextDecoder().decode(await repo.cachedFS.readFile('/.meta/backends.manifest.json'));

    await repo.enableSecretStoreForGroup();
    const resolved = await repo.resolveConfigBackendOptions(descriptorOf(repo, 'v-2'));
    expect(resolved.password).toBe('hunter2');
    expect(repo.getSecretResolution().find((r) => r.backendId === 'v-2')).toMatchObject({
      source: 'inline',
      reason: 'not-migrated',
    });

    // 「部分迁移」不该顺手改写别人写下的描述符：清单字节不变。
    const after = new TextDecoder().decode(await repo.cachedFS.readFile('/.meta/backends.manifest.json'));
    expect(after).toBe(before);
  });

  it('T-S37 关掉开关后：已迁移的仍走库、vault 不删、新后端不写 ref', async () => {
    const store = createFakeSecretStore();
    const repo = await makeRepo('s37', store);
    await repo.enableSecretStoreForGroup();
    await repo.addBackend('v-3', 'CompatDemo', { ...OPTIONS });

    await repo.disableSecretStoreForGroup();

    // 1) 已有 ref 仍走 KDBX
    const resolved = await repo.resolveConfigBackendOptions(descriptorOf(repo, 'v-3'));
    expect(resolved.password).toBe('hunter2');
    expect(repo.getSecretResolution().find((r) => r.backendId === 'v-3')).toMatchObject({ source: 'kdbx' });

    // 2) vault 与条目都还在
    expect(store.raw().has('backend/v-3')).toBe(true);
    const manifest = await repo.cachedFS.readFile(vaultPaths('config').manifest);
    expect(manifest.byteLength).toBeGreaterThan(0);

    // 3) 新后端不写 ref、不进库
    await repo.addBackend('v-4', 'CompatDemo', { ...OPTIONS, repo: 'r2' });
    expect(descriptorOf(repo, 'v-4').secretRef).toBeUndefined();
    expect(store.raw().has('backend/v-4')).toBe(false);
  });

  it('T-S42 旧读取路径（不认识 secretRef）：明文照常可用，vault 不进同步', async () => {
    const store = createFakeSecretStore();
    const repo = await makeRepo('s42', store);
    await repo.enableSecretStoreForGroup();
    await repo.addBackend('v-5', 'CompatDemo', { ...OPTIONS });

    // 旧版本只认 options + 不认识的字段直接忽略：这里用「原样 JSON 解析后取 options」模拟。
    const raw = new TextDecoder().decode(await repo.cachedFS.readFile('/.meta/backends.manifest.json'));
    const parsed = JSON.parse(raw);
    const entry = JSON.stringify(parsed);
    expect(entry).toContain('"secretRef"');
    expect(entry).toContain('"hunter2"'); // 明文仍在

    // vault 不在同步对里：路径进排除表，旧版本不会把它当普通文件来回推。
    for (const prefix of vaultPaths('config').excludePrefixes) {
      expect(repo.tombstoneExcludePrefixes).toContain(prefix);
    }
  });
});
