/**
 * Coverage for less-used backend-registry exports:
 * unregisterBackend, listBackendMetadata, getBackendMetadata,
 * backendSupportsAccessMode, stripAccountFields.
 */
import { describe, it, expect } from 'vitest';
import {
  registerBackend,
  unregisterBackend,
  hasBackend,
  listBackendMetadata,
  getBackendMetadata,
  backendSupportsAccessMode,
  getAccountFields,
  mergeAccountFields,
  stripAccountFields,
  type BackendInstance,
} from '../backend-registry';

function dummyBackend(): BackendInstance {
  return {
    readFile: async () => '',
    writeFile: async () => {},
    readdir: async () => [],
    stat: async () => ({ mode: 0o100644, size: 0, mtimeMs: 0 }),
    exists: async () => false,
    mkdir: async () => {},
    unlink: async () => {},
    rmdir: async () => {},
  };
}

registerBackend('ApiTestBackend', async () => dummyBackend(), {
  type: 'ApiTestBackend',
  label: 'API test',
  icon: 'A',
  fields: [],
  defaultOptions: {},
  accountFields: ['token', 'owner'],
  accessModes: ['rw', 'ro'],
});

describe('unregisterBackend', () => {
  it('removes both the factory and its metadata', () => {
    registerBackend('UnregisterMe', async () => dummyBackend(), {
      type: 'UnregisterMe',
      label: 'x',
      icon: 'x',
      fields: [],
      defaultOptions: {},
    });
    expect(hasBackend('UnregisterMe')).toBe(true);
    expect(getBackendMetadata('UnregisterMe')).toBeDefined();

    expect(unregisterBackend('UnregisterMe')).toBe(true);
    expect(hasBackend('UnregisterMe')).toBe(false);
    expect(getBackendMetadata('UnregisterMe')).toBeUndefined();
    expect(listBackendMetadata().some((m) => m.type === 'UnregisterMe')).toBe(false);
  });

  it('returns false for an unknown type', () => {
    expect(unregisterBackend('NeverRegistered')).toBe(false);
  });
});

describe('metadata accessors', () => {
  it('getBackendMetadata returns undefined for unknown types', () => {
    expect(getBackendMetadata('NoSuchType')).toBeUndefined();
  });

  it('listBackendMetadata includes registered metadata', () => {
    expect(listBackendMetadata().some((m) => m.type === 'ApiTestBackend')).toBe(true);
  });
});

describe('backendSupportsAccessMode', () => {
  it('always allows rw', () => {
    expect(backendSupportsAccessMode('InMemory', 'rw')).toBe(true);
    expect(backendSupportsAccessMode('UnknownType', 'rw')).toBe(true);
  });

  it('allows ro only when metadata declares it', () => {
    expect(backendSupportsAccessMode('ApiTestBackend', 'ro')).toBe(true);
    expect(backendSupportsAccessMode('InMemory', 'ro')).toBe(false);
    expect(backendSupportsAccessMode('UnknownType', 'ro')).toBe(false);
  });
});

describe('stripAccountFields', () => {
  it('drops every declared account field and keeps storage fields', () => {
    const result = stripAccountFields('ApiTestBackend', {
      token: 'secret',
      owner: 'me',
      repo: 'data',
    });
    expect(result).toEqual({ repo: 'data' });
  });

  it('returns the same object when no account field is present', () => {
    const input = { repo: 'data' };
    expect(stripAccountFields('ApiTestBackend', input)).toBe(input);
  });

  it('returns the same object when the type declares no account fields', () => {
    const input = { token: 'secret' };
    expect(stripAccountFields('InMemory', input)).toBe(input);
  });

  it('treats undefined options as an empty object', () => {
    expect(stripAccountFields('InMemory', undefined)).toEqual({});
  });
});

describe('getAccountFields / mergeAccountFields', () => {
  it('returns [] for unknown types', () => {
    expect(getAccountFields('NoSuchType')).toEqual([]);
  });

  it('merges only account fields without overwriting existing values', () => {
    const merged = mergeAccountFields(
      'ApiTestBackend',
      { token: 'new', owner: 'o' },
      { token: 'kept', repo: 'r' },
    );
    expect(merged).toEqual({ token: 'kept', owner: 'o', repo: 'r' });
  });
});
