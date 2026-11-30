/**
 * Coverage for the default serializer chain (JSON + text) and path mapping.
 */
import { describe, it, expect } from 'vitest';
import {
  createSerializerChain,
  configKeyToFilePath,
  getExtension,
} from '../serializer';

const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe('createSerializerChain', () => {
  it('serializes .json with JSON encoding', () => {
    const chain = createSerializerChain();
    const bytes = chain.serialize({ a: 1 }, '/app/db.json');
    expect(JSON.parse(dec(bytes))).toEqual({ a: 1 });
    expect(chain.deserialize(bytes, '/app/db.json')).toEqual({ a: 1 });
  });

  it('serializes plain text extensions with the text serializer', () => {
    const chain = createSerializerChain();
    for (const path of ['/app/notes.txt', '/app/README.md', '/app/run.log']) {
      expect(dec(chain.serialize('hello', path))).toBe('hello');
      expect(chain.deserialize(new TextEncoder().encode('hello'), path)).toBe('hello');
    }
  });

  it('uses the text serializer for extension-less paths', () => {
    const chain = createSerializerChain();
    const path = '/app/README';
    expect(dec(chain.serialize(42, path))).toBe('42');
    expect(chain.deserialize(new TextEncoder().encode('42'), path)).toBe('42');
  });

  it('falls back to JSON for unknown extensions', () => {
    const chain = createSerializerChain();
    const path = '/app/config.yaml';
    const bytes = chain.serialize({ a: 1 }, path);
    expect(JSON.parse(dec(bytes))).toEqual({ a: 1 });
  });

  it('falls back to JSON when no path hint is given', () => {
    const chain = createSerializerChain();
    const bytes = chain.serialize({ a: 1 });
    expect(JSON.parse(dec(bytes))).toEqual({ a: 1 });
    expect(chain.deserialize(bytes)).toEqual({ a: 1 });
  });

  it('lets a custom serializer win for paths it can handle', () => {
    const chain = createSerializerChain({
      serialize: () => new TextEncoder().encode('CUSTOM'),
      deserialize: () => 'custom-value',
      canHandle: (path: string) => path.endsWith('.custom'),
    });
    expect(dec(chain.serialize({}, '/x.custom'))).toBe('CUSTOM');
    expect(chain.deserialize(new Uint8Array(), '/x.custom')).toBe('custom-value');
    // Default serializers still handle their own extensions.
    expect(JSON.parse(dec(chain.serialize({ a: 1 }, '/x.json')))).toEqual({ a: 1 });
  });

  it('canHandle is true only for known extensions or the custom one', () => {
    const chain = createSerializerChain();
    expect(chain.canHandle('/a.json')).toBe(true);
    expect(chain.canHandle('/a.txt')).toBe(true);
    expect(chain.canHandle('/a')).toBe(true);
    expect(chain.canHandle('/a.yaml')).toBe(false);
  });
});

describe('configKeyToFilePath', () => {
  it('appends .json when there is no extension', () => {
    expect(configKeyToFilePath('db/host')).toBe('/db/host.json');
    expect(configKeyToFilePath('notes')).toBe('/notes.json');
  });

  it('preserves existing extensions and leading slash', () => {
    expect(configKeyToFilePath('/readme.md')).toBe('/readme.md');
    expect(configKeyToFilePath('config.yaml')).toBe('/config.yaml');
  });
});

describe('getExtension', () => {
  it('returns the extension including the dot', () => {
    expect(getExtension('/a/b.json')).toBe('.json');
    expect(getExtension('b.txt')).toBe('.txt');
  });

  it('ignores dots in directory names', () => {
    expect(getExtension('/a.b/c')).toBe('');
  });

  it('does not treat a trailing dot as an extension', () => {
    expect(getExtension('/a/b.')).toBe('');
  });
});
