/**
 * Conflict archive lifecycle: listConflicts / readConflictBackup /
 * resolveConflict, for both the new `.meta/conflicts` layout and the legacy
 * `.meta/.conflicts` fallback.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { registerBackend, createBackend } from '../backend-registry';
import { createConfigRepo } from '../config-repo';
import type { ConflictArchive } from '../types';

function uniqueApp(tag: string): string {
  return `conflicts-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

function archive(conflictPath: string, timestamp: number): ConflictArchive {
  return {
    conflictPath,
    timestamp,
    sourceAuthor: 'source',
    targetAuthor: 'target',
    sourceVersion: 1,
    targetVersion: 0,
    sourceBackupPath: './source',
    targetBackupPath: './target',
  };
}

async function writeText(fs: any, path: string, text: string): Promise<void> {
  await fs.promises.writeFile(path, text);
}

async function readText(fs: any, path: string): Promise<string> {
  const raw = await fs.promises.readFile(path);
  return typeof raw === 'string' ? raw : new TextDecoder().decode(raw as any);
}

beforeAll(() => {
  registerBackend('IndexedDB', async (options) => {
    return createBackend({
      type: 'InMemory',
      options: { label: `mock-idb-${options.storeName ?? Date.now()}` },
    });
  });
});

async function seed(
  fs: any,
  id: string,
  dir: string,
  meta: ConflictArchive,
  source = 'SOURCE',
  target = 'TARGET',
): Promise<void> {
  await writeText(fs, `${dir}/${id}/meta.json`, JSON.stringify(meta, null, 2));
  await writeText(fs, `${dir}/${id}/source`, source);
  await writeText(fs, `${dir}/${id}/target`, target);
}

describe('conflict archives', () => {
  it('lists new-layout archives sorted by timestamp', async () => {
    const appId = uniqueApp('list');
    const repo = await createConfigRepo(appId, { nodeId: 'n' });
    try {
      await seed(repo.rootFS, 'later', '/.meta/conflicts', archive(`/${appId}/db.json`, 200));
      await seed(repo.rootFS, 'earlier', '/.meta/conflicts', archive(`/${appId}/other.json`, 100));

      const list = await repo.listConflicts();
      expect(list.map((a) => a.timestamp)).toEqual([100, 200]);
      expect(list.map((a) => a.conflictPath)).toEqual([
        `/${appId}/other.json`,
        `/${appId}/db.json`,
      ]);
    } finally {
      await repo.dispose();
    }
  });

  it('reads source/target backups and tolerates the id being a meta.json path', async () => {
    const appId = uniqueApp('backup');
    const repo = await createConfigRepo(appId, { nodeId: 'n' });
    try {
      await seed(repo.rootFS, 'c1', '/.meta/conflicts', archive(`/${appId}/db.json`, 1), 'S1', 'T1');

      expect(await repo.readConflictBackup('c1/meta.json', 'source')).toBe('S1');
      expect(await repo.readConflictBackup('c1/meta.json', 'target')).toBe('T1');
      // The plain id form works too.
      expect(await repo.readConflictBackup('c1', 'source')).toBe('S1');
    } finally {
      await repo.dispose();
    }
  });

  it('resolves a conflict with merged object content and records a resolved backup', async () => {
    const appId = uniqueApp('resolve');
    const repo = await createConfigRepo(appId, { nodeId: 'n' });
    try {
      const configPath = `/${appId}/db.json`;
      await seed(repo.rootFS, 'c1', '/.meta/conflicts', archive(configPath, 1));

      await repo.resolveConflict('c1/meta.json', { merged: true });

      const written = JSON.parse(await readText(repo.rootFS, configPath));
      expect(written).toEqual({ merged: true });

      const resolved = await repo.readConflictBackup('c1/meta.json', 'resolved');
      expect(JSON.parse(resolved)).toEqual({ merged: true });

      const meta = JSON.parse(await readText(repo.rootFS, '/.meta/conflicts/c1/meta.json'));
      expect(meta.resolvedBackupPath).toBe('./resolved');
    } finally {
      await repo.dispose();
    }
  });

  it('resolves with raw string content', async () => {
    const appId = uniqueApp('resolve-string');
    const repo = await createConfigRepo(appId, { nodeId: 'n' });
    try {
      const configPath = `/${appId}/notes.txt`;
      await seed(repo.rootFS, 'c1', '/.meta/conflicts', archive(configPath, 1));
      await repo.resolveConflict('c1/meta.json', 'plain text');
      expect(await repo.readConflictBackup('c1/meta.json', 'resolved')).toBe('plain text');
    } finally {
      await repo.dispose();
    }
  });

  it('falls back to the legacy .meta/.conflicts layout', async () => {
    const appId = uniqueApp('legacy');
    const repo = await createConfigRepo(appId, { nodeId: 'n' });
    try {
      const configPath = `/${appId}/db.json`;
      await seed(repo.rootFS, 'old', '/.meta/.conflicts', archive(configPath, 5), 'LEGACY-S', 'LEGACY-T');

      const list = await repo.listConflicts();
      expect(list.map((a) => a.timestamp)).toEqual([5]);
      expect(await repo.readConflictBackup('old/meta.json', 'source')).toBe('LEGACY-S');

      await repo.resolveConflict('old/meta.json', { ok: true });
      expect(JSON.parse(await readText(repo.rootFS, configPath))).toEqual({ ok: true });
      expect(await repo.readConflictBackup('old/meta.json', 'resolved')).toContain('"ok": true');
    } finally {
      await repo.dispose();
    }
  });

  it('does not list the same conflict id twice across layouts', async () => {
    const appId = uniqueApp('dedup');
    const repo = await createConfigRepo(appId, { nodeId: 'n' });
    try {
      await seed(repo.rootFS, 'dup', '/.meta/conflicts', archive(`/${appId}/a.json`, 10));
      await seed(repo.rootFS, 'dup', '/.meta/.conflicts', archive(`/${appId}/b.json`, 11));
      const list = await repo.listConflicts();
      expect(list.filter((a) => a.conflictPath === `/${appId}/a.json`).length).toBe(1);
      expect(list.filter((a) => a.conflictPath === `/${appId}/b.json`).length).toBe(0);
    } finally {
      await repo.dispose();
    }
  });

  it('skips entries without a valid meta.json', async () => {
    const appId = uniqueApp('skip');
    const repo = await createConfigRepo(appId, { nodeId: 'n' });
    try {
      await writeText(repo.rootFS, '/.meta/conflicts/no-meta/source', 'x');
      await writeText(repo.rootFS, '/.meta/conflicts/bad/meta.json', '{ not json');
      const list = await repo.listConflicts();
      expect(list).toEqual([]);
    } finally {
      await repo.dispose();
    }
  });

  it('throws for missing archives and backups', async () => {
    const appId = uniqueApp('missing');
    const repo = await createConfigRepo(appId, { nodeId: 'n' });
    try {
      await expect(repo.resolveConflict('nope/meta.json', {})).rejects.toThrow(
        /archive not found/,
      );
      await expect(repo.readConflictBackup('nope/meta.json', 'source')).rejects.toThrow(
        /Conflict backup not found/,
      );
    } finally {
      await repo.dispose();
    }
  });
});
