/**
 * Extra coverage for src/version.ts:
 * - verifyOrRepairVersion: missing sidecar / matching hash / crash repair
 * - readVersionForConfig legacy `.name.version` fallback
 * - sha256: known vectors, subarray input, pure-JS fallback
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createBackend } from '../backend-registry';
import { backendToSyncableFS } from '../adapters';
import {
  incrementVersion,
  verifyOrRepairVersion,
  readVersion,
  writeVersion,
  versionPathFor,
  legacyVersionPathFor,
  sha256,
} from '../version';

async function freshFS(tag: string) {
  const backend = await createBackend({
    type: 'InMemory',
    options: { label: `version-extra-${tag}-${Date.now()}-${Math.random()}` },
  });
  return backendToSyncableFS(backend);
}

const enc = (s: string) => new TextEncoder().encode(s);

describe('verifyOrRepairVersion', () => {
  it('returns null when no version sidecar exists', async () => {
    const fs = await freshFS('none');
    await fs.writeFile('/app/db.json', enc('{"a":1}'));
    expect(await verifyOrRepairVersion(fs, '/app/db.json', 'author')).toBeNull();
  });

  it('returns null for a path that is itself a version sidecar', async () => {
    const fs = await freshFS('sidecar');
    await fs.writeFile('/app/db.json.version', enc('{}'));
    expect(await verifyOrRepairVersion(fs, '/app/db.json.version', 'author')).toBeNull();
  });

  it('returns the existing meta unchanged when the hash matches', async () => {
    const fs = await freshFS('match');
    const content = enc('{"a":1}');
    await fs.writeFile('/app/db.json', content);
    const meta = await incrementVersion(fs, '/app/db.json', content, 'author');
    await writeVersion(fs, versionPathFor('/app/db.json')!, meta);

    const verified = await verifyOrRepairVersion(fs, '/app/db.json', 'author');
    expect(verified).toEqual(meta);
    expect(verified?.version).toBe(1);
  });

  it('repairs a stale sidecar by bumping the version and persisting it', async () => {
    const fs = await freshFS('repair');
    // Sidecar claims version 1 for the original content...
    const original = enc('{"a":1}');
    const meta = await incrementVersion(fs, '/app/db.json', original, 'author');
    await writeVersion(fs, versionPathFor('/app/db.json')!, meta);

    // ...but the file was overwritten out-of-band (crash before sidecar write).
    const changed = enc('{"a":2}');
    await fs.writeFile('/app/db.json', changed);

    const repaired = await verifyOrRepairVersion(fs, '/app/db.json', 'recovery');
    expect(repaired?.version).toBe(2);
    expect(repaired?.author).toBe('recovery');
    expect(repaired?.hash).toBe(await sha256(changed));

    // The repaired sidecar must be written back to disk.
    const stored = await readVersion(fs, versionPathFor('/app/db.json')!);
    expect(stored).toEqual(repaired);
  });

  it('handles string reads returned by some backends', async () => {
    const fs = await freshFS('string-read');
    const versionJson = JSON.stringify({
      version: 3,
      hash: await sha256(enc('{"x":1}')),
      author: 'a',
      timestamp: 1,
    });
    const raw: any = {
      async readFile(path: string, _encoding?: string) {
        // backends may always return UTF-8 text, even without an encoding
        return path.endsWith('.version') ? versionJson : '{"x":1}';
      },
      async writeFile() {},
      async readdir() {
        return [];
      },
      async stat() {
        return {};
      },
      async exists() {
        return true;
      },
      async mkdir() {},
      async unlink() {},
    };
    await writeVersion(raw, versionPathFor('/app/s.json')!, {
      version: 3,
      hash: await sha256(enc('{"x":1}')),
      author: 'a',
      timestamp: 1,
    });
    const verified = await verifyOrRepairVersion(raw, '/app/s.json', 'a');
    expect(verified?.version).toBe(3);
  });

  it('returns null when the config file cannot be read', async () => {
    const fs = await freshFS('unreadable');
    await writeVersion(fs, versionPathFor('/app/missing.json')!, {
      version: 1,
      hash: 'sha256:deadbeef',
      author: 'a',
      timestamp: 1,
    });
    expect(await verifyOrRepairVersion(fs, '/app/missing.json', 'a')).toBeNull();
  });
});

describe('readVersionForConfig legacy fallback', () => {
  it('reads a legacy `.name.version` sidecar when the new path is absent', async () => {
    const fs = await freshFS('legacy');
    const content = enc('{"legacy":true}');
    await fs.writeFile('/app/old.json', content);

    const legacyPath = legacyVersionPathFor('/app/old.json')!;
    expect(legacyPath).toBe('/app/.old.json.version');
    const meta = {
      version: 7,
      hash: await sha256(content),
      author: 'legacy-author',
      timestamp: 1,
    };
    await writeVersion(fs, legacyPath, meta);

    // incrementVersion goes through readVersionForConfig.
    const next = await incrementVersion(fs, '/app/old.json', content, 'new-author');
    expect(next.version).toBe(7);
    expect(next.author).toBe('legacy-author');
  });

  it('prefers the new sidecar over the legacy one', async () => {
    const fs = await freshFS('new-wins');
    const content = enc('{"k":1}');
    await fs.writeFile('/app/f.json', content);

    await writeVersion(fs, legacyVersionPathFor('/app/f.json')!, {
      version: 2,
      hash: 'sha256:legacy',
      author: 'legacy',
      timestamp: 1,
    });
    await writeVersion(fs, versionPathFor('/app/f.json')!, {
      version: 5,
      hash: await sha256(content),
      author: 'new',
      timestamp: 2,
    });

    const verified = await verifyOrRepairVersion(fs, '/app/f.json', 'x');
    expect(verified?.version).toBe(5);
    expect(verified?.author).toBe('new');
  });

  it('does not use a legacy path for dotfile configs or version files', () => {
    expect(legacyVersionPathFor('/app/.env')).toBeNull();
    expect(legacyVersionPathFor('/app/x.version')).toBeNull();
    expect(versionPathFor('/app/.env')).toBe('/app/.env.version');
  });
});

describe('sha256', () => {
  const originalCrypto = globalThis.crypto;
  const originalWindow = (globalThis as any).window;

  afterEach(() => {
    Object.defineProperty(globalThis, 'crypto', {
      value: originalCrypto,
      configurable: true,
      writable: true,
    });
    if (originalWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = originalWindow;
  });

  it('hashes with the prefixed hex digest (webcrypto path)', async () => {
    expect(await sha256(enc('abc'))).toBe(
      'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(await sha256(new Uint8Array(0))).toBe(
      'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });

  it('honors byteOffset/byteLength for subarray input', async () => {
    const backing = new Uint8Array([0, 0x61, 0x62, 0x63, 0]);
    const view = backing.subarray(1, 4); // "abc"
    expect(await sha256(view)).toBe(
      'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('falls back to the pure-JS implementation when no native crypto is available', async () => {
    Object.defineProperty(globalThis, 'crypto', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    (globalThis as any).window = {}; // hide the Node.js crypto branch

    expect(await sha256(enc('abc'))).toBe(
      'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(await sha256(new Uint8Array(0))).toBe(
      'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });
});
