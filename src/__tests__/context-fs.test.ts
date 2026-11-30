/**
 * Chroot FS proxy coverage: access/rename, sync stubs, hidden/read-only/confirm
 * prefixes, hooks, and createFullFS.
 */
import { describe, it, expect, vi } from 'vitest';
import { createChrootFS, createFullFS } from '../context-fs';

function mockInner(overrides: Record<string, any> = {}): any {
  return {
    readFile: vi.fn().mockResolvedValue('data'),
    writeFile: vi.fn().mockResolvedValue(undefined),
    readdir: vi.fn().mockResolvedValue(['a.txt', '.keep']),
    stat: vi.fn().mockResolvedValue({ mode: 0o100644, size: 4, mtime: 55 }),
    exists: vi.fn().mockResolvedValue(true),
    mkdir: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    rmdir: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('createChrootFS — path isolation', () => {
  it('chroots paths under the root and blocks escapes', async () => {
    const inner = mockInner();
    const fs = createChrootFS(inner, '/app');
    await fs.promises.readFile('/db.json');
    await fs.promises.readFile('/../../etc/passwd');
    expect(inner.readFile).toHaveBeenNthCalledWith(1, '/app/db.json', undefined);
    expect(inner.readFile).toHaveBeenNthCalledWith(2, '/app/etc/passwd', undefined);
  });

  it('createFullFS uses / as root', async () => {
    const inner = mockInner();
    const fs = createFullFS(inner);
    await fs.promises.readFile('/.meta/group.json');
    expect(inner.readFile).toHaveBeenCalledWith('/.meta/group.json', undefined);
  });

  it('hides configured prefixes from reads, lists and writes', async () => {
    const inner = mockInner();
    const fs = createChrootFS(inner, '/app', {
      hiddenPrefixes: ['/app/.meta', '/app/sub/.keep'],
    });

    await expect(fs.promises.readFile('/.meta/x')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.promises.writeFile('/.meta/x', 'v')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.promises.exists('/.meta/x')).toBe(false);

    expect(await fs.promises.readdir('/sub')).toEqual(['a.txt']);
  });
});

describe('createChrootFS — write hooks and permissions', () => {
  it('access() resolves for existing paths and throws ENOENT otherwise', async () => {
    const found = createChrootFS(mockInner(), '/app');
    await expect(found.promises.access('/f')).resolves.toBeUndefined();

    const missing = createChrootFS(mockInner({ exists: vi.fn().mockResolvedValue(false) }), '/app');
    await expect(missing.promises.access('/f')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rename() resolves both paths and delegates', async () => {
    const inner = mockInner();
    const fs = createChrootFS(inner, '/app');
    await fs.promises.rename('/old', '/new');
    expect(inner.rename).toHaveBeenCalledWith('/app/old', '/app/new');
  });

  it('rename() tolerates an inner FS without rename', async () => {
    const fs = createChrootFS(mockInner({ rename: undefined }), '/app');
    await expect(fs.promises.rename('/a', '/b')).resolves.toBeUndefined();
  });

  it('rejects writes under read-only prefixes but allows reads', async () => {
    const inner = mockInner();
    const fs = createChrootFS(inner, '/app', { readOnlyPrefixes: ['/app/.meta'] });

    expect(await fs.promises.readFile('/.meta/x')).toBe('data');
    await expect(fs.promises.writeFile('/.meta/x', 'v')).rejects.toMatchObject({ code: 'EPERM' });
    await expect(fs.promises.mkdir('/.meta/d')).rejects.toMatchObject({ code: 'EPERM' });
    await expect(fs.promises.unlink('/.meta/x')).rejects.toMatchObject({ code: 'EPERM' });
  });

  it('requires { confirm: true } for confirm-only prefixes', async () => {
    const inner = mockInner();
    const fs = createChrootFS(inner, '/app', { confirmPrefixes: ['/app/.meta/group.json'] });

    await expect(fs.promises.writeFile('/.meta/group.json', 'v')).rejects.toMatchObject({
      code: 'ECONFIRM',
    });
    await fs.promises.writeFile('/.meta/group.json', 'v', { confirm: true });
    expect(inner.writeFile).toHaveBeenCalledWith('/app/.meta/group.json', 'v', { confirm: true });
  });

  it('calls onWrite after a successful writeFile', async () => {
    const onWrite = vi.fn();
    const inner = mockInner();
    const fs = createChrootFS(inner, '/app', { onWrite });
    await fs.promises.writeFile('/f', 'v');
    expect(onWrite).toHaveBeenCalledWith('/f', 'v');
  });

  it('delegates unlink/rmdir to tombstone hooks when provided', async () => {
    const onUnlink = vi.fn().mockResolvedValue(undefined);
    const inner = mockInner();
    const fs = createChrootFS(inner, '/app', { onUnlink });
    await fs.promises.unlink('/f');
    await fs.promises.rmdir('/d');
    expect(onUnlink).toHaveBeenNthCalledWith(1, '/app/f');
    expect(onUnlink).toHaveBeenNthCalledWith(2, '/app/d');
    expect(inner.unlink).not.toHaveBeenCalled();
    expect(inner.rmdir).not.toHaveBeenCalled();
  });

  it('prefers onRmdir over onUnlink and falls back to inner.rmdir', async () => {
    const onUnlink = vi.fn();
    const onRmdir = vi.fn().mockResolvedValue(undefined);
    const withHook = createChrootFS(mockInner(), '/app', { onUnlink, onRmdir });
    await withHook.promises.rmdir('/d');
    expect(onRmdir).toHaveBeenCalledWith('/app/d');
    expect(onUnlink).not.toHaveBeenCalled();

    const inner = mockInner();
    const plain = createChrootFS(inner, '/app');
    await plain.promises.rmdir('/d');
    expect(inner.rmdir).toHaveBeenCalledWith('/app/d');
  });

  it('normalizes stat output', async () => {
    const fs = createChrootFS(mockInner(), '/app');
    expect(await fs.promises.stat('/f')).toEqual({ mode: 0o100644, size: 4, mtimeMs: 55 });

    const legacy = createChrootFS(
      mockInner({ stat: vi.fn().mockResolvedValue({ size: 1, mtime: 8 }) }),
      '/app',
    );
    expect(await legacy.promises.stat('/f')).toEqual({ mode: undefined, size: 1, mtimeMs: 8 });
  });
});

describe('createChrootFS — sync stubs', () => {
  it('throws clear errors for unsupported sync reads', () => {
    const fs: any = createChrootFS(mockInner(), '/app');
    expect(() => fs.readFileSync('/f')).toThrow(/not supported/);
    expect(() => fs.existsSync('/f')).toThrow(/not supported/);
    expect(() => fs.readdirSync('/')).toThrow(/not supported/);
    expect(() => fs.statSync('/f')).toThrow(/not supported/);
  });

  it('fire-and-forgets sync writes', async () => {
    const inner = mockInner();
    const fs: any = createChrootFS(inner, '/app');
    fs.writeFileSync('/f', 'v');
    fs.mkdirSync('/d');
    fs.unlinkSync('/f');
    await new Promise((r) => setTimeout(r, 0));
    expect(inner.writeFile).toHaveBeenCalledWith('/app/f', 'v', undefined);
    expect(inner.mkdir).toHaveBeenCalledWith('/app/d', undefined);
    expect(inner.unlink).toHaveBeenCalledWith('/app/f');
  });
});
