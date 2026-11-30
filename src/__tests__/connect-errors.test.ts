/**
 * connect.ts error paths: three-state probe (unreachable / empty / marked /
 * occupied) and the RemoteUnreachableError / NeedsInitError contract.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { registerBackend, createBackend } from '../backend-registry';
import {
  probeGroupTypeDetailed,
  connect,
  RemoteUnreachableError,
  NeedsInitError,
} from '../connect';

type FileEntry = string | { error: string; code?: string };

/** A stub remote backend: files maps absolute path → contents or an error. */
function makeStub(files: Record<string, FileEntry> = {}) {
  const notFound = (path: string) =>
    Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  return {
    async readFile(path: string) {
      const entry = files[path];
      if (entry === undefined) throw notFound(path);
      if (typeof entry !== 'string') {
        const err = new Error(entry.error) as any;
        if (entry.code) err.code = entry.code;
        throw err;
      }
      return entry;
    },
    async writeFile() {},
    async readdir() {
      return [];
    },
    async stat(path: string) {
      throw notFound(path);
    },
    async exists() {
      return false;
    },
    async mkdir() {},
    async unlink() {},
    async rmdir() {},
    async dispose() {},
  };
}

const descriptor = (kind: string) =>
  JSON.stringify({ schemaVersion: 2, kind, id: kind === 'config' ? 'config' : 'data', instanceId: '11111111-1111-4111-8111-111111111111' });

beforeAll(() => {
  registerBackend('IndexedDB', async (options) => {
    return createBackend({
      type: 'InMemory',
      options: { label: `mock-idb-${options.storeName ?? Date.now()}` },
    });
  });

  registerBackend('StubRemote', async (options) => {
    return makeStub(((options as any).files ?? {}) as Record<string, FileEntry>);
  });
});

describe('probeGroupTypeDetailed', () => {
  it('reports unreachable when the backend type is not registered', async () => {
    const result = await probeGroupTypeDetailed('DefinitelyNotRegistered', {});
    expect(result.state).toBe('unreachable');
    expect(result.groupType).toBeNull();
    expect(result.error).toMatch(/Unknown backend type/);
  });

  it('reports unreachable when group.json cannot be read for a non-404 reason', async () => {
    const result = await probeGroupTypeDetailed('StubRemote', {
      files: { '/.meta/group.json': { error: 'network down' } },
    });
    expect(result.state).toBe('unreachable');
    expect(result.error).toMatch(/network down/);
  });

  it('reports unreachable when the marker read fails with a non-404 error', async () => {
    const result = await probeGroupTypeDetailed('StubRemote', {
      files: { '/.config/group-type': { error: 'permission denied' } },
    });
    expect(result.state).toBe('unreachable');
    expect(result.error).toMatch(/permission denied/);
  });

  it('reports empty when neither descriptor nor marker exists', async () => {
    const result = await probeGroupTypeDetailed('StubRemote', {});
    expect(result.state).toBe('empty');
    expect(result.descriptor).toBeNull();
  });

  it('reports marked when only a group-type file exists', async () => {
    const result = await probeGroupTypeDetailed('StubRemote', {
      files: { '/.config/group-type': 'data-sync' },
    });
    expect(result.state).toBe('marked');
    expect(result.groupType).toBe('data-sync');
    expect(result.descriptor).toBeNull();
  });

  it('falls back to the legacy /.meta/group-type marker', async () => {
    const result = await probeGroupTypeDetailed('StubRemote', {
      files: { '/.meta/group-type': 'config-sync' },
    });
    expect(result.state).toBe('marked');
    expect(result.groupType).toBe('config-sync');
  });

  it('reports occupied when the marker value is invalid', async () => {
    const result = await probeGroupTypeDetailed('StubRemote', {
      files: { '/.config/group-type': 'something-else' },
    });
    expect(result.state).toBe('occupied');
    expect(result.groupType).toBeNull();
    expect(result.error).toMatch(/group-type/);
  });

  it('reports occupied with the descriptor kind', async () => {
    const config = await probeGroupTypeDetailed('StubRemote', {
      files: { '/.meta/group.json': descriptor('config') },
    });
    expect(config.state).toBe('occupied');
    expect(config.groupType).toBe('config-sync');
    expect(config.remote?.kind).toBe('config');
    expect(config.descriptor).toBeDefined();

    const data = await probeGroupTypeDetailed('StubRemote', {
      files: { '/.meta/group.json': descriptor('data') },
    });
    expect(data.state).toBe('occupied');
    expect(data.groupType).toBe('data-sync');
  });

  it('reports occupied with an error for an unrecognized descriptor kind', async () => {
    const result = await probeGroupTypeDetailed('StubRemote', {
      files: { '/.meta/group.json': descriptor('weird') },
    });
    expect(result.state).toBe('occupied');
    expect(result.groupType).toBeNull();
    expect(result.error).toMatch(/kind/);
  });
});

describe('connect error contract', () => {
  it('throws RemoteUnreachableError for an unregistered backend', async () => {
    await expect(
      connect('connect-errors-unreachable', {
        backendInfo: { type: 'DefinitelyNotRegistered', options: {} },
      }),
    ).rejects.toBeInstanceOf(RemoteUnreachableError);
  });

  it('throws NeedsInitError for an empty remote without explicit consent', async () => {
    let error: any;
    try {
      await connect('connect-errors-empty', {
        backendInfo: { type: 'StubRemote', options: {} },
      });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(NeedsInitError);
    expect(error.requiresInit).toBe(true);
  });

  it('refuses a group-type mismatch', async () => {
    await expect(
      connect('connect-errors-mismatch', {
        backendInfo: {
          type: 'StubRemote',
          options: { files: { '/.config/group-type': 'data-sync' } },
        },
        groupType: 'config-sync',
      }),
    ).rejects.toThrow(/Group type mismatch/);
  });

  it('refuses an unrecognized remote descriptor', async () => {
    await expect(
      connect('connect-errors-weird', {
        backendInfo: {
          type: 'StubRemote',
          options: { files: { '/.meta/group.json': descriptor('weird') } },
        },
      }),
    ).rejects.toThrow(/无法识别/);
  });
});
