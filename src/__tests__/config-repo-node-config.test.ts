/**
 * Node-local config (get/set/peek/publish), load(rawConfig) → updateBackends,
 * and backend descriptor reconciliation.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { registerBackend, createBackend } from '../backend-registry';
import { createConfigRepo, LOCAL_IDB_BACKEND_ID } from '../config-repo';

function uniqueApp(tag: string): string {
  return `node-config-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

function ids(meta: { backends: Array<{ id: string }> } | null): string[] {
  return (meta?.backends ?? []).map((b) => b.id);
}

beforeAll(() => {
  registerBackend('IndexedDB', async (options) => {
    return createBackend({
      type: 'InMemory',
      options: { label: `mock-idb-${options.storeName ?? Date.now()}` },
    });
  });
});

describe('node-local config', () => {
  it('round-trips objects and text through set/get/peek', async () => {
    const repo = await createConfigRepo(uniqueApp('roundtrip'), { nodeId: 'n1' });
    try {
      await repo.setNodeConfig('n1', 'db/host', { host: 'example', port: 5432 });
      expect(await repo.getNodeConfig('n1', 'db/host')).toEqual({
        host: 'example',
        port: 5432,
      });

      await repo.setNodeConfig('n2', 'notes.txt', 'hello');
      expect(await repo.peekNodeConfig('n2', 'notes.txt')).toBe('hello');

      // Explicit extension is preserved as-is.
      await repo.setNodeConfig('n1', 'readme.md', '# hi');
      expect(await repo.getNodeConfig('n1', 'readme.md')).toBe('# hi');
    } finally {
      await repo.dispose();
    }
  });

  it('throws a clear error for a missing node config', async () => {
    const repo = await createConfigRepo(uniqueApp('missing'), { nodeId: 'n1' });
    try {
      await expect(repo.getNodeConfig('n1', 'nope')).rejects.toThrow(/Node config not found/);
      await expect(repo.peekNodeConfig('other', 'nope')).rejects.toThrow(/Node config not found/);
    } finally {
      await repo.dispose();
    }
  });

  it('publishNodeConfig returns an aggregate result when there are no replicas', async () => {
    const repo = await createConfigRepo(uniqueApp('publish'), { nodeId: 'n-pub' });
    try {
      await repo.setNodeConfig('n-pub', 'secret/app', { token: 'x' });

      const all = await repo.publishNodeConfig('n-pub');
      expect(all.pairId).toBe('publish-n-pub');
      expect(all.filesCreated).toBe(0);
      expect(all.filesUpdated).toBe(0);
      expect(all.filesDeleted).toBe(0);
      expect(all.durationMs).toBe(0);
      expect(all.conflicts).toEqual([]);

      const selected = await repo.publishNodeConfig('n-pub', { paths: ['secret/app', 'other'] });
      expect(selected.pairId).toBe('publish-n-pub');
      expect(selected.filesCreated).toBe(0);
    } finally {
      await repo.dispose();
    }
  });
});

describe('load(rawConfig) and updateBackends', () => {
  it('loads backend descriptors from a raw config string', async () => {
    const repo = await createConfigRepo(uniqueApp('load'), { nodeId: 'n1' });
    try {
      await repo.load(
        JSON.stringify({
          backends: [
            { id: 'b1', type: 'InMemory', options: { label: 'one' } },
            { id: 'b2', type: 'InMemory', options: { label: 'two' } },
          ],
        }),
      );

      const meta = await repo.getBackends();
      expect(ids(meta)).toEqual([LOCAL_IDB_BACKEND_ID, 'b1', 'b2']);
    } finally {
      await repo.dispose();
    }
  });

  it('load() without a backends list only reloads the config cache', async () => {
    const repo = await createConfigRepo(uniqueApp('load-empty'), { nodeId: 'n1' });
    try {
      await repo.load('{}');
      expect(ids(await repo.getBackends())).toEqual([LOCAL_IDB_BACKEND_ID]);
    } finally {
      await repo.dispose();
    }
  });

  it('filters the implicit local primary out of persisted descriptors', async () => {
    const repo = await createConfigRepo(uniqueApp('filter-local'), { nodeId: 'n1' });
    try {
      await repo.updateBackends({
        version: 1,
        backends: [
          { id: LOCAL_IDB_BACKEND_ID, type: 'IndexedDB', options: {} },
          { id: 'remote-1', type: 'InMemory', options: { label: 'r1' } },
        ],
      });
      expect(ids(await repo.getBackends())).toEqual([LOCAL_IDB_BACKEND_ID, 'remote-1']);
    } finally {
      await repo.dispose();
    }
  });

  it('removes descriptors that are no longer listed', async () => {
    const repo = await createConfigRepo(uniqueApp('remove'), { nodeId: 'n1' });
    try {
      await repo.updateBackends({
        version: 1,
        backends: [
          { id: 'keep-me', type: 'InMemory', options: { label: 'keep' } },
          { id: 'drop-me', type: 'InMemory', options: { label: 'drop' } },
        ],
      });
      expect(ids(await repo.getBackends()).sort()).toEqual(
        [LOCAL_IDB_BACKEND_ID, 'drop-me', 'keep-me'].sort(),
      );

      await repo.updateBackends({
        version: 1,
        backends: [{ id: 'keep-me', type: 'InMemory', options: { label: 'keep' } }],
      });
      expect(ids(await repo.getBackends())).toEqual([LOCAL_IDB_BACKEND_ID, 'keep-me']);
    } finally {
      await repo.dispose();
    }
  });

  it('treats a list of only the local primary as "remove all replicas"', async () => {
    const repo = await createConfigRepo(uniqueApp('local-only'), { nodeId: 'n1' });
    try {
      await repo.updateBackends({
        version: 1,
        backends: [{ id: 'remote-1', type: 'InMemory', options: { label: 'r1' } }],
      });
      await repo.updateBackends({
        version: 1,
        backends: [{ id: LOCAL_IDB_BACKEND_ID, type: 'IndexedDB', options: {} }],
      });
      expect(ids(await repo.getBackends())).toEqual([LOCAL_IDB_BACKEND_ID]);
    } finally {
      await repo.dispose();
    }
  });

  it('is a no-op for a completely empty backend list', async () => {
    const repo = await createConfigRepo(uniqueApp('empty-list'), { nodeId: 'n1' });
    try {
      await repo.updateBackends({
        version: 1,
        backends: [{ id: 'remote-1', type: 'InMemory', options: { label: 'r1' } }],
      });
      await repo.updateBackends({ version: 1, backends: [] });
      expect(ids(await repo.getBackends())).toEqual([LOCAL_IDB_BACKEND_ID, 'remote-1']);
    } finally {
      await repo.dispose();
    }
  });
});

describe('config cache', () => {
  it('getConfig throws before load and returns cached values after setConfig', async () => {
    const repo = await createConfigRepo(uniqueApp('cache'), { nodeId: 'n1' });
    try {
      expect(() => repo.getConfig('db/host')).toThrow(/Config not loaded/);

      repo.setConfig('db/host', { host: 'h' });
      expect(repo.getConfig('db/host')).toEqual({ host: 'h' });
    } finally {
      await repo.dispose();
    }
  });
});
