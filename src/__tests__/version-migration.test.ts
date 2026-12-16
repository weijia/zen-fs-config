import { describe, it, expect, vi } from 'vitest';
import { createBackend } from '../backend-registry';
import { versionPathFor, legacyVersionPathFor, readVersion } from '../version';
import { migrateVersionSidecars, createVersionSidecarMigration } from '../version-migration';

function makeReplicaSpy() {
  const deleted: string[] = [];
  const unlink = vi.fn(async (p: string) => {
    deleted.push(p);
  });
  return { unlink, deleted };
}

describe('legacyVersionPathFor', () => {
  it('returns the old dotfile path for non-dot configs', () => {
    expect(legacyVersionPathFor('/app-a/db.json')).toBe('/app-a/.db.json.version');
    expect(legacyVersionPathFor('flags.json')).toBe('.flags.json.version');
  });

  it('returns null for dotfile configs (naming unchanged)', () => {
    expect(legacyVersionPathFor('/.meta/backends/.rs.json')).toBeNull();
  });

  it('returns null for version files themselves', () => {
    expect(legacyVersionPathFor('/app-a/db.json.version')).toBeNull();
  });
});

describe('migrateVersionSidecars', () => {
  it('renames a legacy `.x.version` (+ its .mtime) to `<name>.version` and cleans replicas', async () => {
    const fs = await createBackend({ type: 'InMemory', options: { label: `mig-${Date.now()}` } });
    // Config exists (non-dot), under an app directory (as in production).
    await fs.writeFile('/app-a/db.json', new TextEncoder().encode('{"k":1}'));
    // Legacy version sidecar + its mtime sibling.
    await fs.writeFile('/app-a/.db.json.version', new TextEncoder().encode('{"version":3,"hash":"h"}'));
    await fs.writeFile('/app-a/.db.json.version.mtime', new TextEncoder().encode('1700000000000'));

    const replica = makeReplicaSpy();
    const result = await migrateVersionSidecars(fs, { replicas: [replica] });

    expect(result.renamed).toContain('/app-a/.db.json.version');
    expect(await fs.exists('/app-a/db.json.version')).toBe(true);
    expect(await fs.exists('/app-a/.db.json.version')).toBe(false);
    expect(await fs.exists('/app-a/db.json.version.mtime')).toBe(true);
    expect(await fs.exists('/app-a/.db.json.version.mtime')).toBe(false);

    // History preserved.
    const v = await readVersion(fs, versionPathFor('/app-a/db.json')!);
    expect(v?.version).toBe(3);

    // Remote residual legacy paths deleted (both version + mtime).
    expect(replica.deleted).toContain('/app-a/.db.json.version');
    expect(replica.deleted).toContain('/app-a/.db.json.version.mtime');
  });

  it('skips legacy paths that belong to a dotfile config', async () => {
    const fs = await createBackend({ type: 'InMemory', options: { label: `mig2-${Date.now()}` } });
    // Dotfile config exists → legacy `.rs.json.version` is its (unchanged) version.
    await fs.writeFile('/.meta/backends/.rs.json', new TextEncoder().encode('{"a":1}'));
    await fs.writeFile('/.meta/backends/.rs.json.version', new TextEncoder().encode('{"version":2}'));

    const replica = makeReplicaSpy();
    const result = await migrateVersionSidecars(fs, { replicas: [replica] });

    expect(result.renamed).not.toContain('/.meta/backends/.rs.json.version');
    expect(await fs.exists('/.meta/backends/.rs.json.version')).toBe(true);
    // No remote deletion attempted for the skipped (still-valid) sidecar.
    expect(replica.deleted).not.toContain('/.meta/backends/.rs.json.version');
  });

  it('deletes orphaned legacy sidecars with no owning config', async () => {
    const fs = await createBackend({ type: 'InMemory', options: { label: `mig3-${Date.now()}` } });
    await fs.writeFile('/.gone.json.version', new TextEncoder().encode('{"version":1}'));

    const result = await migrateVersionSidecars(fs, {});

    expect(result.deleted).toContain('/.gone.json.version');
    expect(await fs.exists('/.gone.json.version')).toBe(false);
  });
});

// 迁移只该在空闲时慢慢做：老代码每次启动把整棵树走一遍（真实配置树 3,000+ 次
// readdir，全部走 StoreFS 的 readwrite 事务），首屏被它拖住 12–15 s。
// 所以需要两件事：可暂停的游标 + 「已经迁完」的标记。
describe('createVersionSidecarMigration', () => {
  async function makeFs(tag: string) {
    return await createBackend({ type: 'InMemory', options: { label: `${tag}-${Date.now()}` } });
  }

  /** 12 个目录，每个目录一份 config + 一份旧命名侧车。 */
  async function seedLegacyTree(fs: any): Promise<string[]> {
    const paths: string[] = [];
    for (let i = 0; i < 12; i++) {
      await fs.writeFile(`/d${i}/db.json`, new TextEncoder().encode('{"k":1}'));
      const legacy = `/d${i}/.db.json.version`;
      await fs.writeFile(legacy, new TextEncoder().encode('{"version":1}'));
      paths.push(legacy);
    }
    return paths;
  }

  it('标记已完成时一步就结束，一个目录都不读', async () => {
    const fs = await makeFs('mig-marker');
    await seedLegacyTree(fs);
    const readdir = vi.spyOn(fs, 'readdir');
    const markDone = vi.fn(async () => {});
    const isDone = vi.fn(async () => true);

    const cursor = createVersionSidecarMigration(fs, { marker: { isDone, markDone } });
    const result = await cursor.step(20);

    expect(result.done).toBe(true);
    expect(readdir).not.toHaveBeenCalled();
    expect(markDone).not.toHaveBeenCalled();
  });

  it('没有标记时正常迁完并写下完成标记', async () => {
    const fs = await makeFs('mig-markwrite');
    await seedLegacyTree(fs);
    const markDone = vi.fn(async () => {});

    const cursor = createVersionSidecarMigration(fs, { marker: { isDone: async () => false, markDone } });
    const result = await cursor.step(60_000);

    expect(result.done).toBe(true);
    expect(result.renamed.length).toBe(12);
    expect(markDone).toHaveBeenCalledTimes(1);
  });

  it('小预算分多次走完，结果与一次跑完一致', async () => {
    const chunked = await makeFs('mig-chunk');
    const seeded = await seedLegacyTree(chunked);
    const cursor = createVersionSidecarMigration(chunked, {});

    const first = await cursor.step(0);
    expect(first.done).toBe(false);
    expect(first.renamed.length).toBeLessThan(seeded.length);

    let result = first;
    let guard = 0;
    while (!result.done && guard++ < 500) result = await cursor.step(0);

    expect(result.done).toBe(true);
    expect(result.renamed.slice().sort()).toEqual(seeded.slice().sort());
    expect(await chunked.exists('/d0/db.json.version')).toBe(true);
    expect(await chunked.exists('/d0/.db.json.version')).toBe(false);

    const oneShotFs = await makeFs('mig-oneshot');
    await seedLegacyTree(oneShotFs);
    const oneShot = await migrateVersionSidecars(oneShotFs, {});
    expect(oneShot.renamed.slice().sort()).toEqual(result.renamed.slice().sort());
  });

  it('个别条目失败也照旧写完成标记：这一趟应该只跑一次', async () => {
    const fs = await makeFs('mig-partial');
    await seedLegacyTree(fs);
    // 让其中一个目录 readdir 抛错，模拟「目录消失了」这类局部失败。
    const realReaddir = fs.readdir.bind(fs);
    vi.spyOn(fs, 'readdir').mockImplementation(async (p: string) => {
      if (p === '/d3') throw new Error('gone');
      return realReaddir(p);
    });
    const markDone = vi.fn(async () => {});

    const cursor = createVersionSidecarMigration(fs, { marker: { isDone: async () => false, markDone } });
    let result = await cursor.step(0);
    let guard = 0;
    while (!result.done && guard++ < 500) result = await cursor.step(0);

    expect(result.done).toBe(true);
    // 11 个目录迁完，第 12 个读不到
    expect(result.renamed.length).toBe(11);
    expect(markDone).toHaveBeenCalledTimes(1);
  });

  it('预算按「条目」切，不按「目录」切：一个多条目目录也能分片', async () => {
    const fs = await makeFs('mig-granular');
    // 一个目录里放 6 份旧命名侧车 —— 旧实现一步就把整目录走完（6 次 stat+rename）。
    for (let i = 0; i < 6; i++) {
      await fs.writeFile(`/big/db${i}.json`, new TextEncoder().encode('{"k":1}'));
      await fs.writeFile(`/big/.db${i}.json.version`, new TextEncoder().encode('{"version":1}'));
    }
    const cursor = createVersionSidecarMigration(fs, {});

    const first = await cursor.step(0);
    expect(first.done).toBe(false);
    // 预算 0 只推「一条」：第一批最多一个改名，绝不整目录走完
    expect(first.renamed.length).toBeLessThanOrEqual(1);

    let result = first;
    let steps = 1;
    while (!result.done && steps < 100) {
      result = await cursor.step(0);
      steps += 1;
    }

    expect(result.done).toBe(true);
    expect(result.renamed.length).toBe(6);
    // 根 + /big + 6 个条目 = 至少 7 片，证明是按条目切而不是按目录切
    expect(steps).toBeGreaterThanOrEqual(7);
    for (let i = 0; i < 6; i++) {
      expect(await fs.exists(`/big/db${i}.json.version`)).toBe(true);
      expect(await fs.exists(`/big/.db${i}.json.version`)).toBe(false);
    }
  });
});
