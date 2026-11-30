/**
 * IndexedDB store self-repair. Uses a tiny in-memory fake of the
 * IDBFactory / IDBDatabase / IDBTransaction / IDBObjectStore surface that
 * `repairIndexedDBStore` actually touches (open/getAllKeys/getAll/put).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { repairIndexedDBStore } from '../idb-repair';

const originalIndexedDB = (globalThis as any).indexedDB;

// ---------------------------------------------------------------------------
// Minimal fake IndexedDB
// ---------------------------------------------------------------------------

function makeRequest<T>(fn: () => T): any {
  const req: any = {};
  queueMicrotask(() => {
    try {
      req.result = fn();
      req.onsuccess?.();
    } catch (err) {
      req.error = err;
      req.onerror?.();
    }
  });
  return req;
}

function errorRequest(message: string): any {
  const req: any = {};
  queueMicrotask(() => {
    req.error = new Error(message);
    req.onerror?.();
  });
  return req;
}

class FakeStore {
  constructor(private readonly store: Map<number, Uint8Array>) {}

  getAllKeys() {
    return makeRequest(() => Array.from(this.store.keys()));
  }

  getAll() {
    return makeRequest(() => Array.from(this.store.values()));
  }

  put(value: Uint8Array, key: number) {
    return makeRequest(() => {
      this.store.set(key, value);
      return key;
    });
  }
}

class FakeTx {
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  error: any = null;

  constructor(private readonly store: Map<number, Uint8Array>) {
    // All request promises settle in microtasks, so a macrotask completion
    // fires only after the whole scan/repair sequence has run.
    setTimeout(() => this.oncomplete?.(), 0);
  }

  objectStore() {
    return new FakeStore(this.store);
  }
}

class FakeDB {
  closed = false;
  readonly objectStoreNames: string[];
  constructor(readonly stores: Map<string, Map<number, Uint8Array>>) {
    this.objectStoreNames = Array.from(stores.keys());
  }

  transaction(name: string) {
    const store = this.stores.get(name);
    if (!store) throw new Error(`no such store: ${name}`);
    return new FakeTx(store);
  }

  close() {
    this.closed = true;
  }
}

function installDBs(dbs: Map<string, FakeDB>): void {
  (globalThis as any).indexedDB = {
    open(name: string) {
      const req: any = {};
      queueMicrotask(() => {
        const db = dbs.get(name);
        if (!db) {
          req.onerror?.();
          return;
        }
        req.result = db;
        req.onsuccess?.();
      });
      return req;
    },
  };
}

function dbWith(store: Map<number, Uint8Array>, opts: { name?: string } = {}): {
  dbs: Map<string, FakeDB>;
  store: Map<number, Uint8Array>;
  db: FakeDB;
} {
  const name = opts.name ?? 'main';
  const db = new FakeDB(new Map([[name, store]]));
  return { dbs: new Map([['testdb', db]]), store, db };
}

/** Build a 4096-byte directory inode pointing at `dataSlot`. */
function dirInode(
  dataSlot: number,
  ino: number,
  opts: { mode?: number; mtime?: number } = {},
): Uint8Array {
  const bytes = new Uint8Array(4096);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, dataSlot, true);
  view.setUint16(12, opts.mode ?? 0o40000, true);
  view.setFloat64(42, opts.mtime ?? 1.7e12, true);
  view.setUint32(58, ino, true);
  return bytes;
}

function dec(bytes: Uint8Array | undefined): string {
  return bytes ? new TextDecoder().decode(bytes) : '<missing>';
}

beforeEach(() => {
  delete (globalThis as any).indexedDB;
  delete (globalThis as any).__zenfsIdbRepair;
});

afterEach(() => {
  if (originalIndexedDB === undefined) delete (globalThis as any).indexedDB;
  else (globalThis as any).indexedDB = originalIndexedDB;
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('repairIndexedDBStore — early exits', () => {
  it('returns null when indexedDB is unavailable', async () => {
    expect(await repairIndexedDBStore('testdb')).toBeNull();
    const trace = (globalThis as any).__zenfsIdbRepair;
    expect(trace.some((e: any) => e.phase === 'skip: no indexedDB')).toBe(true);
  });

  it('returns null when the database cannot be opened', async () => {
    installDBs(new Map());
    expect(await repairIndexedDBStore('testdb')).toBeNull();
    const trace = (globalThis as any).__zenfsIdbRepair;
    expect(trace.some((e: any) => e.phase === 'skip: db not opened')).toBe(true);
  });

  it('returns null when the database has no object store', async () => {
    const db = new FakeDB(new Map());
    installDBs(new Map([['testdb', db]]));
    expect(await repairIndexedDBStore('testdb')).toBeNull();
    expect(db.closed).toBe(true);
  });

  it('returns null when indexedDB.open throws', async () => {
    (globalThis as any).indexedDB = {
      open() {
        throw new Error('blocked by policy');
      },
    };
    expect(await repairIndexedDBStore('testdb')).toBeNull();
  });

  it('returns null when the transaction cannot be created', async () => {
    const db = new FakeDB(new Map([['main', new Map()]]));
    (db as any).transaction = () => {
      throw new Error('transaction failed');
    };
    installDBs(new Map([['testdb', db]]));
    expect(await repairIndexedDBStore('testdb')).toBeNull();
    const trace = (globalThis as any).__zenfsIdbRepair;
    expect(trace.some((e: any) => e.phase === 'error')).toBe(true);
    expect(db.closed).toBe(true);
  });

  it('returns null when reading the store fails', async () => {
    const db = new FakeDB(new Map([['main', new Map()]]));
    (db as any).transaction = () => ({
      objectStore: () => ({
        getAllKeys: () => errorRequest('read failed'),
      }),
    });
    installDBs(new Map([['testdb', db]]));
    expect(await repairIndexedDBStore('testdb')).toBeNull();
  });
});

describe('repairIndexedDBStore — valid stores', () => {
  it('leaves a decodable JSON listing untouched', async () => {
    const store = new Map<number, Uint8Array>([
      [5, new TextEncoder().encode('{"a":1}')],
      [10, dirInode(5, 10)],
    ]);
    const { dbs, db } = dbWith(store);
    installDBs(dbs);

    const result = await repairIndexedDBStore('testdb');
    expect(result).toEqual({ scanned: 2, repaired: 0, details: [] });
    expect(dec(store.get(5))).toBe('{"a":1}');
    expect(db.closed).toBe(true);
  });

  it('accepts numeric-string listing values', async () => {
    const store = new Map<number, Uint8Array>([
      [5, new TextEncoder().encode('{"a":"12"}')],
      [10, dirInode(5, 10)],
    ]);
    installDBs(dbWith(store).dbs);
    const result = await repairIndexedDBStore('testdb');
    expect(result?.repaired).toBe(0);
  });

  it('treats a non-JSON magic byte as a valid binary listing', async () => {
    const store = new Map<number, Uint8Array>([
      [5, new Uint8Array([0x00, 0x01, 0x02])],
      [10, dirInode(5, 10)],
    ]);
    installDBs(dbWith(store).dbs);
    const result = await repairIndexedDBStore('testdb');
    expect(result?.repaired).toBe(0);
  });

  it('ignores non-directory inodes and non-4096-byte values', async () => {
    const store = new Map<number, Uint8Array>([
      [1, new TextEncoder().encode('short')],
      [10, dirInode(5, 10, { mode: 0o100644 })],
    ]);
    installDBs(dbWith(store).dbs);
    const result = await repairIndexedDBStore('testdb');
    expect(result?.scanned).toBe(2);
    expect(result?.repaired).toBe(0);
  });

  it('ignores inodes whose ino or mtime do not look like a directory', async () => {
    const store = new Map<number, Uint8Array>([
      [10, dirInode(5, 999)],
      [11, dirInode(5, 11, { mtime: 1 })],
    ]);
    installDBs(dbWith(store).dbs);
    const result = await repairIndexedDBStore('testdb');
    expect(result?.scanned).toBe(2);
    expect(result?.repaired).toBe(0);
  });

  it('ignores non-Uint8Array values', async () => {
    const store = new Map<number, Uint8Array>([
      // Deliberately store a non-byte value; the fake is loosely typed.
      [1, 'a string' as any],
    ]);
    installDBs(dbWith(store).dbs);
    const result = await repairIndexedDBStore('testdb');
    expect(result).toEqual({ scanned: 0, repaired: 0, details: [] });
  });
});

describe('repairIndexedDBStore — repairs', () => {
  it('resets a directory listing slot that holds non-listing bytes', async () => {
    const store = new Map<number, Uint8Array>([
      [5, new TextEncoder().encode('{"path":"gone","type":"file"}')],
      [10, dirInode(5, 10)],
    ]);
    installDBs(dbWith(store).dbs);

    const result = await repairIndexedDBStore('testdb');
    expect(result?.scanned).toBe(2);
    expect(result?.repaired).toBe(1);
    expect(result?.details[0]).toMatchObject({ key: 10, data: 5 });
    expect(result?.details[0].reason).toMatch(/non-listing/);
    expect(dec(store.get(5))).toBe('{}');
  });

  it('recreates a missing listing slot', async () => {
    const store = new Map<number, Uint8Array>([[10, dirInode(99, 10)]]);
    installDBs(dbWith(store).dbs);

    const result = await repairIndexedDBStore('testdb');
    expect(result?.repaired).toBe(1);
    expect(result?.details[0].reason).toMatch(/missing/);
    expect(dec(store.get(99))).toBe('{}');
  });

  it('repairs an empty listing payload', async () => {
    const store = new Map<number, Uint8Array>([
      [5, new Uint8Array(0)],
      [10, dirInode(5, 10)],
    ]);
    installDBs(dbWith(store).dbs);

    const result = await repairIndexedDBStore('testdb');
    expect(result?.repaired).toBe(1);
    expect(dec(store.get(5))).toBe('{}');
  });

  it('repairs a listing object with non-numeric values', async () => {
    const store = new Map<number, Uint8Array>([
      [5, new TextEncoder().encode('{"a":[1,2,3]}')],
      [10, dirInode(5, 10)],
    ]);
    installDBs(dbWith(store).dbs);

    const result = await repairIndexedDBStore('testdb');
    expect(result?.repaired).toBe(1);
    expect(dec(store.get(5))).toBe('{}');
  });

  it('repairs malformed JSON that starts with the legacy magic byte', async () => {
    const store = new Map<number, Uint8Array>([
      [5, new TextEncoder().encode('{oops')],
      [10, dirInode(5, 10)],
    ]);
    installDBs(dbWith(store).dbs);

    const result = await repairIndexedDBStore('testdb');
    expect(result?.repaired).toBe(1);
  });
});
