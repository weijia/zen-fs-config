import { describe, expect, it } from 'vitest';
import { createBackend } from '../backend-registry';
import { sha256 } from '../version';
import { vaultPaths } from '../secret-store';
import {
  decodeVaultManifest,
  encodeVaultManifest,
  readVaultFromTargets,
  vaultBlobPath,
  writeVaultToTargets,
  type VaultManifest,
  type VaultFsTarget,
  type VaultRevision,
} from '../vault-sync';
import { uniqueLabel, wrapFlakyVaultFs } from './helpers/flaky-vault-fs';

const paths = vaultPaths('config');
const enc = (text: string) => new TextEncoder().encode(text);

async function makeTarget(id: string, accessMode?: 'rw' | 'ro'): Promise<VaultFsTarget> {
  const fs: any = await createBackend({ type: 'InMemory', options: { label: uniqueLabel(id) } });
  return accessMode ? { id, fs, accessMode } : { id, fs };
}

async function ensureDir(fs: VaultFsTarget['fs'], dir: string): Promise<void> {
  let current = '';
  for (const part of dir.split('/').filter(Boolean)) {
    current += `/${part}`;
    try {
      await fs.mkdir?.(current, { recursive: true });
    } catch {
      // 已存在
    }
  }
}

async function putBlob(target: VaultFsTarget, bytes: Uint8Array): Promise<string> {
  const digest = await sha256(bytes);
  await ensureDir(target.fs, paths.blobDir);
  await target.fs.writeFile(vaultBlobPath(paths, digest), bytes);
  return digest;
}

async function putManifest(target: VaultFsTarget, manifest: VaultManifest): Promise<void> {
  await ensureDir(target.fs, '/.config');
  await target.fs.writeFile(paths.manifest, enc(encodeVaultManifest(manifest)));
}

function revision(updatedAt: number, node = 'n', seq = 0): VaultRevision {
  return { updatedAt, node, seq };
}

describe('vault-sync：blob + manifest fan-out', () => {
  it('T-S01 首次写入生成 1 个 blob + manifest，读回字节一致', async () => {
    const a = await makeTarget('a');
    const bytes = enc('kdbx-bytes-01');
    const result = await writeVaultToTargets([a], paths, bytes, { node: 'n1', now: () => 1000 });

    expect(result.committed).toEqual(['a']);
    expect(result.stale).toEqual([]);
    expect(result.blobPath).toBe(vaultBlobPath(paths, result.digest));

    const read = await readVaultFromTargets([a], paths, { now: () => 1200 });
    expect(read).not.toBeNull();
    expect(read!.bytes).toEqual(bytes);
    expect(read!.sourceId).toBe('a');
    expect(read!.usedPrev).toBe(false);
    expect(read!.digest).toBe(result.digest);
    expect(read!.collisions).toEqual([]);
  });

  it('同字节重复写入是幂等的：blob 数量不增加', async () => {
    const a = await makeTarget('a');
    const bytes = enc('same-bytes');
    const first = await writeVaultToTargets([a], paths, bytes, { node: 'n1', now: () => 1000 });
    const second = await writeVaultToTargets([a], paths, bytes, { node: 'n1', now: () => 2000 });

    const entries = await (a.fs as any).readdir(paths.blobDir);
    const blobs = (entries as string[]).filter((name) => name.endsWith('.kdbx'));
    expect(blobs).toHaveLength(1);
    expect(second.digest).toBe(first.digest);
    expect(second.committed).toEqual(['a']);
  });

  it('T-S13 只读副本不写，但可作为读取候选', async () => {
    const a = await makeTarget('a');
    const b = await makeTarget('b');
    await writeVaultToTargets([a, b], paths, enc('v1'), { node: 'n1', now: () => 1000 });

    const bRo: VaultFsTarget = { id: 'b', fs: b.fs, accessMode: 'ro' };
    const result = await writeVaultToTargets([a, bRo], paths, enc('v2'), { node: 'n1', now: () => 2000 });
    expect(result.committed).toEqual(['a']);
    expect(result.skipped).toEqual(['b']);

    const read = await readVaultFromTargets([bRo], paths);
    expect(read!.bytes).toEqual(enc('v1'));
  });

  it('T-S08 blob 写失败：重试 1 次成功；一直失败只把该副本标 stale', async () => {
    const good = await makeTarget('a');
    const base = await makeTarget('b');

    const flakyOnce = wrapFlakyVaultFs(base.fs, { failFirstBlobWriteOnly: true });
    const retryResult = await writeVaultToTargets(
      [good, { id: 'b', fs: flakyOnce }],
      paths,
      enc('v'),
      { node: 'n1', now: () => 1000 },
    );
    expect(retryResult.committed).toEqual(['a', 'b']);

    const flakyAlways = wrapFlakyVaultFs(base.fs, { failBlobWrites: true });
    const failResult = await writeVaultToTargets(
      [good, { id: 'b', fs: flakyAlways }],
      paths,
      enc('v2'),
      { node: 'n1', now: () => 2000 },
    );
    expect(failResult.committed).toEqual(['a']);
    expect(failResult.stale).toHaveLength(1);
    expect(failResult.stale[0].code).toBe('blob-write-failed');
  });

  it('T-S10 manifest 只写成功部分副本：读侧取已提交的那份', async () => {
    const a = await makeTarget('a');
    const b = await makeTarget('b');
    const flaky = wrapFlakyVaultFs(b.fs, { failManifestWrites: true });

    const result = await writeVaultToTargets([a, { id: 'b', fs: flaky }], paths, enc('v1'), {
      node: 'n1',
      now: () => 1000,
    });
    expect(result.committed).toEqual(['a']);
    expect(result.stale[0].code).toBe('manifest-write-failed');

    const read = await readVaultFromTargets([{ id: 'b', fs: flaky }, a], paths);
    expect(read!.sourceId).toBe('a');
  });

  it('T-S16 多副本 revision 不同：取最大且可校验的一份', async () => {
    const a = await makeTarget('a');
    const b = await makeTarget('b');
    await writeVaultToTargets([a], paths, enc('old'), { node: 'n1', now: () => 1000 });
    await writeVaultToTargets([b], paths, enc('new'), { node: 'n1', now: () => 2000 });

    const read = await readVaultFromTargets([a, b], paths);
    expect(read!.sourceId).toBe('b');
    expect(read!.bytes).toEqual(enc('new'));
    expect(read!.manifest.revision.updatedAt).toBe(2000);
  });

  it('T-S17 最大 revision 的 blob 缺失：按 prevDigest 回退一代', async () => {
    const a = await makeTarget('a');
    const v1 = enc('v1');
    const v2 = enc('v2');
    const first = await writeVaultToTargets([a], paths, v1, { node: 'n1', now: () => 1000 });
    const second = await writeVaultToTargets([a], paths, v2, { node: 'n1', now: () => 2000 });
    expect(second.manifestText).toContain(first.digest);

    await (a.fs as any).unlink(vaultBlobPath(paths, second.digest));
    const read = await readVaultFromTargets([a], paths);
    expect(read!.usedPrev).toBe(true);
    expect(read!.digest).toBe(first.digest);
    expect(read!.bytes).toEqual(v1);
  });

  it('T-S15 二进制与中文按原字节往返，不做编码转换', async () => {
    const a = await makeTarget('a');
    const bytes = new Uint8Array([0x00, 0xff, 0x10, 0x80, ...enc('中文令牌')]);
    await writeVaultToTargets([a], paths, bytes, { node: 'n1', now: () => 1000 });
    const read = await readVaultFromTargets([a], paths);
    expect(Array.from(read!.bytes)).toEqual(Array.from(bytes));
  });

  it('T-S19 同 revision 不同 digest：报碰撞，不静默选一份', async () => {
    const a = await makeTarget('a');
    const b = await makeTarget('b');
    const bytesA = enc('A');
    const bytesB = enc('B');
    const digestA = await putBlob(a, bytesA);
    const digestB = await putBlob(b, bytesB);
    const rev = revision(5000);

    await putManifest(a, { version: 1, vault: paths.vault, revision: rev, digest: digestA });
    await putManifest(b, { version: 1, vault: paths.vault, revision: rev, digest: digestB });

    const read = await readVaultFromTargets([a, b], paths);
    expect(read!.collisions).toHaveLength(1);
    expect(read!.collisions[0].digests.sort()).toEqual([digestA, digestB].sort());
  });

  it('T-S18 两份 manifest 的 prevDigest 互不相指：标记 diverged', async () => {
    const a = await makeTarget('a');
    const b = await makeTarget('b');
    const da = await putBlob(a, enc('a-bytes'));
    const db = await putBlob(b, enc('b-bytes'));
    const dPrevA = await putBlob(a, enc('a-prev'));
    const dPrevB = await putBlob(b, enc('b-prev'));

    await putManifest(a, {
      version: 1, vault: paths.vault, revision: revision(3000, 'na'), digest: da, prevDigest: dPrevA,
    });
    await putManifest(b, {
      version: 1, vault: paths.vault, revision: revision(2000, 'nb'), digest: db, prevDigest: dPrevB,
    });

    const read = await readVaultFromTargets([a, b], paths);
    expect(read!.sourceId).toBe('a');
    expect(read!.diverged).toBe(true);
  });

  it('T-S20 本地已有更新的 revision：默认拒绝降级，force 才覆盖', async () => {
    const a = await makeTarget('a');
    await writeVaultToTargets([a], paths, enc('newer'), { node: 'n1', now: () => 5000 });

    const blocked = await writeVaultToTargets([a], paths, enc('older'), { node: 'n1', now: () => 1000 });
    expect(blocked.rollbackBlocked).toBe(true);
    expect(blocked.committed).toEqual([]);

    const forced = await writeVaultToTargets([a], paths, enc('older'), { node: 'n1', now: () => 1000, force: true });
    expect(forced.committed).toEqual(['a']);
    const read = await readVaultFromTargets([a], paths);
    expect(read!.bytes).toEqual(enc('older'));
  });

  it('T-S21 时钟超前 5 分钟以上：仍按 revision 使用，但标记 clockSkew', async () => {
    const a = await makeTarget('a');
    const future = Date.now() + 24 * 60 * 60 * 1000;
    await writeVaultToTargets([a], paths, enc('future'), { node: 'n1', now: () => future });
    const read = await readVaultFromTargets([a], paths);
    expect(read!.clockSkew).toBe(true);
    expect(read!.bytes).toEqual(enc('future'));
  });

  it('没有任何可校验的 vault 时返回 null（交给调用方回退），不当成空库', async () => {
    const a = await makeTarget('a');
    expect(await readVaultFromTargets([a], paths)).toBeNull();
    const manifest = decodeVaultManifest(
      encodeVaultManifest({ version: 1, vault: paths.vault, revision: revision(1), digest: 'sha256:' + '0'.repeat(64) }),
    );
    expect(manifest).not.toBeNull();
    expect(await readVaultFromTargets([a], paths)).toBeNull();
  });
});
