/**
 * 人工作废标记（`obsolete: true`）的语义：
 *
 * - 只对目录墓碑生效，只能由用户手改墓碑文件设置；
 * - 一旦为 `true`，整条墓碑被忽略 —— 不删路径、不参与 GC、不进同步排除表；
 * - 读取阶段就过滤，所以系统的任何自动写入路径都碰不到它（标记不会被清掉）；
 * - 同一路径的多份墓碑，只要有一份 obsolete 就整体作废。
 */
import { describe, it, expect } from 'vitest';
import { createBackend } from '../backend-registry';
import {
  encodeMetaPath,
  isDirectoryTombstone,
  isObsoleteTombstone,
  parseTombstoneFile,
  readTombstonesFromFs,
  serializeTombstone,
  TOMBSTONES_DIR,
  TombstoneStore,
} from '../group-meta';
import type { TombstoneMeta } from '../types';

const dirTombstone: TombstoneMeta = {
  path: '/struct',
  deletedAt: 1795079973334,
  deletedBy: 'local:remote-storage',
  confirmedBy: ['local:remote-storage', 'gitee'],
  type: 'directory',
};

const obsoleteTombstone: TombstoneMeta = { ...dirTombstone, obsolete: true };

async function writeTombstoneFile(fs: any, name: string, body: string): Promise<string> {
  const p = `${TOMBSTONES_DIR}/${name}.json`;
  await fs.mkdir(TOMBSTONES_DIR, { recursive: true } as any).catch(() => undefined);
  await fs.writeFile(p, body);
  return p;
}

describe('obsolete tombstones', () => {
  it('serializes `obsolete` only for directory tombstones marked true', () => {
    expect(JSON.parse(serializeTombstone(obsoleteTombstone)).obsolete).toBe(true);
    // 未标记时字节与旧版完全一致（不凭空触发一轮同步）
    expect(serializeTombstone(dirTombstone)).toBe(
      JSON.stringify(
        {
          path: '/struct',
          deletedAt: 1795079973334,
          deletedBy: 'local:remote-storage',
          confirmedBy: ['local:remote-storage', 'gitee'],
          type: 'directory',
        },
        null,
        2,
      ),
    );
    expect(serializeTombstone(dirTombstone).includes('obsolete')).toBe(false);
    // 文件墓碑即使被写了 obsolete 也不写出（该字段对它无效）
    expect(serializeTombstone({ ...dirTombstone, type: undefined, obsolete: true }).includes('obsolete'))
      .toBe(false);
  });

  it('round-trips the flag and ignores it on file tombstones', () => {
    const parsed = parseTombstoneFile(serializeTombstone(obsoleteTombstone)).tombstones[0];
    expect(parsed.obsolete).toBe(true);
    expect(isObsoleteTombstone(parsed)).toBe(true);

    const asFile = parseTombstoneFile(
      JSON.stringify({ path: '/struct', deletedAt: 1, deletedBy: 'x', confirmedBy: [], obsolete: true }),
    ).tombstones[0];
    expect(asFile.obsolete).toBeUndefined();

    // 非布尔值不认，避免 "true" / 1 之类的手误被当成作废
    const loose = parseTombstoneFile(
      JSON.stringify({ path: '/struct', deletedAt: 1, deletedBy: 'x', confirmedBy: [], type: 'directory', obsolete: 'true' }),
    ).tombstones[0];
    expect(loose.obsolete).toBeUndefined();
  });

  it('is dropped at read time, so nothing downstream can act on it', async () => {
    const fs = await createBackend({ type: 'InMemory', options: { label: 'obsolete-read' } });
    await writeTombstoneFile(fs, encodeMetaPath('/struct'), serializeTombstone(obsoleteTombstone));
    await writeTombstoneFile(fs, encodeMetaPath('/other'), serializeTombstone({
      ...dirTombstone,
      path: '/other',
    }));

    const list = await readTombstonesFromFs(fs, () => undefined);
    expect(list.map((t) => t.path)).toEqual(['/other']);
  });

  it('treats a path as obsolete when any of its replicas says so', async () => {
    const fs = await createBackend({ type: 'InMemory', options: { label: 'obsolete-merge' } });
    // 两个不同文件名指向同一个 path（旧副本 / 手改副本），一份标记作废即整条忽略
    await writeTombstoneFile(
      fs,
      `${encodeMetaPath('/struct')}`,
      serializeTombstone({ ...dirTombstone, confirmedBy: [] }),
    );
    await writeTombstoneFile(
      fs,
      `${encodeMetaPath('/struct')}-hand`,
      serializeTombstone(obsoleteTombstone),
    );

    expect(await readTombstonesFromFs(fs, () => undefined)).toHaveLength(0);
  });

  it('does not purge the target tree and does not GC the tombstone file', async () => {
    const local = await createBackend({ type: 'InMemory', options: { label: 'obsolete-local' } });
    const target = await createBackend({ type: 'InMemory', options: { label: 'obsolete-target' } });

    for (const fs of [local, target]) {
      await fs.mkdir('/struct', { recursive: true } as any).catch(() => undefined);
      await fs.writeFile('/struct/a.json', '{}');
      await fs.writeFile('/struct/b.json', '{}');
    }

    // 直接手写墓碑文件（模拟用户编辑）
    const p = await writeTombstoneFile(
      local,
      encodeMetaPath('/struct'),
      serializeTombstone({ ...obsoleteTombstone, deletedAt: Date.now() - 5 * 24 * 3600_000 }),
    );

    const store = new TombstoneStore(local, 'local:g');
    await store.process([{ id: 'target', fs: target }]);
    await store.confirm([{ id: 'target', fs: target }]);

    // 目标目录在两处都还在
    expect(await local.exists('/struct/a.json')).toBe(true);
    expect(await target.exists('/struct/a.json')).toBe(true);
    // 墓碑文件本身也还在，且内容没被系统改写
    expect(await local.exists(p)).toBe(true);
    const raw = new TextDecoder().decode(await local.readFile(p));
    expect(JSON.parse(raw).obsolete).toBe(true);
  });

  it('keeps working normally once the user clears the flag', async () => {
    const local = await createBackend({ type: 'InMemory', options: { label: 'obsolete-clear' } });
    await local.mkdir('/struct', { recursive: true } as any).catch(() => undefined);
    await local.writeFile('/struct/a.json', '{}');

    // deletedAt 取未来时间：确保「目录 mtime 晚于 deletedAt」的重建判定不介入，
    // 这样验证的是纯粹的「清掉标记后墓碑重新生效」。
    const deletedAt = Date.now() + 60_000;
    const p = await writeTombstoneFile(
      local,
      encodeMetaPath('/struct'),
      serializeTombstone({ ...obsoleteTombstone, deletedAt }),
    );

    // 用户把 obsolete 改回 false
    await local.writeFile(p, serializeTombstone({
      ...obsoleteTombstone,
      obsolete: false,
      deletedAt,
    }));

    const store = new TombstoneStore(local, 'local:g');
    await store.process([]);

    expect(await local.exists('/struct/a.json')).toBe(false);
  });

  it('preserves unknown keys through a read-modify-write cycle', () => {
    const raw = JSON.stringify(
      {
        path: '/app/data',
        deletedAt: 123,
        deletedBy: 'local:g',
        confirmedBy: ['local:g'],
        type: 'directory',
        obsolete: true,
        futureField: { nested: [1, 2] },
        note: '手改',
      },
      null,
      2,
    );
    const parsed = parseTombstoneFile(raw).tombstones[0];
    expect(parsed.extra).toEqual({ futureField: { nested: [1, 2] }, note: '手改' });

    // 改 confirmedBy 后整条写回：其它字段一个都不能少
    parsed.confirmedBy.push('another');
    const roundTrip = JSON.parse(serializeTombstone(parsed));
    expect(roundTrip.obsolete).toBe(true);
    expect(roundTrip.type).toBe('directory');
    expect(roundTrip.futureField).toEqual({ nested: [1, 2] });
    expect(roundTrip.note).toBe('手改');
    expect(roundTrip.confirmedBy).toEqual(['local:g', 'another']);

    // 未知键按字典序追加在末尾，字节可复现
    const keys = Object.keys(roundTrip);
    expect(keys.slice(0, 6)).toEqual(['path', 'deletedAt', 'deletedBy', 'confirmedBy', 'type', 'obsolete']);
    expect(keys.slice(6)).toEqual(['futureField', 'note']);
    expect(serializeTombstone(parsed)).toBe(serializeTombstone(parsed));
  });

  it('still reports the record as a directory tombstone when parsed', () => {
    const parsed = parseTombstoneFile(serializeTombstone(obsoleteTombstone)).tombstones[0];
    expect(isDirectoryTombstone(parsed)).toBe(true);
  });
});
