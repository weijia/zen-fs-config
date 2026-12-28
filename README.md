# zen-fs-config

Distributed configuration management library built on [ZenFS](https://github.com/weijia/zen-fs), with IndexedDB as the offline-first local primary backend and user-provided remote backends as replicas that sync automatically. Supports app isolation, shared spaces, node-local config, and conflict-safe operations.

> **Architecture direction (REQUIREMENTS §9 D2)**: the core uses a **GenericSyncGroup base with two type implementations** — `config-sync` (versioning/tombstone/conflict + hosts `.meta/app-data-groups/`) and `data-sync` (plain file sync, optionally governed as an app-data-group under config-sync); **backend-type management and data-backend info persistence stay in the core `zen-fs-config` (UI is presentation-only)**. This document describes the **current implementation (two classes)**; the target architecture follows D2.

**GitHub**: https://github.com/weijia/zen-fs-config
**NPM**: `zen-fs-config`
**Design doc**: [DESIGN.md](./DESIGN.md)

## Features

- **Offline-first** — IndexedDB is always the primary backend; reads and writes work without network
- **Multi-backend sync** — Add any number of remote replicas (Gitee, GitHub, RemoteStorage, WebDAV, etc.) with automatic bi-directional sync
- **App isolation** — Each app gets its own namespace under `/{appId}/`
- **Shared spaces** — Cross-app shared config under `/shared/`
- **Node-local config** — Per-device settings under `/nodes/{nodeId}/`, synced to backends by the main bidirectional pair (each node isolated by its `nodeId` subdirectory)
- **Self-describing topology** — Backend configuration is stored as files in `.meta/backends/`, so re-opening a repo restores everything automatically
- **Conflict safety** — Conflicts are archived instead of silently overwritten; JSON deep-merge is available as a strategy
- **Version tracking** — Every config file has a version sidecar with version number and SHA-256 hash
- **Caching layer** — Optional ETag/TTL caching via `zen-fs-cache` to reduce remote API calls

## Installation

```bash
# Core dependencies (always required)
npm install zen-fs-config @zenfs/core @zenfs/dom zen-fs-sync

# Optional cloud backends — peer dependencies, install only the ones you actually use
npm install zen-fs-github           # GitHub (repo/branch) replica
npm install zen-fs-gitee            # Gitee (repo/branch) replica
npm install zen-fs-remotestoragejs # RemoteStorage replica
```

> `@zenfs/dom` provides the IndexedDB backend (required in browser environments). `zen-fs-cache` is an optional dependency for remote request caching.
>
> **Cloud backends are optional peer dependencies, installed by you (the consumer), not bundled by `zen-fs-config`.** The core *pre-registers* the `GitHub`, `Gitee`, and `RemoteStorage` backend **types** (so you can pass `type: 'Gitee'`, etc. straight to `addBackend`/`connect` without calling `registerBackend`), but it does **not** ship their implementations. You must `npm install` the matching package yourself; otherwise `createBackend()` throws a clear "package not installed — run `npm install <pkg>`" hint. This keeps the core bundle small and avoids forcing an internet dependency on everyone.

### Installing behind a mirror (without dirtying the lockfile)

This repo commits an `.npmrc` with `registry=https://registry.npmjs.org/`, so the `resolved` hosts in `package-lock.json` always point at the official registry. If they don't, CI running npm 12 (`allow-remote=none`) refuses to install with `EALLOWREMOTE`.

To use a mirror locally **without touching the lockfile**, run `npm ci` with a one-off registry override:

```bash
# installs only — npm rewrites the npmjs hosts to this registry for download
npm ci --registry=https://registry.npmmirror.com
```

Do **not** pass the mirror when adding or updating packages: `npm install <pkg>` stamps the then-current registry's absolute URL into the lock. If it happens, normalise before committing:

```bash
npm i --package-lock-only --registry=https://registry.npmjs.org
```


## Usage via `<script>` tag (no build step)

A self-contained browser bundle is published at `dist/zen-fs-config.js`. It bundles the **core** dependencies (`@zenfs/core`, `@zenfs/dom`, `zen-fs-sync`, `zen-fs-cache`) and exposes the library on the global `window.ZenFSConfig`. No npm install, no bundler — just drop it into any HTML page. **Cloud backends (GitHub / Gitee / RemoteStorage) are NOT bundled** — see the section below to enable them in `<script>` mode with **no import map required**.

```html
<script src="https://unpkg.com/zen-fs-config/dist/zen-fs-config.js"></script>
<script>
  (async () => {
    const { connect } = window.ZenFSConfig;

    // IndexedDB primary backend is created automatically
    const { repo } = await connect('my-app');

    repo.setConfig('greeting.json', { msg: 'hello' });
    const cfg = await repo.getConfig('greeting.json');
    console.log(cfg); // { msg: 'hello' }
  })();
</script>
```

> The browser bundle includes a pure-JS SHA-256 fallback, so version tracking works even in non-secure contexts (plain HTTP) where `crypto.subtle` is unavailable.

### Enabling cloud backends (GitHub / Gitee / RemoteStorage) in `<script>` mode — **no import map required**

The self-contained core bundle does **not** include the cloud backend implementations — they are optional peer packages kept out of the core to keep the bundle small. The good news: **all three cloud packages now ship a browser global (UMD) build**, so in a no-build `<script>` page you can enable them with plain `<script>` tags — **no import map and no bundler needed**:

```html
<script src="https://unpkg.com/zen-fs-gitee/dist/zen-fs-gitee.global.js"></script>
<script src="https://unpkg.com/zen-fs-github/dist/zen-fs-github.global.js"></script>
<script src="https://unpkg.com/zen-fs-remotestoragejs/dist/zen-fs-remotestoragejs.global.js"></script>
<script src="https://unpkg.com/zen-fs-config/dist/zen-fs-config.js"></script>
<script>
  (async () => {
    const { connect } = window.ZenFSConfig;
    const { repo } = await connect('my-app', {
      backendInfo: { type: 'Gitee', options: { token, owner, repo, branch } },
    });
  })();
</script>
```

Global build → global variable mapping:
- `zen-fs-gitee` → `window.ZenFSGitee` (build: `dist/zen-fs-gitee.global.js`)
- `zen-fs-github` → `window.ZenFSGitHub` (build: `dist/zen-fs-github.global.js`; v1.1.3+)
- `zen-fs-remotestoragejs` → `window.ZenFSRemoteStorage` (build: `dist/zen-fs-remotestoragejs.global.js`)

`zen-fs-config` auto-detects these globals (`window.ZenFSGitee` / `window.ZenFSGitHub` / `window.ZenFSRemoteStorage`) and uses them directly, skipping the bare `import()`. Because all three packages declare a `browser`/`unpkg` field, a bare package URL (e.g. `https://unpkg.com/zen-fs-github`) also returns the global build — so you may shorten the three `<script>` lines to bare URLs if you prefer.

## Cloud backends in a bundler (Vite / Rollup / webpack)

The core loads cloud backends through a **variable** `import(pkg)` (`pkg` is decided at runtime from `type: 'Gitee'` etc.). Bundlers cannot resolve a variable specifier, so in a Vite/webpack app this either throws `TypeError: Failed to resolve module specifier` or silently degrades into `import("zen-fs-gitee?import")`. The failure is caught and rethrown as:

> `Backend package "zen-fs-gitee" is not available...`

That error means *"the bundler could not resolve this at build time"*, **not** "the package is missing from node_modules".

Each cloud backend therefore has an **opt-in subpath entry** whose body is a single *literal* `import()`. Import it once in your app entry (or anywhere that runs before the first `createBackend()` / `connect()` / `initStorage()`), and the backend becomes resolvable while everything else still stays optional:

```js
// src/main.js — before app startup
import 'zen-fs-config/backends/gitee'         // → zen-fs-gitee
import 'zen-fs-config/backends/github'        // → zen-fs-github
import 'zen-fs-config/backends/webdav'        // → zen-fs-webdav
import 'zen-fs-config/backends/remotestorage' // → zen-fs-remotestoragejs
```

Notes:
- **If your host lets users pick the backend type in the UI, import all four entries.** The registry only knows the backends whose entry you imported. Skip one (say you imported gitee + webdav only) and the moment a user selects the missing one (e.g. RemoteStorage) it fails at runtime with the *same* `Backend package "zen-fs-remotestoragejs" is not available` message — indistinguishable from "the package isn't installed", which sends debugging in the wrong direction. The entries themselves cost almost nothing: the backend package still lives in its own lazy chunk and is never downloaded unless that backend is used.
- Importing an entry does **not** duplicate the registry: all entries share one chunk with the main entry, so the backend map stays single-instance, and the package itself is still code-split (only fetched when the backend is first used).
- The backend metadata (options schema, identity/account fields) always comes from the library — hosts should not re-declare it.
- If you prefer to own the registration, the same entries work with an injected loader:
  ```js
  import { registerGiteeBackend } from 'zen-fs-config';
  registerGiteeBackend(() => import('zen-fs-gitee')); // literal on your side
  ```
- An import map (`"zen-fs-gitee": "/vendor/zen-fs-gitee.js"`) also fixes the variable import, but requires a served file plus a `<script type="importmap">` in every HTML entry.
- `<script>`-only pages keep using the UMD globals described above — unchanged.

## Quick Start

### 1. Initialize (zero-configuration)

```typescript
import { connect } from 'zen-fs-config';

// Creates an IndexedDB primary backend automatically
const { repo } = await connect('my-app');

// Read/write config (synchronous API, served from IndexedDB)
repo.setConfig('/database', { host: 'localhost', port: 5432 });
const db = repo.getConfig<{ host: string; port: number }>('/database');
```

### 2. Write config values

```typescript
// You can write as many config files as you like under the app root
repo.setConfig('/cache', { ttl: 3600, maxSize: '100MB' });
repo.setConfig('/feature-flags', { newUI: true, beta: false });
```

### 3. Add a remote replica backend

```typescript
// GitHub / Gitee / RemoteStorage are pre-registered by the core — no registerBackend needed.
// Install the package first (e.g. `npm install zen-fs-gitee` — see Installation), then:
await repo.addBackend('gitee-prod', 'Gitee', {
  token: 'your-token',
  owner: 'your-name',
  repo: 'config-repo',
  branch: 'main',
}, 'Production Gitee config repo');
// ↑ auto-syncs bi-directionally with the local IndexedDB primary
```

### 4. Automatic sync

```typescript
// Writing to IndexedDB triggers auto-sync to all replicas
repo.setConfig('/database', { host: 'new-host', port: 5432 });

// Manual flush (usually not needed — sync is automatic)
await repo.flush();
```

### 5. Re-open on next page load

```typescript
// Just pass the appId — IndexedDB restores everything
const { repo } = await connect('my-app');

// Config is readable immediately (offline)
const db = repo.getConfig<{ host: string; port: number }>('/database');

// Registered replicas reconnect and sync automatically
const backends = await repo.getBackends();
console.log(backends?.backends.map(b => b.id)); // ['local-idb', 'gitee-prod', ...]
```

### 6. Initialize with a backend from the start

```typescript
const { repo } = await connect('my-app', {
  primaryBackendId: 'gitee-prod',
  backendInfo: {
    type: 'Gitee',
    options: { token: 'xxx', owner: 'xxx', repo: 'xxx', branch: 'main' },
  },
  idbStoreName: 'my-app-config', // custom IndexedDB store name
  // A brand-new (empty) remote has no group type of its own: state it explicitly,
  // otherwise connect() throws NeedsInitError instead of guessing.
  initGroupType: 'config-sync',
});

// Next time you don't need to pass backend info again
const { repo: repo2 } = await connect('my-app');
```

## Unified entry point: `connect()`

If you don't know in advance whether a backend holds a config-sync repo or a
data-sync group, use the unified `connect()` entry point. It always anchors on
a config-sync repo (which hosts the data groups) and, when the backend is a
data-sync backend, attaches it to the default app data group. There is no
separate standalone data-sync entry — data groups are always
managed by a config-sync repo via `createAppDataGroup` (decision A / T5).

```typescript
import { connect } from 'zen-fs-config';

// 1. No backendInfo → local-only, defaults to config-sync
const { groupType, repo } = await connect('my-app');

// 2. With a remote backend → detect group type automatically
const result = await connect('my-app', {
  backendInfo: { type: 'Gitee', options: { token, owner, repo, branch } },
});
if (result.groupType === 'data-sync') {
  // result.dataGroup — a config-managed data group (result.repo is its host)
} else {
  // result.repo — a ConfigRepo
}
```

Detection & dispatch rules:

- Always creates (or reuses) a **config-sync `ConfigRepo`** as the anchor.
- Probes the backend before creating anything local: it reads `/.meta/group.json` strictly (only a genuine "not found" counts as empty — a 401/403 is surfaced, not swallowed) and then the legacy `.config/group-type` / `.meta/group-type` markers. The probe yields one of `unreachable | empty | marked | occupied`.
- **The library no longer writes any `group-type` marker** (since 0.9.0): the group type lives only in `group.json`'s `kind`; legacy markers stay readable and are deleted on sight. `getGroupType()` therefore returns `null` on new deployments — use the descriptor's `kind` (or the `groupType` returned by `connect()`) instead.
- `unreachable` → throws `RemoteUnreachableError` (`code: 'REMOTE_UNREACHABLE'`); no local group is created.
- `empty` (no descriptor and no marker) → throws `NeedsInitError` (`code: 'NEEDS_INIT'`, `requiresInit: true`) unless you pass `initGroupType` (or the older `groupType`). **The library never guesses a group type for a brand-new backend** — ask the user and retry.
- `marked` → `config-sync` connects the repo to that backend; `data-sync` attaches the backend to the default app data group inside the config-sync repo.
- If `options.groupType` conflicts with the detected type, `connect()` throws a `Group type mismatch` error. An `occupied` descriptor with an invalid `kind` is rejected outright.
- The returned `ConnectResult` always carries `groupType` and `repo` (the config-sync repo). It also carries `dataGroup` (the default app data group) when a data-sync backend was connected.

| Method | Description |
|--------|-------------|
| `connect(appId, options?)` | Unified entry: always returns a `ConfigRepo`, optionally with a default data group |
| `probeGroupTypeDetailed(type, options)` | Raw probe (no local writes): returns `{ state, groupType, remote, error?, descriptor? }` |

`connect()` accepts the same options as `createConfigRepo` (`backendInfo`, `primaryBackendId`, `idbStoreName`, `nodeId`, `folderPath`, `cache`, `serializer`, `onConflict`, `syncPollIntervalMs`) plus `groupType`, `initGroupType` (the type to use when the remote is empty) and `deferReplicaSetup`. On Node.js, pass `folderPath` (or set `ZEN_FS_CONFIG_HOME`) to enable local disk persistence.

### Deferred replica setup: two signals

`connect()` no longer verifies every remote backend's group identity (a network round-trip per replica) before returning — that is deferred to the background by default. Pass `deferReplicaSetup: false` to restore the old blocking behaviour (where one unresponsive backend could stall `connect()` indefinitely):

```typescript
const result = await connect('my-app', {
  backendInfo: { type: 'Gitee', options: { token, owner, repo, branch } },
  deferReplicaSetup: true,
});

// Signal ① — connect() has returned. Local config works right now.
result.repo.getConfig('/theme');
result.replicasPending; // true

// Signal ② — remote identity check + pair creation finished.
const summary = await result.whenReplicasReady?.();
// { ready: ['Gitee-replica'], skipped: [], failed: [] }
```

- Signal ① (`connect()` resolved): the local repo is fully usable — reads/writes, `getBackends()` (descriptors are on disk), `listAppDataGroups()`. But no sync pair exists yet, so `getSyncStatuses()` is empty. **Never render an empty pair list as "no remote backend"**: check `replicasPending` first.
- Signal ② (`whenReplicasReady()`): resolves with `{ ready, skipped, failed }`. `skipped` holds `{ backendId, reason }` for backends that belong to another group (identity conflict) — these are **not thrown** from `connect()` any more. `failed` holds `{ backendId, error }` for backend/network failures. The promise never rejects; it resolves immediately (with the current state) when defer is off, so consumers can `await` unconditionally.
- No pair is created before verification succeeds. That removes the "create then tear down on conflict" window (and any need to gate syncing behind a flag); the price is that consumers must honour the two signals.
- `dispose()` and `flush()` await the background setup, so a late pair can never attach to a disposed engine and `flush()` never runs against zero pairs.

## V2 entry point: `connectV2()`

`connectV2()` is the small app-facing surface. The legacy `connect()` stays available and is called internally; V2 does not create a second connection pool.

```typescript
import { connectV2 } from 'zen-fs-config';

const repo = await connectV2('golf');           // AppRepo
const group = await repo.getDefaultDataGroup(); // existing local group, or local `default`

await group.fs.promises.writeFile('/golf/state.json', json);
await group.addBackend({
  type: 'Gitee',
  options: { owner, repo, token, path: 'golf-data' },
});

const off = group.onSyncEvent((event) => {
  if (event.type === 'sync:start') showSyncing(event.backendId);
  if (event.type === 'sync:end') showDone(event.result);
});
```

- `AppRepo` exposes `appId`, `getDefaultDataGroup()`, `listDataGroups()`, and `getDataGroup(id)`.
- `DataGroup` exposes `id`, `fs`, `addBackend()`, `flush()`, `deleteFile()`, `onSyncEvent()`.
- `listDataGroups()` returns lightweight `{ id, name, hasRemote }` entries; `getDataGroup(id)` only loads an existing group.
- `flush()` syncs all pairs now and returns one result per `pairId`; `deleteFile(path)` goes through the tombstone path so a deletion cannot be resurrected by the next sync.
- The default group is the first group already on this device (`default` first, otherwise the first one); an empty local `default` is created only when no group exists.
- `connectV2()` does not accept `dataBackends`; data backends belong to a `DataGroup`.
- `onSyncEvent()` currently forwards `sync:start` / `sync:end` / `sync:error` / `conflict`. Per-file `sync:progress` needs upstream `zen-fs-sync` support and is not faked.

## App data group path semantics

`dataGroup.fs` exposes the **logical root of the data group** (the application's data directory). It is not a view of one backend's physical root.

- A write to a group-root-relative path such as `/struct/a.json` is replicated to every backend in the group.
- Each backend maps that same logical path into its own physical root: the Gitee/GitHub repo root, the RemoteStorage `basePath`, the WebDAV directory, etc.
- Backend `basePath` / repo root values are **physical roots**, not a shared logical prefix. Multiple backends with different physical roots are valid; do not reject a group just because their `basePath` values differ.
- Always use the same group-root-relative path for all backends. If the application defines a namespace inside the group (for example `app_data/folders`), that is an explicit application-level convention; do not derive it from backend `basePath`.

```typescript
// dataGroup.fs is the logical group root; all attached backends receive this path.
await dataGroup.fs.promises.writeFile('/struct/host.json', json);
```

A common mistake is to compare every backend's `basePath` and try to compute one "common write prefix". That conflates the logical group root with physical backend roots and incorrectly rejects otherwise valid multi-backend groups.

## Directory Structure

```
/
├── {appId}/              # App-private config (auto-synced to replicas)
├── shared/               # Cross-app shared config (bi-directional sync)
├── nodes/{nodeId}/       # Node-local config (synced; namespaced by nodeId)
└── .meta/
    ├── backends/          # Backend topology (one file per backend)
    │   ├── local-idb.json
    │   ├── gitee-prod.json
    │   └── ...
    ├── .deleted/          # Deletion tombstones (propagate deletes across backends)
    └── .conflicts/        # Conflict archives (both sides preserved)
```

Each config file has a sidecar version file: `db.json` → `.db.json.version` (version number + SHA-256 hash).

## Core API

> **Entry point**: use the unified `connect(appId, options?)` (see above) to obtain a `ConfigRepo`. `createConfigRepo` is still exported as a lower-level factory but `connect` is recommended — it also handles data-sync groups and Node.js local persistence (`folderPath` / `ZEN_FS_CONFIG_HOME`).

### ConfigRepo

| Method | Description |
|--------|-------------|
| `getConfig<T>(path)` | Synchronously read app config (from IndexedDB) |
| `setConfig(path, data)` | Synchronously write app config (async persistence + auto-sync) |
| `addBackend(id, type, options, desc?)` | Dynamically add a replica backend. **Returns as soon as the replica is wired up** — the first full sync runs in the background (see "First sync is an event, not a blocking await") |
| `waitForBackendsReady(backendId?)` | Await the first sync of one backend / all pending ones; never rejects, returns the current `BackendFirstSyncState[]` |
| `getBackendSyncStates()` | Snapshot of per-backend state, including `firstSync: { state: 'pending' \| 'done' \| 'error', startedAt, finishedAt?, message? }` |
| `removeBackend(id)` | Remove a replica backend and stop syncing |
| `retryBackend?(id)` | Re-run setup for a backend that has a descriptor but no sync pair (the "⚠ 未建立同步对" state). No-op when a pair already exists; throws when the descriptor is gone or the backend is paused locally (see "Retrying a failed setup") |
| `getBackends()` | Read backend topology (aggregated from `.meta/backends/*.json`) |
| `getNodeConfig<T>(nodeId, path)` | Asynchronously read node-local config |
| `setNodeConfig(nodeId, path, data)` | Write node-local config (local primary; synced to replicas via main pair) |
| `publishNodeConfig(nodeId)` | Explicit one-shot push of node config to all backends (auto-sync also covers it) |
| `peekNodeConfig<T>(nodeId, path)` | Read another node's config (from the synced-in local copy) |
| `flush()` | Manually trigger all pending syncs |
| `whenReplicasReady?()` | Optional; resolves with the replica setup summary (see deferred setup above) |
| `listConflicts()` | List all archived conflicts |
| `resolveConflict(id, merged)` | Resolve a conflict with merged content |
| `fs.promises.*` | Standard fs API, chrooted to `/{appId}/` |
| `dispose()` | Stop syncing and release resources |

### First sync is an event, not a blocking await

Adding a backend does the cheap, deterministic part synchronously: create the instance, reconcile the backend
manifest, write the descriptor, bind identity, create the sync pair, subscribe to events. Then it **returns**.
The first full sync — which on a real repo with thousands of files can take many minutes — keeps running in the
background, and you learn it finished in two ways:

```ts
const repo = await connect('onenav');
const group = await repo.createAppDataGroup('cfg', []);

group.onSyncEvent((event) => {
  if (event.type === 'backend:ready') {
    // event.backendId, event.groupKind, event.firstSync { state, startedAt, finishedAt? }
    console.log(event.firstSync.state, event.firstSync.message ?? 'ok');
  }
});

await group.addBackend('remote-1', 'Gitee', { owner, repo, branch, token }); // returns immediately
group.getBackendSyncStates().get('remote-1')!.firstSync!.state; // 'pending'
```

The **state snapshot is the source of truth** — `backend:ready` is a one-shot convenience that may fire before
you subscribe (e.g. a tiny repo finishes during `addBackend`), so late or polling consumers should read
`getBackendSyncStates()[id].firstSync` instead. If you *do* want the old blocking behaviour, call
`await waitForBackendsReady(id)`; it never rejects and simply reads the state back when nothing is pending.

Two details worth knowing:

- **A failed first sync still starts watching.** The old implementation let a first-sync error skip `watch()`
  entirely, which left that backend permanently stale. Now a failure just ends that one round (`state: 'error'`,
  message included) and the pair goes on polling — later user edits still flow to that backend.
- **`flush()` waits for in-flight first syncs.** `SyncPair.sync()` returns the previous result when called while
  already syncing, so overlapping a manual flush with a first sync would hand back `undefined`; `flush()`
  therefore settles pending first syncs before it runs.


### Retrying a failed setup

Setting up a backend is a one-shot action: create the instance, check ownership, create the pair, first sync, watch.
If it fails halfway — a Gitee `Failed to fetch` while the network blips is the common case — **no pair is created and
nothing keeps retrying**. There is no backoff timer: a retry storm against a rate-limiting remote is worse than a
manual click. The failure *is* recorded, so a UI can show it and offer that click:

```ts
repo.getBackendSyncStates().get('gitee-1'); // { backendId: 'gitee-1', error: { message: 'Failed to fetch', timestamp } }

await repo.retryBackend!('gitee-1');        // re-runs setup, creates the pair, records errors again on failure
```

Same method on data groups (`group.retryBackend?(id)`). The guard rails are deliberate:

- **Already paired → no-op.** Retrying a healthy backend never rebuilds or swaps its pair id.
- **Paused locally → throws.** "Paused on this device" is a user intent; a retry must not silently undo it.
- **Descriptor missing → throws.** If setup failed *before* the descriptor was written there is no backend on this
  device to reconnect — that row belongs to another node, and the answer is to add it again (`addBackend`), not retry.
- **`local-idb` → throws.** The local primary has no pair.
- **Failure keeps the error in the state snapshot**, so the retry button stays visible with a fresh reason.


### Backend Registration

zen-fs-config bundles two built-in backends (no install needed):
- **IndexedDB** — local primary backend (based on `@zenfs/dom`)
- **InMemory** — in-memory backend (based on `@zenfs/core`), useful for testing

Three **cloud backend types are pre-registered by the core** (lazy-loaded on first use): `GitHub` (`zen-fs-github`), `Gitee` (`zen-fs-gitee`), `RemoteStorage` (`zen-fs-remotestoragejs`), plus `WebDAV` (`zen-fs-webdav`). You do **not** need to call `registerBackend` for them — install the matching package (see Installation), then in a bundler app import the matching subpath entry (see "Cloud backends in a bundler") and pass `type: 'Gitee'`, etc. to `addBackend`/`connect`. `registerBackend` is only needed to add a *fully custom* backend or to override a built-in registration — and when overriding, write a **literal** `import()`, because a variable specifier is exactly what bundlers cannot resolve:

```typescript
import { registerBackend, wrapZenFSFileSystem } from 'zen-fs-config';

// Index-shaped backend (tree snapshot only, no readFile) → wrap it in the adapter
registerBackend('Gitee', async (options) => {
  const { Gitee } = await import('zen-fs-gitee'); // literal specifier — bundler can see it
  return wrapZenFSFileSystem({
    backend: Gitee,
    token: options.token,
    owner: options.owner,
    repo: options.repo,
    branch: options.branch,
    writeFileReplaces: true, // only when the backend's writeFile really replaces the whole file
  });
});

// Object-shaped backend (already implements readFile/writeFile/…) → return the instance
registerBackend('S3Bucket', async (options) => {
  const { S3BucketFS } = await import('zen-fs-s3');
  return new S3BucketFS(options);
});
```

Which one applies is decided by the **shape rule**: one call that yields an authoritative whole-tree snapshot (index-shaped → wrap) versus only per-directory / per-file atomic operations (object-shaped → return the instance). See `CONTRACT.zh-CN.md` §2.4.

Prefer the narrower helper when you only want to supply the loader — metadata stays owned by the library:

```typescript
import { registerGiteeBackend } from 'zen-fs-config';
registerGiteeBackend(() => import('zen-fs-gitee'));
```

Available helpers: `registerGiteeBackend`, `registerGithubBackend`, `registerRemoteStorageBackend`, `registerWebdavBackend`. Each accepts an optional loader; without it the built-in lazy loader is used, which still supports UMD globals in `<script>` pages.

## Architecture

```
Application code
    ↓ (reads/writes via standard fs API)
ConfigRepo
    ├─ IndexedDB (local primary, always)
    │   └─ All config operations target IndexedDB first
    └─ zen-fs-sync → Bi-directional sync
        ├─ Replica 1 (e.g. Gitee)
        ├─ Replica 2 (e.g. RemoteStorage)
        └─ Replica 3 (e.g. GitHub)
```

- **IndexedDB is the only primary backend** — all reads and writes go directly to IndexedDB, guaranteeing offline availability
- **Remote backends are replicas** — added via `addBackend()` or `connect({ backendInfo })`
- **Auto-sync** — changes to IndexedDB automatically propagate to all replicas
- **Self-describing topology** — backend configuration lives in `.meta/backends/`, one JSON file per backend

## Dependencies

| Package | Description | Required |
|---------|-------------|----------|
| `@zenfs/core >=2.3.0` | ZenFS virtual file system | Yes |
| `@zenfs/dom >=1.0.0` | IndexedDB backend (browser) | Yes (browser) |
| `zen-fs-sync >=0.4.7` | Cross-backend sync engine | Yes |
| `zen-fs-cache >=1.0.0` | ETag/TTL caching layer | No (optional) |
| `zen-fs-github` | GitHub replica backend (**optional peer**) | No |
| `zen-fs-gitee` | Gitee replica backend (**optional peer**) | No |
| `zen-fs-remotestoragejs` | RemoteStorage replica backend (**optional peer**) | No |

## License

MIT
