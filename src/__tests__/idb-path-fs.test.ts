import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';

import { DIR_MODE, FILE_MODE, IdbPathFS, PATH_STORE, openPathDb } from '../idb-path-fs';
import { createBackend, listBackends } from '../backend-registry';

// 运行时由 fake-indexeddb/auto 注入；本包 tsconfig 不含 DOM lib，这里只补类型。
declare const indexedDB: any;

let seq = 0;

function deleteDb(name: string): Promise<void> {
  return new Promise((resolve) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
}

/** 每个用例一个全新库名，避免连接互锁。 */
async function freshFs(name?: string): Promise<IdbPathFS> {
  const dbName = name ?? `pathfs-test-${++seq}`;
  return openPathDb(dbName);
}

/** 直接读原始 key，用来断言"没有残留"。 */
function rawKeys(dbName: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(PATH_STORE)) db.createObjectStore(PATH_STORE);
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(PATH_STORE, 'readonly');
      const keysReq = tx.objectStore(PATH_STORE).getAllKeys();
      keysReq.onsuccess = () => {
        db.close();
        resolve(keysReq.result as string[]);
      };
      keysReq.onerror = () => {
        db.close();
        reject(keysReq.error);
      };
    };
    req.onerror = () => reject(req.error);
  });
}

describe('IdbPathFS — 基本读写', () => {
  it('建文件后 exists / stat / readFile / readdir 全部正确', async () => {
    const fs = await freshFs();
    await fs.writeFile('/.config/backends/Gitee.json', '{"id":"Gitee"}');

    expect(await fs.exists('/.config/backends/Gitee.json')).toBe(true);
    expect(await fs.readFile('/.config/backends/Gitee.json', 'utf-8')).toBe('{"id":"Gitee"}');

    const st = await fs.stat('/.config/backends/Gitee.json');
    expect(st.size).toBe(14);
    expect(st.mode & 0o40000).toBe(0);
    expect(st.mode).toBe(FILE_MODE);

    // 父目录被隐式创建，且可以直接 stat
    const dirSt = await fs.stat('/.config/backends');
    expect(dirSt.mode).toBe(DIR_MODE);
    expect((dirSt.mode & 0o40000) === 0o40000).toBe(true);

    expect(await fs.readdir('/.config/backends')).toEqual(['Gitee.json']);
    expect(await fs.readdir('/.config')).toEqual(['backends']);
    expect(await fs.readdir('/')).toEqual(['.config']);
  });

  it('读不存在的路径报 ENOENT，读目录报 EISDIR', async () => {
    const fs = await freshFs();
    await fs.writeFile('/a/x.json', 'x');

    await expect(fs.readFile('/a/none.json')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.readFile('/a')).rejects.toMatchObject({ code: 'EISDIR' });
    await expect(fs.stat('/a/none')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.readdir('/a/none')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('IdbPathFS — 删除', () => {
  it('unlink 之后 readdir 不含它，且库里无残留 key', async () => {
    const fs = await freshFs();
    await fs.writeFile('/a/x.json', 'x');
    await fs.writeFile('/a/y.json', 'y');
    await fs.unlink('/a/x.json');

    expect(await fs.readdir('/a')).toEqual(['y.json']);
    expect(await fs.exists('/a/x.json')).toBe(false);

    const keys = await rawKeys(fs.name);
    expect(keys).not.toContain('/a/x.json');
    expect(keys).toContain('/a/y.json');
    expect(keys).toContain('/a/');
  });

  it('unlink 目录报 EISDIR，rmdir 非空报 ENOTEMPTY', async () => {
    const fs = await freshFs();
    await fs.mkdir('/a/b', { recursive: true });
    await fs.writeFile('/a/b/x.json', 'x');

    await expect(fs.unlink('/a')).rejects.toMatchObject({ code: 'EISDIR' });
    await expect(fs.rmdir('/a')).rejects.toMatchObject({ code: 'ENOTEMPTY' });

    await fs.unlink('/a/b/x.json');
    await fs.rmdir('/a/b');
    expect(await fs.readdir('/a')).toEqual([]);
    await fs.rmdir('/a');
    expect(await fs.exists('/a')).toBe(false);
  });
});

describe('IdbPathFS — 前缀区间', () => {
  it('/a/b 与 /a/bc 互不串', async () => {
    const fs = await freshFs();
    await fs.writeFile('/a/b/one.json', '1');
    await fs.writeFile('/a/bc/two.json', '2');

    expect(await fs.readdir('/a/b')).toEqual(['one.json']);
    expect(await fs.readdir('/a/bc')).toEqual(['two.json']);
    expect(await fs.readdir('/a')).toEqual(['b', 'bc']);
  });

  it('目录占位命中不需要扫描：mkdir 后 stat 直接返回目录', async () => {
    const fs = await freshFs();
    await fs.mkdir('/x/y', { recursive: true });

    const st = await fs.stat('/x/y');
    expect(st.mode).toBe(DIR_MODE);
    expect(await fs.readdir('/x/y')).toEqual([]);

    const keys = await rawKeys(fs.name);
    expect(keys).toContain('/x/');
    expect(keys).toContain('/x/y/');
  });
});

describe('IdbPathFS — 两个连接（模拟两个标签页）', () => {
  it('并发写同目录不同文件：两个都在，互不覆盖', async () => {
    const dbName = `pathfs-test-${++seq}`;
    const a = await freshFs(dbName);
    const b = await freshFs(dbName);

    await Promise.all([
      a.writeFile('/d/x.json', 'payload-x'),
      b.writeFile('/d/y.json', 'payload-y'),
    ]);

    const c = await freshFs(dbName);
    expect(await c.readdir('/d')).toEqual(['x.json', 'y.json']);
    expect(await c.readFile('/d/x.json', 'utf-8')).toBe('payload-x');
    expect(await c.readFile('/d/y.json', 'utf-8')).toBe('payload-y');
  });

  it('并发写同一文件：结果是完整的一份，不是半截或空', async () => {
    const dbName = `pathfs-test-${++seq}`;
    const a = await freshFs(dbName);
    const b = await freshFs(dbName);

    const pa = 'A'.repeat(64);
    const pb = 'B'.repeat(128);
    await Promise.all([a.writeFile('/same.json', pa), b.writeFile('/same.json', pb)]);

    const c = await freshFs(dbName);
    const got = await c.readFile('/same.json', 'utf-8');
    expect([pa, pb]).toContain(got);
    expect((await c.stat('/same.json')).size).toBe(got.length);
  });
});

describe('IdbPathFS — rename', () => {
  it('目录改名把整棵子树迁走，旧前缀清空', async () => {
    const fs = await freshFs();
    await fs.writeFile('/a/b/c.json', 'c');
    await fs.writeFile('/a/b/sub/d.json', 'd');
    await fs.writeFile('/a/e.json', 'e');

    await fs.rename('/a/b', '/z');

    expect(await fs.readdir('/z')).toEqual(['c.json', 'sub']);
    expect(await fs.readFile('/z/sub/d.json', 'utf-8')).toBe('d');
    expect(await fs.readdir('/a')).toEqual(['e.json']);

    const keys = await rawKeys(fs.name);
    expect(keys.filter(k => k.startsWith('/a/b/'))).toEqual([]);
  });

  it('文件改名保留内容', async () => {
    const fs = await freshFs();
    await fs.writeFile('/a/x.json', 'hello');
    await fs.rename('/a/x.json', '/a/y.json');

    expect(await fs.exists('/a/x.json')).toBe(false);
    expect(await fs.readFile('/a/y.json', 'utf-8')).toBe('hello');
  });

  it('不允许把目录移进自己的子树', async () => {
    const fs = await freshFs();
    await fs.mkdir('/a/b', { recursive: true });
    await expect(fs.rename('/a', '/a/b/a')).rejects.toMatchObject({ code: 'EINVAL' });
  });
});

describe('IdbPathFS — 失败不影响其它记录', () => {
  it('往目录路径写文件报 EISDIR，兄弟文件完好', async () => {
    const fs = await freshFs();
    await fs.writeFile('/a/x.json', 'x');
    await fs.mkdir('/a', { recursive: true });

    await expect(fs.writeFile('/a', 'oops')).rejects.toMatchObject({ code: 'EISDIR' });
    expect(await fs.readFile('/a/x.json', 'utf-8')).toBe('x');
    expect(await fs.readdir('/a')).toEqual(['x.json']);
  });

  it('mtime 可以显式指定（同步需要保留原时间）', async () => {
    const fs = await freshFs();
    await fs.writeFile('/a/x.json', 'x', { mtime: 1795577765279 });
    expect((await fs.stat('/a/x.json')).mtimeMs).toBe(1795577765279);
  });
});

describe('IdbPathFS — 后端注册', () => {
  it('注册为 IndexedDBPath，可通过 createBackend 实例化并满足 BackendInstance', async () => {
    expect(listBackends()).toContain('IndexedDBPath');

    const be = await createBackend({ type: 'IndexedDBPath', options: { storeName: `pathfs-reg-${++seq}` } });
    await be.writeFile('/a/x.json', 'x');
    expect(await be.readdir('/a')).toEqual(['x.json']);
    expect(await be.exists('/a/x.json')).toBe(true);
    expect((await be.stat('/a/x.json')).size).toBe(1);
    await be.dispose?.();
  });
});
