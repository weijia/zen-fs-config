/**
 * 数据组秘密存储的**写入链路**（阶段 1：双写 + 组级开关 + 换参数重写 ref）。
 *
 * 覆盖：
 * - 开关未开 → 加后端不写库、不留 `secretRef`（纯明文路径零副作用）；
 * - 开关打开 → 加后端时先写条目、提交 vault，再落带 `secretRef` 的描述符（明文保留）；
 * - 库里被改 → 解析回退明文，回退同时进诊断快照、组内 `BackendSyncState` 与事件；
 * - 关掉开关 → 不再写新 ref，已有 ref 与库条目都保留；
 * - `replaceAppDataGroupBackend` 换凭据 → `secretRef` 的 hash 与库里的值一起更新。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { registerBackend, createBackend } from '../backend-registry';
import { createConfigRepo } from '../config-repo';
import { hashSecretValue, vaultPaths, type SecretResolution } from '../secret-store';
import type { AppDataBackendDescriptor, AppDataGroup, SyncGroupSyncEvent } from '../types';
import { createFakeSecretStore } from './helpers/fake-secret-store';

beforeAll(() => {
  registerBackend('IndexedDB', async (options) => {
    return createBackend({
      type: 'InMemory',
      options: { label: `mock-idb-${options.storeName ?? Date.now()}` },
    });
  });

  registerBackend('DataWriteDemo', async () => {
    return createBackend({ type: 'InMemory', options: { label: `dw-${Date.now()}` } });
  }, {
    type: 'DataWriteDemo',
    label: 'Data Write Demo',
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

function uniqueApp(tag: string): string {
  return `data-write-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

/** 接口里这些方法是可选的（旧版本没有）；测试按新版本能力用。 */
interface DataGroupUnderTest extends Omit<AppDataGroup, 'enableSecretStore' | 'disableSecretStore' | 'isSecretStoreEnabled'> {
  enableSecretStore: (enabled?: boolean) => Promise<void>;
  disableSecretStore: () => Promise<void>;
  isSecretStoreEnabled: () => Promise<boolean>;
}

const ENTRY = 'backend/b1';
const VAULT = vaultPaths('data').vault;

async function makeGroup(tag: string, store?: ReturnType<typeof createFakeSecretStore>) {
  const repo = await createConfigRepo(uniqueApp(tag), {
    nodeId: 'node-a',
    ...(store ? { secretStore: store } : {}),
  });
  const group = (await repo.createAppDataGroup('g1', [])) as DataGroupUnderTest;
  return { repo: repo as any, group };
}

function declared(group: DataGroupUnderTest, id: string): AppDataBackendDescriptor {
  const found = group.listDeclaredBackends().find((b) => b.id === id);
  if (!found) throw new Error(`backend ${id} not declared`);
  return found;
}

describe('数据组秘密密钥双写', () => {
  it('开关未开：加后端不碰库、不写 secretRef', async () => {
    const store = createFakeSecretStore();
    const { repo, group } = await makeGroup('off', store);
    await group.addBackend('b1', 'DataWriteDemo', { password: 'hunter2', repo: 'r1' });

    const desc = declared(group, 'b1');
    expect(desc.options).toMatchObject({ password: 'hunter2' });
    expect(desc.secretRef).toBeUndefined();
    expect(store.raw().size).toBe(0);
    expect(store.exportCount()).toBe(0);
    expect(repo.getSecretResolution()).toHaveLength(0);
    await repo.dispose();
  });

  it('开关打开：条目 + vault 提交 + 带 hash 的 secretRef，明文保留', async () => {
    const store = createFakeSecretStore();
    const { repo, group } = await makeGroup('on', store);
    await group.enableSecretStore();
    expect(await group.isSecretStoreEnabled()).toBe(true);

    await group.addBackend('b1', 'DataWriteDemo', { password: 'hunter2', repo: 'r1' });

    const desc = declared(group, 'b1');
    // 明文是权威：阶段 1 绝不删。
    expect(desc.options.password).toBe('hunter2');
    expect(desc.secretRef).toMatchObject({
      vault: VAULT,
      entry: ENTRY,
      fields: { password: { hash: hashSecretValue('hunter2') } },
    });
    expect(store.raw().get(ENTRY)?.fields.password).toBe('hunter2');
    expect(store.exportCount()).toBeGreaterThan(0);

    const resolutions = repo.getSecretResolution() as SecretResolution[];
    expect(resolutions.find((r) => r.backendId === 'b1')).toMatchObject({
      groupId: 'g1',
      field: 'password',
      source: 'kdbx',
    });
    await repo.dispose();
  });

  it('库里被改 → 回退明文，诊断快照与事件可见', async () => {
    const store = createFakeSecretStore();
    const { repo, group } = await makeGroup('tamper', store);
    await group.enableSecretStore();
    await group.addBackend('b1', 'DataWriteDemo', { password: 'hunter2', repo: 'r1' });

    const events: SyncGroupSyncEvent[] = [];
    repo.onSyncEvent((event: SyncGroupSyncEvent) => events.push(event));

    await store.putEntry(ENTRY, { password: 'tampered' });
    const resolved = await (repo as any).resolveAppDataBackendOptions(declared(group, 'b1'), 'g1');
    expect(resolved.password).toBe('hunter2');

    const resolutions = repo.getSecretResolution() as SecretResolution[];
    expect(resolutions.find((r) => r.backendId === 'b1')).toMatchObject({
      groupId: 'g1',
      source: 'inline',
      reason: 'hash-mismatch',
    });

    const fallback = events.filter((e) => e.type === 'secret:fallback');
    expect(fallback.length).toBeGreaterThan(0);
    expect(fallback[0]).toMatchObject({ groupKind: 'data', groupId: 'g1', backendId: 'b1' });
    const dump = JSON.stringify(fallback);
    expect(dump).not.toContain('hunter2');
    expect(dump).not.toContain('tampered');
    await repo.dispose();
  });

  it('关掉开关：不再写新 ref，已有 ref 与条目保留', async () => {
    const store = createFakeSecretStore();
    const { repo, group } = await makeGroup('disable', store);
    await group.enableSecretStore();
    await group.addBackend('b1', 'DataWriteDemo', { password: 'hunter2', repo: 'r1' });

    await group.disableSecretStore();
    expect(await group.isSecretStoreEnabled()).toBe(false);
    await group.addBackend('b2', 'DataWriteDemo', { password: 'second', repo: 'r2' });

    expect(declared(group, 'b2').secretRef).toBeUndefined();
    expect(declared(group, 'b1').secretRef).toBeTruthy();
    expect(store.raw().get(ENTRY)?.fields.password).toBe('hunter2');
    expect(store.raw().has('backend/b2')).toBe(false);
    await repo.dispose();
  });

  it('replaceAppDataGroupBackend 换凭据 → 库值与 secretRef 的 hash 一起更新', async () => {
    const store = createFakeSecretStore();
    const { repo, group } = await makeGroup('replace', store);
    await group.enableSecretStore();
    await group.addBackend('b1', 'DataWriteDemo', { password: 'hunter2', repo: 'r1' });

    const updated = (await repo.replaceAppDataGroupBackend('g1', 'b1', 'DataWriteDemo', {
      password: 'rotated',
      repo: 'r1',
    })) as DataGroupUnderTest;

    // 本机开关跟着新组实例走（重建组不丢开关）。
    expect(await updated.isSecretStoreEnabled()).toBe(true);
    const desc = declared(updated, 'b1');
    expect(desc.options.password).toBe('rotated');
    expect(desc.secretRef).toMatchObject({
      entry: ENTRY,
      fields: { password: { hash: hashSecretValue('rotated') } },
    });
    expect(store.raw().get(ENTRY)?.fields.password).toBe('rotated');
    await repo.dispose();
  });

  it('删后端：KDBX 条目软删（保留字段 + deletedAt），重新加同 id 时复用条目', async () => {
    const store = createFakeSecretStore();
    const { repo, group } = await makeGroup('remove', store);
    await group.enableSecretStore();
    await group.addBackend('b1', 'DataWriteDemo', { password: 'hunter2', repo: 'r1' });

    const exportsBefore = store.exportCount();
    await group.removeBackend('b1');

    // 软删：条目还在、字段没丢、只多一个 deletedAt —— 别机残留描述符同步回来时
    // 不至于「凭据凭空消失」。
    const entry = store.raw().get(ENTRY);
    expect(entry).toBeTruthy();
    expect(entry?.fields.password).toBe('hunter2');
    expect(entry?.deletedAt).toBeGreaterThan(0);
    // 软删后要推一次 vault，否则别的副本上仍是「未删」的那份。
    expect(store.exportCount()).toBeGreaterThan(exportsBefore);
    expect(group.listDeclaredBackends().some((b) => b.id === 'b1')).toBe(false);

    // 同一 id 加回来：条目名原地复用，不产生第二条。
    await group.addBackend('b1', 'DataWriteDemo', { password: 'again', repo: 'r1' });
    expect(store.raw().size).toBe(1);
    expect(store.raw().get(ENTRY)?.fields.password).toBe('again');
    expect(store.raw().get(ENTRY)?.deletedAt).toBeUndefined();
    expect(declared(group, 'b1').secretRef).toMatchObject({
      entry: ENTRY,
      fields: { password: { hash: hashSecretValue('again') } },
    });
    await repo.dispose();
  });

  it('删后端时库里没有条目 / 没注入 provider → 都不报错', async () => {
    // 没注入 provider：整条路径不存在。
    const plain = await makeGroup('remove-nostore');
    await plain.group.addBackend('b1', 'DataWriteDemo', { password: 'hunter2', repo: 'r1' });
    await plain.group.removeBackend('b1');
    expect(plain.group.listDeclaredBackends()).toHaveLength(0);
    await plain.repo.dispose();

    // 注入了 provider 但这个后端从未双写（条目不存在）：不应写空库、不应抛。
    const store = createFakeSecretStore();
    const { repo, group } = await makeGroup('remove-noentry', store);
    await group.addBackend('b1', 'DataWriteDemo', { password: 'hunter2', repo: 'r1' });
    const exportsBefore = store.exportCount();
    await group.removeBackend('b1');
    expect(store.raw().size).toBe(0);
    expect(store.exportCount()).toBe(exportsBefore);
    await repo.dispose();
  });
});
