/**
 * Core read/write coverage for the SyncableFS adapters.
 * The existing adapters.test.ts covers `writeFileWithMtime` and snapshot
 * passthrough only; this file exercises the regular FS surface.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  backendToSyncableFS,
  zenfsPromisesToSyncableFS,
  cachedFSToSyncableFS,
} from '../adapters';

function mockBackend(overrides: Record<string, any> = {}): any {
  return {
    readdir: vi.fn().mockResolvedValue(['a', 'b']),
    readFile: vi.fn().mockResolvedValue(new Uint8Array([0x68, 0x69])),
    writeFile: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    stat: vi.fn().mockResolvedValue({ mode: 0o100644, size: 2, mtimeMs: 123 }),
    mkdir: vi.fn().mockResolvedValue(undefined),
    exists: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
}

describe('backendToSyncableFS', () => {
  it('delegates readdir/mkdir/unlink/exists', async () => {
    const backend = mockBackend();
    const fs = backendToSyncableFS(backend, 'b');

    expect(await fs.readdir('/d')).toEqual(['a', 'b']);
    await fs.mkdir('/d', { recursive: true });
    await fs.unlink('/f');
    expect(await fs.exists('/f')).toBe(true);

    expect(backend.readdir).toHaveBeenCalledWith('/d');
    expect(backend.mkdir).toHaveBeenCalledWith('/d', { recursive: true });
    expect(backend.unlink).toHaveBeenCalledWith('/f');
    expect(backend.exists).toHaveBeenCalledWith('/f');
  });

  it('decodes binary and text readFile results when an encoding is requested', async () => {
    const asBytes = backendToSyncableFS(
      mockBackend({ readFile: vi.fn().mockResolvedValue(new Uint8Array([0x68, 0x69])) }),
    );
    expect(await asBytes.readFile('/f', 'utf-8')).toBe('hi');

    const asBuffer = backendToSyncableFS(
      mockBackend({ readFile: vi.fn().mockResolvedValue(new TextEncoder().encode('yo').buffer) }),
    );
    expect(await asBuffer.readFile('/f', 'utf-8')).toBe('yo');

    const asString = backendToSyncableFS(
      mockBackend({ readFile: vi.fn().mockResolvedValue('plain') }),
    );
    expect(await asString.readFile('/f', 'utf-8')).toBe('plain');
  });

  it('normalizes readFile to Uint8Array when no encoding is requested', async () => {
    const fromString = backendToSyncableFS(
      mockBackend({ readFile: vi.fn().mockResolvedValue('hi') }),
    );
    const bytes = await fromString.readFile('/f');
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(bytes as unknown as Uint8Array)).toBe('hi');

    const fromArrayBuffer = backendToSyncableFS(
      mockBackend({ readFile: vi.fn().mockResolvedValue(new Uint8Array([1, 2]).buffer) }),
    );
    expect(Array.from(await fromArrayBuffer.readFile('/f'))).toEqual([1, 2]);

    const passthrough = new Uint8Array([3, 4]);
    const fromBytes = backendToSyncableFS(
      mockBackend({ readFile: vi.fn().mockResolvedValue(passthrough) }),
    );
    expect(await fromBytes.readFile('/f')).toBe(passthrough);

    await fromString.writeFile('/f', 'x');
    expect((fromString as any).backendName).toBe('Object');
  });

  it('maps stat into mode/size/mtimeMs, accepting Date mtimes', async () => {
    const fs = backendToSyncableFS(
      mockBackend({
        stat: vi.fn().mockResolvedValue({ mode: 0o100644, size: 7, mtime: new Date(1000) }),
      }),
    );
    expect(await fs.stat('/f')).toEqual({ mode: 0o100644, size: 7, mtimeMs: 1000 });

    const noMtime = backendToSyncableFS(
      mockBackend({ stat: vi.fn().mockResolvedValue({ size: 1 }) }),
    );
    expect(await noMtime.stat('/f')).toEqual({ mode: undefined, size: 1, mtimeMs: 0 });
  });

  it('prefers the explicit name and falls back to backend.backendName', () => {
    const named = backendToSyncableFS(mockBackend(), 'explicit');
    expect((named as any).backendName).toBe('explicit');

    const fromBackend = backendToSyncableFS(mockBackend({ backendName: 'from-backend' }));
    expect((fromBackend as any).backendName).toBe('from-backend');
  });

  it('passes optional capabilities through', async () => {
    const onChange = vi.fn();
    const shouldSync = vi.fn().mockResolvedValue(true);
    const createSnapshot = vi.fn().mockResolvedValue({});
    const writeFileWithMtime = vi.fn().mockResolvedValue(undefined);
    const checkForUpdates = vi.fn().mockResolvedValue(true);

    const fs = backendToSyncableFS(
      mockBackend({ onChange, shouldSync, createSnapshot, writeFileWithMtime, checkForUpdates }),
    );

    (fs as any).onChange(vi.fn());
    expect(onChange).toHaveBeenCalled();
    await expect((fs as any).shouldSync()).resolves.toBe(true);
    await (fs as any).createSnapshot('/r', undefined);
    expect(createSnapshot).toHaveBeenCalledWith('/r', undefined);
    await (fs as any).writeFileWithMtime('/f', 'd', 5);
    expect(writeFileWithMtime).toHaveBeenCalledWith('/f', 'd', 5);
    await expect((fs as any).checkForUpdates()).resolves.toBe(true);
  });
});

describe('zenfsPromisesToSyncableFS', () => {
  function mockPromises(overrides: Record<string, any> = {}): any {
    return {
      readdir: vi.fn().mockResolvedValue([{ name: 'a' }, 'b']),
      readFile: vi.fn().mockResolvedValue('content'),
      writeFile: vi.fn().mockResolvedValue(undefined),
      utimes: vi.fn().mockResolvedValue(undefined),
      stat: vi.fn().mockResolvedValue({ mode: 0o100644, size: 3, mtimeMs: 9 }),
      mkdir: vi.fn().mockResolvedValue(undefined),
      unlink: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    };
  }

  it('normalizes Dirent-like readdir results to names', async () => {
    const p = mockPromises();
    expect(await zenfsPromisesToSyncableFS(p).readdir('/d')).toEqual(['a', 'b']);
  });

  it('delegates readFile with and without encoding', async () => {
    const p = mockPromises();
    const fs = zenfsPromisesToSyncableFS(p);
    expect(await fs.readFile('/f', 'utf-8')).toBe('content');
    expect(await fs.readFile('/f')).toBe('content');
    expect(p.readFile).toHaveBeenNthCalledWith(1, '/f', 'utf-8');
    expect(p.readFile).toHaveBeenNthCalledWith(2, '/f');
  });

  it('delegates writeFile/mkdir/unlink and maps stat', async () => {
    const p = mockPromises();
    const fs = zenfsPromisesToSyncableFS(p);
    await fs.writeFile('/f', 'd');
    await fs.mkdir('/d', { recursive: true });
    await fs.unlink('/f');
    expect(await fs.stat('/f')).toEqual({ mode: 0o100644, size: 3, mtimeMs: 9 });
    expect(p.writeFile).toHaveBeenCalledWith('/f', 'd');
    expect(p.mkdir).toHaveBeenCalledWith('/d', { recursive: true });
    expect(p.unlink).toHaveBeenCalledWith('/f');
  });

  it('exists() is stat-based', async () => {
    const ok = zenfsPromisesToSyncableFS(mockPromises());
    expect(await ok.exists('/f')).toBe(true);

    const missing = zenfsPromisesToSyncableFS(
      mockPromises({ stat: vi.fn().mockRejectedValue(new Error('ENOENT')) }),
    );
    expect(await missing.exists('/f')).toBe(false);
  });
});

describe('cachedFSToSyncableFS', () => {
  function mockCached(overrides: Record<string, any> = {}): any {
    return {
      readdir: vi.fn().mockResolvedValue(['x']),
      readFile: vi.fn().mockResolvedValue(new Uint8Array([0x68, 0x69])),
      writeFile: vi.fn().mockResolvedValue(undefined),
      unlink: vi.fn().mockResolvedValue(undefined),
      stat: vi.fn().mockResolvedValue({ mode: 0o100644, size: 2, mtimeMs: 4 }),
      mkdir: vi.fn().mockResolvedValue(undefined),
      exists: vi.fn().mockResolvedValue(false),
      ...overrides,
    };
  }

  it('decodes Uint8Array/string readFile results when encoding is requested', async () => {
    const fromBytes = cachedFSToSyncableFS(mockCached());
    expect(await fromBytes.readFile('/f', 'utf-8')).toBe('hi');

    const fromArrayBuffer = cachedFSToSyncableFS(
      mockCached({ readFile: vi.fn().mockResolvedValue(new TextEncoder().encode('ab').buffer) }),
    );
    expect(await fromArrayBuffer.readFile('/f', 'utf-8')).toBe('ab');

    const fromString = cachedFSToSyncableFS(
      mockCached({ readFile: vi.fn().mockResolvedValue('str') }),
    );
    expect(await fromString.readFile('/f', 'utf-8')).toBe('str');
  });

  it('normalizes readFile to Uint8Array without an encoding', async () => {
    const fromString = cachedFSToSyncableFS(
      mockCached({ readFile: vi.fn().mockResolvedValue('hi') }),
    );
    const bytes = await fromString.readFile('/f');
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(bytes as unknown as Uint8Array)).toBe('hi');

    const fromArrayBuffer = cachedFSToSyncableFS(
      mockCached({ readFile: vi.fn().mockResolvedValue(new Uint8Array([1]).buffer) }),
    );
    expect(Array.from(await fromArrayBuffer.readFile('/f'))).toEqual([1]);

    const original = new Uint8Array([9]);
    const passthrough = cachedFSToSyncableFS(
      mockCached({ readFile: vi.fn().mockResolvedValue(original) }),
    );
    expect(await passthrough.readFile('/f')).toBe(original);
  });

  it('delegates the rest of the FS surface and maps stat', async () => {
    const cached = mockCached();
    const fs = cachedFSToSyncableFS(cached, 'cache-name');
    expect(await fs.readdir('/d')).toEqual(['x']);
    await fs.writeFile('/f', 'd');
    await fs.mkdir('/d');
    await fs.unlink('/f');
    expect(await fs.exists('/f')).toBe(false);
    expect(await fs.stat('/f')).toEqual({ mode: 0o100644, size: 2, mtimeMs: 4 });
    expect((fs as any).backendName).toBe('cache-name');
  });

  it('falls back to the legacy mtime field and defaults the name', async () => {
    const fs = cachedFSToSyncableFS(
      mockCached({ stat: vi.fn().mockResolvedValue({ size: 1, mtime: 77 }) }),
    );
    expect(await fs.stat('/f')).toEqual({ mode: undefined, size: 1, mtimeMs: 77 });
    expect((fs as any).backendName).toBe('CachedFS');
  });
});
