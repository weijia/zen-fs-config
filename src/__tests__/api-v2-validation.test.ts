/**
 * Validation and error-path coverage for the public V2 API.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import {
  connectV2,
  connectionToAppRepo,
  getUiConnection,
  ConnectV2Error,
  ConnectFailedError,
  ConfigNotReadyError,
  InvalidBackendError,
  BackendAlreadyExistsError,
  BackendEndpointConflictError,
  BackendIdentityError,
  DataGroupCreateError,
  DataGroupBackendError,
  DataGroupNotFoundError,
  DataGroupOperationError,
  type UiConnection,
} from '../api-v2';
import { registerBackend, createBackend } from '../backend-registry';

function uniqueApp(tag: string): string {
  return `v2-validation-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

beforeAll(() => {
  registerBackend('IndexedDB', async (options) => {
    return createBackend({
      type: 'InMemory',
      options: { label: `mock-idb-${options.storeName ?? Date.now()}` },
    });
  });
});

describe('error classes', () => {
  it('carry a stable code and their own name', () => {
    const cases: Array<[ConnectV2Error, string]> = [
      [new ConnectFailedError('x'), 'CONNECT_FAILED'],
      [new ConfigNotReadyError('x'), 'CONFIG_NOT_READY'],
      [new InvalidBackendError('x'), 'INVALID_BACKEND'],
      [new BackendAlreadyExistsError('x'), 'BACKEND_ALREADY_EXISTS'],
      [new BackendEndpointConflictError('x'), 'BACKEND_ENDPOINT_CONFLICT'],
      [new BackendIdentityError('x'), 'BACKEND_IDENTITY_ERROR'],
      [new DataGroupCreateError('x'), 'DATA_GROUP_CREATE_FAILED'],
      [new DataGroupBackendError('x'), 'DATA_GROUP_BACKEND_FAILED'],
      [new DataGroupNotFoundError('x'), 'DATA_GROUP_NOT_FOUND'],
      [new DataGroupOperationError('x'), 'DATA_GROUP_OPERATION_FAILED'],
    ];
    for (const [err, code] of cases) {
      expect(err).toBeInstanceOf(ConnectV2Error);
      expect(err.code).toBe(code);
      expect(err.name).toBe(err.constructor.name);
      expect(err.message).toBe('x');
    }
  });
});

describe('getUiConnection / connectionToAppRepo', () => {
  it('rejects an AppRepo not created by connectV2', () => {
    expect(() => getUiConnection({} as any)).toThrowError(
      expect.objectContaining({ code: 'UNKNOWN_APP_REPO' }),
    );
  });

  it('preserves identity for the same connection', async () => {
    const appId = uniqueApp('identity');
    const repo = await connectV2(appId, { nodeId: 'n' });
    const connection = getUiConnection(repo);

    expect(connectionToAppRepo(connection)).toBe(repo);
    expect(connectionToAppRepo(connection)).toBe(repo);

    await connection.repo!.dispose();
  });

  it('wraps a connect() failure in ConnectFailedError', async () => {
    const appId = uniqueApp('fail');
    await expect(
      connectV2(appId, {
        nodeId: 'n',
        backendInfo: { type: 'DefinitelyNotRegistered', options: {} },
      }),
    ).rejects.toMatchObject({ code: 'CONNECT_FAILED' });
  });

  it('refuses to build an AppRepo from a connection without a repo', () => {
    const connection = { appId: 'a', repo: undefined, groupType: 'config-sync' } as unknown as UiConnection;
    expect(() => connectionToAppRepo(connection)).toThrowError(
      expect.objectContaining({ code: 'CONNECT_FAILED' }),
    );
  });
});

describe('DataGroup.addBackend validation', () => {
  async function withGroup(
    tag: string,
    fn: (group: Awaited<ReturnType<Awaited<ReturnType<typeof connectV2>>['getDefaultDataGroup']>>, repo: Awaited<ReturnType<typeof connectV2>>) => Promise<void>,
  ): Promise<void> {
    const repo = await connectV2(uniqueApp(tag), { nodeId: 'n' });
    try {
      const group = await repo.getDefaultDataGroup();
      await fn(group, repo);
    } finally {
      await getUiConnection(repo).repo!.dispose();
    }
  }

  it('rejects a missing backend type', async () => {
    await withGroup('no-type', async (group) => {
      await expect(group.addBackend({ type: '  ', options: {} })).rejects.toMatchObject({
        code: 'INVALID_BACKEND',
      });
    });
  });

  it('rejects an unregistered backend type', async () => {
    await withGroup('unknown-type', async (group) => {
      await expect(
        group.addBackend({ type: 'NoSuchBackend', options: {} }),
      ).rejects.toMatchObject({ code: 'INVALID_BACKEND' });
    });
  });

  it('rejects missing options', async () => {
    await withGroup('no-options', async (group) => {
      await expect(
        group.addBackend({ type: 'InMemory', options: null as any }),
      ).rejects.toMatchObject({ code: 'INVALID_BACKEND' });
    });
  });

  it('rejects the reserved local primary id', async () => {
    await withGroup('reserved-id', async (group) => {
      await expect(
        group.addBackend({ id: 'local-idb', type: 'InMemory', options: {} }),
      ).rejects.toMatchObject({ code: 'INVALID_BACKEND' });
    });
  });

  it('rejects an id containing path separators', async () => {
    await withGroup('bad-id', async (group) => {
      await expect(
        group.addBackend({ id: 'bad/id', type: 'InMemory', options: {} }),
      ).rejects.toThrow(/Invalid backend id/);
    });
  });

  it('requires accountBackendId when credentialMode is "config"', async () => {
    await withGroup('cred-config', async (group) => {
      await expect(
        group.addBackend({ type: 'InMemory', options: {}, credentialMode: 'config' }),
      ).rejects.toMatchObject({ code: 'INVALID_BACKEND' });
    });
  });

  it('rejects accessMode "ro" for a backend that does not support it', async () => {
    await withGroup('ro-unsupported', async (group) => {
      await expect(
        group.addBackend({ type: 'InMemory', options: {}, accessMode: 'ro' }),
      ).rejects.toMatchObject({ code: 'INVALID_BACKEND' });
    });
  });

  it('is idempotent by id and by endpoint', async () => {
    await withGroup('idempotent', async (group) => {
      const first = await group.addBackend({
        id: 'backend-1',
        type: 'InMemory',
        options: { label: 'shared-endpoint' },
      });
      expect(first).toEqual({ backendId: 'backend-1', addedBackend: true });

      const sameId = await group.addBackend({
        id: 'backend-1',
        type: 'InMemory',
        options: { label: 'other' },
      });
      expect(sameId).toEqual({ backendId: 'backend-1', addedBackend: false });

      const sameEndpoint = await group.addBackend({
        id: 'backend-2',
        type: 'InMemory',
        options: { label: 'shared-endpoint' },
      });
      expect(sameEndpoint).toEqual({ backendId: 'backend-1', addedBackend: false });
    });
  });

  it('auto-generates an id from the backend type', async () => {
    await withGroup('generated', async (group) => {
      const result = await group.addBackend({
        type: 'InMemory',
        options: { label: 'generated-id' },
      });
      expect(result.addedBackend).toBe(true);
      expect(result.backendId).toMatch(/^inmemory-/);
    });
  });

  it('exposes an unsubscribe function from onSyncEvent', async () => {
    await withGroup('sync-event', async (group) => {
      const off = group.onSyncEvent(() => {});
      expect(typeof off).toBe('function');
      off();
    });
  });
});

describe('AppRepo.getDataGroup', () => {
  it('rejects an empty id and a missing group', async () => {
    const repo = await connectV2(uniqueApp('get-group'), { nodeId: 'n' });
    try {
      await expect(repo.getDataGroup('  ')).rejects.toMatchObject({
        code: 'DATA_GROUP_NOT_FOUND',
      });
      await expect(repo.getDataGroup('does-not-exist')).rejects.toMatchObject({
        code: 'DATA_GROUP_NOT_FOUND',
      });
    } finally {
      await getUiConnection(repo).repo!.dispose();
    }
  });
});
