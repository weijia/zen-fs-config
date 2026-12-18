/**
 * `secret:fallback` 同步事件：接通与聚合。
 *
 * 约定（task-013 附录 B）：回退必须在 `onSyncEvent` 上可见，但同一
 * `backendId + field + reason` 只发一次，避免每轮读取都刷屏。
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { createConfigRepo } from '../config-repo';
import { registerBackend, createBackend } from '../backend-registry';
import type { SyncGroupSyncEvent } from '../types';
import { createFakeSecretStore } from './helpers/fake-secret-store';

const seen: Record<string, unknown>[] = [];

beforeAll(() => {
  registerBackend(
    'VaultEvents',
    async (options) => {
      seen.push({ ...options });
      return createBackend({
        type: 'InMemory',
        options: { label: `vault-events-${options.repo ?? 'x'}` },
      });
    },
    {
      type: 'VaultEvents',
      label: 'Vault Events',
      icon: '🔐',
      fields: [
        { key: 'password', label: 'Password', type: 'password', required: true },
        { key: 'repo', label: 'Repo', type: 'text', required: true },
      ],
      identityFields: ['repo'],
      defaultOptions: {},
      accountFields: ['password'],
    },
  );
});

const CLEANUPS: Array<() => Promise<void>> = [];
afterEach(async () => {
  seen.length = 0;
  while (CLEANUPS.length) {
    const fn = CLEANUPS.pop()!;
    try {
      await fn();
    } catch {
      /* best effort */
    }
  }
});

function uniqueApp(tag: string): string {
  return `cfg-secret-events-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

const OPTIONS = { password: 'hunter2', repo: 'notes' };

interface RepoLike {
  addBackend(id: string, type: string, options: Record<string, unknown>): Promise<void>;
  enableSecretStoreForGroup(enabled?: boolean): Promise<void>;
  resolveConfigBackendOptions(desc: unknown): Promise<Record<string, unknown>>;
  backendDescriptorCache: unknown[];
  onSyncEvent(handler: (event: SyncGroupSyncEvent) => void): () => void;
  dispose(): Promise<void>;
}

async function makeRepo(
  tag: string,
  secretStore?: ReturnType<typeof createFakeSecretStore>,
): Promise<{ repo: RepoLike; events: SyncGroupSyncEvent[] }> {
  const repo = (await createConfigRepo(uniqueApp(tag), {
    nodeId: 'node-events',
    ...(secretStore ? { secretStore } : {}),
  })) as unknown as RepoLike;
  CLEANUPS.push(() => repo.dispose());
  const events: SyncGroupSyncEvent[] = [];
  repo.onSyncEvent((event) => events.push(event));
  return { repo, events };
}

function descriptorOf(repo: RepoLike, id: string): any {
  return (repo.backendDescriptorCache as any[]).find((b) => b.id === id);
}

function fallbacks(events: SyncGroupSyncEvent[]): SyncGroupSyncEvent[] {
  return events.filter((e) => e.type === 'secret:fallback');
}

describe('secret:fallback 事件', () => {
  it('未注入 provider：解析不介入，也不发事件', async () => {
    const { repo, events } = await makeRepo('noprovider');
    await repo.addBackend('vault-e1', 'VaultEvents', { ...OPTIONS });
    await repo.resolveConfigBackendOptions(descriptorOf(repo, 'vault-e1'));

    expect(fallbacks(events)).toHaveLength(0);
  });

  it('库未缺失且 hash 一致：不发回退事件', async () => {
    const store = createFakeSecretStore();
    const { repo, events } = await makeRepo('clean', store);
    await repo.enableSecretStoreForGroup();
    await repo.addBackend('vault-e2', 'VaultEvents', { ...OPTIONS });

    await repo.resolveConfigBackendOptions(descriptorOf(repo, 'vault-e2'));

    expect(fallbacks(events)).toHaveLength(0);
  });

  it('hash 不一致：发一条事件，详情只有 field/reason，不含值', async () => {
    const store = createFakeSecretStore();
    const { repo, events } = await makeRepo('mismatch', store);
    await repo.enableSecretStoreForGroup();
    await repo.addBackend('vault-e3', 'VaultEvents', { ...OPTIONS });

    await store.putEntry('backend/vault-e3', { password: 'tampered' });
    await repo.resolveConfigBackendOptions(descriptorOf(repo, 'vault-e3'));

    const list = fallbacks(events);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      type: 'secret:fallback',
      groupKind: 'config',
      backendId: 'vault-e3',
      pairId: 'secret-store',
      secret: { field: 'password', reason: 'hash-mismatch', source: 'inline' },
    });
    const dump = JSON.stringify(list[0]);
    expect(dump).not.toContain('tampered');
    expect(dump).not.toContain('hunter2');
  });

  it('同一原因重复回退：只发一次（聚合，不刷屏）', async () => {
    const store = createFakeSecretStore();
    const { repo, events } = await makeRepo('dedupe', store);
    await repo.enableSecretStoreForGroup();
    await repo.addBackend('vault-e4', 'VaultEvents', { ...OPTIONS });
    await store.putEntry('backend/vault-e4', { password: 'tampered' });

    await repo.resolveConfigBackendOptions(descriptorOf(repo, 'vault-e4'));
    await repo.resolveConfigBackendOptions(descriptorOf(repo, 'vault-e4'));
    await repo.resolveConfigBackendOptions(descriptorOf(repo, 'vault-e4'));

    expect(fallbacks(events)).toHaveLength(1);
  });

  it('原因变化（条目被删 → entry-missing）：再发一条', async () => {
    const store = createFakeSecretStore();
    const { repo, events } = await makeRepo('reason-change', store);
    await repo.enableSecretStoreForGroup();
    await repo.addBackend('vault-e5', 'VaultEvents', { ...OPTIONS });

    await store.putEntry('backend/vault-e5', { password: 'tampered' });
    await repo.resolveConfigBackendOptions(descriptorOf(repo, 'vault-e5'));

    await store.deleteEntry('backend/vault-e5');
    await repo.resolveConfigBackendOptions(descriptorOf(repo, 'vault-e5'));

    const list = fallbacks(events);
    expect(list).toHaveLength(2);
    expect(list[0].secret?.reason).toBe('hash-mismatch');
    expect(list[1].secret?.reason).toBe('entry-missing');
  });
});
