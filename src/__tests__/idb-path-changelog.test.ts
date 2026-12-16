import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';

import { IdbPathFS, openPathDb } from '../idb-path-fs';

/**
 * 本地 path 库的「变更登记」语义。
 *
 * 设计前提：这个库只有本程序在写，且所有写入都经过 IdbPathFS 的 5 个方法。
 * 因此不需要靠"事后全树扫描"来发现变更 —— 写入时把 rev 和路径记下来，
 * 读的人只要带着自己的游标来取增量即可。
 */
let seq = 0;

async function freshFs(): Promise<IdbPathFS> {
  return openPathDb(`pathfs-changelog-${++seq}`);
}

describe('IdbPathFS 变更登记', () => {
  it('空库时 rev 为 0、没有任何变更', async () => {
    const fs = await freshFs();
    expect(await fs.getRev()).toBe(0);
    const delta = await fs.readChangesSince(0);
    expect(delta).toEqual({ rev: 0, paths: [], truncated: false });
    await fs.dispose();
  });

  it('writeFile 后 rev 前进，并记下该路径', async () => {
    const fs = await freshFs();
    await fs.writeFile('/a.json', 'x');
    expect(await fs.getRev()).toBe(1);
    expect(await fs.readChangesSince(0)).toEqual({ rev: 1, paths: ['/a.json'], truncated: false });
    await fs.dispose();
  });

  it('带游标取增量：只返回游标之后的变更', async () => {
    const fs = await freshFs();
    await fs.writeFile('/a.json', '1');
    await fs.writeFile('/b.json', '2');
    const rev1 = await fs.getRev();
    await fs.writeFile('/c.json', '3');

    expect(await fs.readChangesSince(0)).toEqual({
      rev: 3,
      paths: ['/a.json', '/b.json', '/c.json'],
      truncated: false,
    });
    expect(await fs.readChangesSince(rev1)).toEqual({ rev: 3, paths: ['/c.json'], truncated: false });
    // 游标已在最新处 → 无变更
    expect(await fs.readChangesSince(3)).toEqual({ rev: 3, paths: [], truncated: false });
    await fs.dispose();
  });

  it('删除/建目录/改名都进变更日志', async () => {
    const fs = await freshFs();
    await fs.mkdir('/dir', { recursive: true });
    await fs.writeFile('/dir/a.json', '1');
    await fs.unlink('/dir/a.json');
    await fs.writeFile('/dir/b.json', '2');
    await fs.rename('/dir/b.json', '/c.json');
    await fs.rmdir('/dir');

    const delta = await fs.readChangesSince(0);
    expect(delta.truncated).toBe(false);
    expect(delta.paths).toContain('/dir');
    expect(delta.paths).toContain('/dir/a.json');
    expect(delta.paths).toContain('/dir/b.json');
    expect(delta.paths).toContain('/c.json');
    await fs.dispose();
  });

  it('同一路径重复写会合并成一条，避免日志被单文件刷爆', async () => {
    const fs = await freshFs();
    for (let i = 0; i < 20; i++) await fs.writeFile('/hot.json', `v${i}`);
    const delta = await fs.readChangesSince(0);
    expect(delta.rev).toBe(20);
    expect(delta.paths).toEqual(['/hot.json']);
    await fs.dispose();
  });

  it('日志超过上限后，落后太多的读者会被告知 truncated', async () => {
    const fs = await freshFs();
    for (let i = 0; i < 8; i++) await fs.writeFile(`/f${i}.json`, String(i));
    // 上限压到 3，最容易触发截断
    await fs.setChangeLogLimit(3);
    for (let i = 8; i < 12; i++) await fs.writeFile(`/f${i}.json`, String(i));

    // 一个还记得 rev=1 的读者：1 之前的历史已经被丢掉
    const stale = await fs.readChangesSince(1);
    expect(stale.truncated).toBe(true);
    expect(stale.rev).toBe(12);

    // 一个跟进得上的读者：仍然能拿到完整增量
    const fresh = await fs.readChangesSince(10);
    expect(fresh.truncated).toBe(false);
    expect(fresh.paths.sort()).toEqual(['/f10.json', '/f11.json']);
    await fs.dispose();
  });

  it('元数据键不会出现在 readdir 结果里', async () => {
    const fs = await freshFs();
    await fs.writeFile('/a.json', 'x');
    expect(await fs.readdir('/')).toEqual(['a.json']);
    await fs.dispose();
  });

  it('aux 存取：写入后能原样读回，未写过返回 null', async () => {
    const fs = await freshFs();
    expect(await fs.readAux('snap:data')).toBeNull();
    await fs.writeAux('snap:data', { rev: 3, entries: [['/a.json', 1, 2]] });
    expect(await fs.readAux('snap:data')).toEqual({ rev: 3, entries: [['/a.json', 1, 2]] });
    await fs.writeAux('snap:data', { rev: 4, entries: [] });
    expect(await fs.readAux('snap:data')).toEqual({ rev: 4, entries: [] });
    await fs.dispose();
  });

  it('aux 写入不推进 rev（它是同步缓存，不是数据）', async () => {
    const fs = await freshFs();
    await fs.writeFile('/a.json', 'x');
    const rev = await fs.getRev();
    await fs.writeAux('snap:data', { rev: 1, entries: [] });
    expect(await fs.getRev()).toBe(rev);
    expect((await fs.readdir('/')).length).toBe(1);
    await fs.dispose();
  });
});
