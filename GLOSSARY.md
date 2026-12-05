# GLOSSARY

> **Scope**: this document defines **words only** — no flows. All backends (Gitee / GitHub / RemoteStorage / WebDAV …) share this vocabulary.
> **Ground rule**: every entry maps to **code already in effect**, with its location. Nothing here is "planned". Anything that is inference rather than fact is marked "unverified".
> **Key premise**: L1–L4 below are **roles, not fixed implementations**. Which role is filled, and by what, differs per backend (see §3). **"Cache" is not a layer; it is a set of locations.**

---

## 1. Layers (by role)

```
┌─────────────────────────────────────────────┐
│ L1 Local Primary Store                       │  cachedFS / rootFS
│     user files + /.meta/tombstones/          │
└───────────────────┬─────────────────────────┘
                    │  SyncPair (bidirectional)
┌───────────────────▼─────────────────────────┐
│ L2 Replica Cache Wrapper                     │  CachedFileSystem — optional
└───────────────────┬─────────────────────────┘
┌───────────────────▼─────────────────────────┐
│ L3 Replica Backend Instance                  │  GiteeFS / WebDAV FS …
│     ├── directory source (index/listing/live)│  ← differs per backend
│     └── backend-owned cache (content/SHA/…)  │  ← differs per backend
└───────────────────┬─────────────────────────┘
                    │  HTTP / protocol
┌───────────────────▼─────────────────────────┐
│ L4 Remote Repository                         │  Gitee repo / WebDAV …
└─────────────────────────────────────────────┘
```

- **L2 is optional**: it exists only when `this.cacheOptions` is truthy, in which case `wrapWithCache(...)` runs (`config-repo.ts:2212`); otherwise `fsInstance = instance` and the layer does not exist at all.
- **L3 is not a transparent pipe**: it may carry its own cache, or none — see §3.
- **L1↔L2/L3 is sync; L3↔L4 is read/write.**

---

## 2. Core terms

| Term | 中文 | Definition | Code |
|---|---|---|---|
| **Local Primary Store** | 本地主存储 | The authoritative local filesystem of a sync group; what the user reads/writes, and where tombstones live. | `src/config-repo.ts` (`rootFS` / `cachedFS`) |
| **Replica Backend** | 副本后端 | A remote backend registered in a sync group, one `SyncPair` each. | `.meta/backends/{id}.json` |
| **Replica Cache Wrapper** | 副本缓存包装层 | A `CachedFileSystem` that caches content, directory listings and `stat`, revalidating via `getRevision`. **Optional, global switch, not per backend.** | `src/cache-wrapper.ts:27`; `config-repo.ts:2212` |
| **Replica Backend Instance** | 副本后端实例 | The concrete backend object, e.g. `new GiteeFS(opts)`. | `gitee-fs.js:106` |
| **Backend Index** | 内存索引 | The `Index` inside Gitee/GitHub-style backends (path → inode). `readdir`/`stat`/`exists` read it. **Never persisted.** | `gitee-fs.js:243` |
| **Backend-Owned Cache** | 后端自带缓存 | Whatever cache a backend maintains itself: content maps, SHA maps, directory listing caches. **Not part of L2.** | see §3 |
| **Directory Listing Cache** | 目录列表缓存 | A per-directory cache of `readdir` results (RemoteStorage style). | `zen-fs-remotestoragejs/dist/index.js:1994` |
| **Remote Repository** | 远端仓库 | The real storage behind a backend; only tree/raw/write APIs touch it. | — |
| **Tombstone** | 墓碑 | The portable representation of a deletion, written to L1 at `/.meta/tombstones/<encoded-path>.json`. | `src/group-meta.ts:580` |
| **Tombstone Prefetch & Merge** | 墓碑预取与合并 | Read the replica's `/.meta/tombstones/` and write any missing tombstones into L1. | `config-repo.ts:1042` |
| **Tombstone Verdict** | 墓碑判定 | Three-way verdict: delete / re-created / unknown. Inputs are `stat` and `readdir` on L1 and on each L3. | `config-repo.ts:1285` |
| **Purge** | 清理 | Physically delete a path judged "delete" on L1 and on every replica. | `config-repo.ts:1437` |
| **Replica Confirmation** | 副本确认 | Records which replicas confirmed a path absent; serves as the GC quorum. | `config-repo.ts:1671`, `:1715` |
| **Initialization** (`init()`) | 初始化 | Restore the persistent cache → `getTree` once → build the index → record the baseline commit. **Happens exactly once.** | `gitee-fs.js:194` |
| **Ready** (`ready()`) | 就绪 | Idempotent "ensure initialized", then (unless `disableAsyncCache`) preload contents. | `gitee-fs.js:374` |
| **Pre-Sync Hook** | 预同步钩子 | Runs before each sync round; currently carries the tombstone pass. | `zen-fs-sync/dist/index.js:427` |

---

## 3. L3 internals, per backend (the key difference)

**This section is the main reason this document exists**: L3 is *not* "one index plus three caches".

| | Gitee / GitHub | RemoteStorage | WebDAV |
|---|---|---|---|
| How `readdir` is answered | **Backend Index**, built once in `init()` | **`dirListingCache`**, hit per directory; on miss, validated via the root revision then fetched | **No cache**; every `readdir` is a `PROPFIND` |
| Content cache | `contentCache` (+ IDB) | unverified | none |
| Revision / SHA cache | `shaCache` (+ IDB) | unverified | none (only `rootEtag` as the `shouldSync` baseline) |
| mtime cache | `mtimeCache` (+ IDB, with `.mtime` sidecars) | `mtimeCache` | unverified |
| Persistence | IndexedDB: `zen-fs-gitee:{owner}/{repo}` | unverified | none |
| Staleness risk | **High**: index never refreshed, `readdir` is offline | **Medium**: listing cache has a freshness check | **Low**: always asks the remote, at the cost of a request each time |

One conclusion that **must not be generalized**:

> "`readdir` reads a stale index" holds only for **Gitee / GitHub style**. It does not hold for WebDAV (no index), nor for RemoteStorage (it has a freshness check).

So always **name the backend type**: say "a Gitee-style instance's `readdir` reads the Backend Index", not "the backend's `readdir` reads the index".

---

## 4. Read paths

Gitee-style backend, with `cacheOptions` enabled:

| Entry point | Path | Source | Network |
|---|---|---|---|
| `readdir(path)` | L2 → L3 | Backend Index | no |
| `stat(path)` | L2 → L3 | Backend Index | no |
| `exists(path)` | L2 → L3 | derived from `stat` | no |
| `readFile(path)` | L2 → L3 | `contentCache`; `getRaw` only on miss | only on miss |
| `createSnapshot(root)` | L3 → L4 | `getTree`, fresh | yes |
| Tombstone prefetch | `readdir` on L3 | Backend Index | no |
| Tombstone verdict | L1 + each L3 | L1 itself; replicas via their §3 directory source | backend-dependent |

For WebDAV, `readdir`/`stat` go straight to L4 — **every step of the verdict costs a request**.
For RemoteStorage, they land on the directory listing cache — **a hit depends on the freshness check**.

Two conclusions that hold regardless of backend:

1. **`readdir` and `createSnapshot` are not the same source**: the first uses §3's directory source, the second always fetches the remote tree.
2. **Tombstone prefetch goes through `readdir`**, so what it can see is determined entirely by that backend's directory source.

---

## 5. Refresh points (Gitee / GitHub style)

| Action | Backend Index | Backend-Owned Cache |
|---|---|---|
| `init()` | fully rebuilt | restored from IDB; content invalidated when SHA changes |
| `createSnapshot()` | **untouched** | incidentally writes `mtimeCache` |
| `write()` | **untouched** (only `index.get` + `inode.update`) | updates sha / content |
| `unlink()` / `remove()` | **entry removed** | three caches cleaned |
| Periodic refresh | **does not exist** | — |

Write and delete treat the index **asymmetrically**: delete removes the entry, write never registers one.

> Refresh behaviour for RemoteStorage / WebDAV is decided by each implementation and is not unified here; verify per backend.

---

## 6. Known limitations (code facts, Gitee / GitHub style only)

1. **The Backend Index is built once in `init()` and never refreshed.** The instance is blind — in `readdir`/`stat`/`exists` — to paths it wrote itself and to anything added to L4 after Initialization.
2. **`write()` never registers a new index entry.** `writeFile` → `write` does `index.get` (and `inode.update` when found) plus cache updates; never `index.set`. Content reaches L4 and `readFile` returns it, but `exists`/`readdir` do not see it.
3. **L2 cannot compensate.** `CachedFileSystem.readdir` revalidates via `getRevision`, but `GiteeFS.getRevision` returns `shaCache.get(path)`; a directory has no SHA entry → always `undefined` → revalidation fails → delegates to L3 (still the index). `ttlMs` defaults to 0, so the TTL shortcut is off too.
4. **`createSnapshot` never writes back to the index.** It gets a fresh tree, uses it once, discards it.

> Failing tests: `src/__tests__/gitee-index-consistency.test.ts`, `src/__tests__/gitee-replica-real-backend.test.ts`.

---

## 7. Usage conventions

| Don't say | Say |
|---|---|
| "the replica", "the cloud", "on the server" | **Replica Backend Instance** (L3) or **Remote Repository** (L4) — always distinguish |
| "mount" | **Initialization (`init()`)**, or **Ready (`ready()`)** when waiting for it |
| "the cache" | Name it: **Replica Cache Wrapper** (L2), **Backend-Owned Cache** (content/SHA/mtime), **Directory Listing Cache**, or **Backend Index** |
| "the backend reads the index" | Name the type: "a **Gitee-style instance's** `readdir` reads the Backend Index" |
| "it synced over" | Name the direction and layers: **L1 → Replica Backend Instance**, or **Replica Backend Instance → Remote Repository** |
| "the file is gone" | Name the observation layer: **not in the Backend Index** / **not in the cache** / **not in the Remote Repository** |

A sentence passes if, after replacing its nouns with these terms, it still holds and carries no ambiguity.

---

## 8. One worked example (Gitee style, in terms)

> Device A deletes `/x.json` in its **Local Primary Store**; the tombstone is written under `/.meta/tombstones/` in L1. Sync pushes the tombstone through the **Replica Backend Instance** into the **Remote Repository**.
>
> Device B's **Replica Backend Instance** ran `getTree` once during Initialization. At that moment L4 had no `/.meta/tombstones` directory, so the **Backend Index** has no such entry. The **Backend Index** has not been refreshed since.
>
> Tombstone prefetch goes through the **Replica Backend Instance**'s `readdir`, lands on the **Backend Index**, misses, returns an empty set — L1 never receives that tombstone.
>
> The next sync round sees "present in L1, absent from L4", with no tombstone explaining the difference, and pushes the file back up.

Contrast with the wrong phrasing: "the tombstone on the replica wasn't merged". "Replica" is ambiguous between L3 and L4, and it hides the cause: **a Gitee-style instance's Backend Index was never refreshed**.