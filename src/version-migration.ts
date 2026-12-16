/**
 * zen-fs-config — Legacy Version Sidecar Migration
 *
 * Version sidecars used to be stored as hidden dotfiles:
 *
 *   config file:  /app-a/db.json
 *   version file: /app-a/.db.json.version        (OLD — starts with `.`)
 *
 * They are now stored as `<name>.version` (no leading dot):
 *
 *   version file: /app-a/db.json.version         (NEW)
 *
 * This module migrates existing legacy sidecars to the new naming at startup,
 * preserving version history (the file content is byte-identical after rename).
 *
 * Ambiguity safety: a legacy path `.x.version` could in theory belong to either
 * a dotfile config `.x` (whose version is unchanged by the rename) or a
 * non-dot config `x` (old naming). We resolve it by probing the directory:
 *   - `.x` exists  → it's the dotfile config's version → NEW path == legacy → skip
 *   - `x`  exists  → rename legacy `.x.version` → `x.version`
 *   - neither      → orphan (config gone) → delete
 *
 * We also delete the remote residual legacy path from every replica so the
 * sync engine does not pull the old sidecar back (zen-fs-sync syncs `.version`
 * files on both ends).
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

import { versionPathFor } from './version';

/** Minimal async FS surface needed to read/rename/delete on the local primary. */
export interface MigrateLocalFS {
  readdir(path: string): Promise<string[]>;
  stat(path: string): Promise<{ mode?: number }>;
  readFile(path: string, encoding?: string): Promise<Uint8Array | string>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  unlink(path: string): Promise<void>;
}

/** Minimal async FS surface needed to delete remote residual legacy sidecars. */
export interface MigrateReplicaFS {
  unlink(path: string): Promise<void>;
}

export interface VersionMigrationOptions {
  /** Root to scan. Default: `/` (the whole local primary). */
  root?: string;
  /** Report what would change without touching anything. */
  dryRun?: boolean;
  /** Replica backends whose legacy sidecars should be deleted. */
  replicas?: MigrateReplicaFS[];
  /**
   * Persisted "this tree has already been scanned to the end" flag. When present
   * and already set, `step()` finishes without reading a single directory — the
   * migration is a one-off rename, not a per-startup full-tree walk.
   */
  marker?: VersionMigrationMarker;
}

export interface VersionMigrationMarker {
  isDone(): Promise<boolean>;
  /** Called only after a complete walk that produced no failures. */
  markDone(): Promise<void>;
}

export interface VersionMigrationResult {
  /** Local legacy sidecars renamed to the new naming. */
  renamed: string[];
  /** Local orphan legacy sidecars deleted (no owning config). */
  deleted: string[];
  /** Remote residual legacy sidecars deleted (best-effort). */
  remoteDeleted: string[];
  /** Paths that failed to migrate. */
  failed: string[];
}

export interface VersionMigrationStepResult extends VersionMigrationResult {
  /** True once the whole tree has been walked (or skipped via the marker). */
  done: boolean;
}

/** Resumable migration: call `step()` repeatedly, each call bounded by a budget. */
export interface VersionMigrationCursor {
  step(budgetMs?: number): Promise<VersionMigrationStepResult>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const S_IFDIR = 0o40000;

function isDir(stat: { mode?: number }): boolean {
  return typeof stat.mode === 'number' && (stat.mode & S_IFDIR) === S_IFDIR;
}

function joinPath(dir: string, entry: string): string {
  if (dir === '/' || dir === '') return `/${entry}`;
  return `${dir.replace(/\/+$/, '')}/${entry}`;
}

async function existsPath(fs: MigrateLocalFS, p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

/** Extract the owning config name from a legacy version sidecar filename. */
function configNameFromLegacy(entry: string): string {
  // entry is like `.db.json.version` or `.db.json.version.mtime`
  const noMtime = entry.endsWith('.version.mtime')
    ? entry.slice(0, -'.version.mtime'.length)
    : entry.slice(0, -'.version'.length);
  // noMtime starts with '.'; the config name is everything after it.
  return noMtime.slice(1);
}

type Target = { action: 'rename' | 'skip' | 'delete'; newPath?: string };

/**
 * Decide what to do with a legacy version sidecar found at `legacyVerPath`
 * (its filename is `entry`, living in `dir`).
 */
async function resolveTarget(
  fs: MigrateLocalFS,
  dir: string,
  entry: string,
): Promise<Target> {
  const configName = configNameFromLegacy(entry);
  const configPath = joinPath(dir, configName);
  const dotConfigPath = joinPath(dir, `.${configName}`);

  // Dotfile config owns this version → new path equals legacy path → no-op.
  if (await existsPath(fs, dotConfigPath)) {
    return { action: 'skip' };
  }
  // Non-dot config exists → rename legacy `.x.version` → `x.version`.
  // Use versionPathFor() so the new path matches the rest of the system
  // (it returns a relative path for root-level configs, e.g. `db.json` →
  // `db.json.version` without a leading slash).
  if (await existsPath(fs, configPath)) {
    return { action: 'rename', newPath: versionPathFor(configPath) ?? `${configName}.version` };
  }
  // No owning config → orphan, safe to delete.
  return { action: 'delete' };
}

// ---------------------------------------------------------------------------
// Migration
// ---------------------------------------------------------------------------

/**
 * Walk `fs` from `options.root` and migrate every legacy `.x.version` /
 * `.x.version.mtime` sidecar to the new `<name>.version` / `<name>.version.mtime`
 * naming. Best-effort: failures are collected in `failed`, never thrown.
 *
 * Convenience wrapper: runs the resumable cursor to completion in one go.
 * Callers that must not block (browser boot) should drive
 * `createVersionSidecarMigration().step(budget)` from idle time instead.
 */
export async function migrateVersionSidecars(
  fs: MigrateLocalFS,
  options: VersionMigrationOptions = {},
): Promise<VersionMigrationResult> {
  const cursor = createVersionSidecarMigration(fs, options);
  let step = await cursor.step(Number.POSITIVE_INFINITY);
  while (!step.done) step = await cursor.step(Number.POSITIVE_INFINITY);
  return {
    renamed: step.renamed,
    deleted: step.deleted,
    remoteDeleted: step.remoteDeleted,
    failed: step.failed,
  };
}

/**
 * Build a resumable migration. Walking 3,000+ directories is far too expensive
 * to do during startup (each `readdir`/`stat` is an IDB transaction on the
 * local backend), so the work is chopped into `step(budgetMs)` slices.
 *
 * `step()` always processes at least one directory, so a zero budget makes
 * progress instead of spinning.
 */
export function createVersionSidecarMigration(
  fs: MigrateLocalFS,
  options: VersionMigrationOptions = {},
): VersionMigrationCursor {
  const root = options.root && options.root !== '' ? options.root : '/';
  const dryRun = options.dryRun ?? false;
  const replicas = options.replicas ?? [];
  const marker = options.marker;

  const result: VersionMigrationResult = {
    renamed: [],
    deleted: [],
    remoteDeleted: [],
    failed: [],
  };
  const stack: string[] = [root];
  /** 正在处理的目录与它的条目游标：预算按「条目」切，一个目录可以跨多片。 */
  let current: { dir: string; entries: string[]; index: number } | null = null;
  let finished = false;
  let markerChecked = false;

  function snapshot(done: boolean): VersionMigrationStepResult {
    return {
      renamed: result.renamed,
      deleted: result.deleted,
      remoteDeleted: result.remoteDeleted,
      failed: result.failed,
      done,
    };
  }

  async function openDir(dir: string): Promise<boolean> {
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch {
      return false; // directory gone / unreadable
    }
    current = { dir, entries, index: 0 };
    return true;
  }

  /**
   * 推进到下一个「目录条目」为止。返回 false 表示整棵树走完了。
   * 以条目为粒度：一个目录里有几百个文件时，一步只处理其中几条，
   * 空闲分片才真的守得住时间预算。
   */
  async function advanceOne(): Promise<boolean> {
    for (;;) {
      if (!current) {
        const next = stack.pop();
        if (next === undefined) return false;
        await openDir(next);
        continue;
      }
      if (current.index >= current.entries.length) {
        current = null;
        continue;
      }
      const { dir, entries } = current;
      const entry = entries[current.index];
      current.index += 1;
      await handleEntry(dir, entry);
      return true;
    }
  }

  async function handleEntry(dir: string, entry: string): Promise<void> {
    {
      const full = joinPath(dir, entry);

      let stat: { mode?: number };
      try {
        stat = await fs.stat(full);
      } catch {
        return;
      }
      if (isDir(stat)) {
        stack.push(full);
        return;
      }

      // Only legacy version sidecars start with '.' and end with .version/.version.mtime.
      const isLegacyVersion =
        entry.startsWith('.') &&
        (entry.endsWith('.version') || entry.endsWith('.version.mtime'));
      if (!isLegacyVersion) return;

      // The legacy version path (strip the trailing .mtime if this is its sidecar).
      const legacyVerPath = entry.endsWith('.version.mtime')
        ? full.slice(0, -'.mtime'.length)
        : full;

      const target = await resolveTarget(fs, dir, entry);
      if (target.action === 'skip') return;

      const legacyMtimePath = `${legacyVerPath}.mtime`;
      const newMtimePath = target.newPath ? `${target.newPath}.mtime` : null;

      if (dryRun) {
        if (target.action === 'rename') result.renamed.push(full);
        else result.deleted.push(full);
        return;
      }

      // Local operation: rename (preserve content) or delete orphan.
      try {
        if (target.action === 'rename') {
          // Don't clobber an existing new-style sidecar.
          if (await existsPath(fs, target.newPath!)) {
            await fs.unlink(legacyVerPath);
            result.deleted.push(full);
          } else {
            const content = await fs.readFile(legacyVerPath);
            const bytes =
              typeof content === 'string'
                ? new TextEncoder().encode(content)
                : content;
            await fs.writeFile(target.newPath!, bytes);
            await fs.unlink(legacyVerPath);
            result.renamed.push(full);
          }
          // Migrate the mtime sidecar of the version file, if present.
          if (newMtimePath && (await existsPath(fs, legacyMtimePath))) {
            try {
              const mc = await fs.readFile(legacyMtimePath);
              const mb = typeof mc === 'string' ? new TextEncoder().encode(mc) : mc;
              await fs.writeFile(newMtimePath, mb);
              await fs.unlink(legacyMtimePath);
            } catch {
              /* mtime sidecar is best-effort */
            }
          }
        } else {
          // Orphan: delete the version sidecar and its mtime sibling.
          await fs.unlink(legacyVerPath);
          result.deleted.push(full);
          if (await existsPath(fs, legacyMtimePath)) {
            try {
              await fs.unlink(legacyMtimePath);
            } catch {
              /* ignore */
            }
          }
        }
      } catch (e: any) {
        result.failed.push(full);
        return;
      }

      // Clean remote residual legacy paths (both ends), best-effort.
      for (const rep of replicas) {
        for (const rp of [legacyVerPath, legacyMtimePath]) {
          try {
            await rep.unlink(rp);
            result.remoteDeleted.push(rp);
          } catch {
            /* not-found / unreachable — ignore */
          }
        }
      }
    }
  }

  async function step(budgetMs = Number.POSITIVE_INFINITY): Promise<VersionMigrationStepResult> {
    if (finished) return snapshot(true);

    if (!markerChecked) {
      markerChecked = true;
      if (marker && (await marker.isDone().catch(() => false))) {
        finished = true;
        return snapshot(true);
      }
    }

    const budget = Number.isFinite(budgetMs) ? Math.max(0, budgetMs) : Number.POSITIVE_INFINITY;
    const deadline = Number.isFinite(budget) ? Date.now() + budget : Number.POSITIVE_INFINITY;

    // 至少推进一条（预算 0 也不空转），之后到点就交还控制权。
    let moved = false;
    for (;;) {
      if (!moved || Date.now() < deadline) {
        const more = await advanceOne();
        if (!more) {
          finished = true;
          break;
        }
        moved = true;
        continue;
      }
      break;
    }

    // Record the marker only for a complete, failure-free walk — a walk that
    // errored somewhere must be retried on the next run.
    if (finished && !dryRun && marker && result.failed.length === 0) {
      await marker.markDone().catch(() => {});
    }

    return snapshot(finished);
  }

  return { step };
}
