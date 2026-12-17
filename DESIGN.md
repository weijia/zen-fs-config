# zen-fs-config — Design Document

> **Architecture direction (REQUIREMENTS §9 D2)**: the core uses a **GenericSyncGroup base with two type implementations** — `config-sync` (versioning/tombstone/conflict + hosts `.meta/app-data-groups/`) and `data-sync` (plain file sync with tombstones, no versioning or conflict archives by default; always governed as an app-data-group under config-sync via `ConfigRepo.createAppDataGroup`); **backend-type management and data-backend info persistence stay in the core `zen-fs-config` (UI is presentation-only)**. This document describes the **current implementation (two classes)**; the target architecture follows D2.

## 1. Overview

zen-fs-config is a distributed configuration management library built on top of:
- **ZenFS** (`@zenfs/core`) — Virtual file system with pluggable backends
- **zen-fs-cache** — Caching layer with ETag/304 revalidation
- **zen-fs-sync** — Sync engine for mirroring configs across backends

It allows multiple application instances (programs) running on different nodes to share configuration through a network of ZenFS backends, with per-app isolation, shared config spaces, node-local config, and conflict safety.

zen-fs-config supports two types of **sync groups**, each backed by a multi-backend sync network but serving different purposes:

- **Config-sync group** — Synchronizes the configuration repository itself: backend topology, app configs, shared configs, node-local configs. This is the "meta layer."
- **Data-sync group** — Synchronizes application data only. A data-sync group is always referenced and managed by a config-sync group as an app's data storage layer (via `ConfigRepo.createAppDataGroup`).

A config-sync group can reference one or more data-sync groups per app, allowing apps to store bulk data on separate backends (e.g., a different repo/branch under the same account) while keeping configuration management unified.

## 2. Architecture

### 2.1 Three-Layer Stack

```
Application code
    ↓ (reads/writes via standard node:fs API)
ConfigRepo (this library)
    ├─ zen-fs-cache  →  CachedFileSystem (ETag/TTL read cache)
    ├─ ZenFS VFS      →  Context-isolated fs per app (chroot)
    └─ zen-fs-sync   →  Change detection + conflict resolution
        ├─ Backend X (replica)
        ├─ Backend Y (replica)
        └─ Backend Z (replica)
```

### 2.2 IndexedDB as Local Primary (Offline-First)

Every program instance uses **IndexedDB** as its local primary backend. All config reads and writes target IndexedDB directly, ensuring offline availability and fast local access.

User-provided backends (Gitee, S3, RemoteStorage, etc.) are added as **replicas** — they receive bi-directional sync with the local IndexedDB but are never the direct target of config operations.

```
Program A → Primary = IndexedDB (local), Replicas = [Gitee, S3]
Program B → Primary = IndexedDB (local), Replicas = [Gitee, S3]
```

This means:
- Config is always available offline (IndexedDB persists in the browser)
- Remote backends accelerate multi-device sync, not local access
- Re-opening the app requires zero backend parameters — IndexedDB + `.meta/backends/` contain everything needed

### 2.3 Self-Describing Configuration

Backend topology and sync rules are stored **inside** the configuration repository (in `.meta/`), not passed as external parameters. This means any node that can read the config repo can bootstrap the entire sync network.

External input at startup is limited to: **which backend to connect to** and optionally **bootstrap data** (if the repo doesn't exist yet).

### 2.4 Sync Group Types

A **sync group** is a set of backends that synchronize with each other. There are two types:

```
┌─────────────────────────────────────────────────────────────────┐
│  Config-Sync Group                                              │
│  ┌──────────────────────────────────────────────────────┐       │
│  │ .meta/backends/         ← config-sync backends        │       │
│  │ .meta/app-data-groups/  ← references to data-sync     │       │
│  │ /{appId}/                ← app config data            │       │
│  │ /shared/                 ← shared config              │       │
│  │ /nodes/                  ← node-local config          │       │
│  └──────────────────────────────────────────────────────┘       │
│                          │ references                            │
│                          ▼                                       │
│  ┌──────────────────────────────────────────────────────┐       │
│  │ Data-Sync Group (per-app)                             │       │
│  │ .meta/backends/         ← data-sync backends          │       │
│  │ /                        ← app data files             │       │
│  └──────────────────────────────────────────────────────┘       │
└─────────────────────────────────────────────────────────────────┘
```

**Config-sync group**:
- Synced content: `.meta/` (topology), `/{appId}/` (app config), `/shared/`, `/nodes/`
- Backends: full credentials + storage location (e.g., Gitee: token + owner + repo + branch)
- Can reference data-sync groups via `.meta/app-data-groups/{appId}/`

**Data-sync group**:
- Synced content: application data files only (no config meta layer)
- Backends: full credentials + storage location, but typically reusing the same account as a config-sync backend with a different storage target (e.g., same token/owner, different repo/branch)
- Can be referenced by a config-sync group as an app's data storage (via `ConfigRepo.createAppDataGroup`)

**Group type detection**: When connecting to a backend, the library reads `.meta/group.json` first and takes its `kind` as the group type. Only when no descriptor exists does it fall back to the legacy `group-type` markers (`/.config/group-type`, `/.meta/group-type`). If neither exists, the backend is treated as a new empty group and the caller decides which type to create.

| `.meta/group.json` `kind` (legacy marker) | Behavior |
|---|---|
| `config` (`config-sync`) | Full system: IndexedDB primary + config replicas + optional data-sync groups |
| `data` (`data-sync`) | Lightweight: data backends only, direct read/write, no config meta layer |
| absent (no marker either) | New empty backend; caller decides group type at creation time |

Since 0.9.0 the library **no longer writes** any `group-type` marker; `kind` is the only
source of truth. Markers remain read-compatible for remotes created by older versions and
are deleted on sight.

**Group type is write-once, and sync may not change it**: besides the connect-time
check (`connect()` throws when `options.groupType` disagrees with the detected
type), every `SyncableFS` handed to the sync engine is wrapped by
`wrapGroupTypeGuard()` (`src/group-type-guard.ts`). The guard compares the
identity the sync write would produce with what the target side already holds and
drops the write when they differ, so a wrongly-wired replica can never flip a
config-sync group into a data-sync group (or the other way round). Guarded
identity fields:

| Path | Identity field | Allowed change |
|---|---|---|
| `.config/group-type`, `.meta/group-type` | trimmed text (`config-sync` / `data-sync`) | first write, or same value |
| `.meta/group.json` | `kind` (`config` / `data`) | first write, or same `kind` (name/features still update freely) |
| `.config/app-data-groups/{appId}/{id}.json` | `groupType` (`data-sync`) | first write, or same value |

Blocking is deliberately non-fatal: the write is skipped, a
`[GroupType] blocked group-type change on <side>` warning is logged once per
distinct (side, path, from→to) signature, and the repo stays usable. Fix the
group wiring instead of syncing the marker.

## 3. File System Structure

### 3.1 Config-Sync Group

```
/
├─ .meta/                               [synced to replicas]
│  ├─ group.json                        Unified descriptor { schemaVersion, kind, id, instanceId?, name?, features }
│  ├─ backends/                         Backend topology (one file per backend)
│  │  ├─ local-idb.json                 { id, type, options, description }
│  │  ├─ gitee-prod.json
│  │  └─ ...
│  ├─ app-data-groups/                  References to data-sync groups (per app)
│  │  └─ {appId}/
│  │     └─ {dataGroupId}.json          { groupType: "data-sync", ... }（无 backends）
│  │     └─ backends/{backendId}.json   应用后端，一文件一端点
│  ├─ .deleted/                         Tombstones for deletion propagation
│  │  └─ {encoded-path}.json
│  └─ .conflicts/                       Conflict archives (safekeeping)
│     └─ {timestamp}_{path}/
│        ├─ meta.json
│        ├─ source
│        └─ target
│
├─ {appId}/                             [synced: owner → replicas]
│  ├─ db.json
│  ├─ cache.json
│  └─ .db.json.version                  Sidecar version file
│
├─ shared/                              [synced: bi-directional]
│  ├─ feature-flags.json
│  ├─ api-version.json
│  └─ .feature-flags.json.version
│
└─ nodes/                               [synced — bidirectional, not node-scoped]
   ├─ {nodeId}/
   │  ├─ local.json                     Node-local config
   │  └─ env.json
   └─ .node-id                           Current node's ID (auto-generated)
```

### 3.2 Data-Sync Group

```
/
├─ .meta/                               [group.json excluded from sync]
│  ├─ group.json                        Descriptor { schemaVersion:2, kind:"data", id, instanceId?, name?, features }
│  ├─ tombstones/                       Delete markers (one JSON per tombstoned path)
│  └─ backends/                         Data backend topology (one file per backend)
│     ├─ gitee-data-1.json              { id, type, options, description }
│     └─ gitee-data-2.json
│
└─ (application data files)             [synced: bi-directional]
   ├─ documents/
   │  ├─ note-1.json
   │  └─ note-2.json
   └─ media/
      └─ config.json
```

A data-sync group keeps the raw data files plus a minimal `.meta/` for backend topology, tombstones and group type identification. It is thinner than config-sync — **no version sidecars, no conflict archives** — but **deletes are tombstoned**:

- `DATA_GROUP_DEFAULT_FEATURES` (`src/group-meta.ts`) is `{ tombstones: true, versions: false, conflicts: false, configHost: false, appData: true }`.
- `delete()` writes a `TombstoneMeta` via `TombstoneStore` (`src/data-sync-group.ts`). A standalone group has no sync hooks, so the tombstoned path is also purged directly on every connected backend.
- No conflict archive is ever written for a data group. The class constructs a `ConflictStore` and exposes `listConflicts` / `resolveConflict` / `readConflictBackup`, but nothing in `DataSyncGroup` calls `ConflictStore.archive()` — the only caller is `ConfigRepo` (`src/config-repo.ts`), and the pair is registered with just `direction` + `conflictStrategy` (`addBackend`, `src/data-sync-group.ts`), with no subscription to the engine's conflict event.
- Sync pairs run with `conflictStrategy: 'source-wins'`: if the same path changed on both sides, the target side is overwritten and **the losing version is dropped, not archived**.

### 3.3 Directory Semantics (Config-Sync Group)

| Directory | Sync Direction | Conflict Risk | Purpose |
|---|---|---|---|
| `/{appId}/` | Bi-directional (primary ↔ replicas) | Low (single device) | Per-app private config |
| `/shared/` | Bi-directional | Possible (multiple writers) | Cross-app shared config |
| `/nodes/` | None (by default) | None | Per-node local config |
| `/.meta/` | Bi-directional | None (topology files) | Backend topology, tombstones, conflict archives |

### 3.4 Config-to-File Mapping

Each config key maps to one file. The mapping is straightforward:

- `setConfig('/db/host', { hostname: 'localhost' })` → writes file `/app-a/db/host.json` with content `{"hostname":"localhost"}`
- `getConfig('/db/host')` → reads file `/app-a/db/host.json`, parses based on extension
- Path is relative to the app's root (`/{appId}/`), with `.json` extension appended automatically
- If path already has an extension (e.g., `/readme.md`), the extension is preserved

### 3.5 Serialization

The serializer is determined by file extension:

| Extension | Serialize | Deserialize |
|---|---|---|
| `.json` (default) | `JSON.stringify` | `JSON.parse` |
| `.yaml` | YAML dump | YAML parse |
| `.toml` | TOML dump | TOML parse |
| `.txt` / no struct extension | `String(data)` | Return as string |

Users can inject a custom `ConfigSerializer` for other formats.

## 4. Backend Topology (`.meta/backends/*.json`)

Each backend is stored as an individual JSON file in `.meta/backends/`. This allows atomic add/remove operations without rewriting the entire topology.

**`.meta/backends/local-idb.json`** (always present):
```json
{
  "id": "local-idb",
  "type": "IndexedDB",
  "options": { "storeName": "zen-fs-config-my-app" },
  "description": "Local IndexedDB primary backend"
}
```

**`.meta/backends/gitee-prod.json`** (user-added replica):
```json
{
  "id": "gitee-prod",
  "type": "Gitee",
  "options": { "token": "...", "owner": "...", "repo": "...", "branch": "main" },
  "description": "Production Gitee config repo"
}
```

The local IndexedDB backend (`local-idb`) is always the primary — all config operations target it directly. All other backends are replicas with bi-directional sync.

**Migration**: If a legacy `.meta/backends.json` file exists (pre-0.4.0), it is automatically migrated to individual files on startup.

## 4.1 App Data Groups (`.meta/app-data-groups/{appId}/`)

A config-sync group can reference data-sync groups on behalf of specific apps. Each reference is stored as a JSON file under `.meta/app-data-groups/{appId}/`.

**`.meta/app-data-groups/my-app/data-store-1.json`**:
```json
{
  "id": "data-store-1",
  "groupType": "data-sync",
  "backends": [
    {
      "id": "gitee-data",
      "type": "Gitee",
      "options": { "repo": "my-app-data", "branch": "main" },
      "accountBackendId": "gitee-prod",
      "credentialMode": "config",
      "description": "App data on Gitee (resolves gitee-prod account at connect time)"
    }
  ]
}
```

### Credential Source Modes

`accountBackendId` (optional) references a config-sync backend that holds the account fields (e.g. `token`, `owner`, `baseUrl` for Gitee/GitHub). `credentialMode` determines how those fields are used:

| `credentialMode` | Persisted `options` | Behavior |
|---|---|---|
| `inline` (default / absent) | Storage location + a **copy** of account fields | Legacy "account reuse": account fields are merged from the referenced config backend **once**, at creation time, and written into the descriptor. Later account changes in the config group do NOT affect this backend. |
| `config` | Storage location only — **no account fields on disk** | "Credential reference": the descriptor stores only `accountBackendId`; on every connect the account fields are resolved fresh from `.meta/backends/{accountBackendId}.json` in the config-sync group. The account backend must exist, must have the same `type`, and must contain every account field marked `required` by backend metadata. Resolved values are in-memory only and are never written back. |

Rules that apply to both modes:

- `accountBackendId` absent/null → the backend must carry a complete option set (including credentials); this is the plain standalone backend.
- Identity dedup keys include the reference dimension: `config` mode keys a backend by `backendDedupKey + ref({accountBackendId})`, so two data backends pointing at the same remote with different referenced accounts are not collapsed into one.
- Conversion between modes is explicit and lossless in the `config → inline` direction: `convertAppDataBackendCredentialMode(groupId, backendId, 'config' | 'inline', { accountBackendId? })`. Converting to `inline` first resolves the account (fail-closed if unresolvable) and writes it back into `options`; converting to `config` strips account fields from `options` and keeps the reference.
- `config` mode is fail-closed: if the referenced config backend or a required account field is missing/incompatible, backend creation throws rather than silently falling back to a credential-less connection. Error messages never include credential values.

The `accountFields` metadata for each backend type (registered via `BackendMetadata.accountFields`) determines which fields are "account" vs "storage location":

| Backend Type | Account Fields | Storage Location Fields |
|---|---|---|
| Gitee | `token`, `owner`, `baseUrl` | `repo`, `branch` |
| GitHub | `token`, `owner`, `baseUrl` | `repo`, `branch` |
| WebDAV | `url`, `username`, `password` | `rootPath` |
| RemoteStorage | `userAddress`, `token` | (none) |

### Read-Only Mirror Backends (`accessMode: 'ro'`)

A data backend may declare `accessMode: 'ro'` to become a **pull-only mirror**. The remote is treated strictly as a source of truth that this device cannot write:

| Mode | Pair direction | Local writes | Missing on remote | `.meta/` |
|---|---|---|---|---|
| `rw` (default) | `local → remote`, bidirectional | pushed | deleted on remote | synced (tombstones/versions) |
| `ro` | `remote → local`, one-way | **not** pushed | **not deleted locally** | excluded from this pair |

Rules:

- Only backend types whose metadata declares `accessModes: ['rw','ro']` accept `ro`. Currently only **RemoteStorage** does: a scoped `r` token (e.g. `/app_data/:r`) physically cannot write, so a pull-only mirror is safe. Other types are rejected with a clear error.
- The remote root must **already** contain this group's `.meta/group.json` with a matching `kind` / `id` / `instanceId`. A read-only backend never claims, rewrites, or aliases identity — if the descriptor is missing or mismatched, the backend is reported as a conflict (`canAdoptRemoteInstance` may still be offered for instance-only mismatches) and no pair is created.
- Tombstones: a read-only backend never confirms tombstones (it is excluded from `tombstoneTargets()` / `allBackendIds()` / GC quorum), and its `.meta/` subtree is excluded from the pair. Remote deletions still reach the local store through the normal tombstone prefetch/merge path; local deletions never propagate upward.
- Endpoint dedup treats `ro` and `rw` as distinct, so the same remote can be mirrored read-only alongside a writable replica without being collapsed.
- On-device repeated "extra" files produce harmless delete-skip results each cycle (the target's `unlink` is a no-op). This is intentional: a read-only mirror must not delete local data it did not create.

### Credential Lifecycle (`credentialMode: 'config'`)

A referenced account can change after the data backend connected, and the backend instance keeps the credentials it was created with. Rather than hot-swapping secrets inside a live backend, the library exposes three explicit operations:

| Operation | What it does | Failure mode |
|---|---|---|
| `getAppDataGroupCredentialStaleness(groupId)` | compares each `config` backend's account fingerprint (32-bit FNV-1a over account fields, stored at connect time) with the source's current values | source gone / unparsable → reported as stale with a reason |
| `refreshAppDataGroupCredentials(groupId, backendIds?)` | re-resolves every referenced account first, then rebuilds **all** sync pairs once, so nothing is half-old | any resolve error aborts before teardown (old pairs stay) |
| `convertAppDataGroupCredentialMode(groupId, 'config' \| 'inline')` | batch converts every backend with account fields; auto-pairs a config backend only when exactly one of the same type exists | per-backend failures land in `skipped` with a reason |

**Staleness is detected, never repaired silently.** The fingerprint is irreversible and is exposed only through `BackendSyncState.credentialFingerprint`, so `getBackendSyncStates()` never leaks the secret. A stale backend keeps working until the next reconnect — the UI is expected to show a "credentials changed, refresh" hint instead of blocking sync. Refresh is whole-group because a pair rebuild is the only way to replace runtime credentials, and rebuilding per backend would restart identity/handshake N times.


## 5. Sync Rules (`.meta/sync-rules.json`)

```json
{
  "version": 1,
  "rules": [
    {
      "prefix": "/app-a/",
      "direction": "one-way",
      "conflictStrategy": "source-wins",
      "replicas": ["local-idb", "remote-s3"]
    },
    {
      "prefix": "/app-b/",
      "direction": "one-way",
      "conflictStrategy": "source-wins",
      "replicas": ["local-idb", "remote-s3"]
    },
    {
      "prefix": "/shared/",
      "direction": "bi-directional",
      "conflictStrategy": "merge",
      "replicas": ["local-idb", "remote-s3"]
    },
    {
      "prefix": "/nodes/",
      "direction": "none"
    },
    {
      "prefix": "/.meta/",
      "direction": "none"
    }
  ]
}
```

- Private app directories (`/{appId}/`): one-way push, no conflict possible
- Shared directory (`/shared/`): bi-directional, conflict possible, merge strategy
- Nodes directory (`/nodes/{nodeId}/`): bi-directional via the main sync pair (not node-scoped — every node's config syncs to every replica)
- Meta directory (`/.meta/`): bi-directional (topology, tombstones, conflict archives)

## 6. Versioning & Change Detection

### 6.1 Sidecar Version Files

Each config file has a companion version file:

```
/app-a/db.json              →  Config content
/app-a/.db.json.version     →  Version metadata
```

Version file content:
```json
{
  "version": 5,
  "hash": "sha256:a1b2c3d4...",
  "author": "app-a",
  "timestamp": 1689686400000
}
```

### 6.2 Comparison Logic (extends zen-fs-sync's FileSnapshot)

| Condition | Action |
|---|---|
| hash same | Skip (content unchanged) |
| hash different, version different | Higher version wins |
| hash different, version same | **Conflict** → conflict safety mechanism |
| version/hash missing | Fall back to mtime+size comparison (backward compat) |

### 6.3 Version Increment

On each write:
1. Read current version file (if exists)
2. Increment version by 1
3. Compute SHA-256 hash of new content
4. Set author to current instance's `{appId}/{nodeId}`
5. Write config file first, then version file

Crash recovery: on startup, if hash in version file doesn't match actual file content, auto-increment version and update hash.

## 7. Conflict Safety Mechanism

When a conflict is detected (same version, different hash on `/shared/` files):

### 7.1 Archive Both Versions

Both conflicting versions are saved to `.meta/.conflicts/` before any resolution:

```
.meta/.conflicts/1689686400000_shared-feature-flags.from-app-a.to-app-b.json
```

Archive file content:
```json
{
  "conflictPath": "/shared/feature-flags.json",
  "timestamp": 1689686400000,
  "sourceAuthor": "app-a/server-1",
  "targetAuthor": "app-b/server-2",
  "sourceContent": { "darkMode": true, "newFeature": true },
  "targetContent": { "darkMode": false, "newFeature": false },
  "sourceVersion": 3,
  "targetVersion": 3
}
```

### 7.2 Resolution Strategies

After archiving, resolve according to the configured strategy:

| Strategy | Behavior |
|---|---|
| `source-wins` | Source content overwrites target. Target content archived. |
| `target-wins` | Target content preserved. Source content archived. |
| `merge` | JSON deep merge. Both originals archived. Non-JSON falls back to source-wins. |

### 7.3 Event Notification

zen-fs-sync emits a `conflict` event with full conflict details. Application can:
- Accept the auto-resolved result
- Read `.meta/.conflicts/` archives to manually merge
- Call `configRepo.resolveConflict(conflictId, mergedContent)` to submit a custom merge

**Guarantee**: Neither side's content is ever lost. Recovery is always possible from `.meta/.conflicts/`.

## 8. Node-Local Configuration

Some configs are specific to a single node and live under `/nodes/{nodeId}/`. They are synced to backends by the main bidirectional sync pair (there is no `direction: "none"` exclusion).

### 8.1 Storage

Node-local configs live under `/nodes/{nodeId}/`. There is no `direction: "none"` exclusion for `/nodes/` — the main bidirectional sync pair (`fullFS` ↔ replica, root `/`, no filter) replicates it to every replica exactly like `/{appId}/` or `/shared/` (sync is not node-scoped).

```
/nodes/server-1/
  ├─ local.json        →  { "ip": "10.0.0.1", "cpuCount": 8 }
  └─ env.json          →  { "NODE_ENV": "production" }
```

### 8.2 Node ID Source

Priority order:
1. Explicit parameter: `createConfigRepo('app-a', { nodeId: 'server-1', ... })`
2. Environment variable: `process.env.NODE_ID`
3. Auto-generated: random ID written to `/nodes/.node-id` on first startup

### 8.3 API

```typescript
// Write node-local config (writes local primary; synced to replicas on next poll/flush)
repo.setNodeConfig('server-1', '/local.json', { ip: '10.0.0.1' });

// Read node-local config
const config = repo.getNodeConfig<{ ip: string }>('server-1', '/local.json');

// Publish node config to sync backends (one-time, for debugging)
const result = await repo.publishNodeConfig('server-1');
// or publish specific files only:
const result = await repo.publishNodeConfig('server-1', { paths: ['/local.json'] });

// Peek at other nodes' published configs (read-only)
const otherConfig = repo.peekNodeConfig<{ ip: string }>('server-2', '/local.json');
```

| API | Write Target | Persisted | Synced | Purpose |
|---|---|---|---|---|
| `getConfig` / `setConfig` | CachedFS → auto-sync to replicas | Yes | Yes | Normal config |
| `getNodeConfig` / `setNodeConfig` | Local primary → synced to replicas via main pair (eventual) | Yes | Yes (all `/nodes/*`, not node-scoped) | Node config, namespaced by nodeId |
| `publishNodeConfig` | Explicit one-shot push to replicas | Yes | Yes (one-shot) | Force immediate sync of node files |
| `peekNodeConfig` | Read local (synced-in) copy | N/A | N/A | Read another node's config (after it has synced in) |

## 9. ConfigRepo Interface

```typescript
interface ConfigRepo {
  /** Application ID (e.g., "app-a") */
  readonly appId: string;
  /** Node ID (e.g., "server-1") */
  readonly nodeId: string;
  /** ZenFS-compatible fs object (node:fs API), context-isolated to own directories */
  readonly fs: typeof import('node:fs');

  /** Load/reload config from raw string (for initial setup) */
  load(rawConfig: string): Promise<void>;

  /** Read config value */
  getConfig<T>(path: string): T;

  /** Write config value (auto-synced) */
  setConfig(path: string, data: any): void;

  /** Read node-local config */
  getNodeConfig<T>(nodeId: string, path: string): T;

  /** Write node-local config (writes local primary; synced to replicas via main pair) */
  setNodeConfig(nodeId: string, path: string, data: any): void;

  /** Publish node-local config to sync backends (one-time, for debugging) */
  publishNodeConfig(nodeId: string, options?: {
    paths?: string[];
  }): Promise<SyncResult>;

  /** Peek at another node's published config (read-only) */
  peekNodeConfig<T>(nodeId: string, path: string): T;

  /** Manually flush all pending sync */
  flush(): Promise<SyncResult[]>;

  /** Get sync status for all sync pairs */
  getSyncStatuses(): Map<string, SyncPairStatus>;

  /** Resolve a conflict with custom merged content */
  resolveConflict(conflictId: string, mergedContent: any): Promise<void>;

  /** List conflict archives */
  listConflicts(): Promise<ConflictArchive[]>;

  /** Read backend topology (aggregated from .meta/backends/*.json) */
  getBackends(): Promise<BackendsMeta | null>;

  /** Write backend topology (writes each backend as individual file) */
  updateBackends(meta: BackendsMeta): Promise<void>;

  /** Dynamically add a replica backend */
  addBackend(id: string, type: string, options: Record<string, unknown>, description?: string): Promise<void>;

  /** Dynamically remove a replica backend */
  removeBackend(id: string): Promise<void>;

  /** Delete a file with tombstone (propagates deletion to all backends) */
  deleteFile(path: string): Promise<void>;

  /** Sync .meta/ files to all replicas */
  syncMetaToReplicas(): Promise<void>;

  // --- App Data Storage (data-sync groups) ---

  /**
   * Create a data-sync group for this app, referencing a config-sync backend's account.
   * The data-sync group gets its own set of backends (typically reusing an account
   * from a config-sync backend but with different storage location like repo/branch).
   *
   * @param id Data group ID (e.g., "data-store-1")
   * @param backends Array of backend descriptors for the data-sync group.
   *                 Each can optionally specify `accountBackendId` to reuse credentials.
   */
  createAppDataGroup(
    id: string,
    backends: AppDataBackendDescriptor[],
  ): Promise<AppDataGroup>;

  /**
   * Get an existing data-sync group for this app.
   * Returns a handle with its own fs for reading/writing data files.
   */
  getAppDataGroup(id: string): Promise<AppDataGroup>;

  /** List all data-sync groups registered for this app. */
  listAppDataGroups(): Promise<AppDataGroupDescriptor[]>;

  /** Remove a data-sync group (stops sync, removes descriptor). */
  removeAppDataGroup(id: string): Promise<void>;

  /** Dispose: stop sync, release resources */
  dispose(): Promise<void>;
}

/**
 * A data-sync group handle. Provides direct file system access
 * to the app's data storage, independent of the config-sync layer.
 */
interface AppDataGroup {
  readonly groupId: string;
  readonly appId: string;
  /** Direct fs for reading/writing data files (chroot to this group's root) */
  readonly fs: typeof import('node:fs');
  /** Get sync status for this data group's sync pairs */
  getSyncStatuses(): Map<string, SyncPairStatus>;
  /** Manually flush pending sync */
  flush(): Promise<SyncResult[]>;
  /** Stop sync and release resources */
  dispose(): Promise<void>;
}

/** Descriptor for a backend within a data-sync group. */
interface AppDataBackendDescriptor {
  id: string;
  type: string;
  options: Record<string, unknown>;
  /** Optional: reuse account fields from a config-sync backend */
  accountBackendId?: string;
  description?: string;
}
```

## 10. Initialization

The recommended entry point is `connect`, which always anchors on a config-sync repo (the host for data groups) and auto-detects the backend type. The lower-level `createConfigRepo` is also available; data groups are always created via `ConfigRepo.createAppDataGroup` (decision A / T5).

### `connect` (recommended — auto-detect)

```typescript
import { connect } from 'zen-fs-config';

// User provides a backend — connect auto-detects config-sync vs data-sync
const result = await connect('my-app', {
  backendInfo: {
    type: 'Gitee',
    options: { token: '...', owner: '...', repo: '...', branch: 'main' },
  },
});

// result.groupType → "config-sync" or "data-sync"
// result.repo      → ConfigRepo (always — it hosts the data groups)
// result.dataGroup → config-managed data group (default group on first launch / data-sync connect)
```

### Zero-parameter (offline-first)

```typescript
import { createConfigRepo } from 'zen-fs-config';

// No parameters needed — IndexedDB is always created as primary
const repo = await createConfigRepo('my-app');

// Config is immediately available from IndexedDB
repo.setConfig('/db/host', { hostname: 'localhost', port: 3306 });
```

### With initial replica backend

```typescript
const repo = await createConfigRepo('my-app', {
  // Optional: provide a remote backend as initial replica
  primaryBackendId: 'gitee-prod',
  backendInfo: {
    type: 'Gitee',
    options: { token: '...', owner: '...', repo: '...', branch: 'main' },
  },
  // Optional: customize IndexedDB store name
  idbStoreName: 'my-app-config',
  // Optional: node ID (auto-detected if not provided)
  nodeId: 'server-1',
});

// Later, add more backends dynamically
await repo.addBackend('s3-backup', 'S3Bucket', {
  bucket: 'app-config',
  region: 'us-east-1',
}, 'S3 backup');

// Remove a backend
await repo.removeBackend('gitee-prod');

// Cleanup
await repo.dispose();
```

### Re-opening (zero parameters)

```typescript
// On subsequent opens, just pass appId
// IndexedDB + .meta/backends/ contain all state
const repo = await createConfigRepo('my-app');

// All previously added backends are automatically reconnected
const backends = await repo.getBackends();
// backends.backends = [{ id: 'local-idb', ... }, { id: 's3-backup', ... }]
```

### Data-Sync Group via Config-Sync (recommended)

> Data groups are always managed by a config-sync repo via `createAppDataGroup` (decision A / T5). The snippet below shows the supported path.

```typescript
import { connect } from 'zen-fs-config';

// connect always returns a config-sync repo; data groups live under it
const result = await connect('my-app', { nodeId: 'node-1' });
const repo = result.repo!;

// Create a data group and attach a data backend — config-sync stores the
// data group's backend topology in .meta/app-data-groups/{appId}/{id}.json
const dataGroup = await repo.createAppDataGroup('notes', [
  { id: 'gitee-data', type: 'Gitee', options: { token: '...', owner: '...', repo: 'my-app-data', branch: 'main' } },
]);

// Read/write data files directly
await dataGroup.fs.promises.writeFile('/notes/todo.json', JSON.stringify({ task: 'buy milk' }));
const data = JSON.parse(await dataGroup.fs.promises.readFile('/notes/todo.json', 'utf-8'));

// Add more data backends later (multi-backend sync)
await dataGroup.addBackend('gitee-backup', 'Gitee', {
  token: '...', owner: '...', repo: 'my-app-data-backup', branch: 'main',
});

// Cleanup
await dataGroup.dispose();
await repo.dispose();
```

### Config-Sync with App Data Group (account reuse)

```typescript
const repo = await createConfigRepo('my-app', {
  backendInfo: {
    type: 'Gitee',
    options: { token: '...', owner: '...', repo: 'configs', branch: 'main' },
  },
});

// Create a data-sync group that reuses the config backend's account
// but stores data in a different repo
await repo.createAppDataGroup('data-store-1', [
  {
    id: 'gitee-data',
    type: 'Gitee',
    accountBackendId: 'gitee-prod',  // reuse token + owner from this config backend
    options: { repo: 'my-app-data', branch: 'main' },  // only storage location
  },
]);

// Get the data group handle for direct file access
const dataGroup = await repo.getAppDataGroup('data-store-1');
await dataGroup.fs.promises.writeFile('/cache.json', '{"key":"value"}');
```

## 11. Initialization Flow

### 11.1 Config-Sync Group (`createConfigRepo`)

```
createConfigRepo('my-app', options?)
  │
  ├─ 1. Create IndexedDB backend (always, ID = 'local-idb')
  │     storeName = options.idbStoreName || `zen-fs-config-${appId}`
  │
  ├─ 2. Ensure /.meta/ and /.config/ directories exist
  │
  ├─ 3. Delete stale group-type markers (/.config/group-type, /.meta/group-type)
  │     └─ No marker is written since 0.9.0: type lives in .meta/group.json's kind
  │        markers stay readable for old remotes (getGroupType / probe fallback)
  │
  ├─ 4. Migrate legacy .meta/backends.json → .meta/backends/*.json (if exists)
  │
  ├─ 5. If options.backendInfo provided:
  │     ├─ Generate replica ID (options.primaryBackendId or auto)
  │     ├─ Dedup check: same type + options (stable key) already registered?
  │     └─ Write descriptor to .meta/backends/{replicaId}.json (if not duplicate)
  │
  ├─ 6. Read all backend descriptors from .meta/backends/
  │     └─ Dedup: remove duplicates (same type + options, different ID)
  │        ├─ Delete duplicate files on ALL replicas directly
  │        └─ Create tombstone + delete local file
  │
  ├─ 7. Determine nodeId (explicit parameter > auto-generated)
  │
  ├─ 8. Create final ConfigRepo instance (primary = 'local-idb')
  │
  ├─ 9. setupSync: for each replica backend:
  │     ├─ Create backend instance (e.g., Gitee, RemoteStorage)
  │     ├─ Create SyncPair(IndexedDB ↔ replica, bi-directional)
  │     ├─ Register conflict handler
  │     └─ NOTE: Does NOT call watch() yet (see §11.4 for why)
  │
  ├─ 10. Load config cache from IndexedDB (fast, local-only)
  │
  ├─ 11. initialSyncAndDedup() — only if replicas exist:
  │     ├─ unwatchAll()      — safety: clear any stale snapshots
  │     ├─ syncAll()         — full bidirectional sync (no cached snapshot
  │     │                      → every file is compared, remote-only files
  │     │                      are pulled to local)
  │     ├─ readAllBackendDescriptors() — dedup duplicates pulled from remote
  │     │   ├─ Delete dup files on ALL replicas directly
  │     │   └─ Create tombstones for deduped descriptors
  │     ├─ processTombstones() — delete deduped files on all replicas
  │     └─ watchAll()       — start monitoring for future changes
  │         (snapshots now reflect the fully synced state)
  │
  ├─ 12. syncMetaToReplicas() — background push of .meta/ changes
  │     (watchers already running, this just speeds up initial propagation)
  │
  └─ 13. Return ConfigRepo instance
```

### 11.2 Why "Sync Before Watch" (Critical Design Decision)

The sync engine (`zen-fs-sync`) uses **snapshot-based change detection**. When `watch()` is called on a SyncPair, it triggers `buildInitialSnapshots()` which:

1. Builds a snapshot of the source (IndexedDB) — walks all files, records `path`, `size`, `mtimeMs`
2. Builds a snapshot of the target (remote backend) — same process
3. Caches **separate** snapshots: `prevSrcSnap` (source) and `prevTgtSnap` (target)

On the next `syncAll()`, `syncBidirectional()` compares each side's current snapshot with its own previous snapshot independently. If both sides are unchanged → **"unchanged" → skip sync entirely**.

**The problem**: `buildInitialSnapshots()` only *reads* file metadata — it does NOT copy any files. So if the remote has files that the local doesn't (e.g., duplicate backend descriptors written by another node), the cached snapshots reflect the un-synced state. The subsequent sync sees "snapshots already match this state" and skips — the file is never actually copied to local, and local-only dedup logic never runs.

**The fix**: Always perform a full `syncAll()` **before** `watch()`. With no cached snapshot, `syncBidirectional()` does a complete comparison and copies all missing files. After sync completes, `watch()` builds snapshots from the now-consistent state.

This pattern is applied in three places:
- `createConfigRepo()` → `initialSyncAndDedup()` (sync → dedup → watch)
- `addBackend()` → `syncMetaToReplicas()` then `watch()` (sync → watch)
- `AppDataGroupImpl.connect()` → `syncAll()` then `watchAll()` (sync → watch)

### 11.3 `flush()` — Manual Sync Trigger

```
flush()
  │
  ├─ 1. processTombstones()
  │     For each tombstone in /.meta/.deleted/:
  │     ├─ Delete the actual file on primary (in case re-created)
  │     ├─ Delete the actual file on ALL replicas
  │     └─ Delete version sidecars on all replicas
  │
  ├─ 2. syncAll()
  │     For each SyncPair (IndexedDB ↔ replica):
  │     ├─ Build current snapshots of both sides
  │     ├─ Compare with cached snapshot (if any)
  │     ├─ Detect changes: Created / Modified / Deleted
  │     ├─ Resolve conflicts (source-wins strategy)
  │     └─ Copy files in both directions as needed
  │
  ├─ 3. readAllBackendDescriptors() — post-sync dedup
  │     Sync may have pulled duplicate backend descriptors from remote.
  │     Re-run dedup to catch and remove them.
  │     ├─ Delete dup files on ALL replicas directly
  │     └─ Create tombstones for deduped descriptors
  │
  ├─ 4. processTombstones() — process any new tombstones from step 3
  │
  ├─ 5. updateTombstoneConfirmations()
  │     Mark each tombstone as confirmed by all replica backends
  │
  ├─ 6. gcTombstones()
  │     Remove tombstones confirmed by ALL backends in the topology
  │
  └─ Return SyncResult[] (one per sync pair)
```

### 11.4 Tombstone-Based Deletion Propagation

When a file is deleted via `deleteFile(path)`:

```
deleteFile('/.meta/backends/old-backend.json')
  │
  ├─ 1. Write tombstone: /.meta/.deleted/++meta__backends__old-backend++json.json
  │     { path, deletedAt, deletedBy, confirmedBy: [primaryBackendId] }
  │
  ├─ 2. Delete the actual file on primary (IndexedDB)
  │
  └─ 3. Delete version sidecar (.old-backend.json.version) on primary
```

On the next `processTombstones()` (called by `flush()` or `initialSyncAndDedup()`):

```
For each tombstone:
  ├─ Delete file on primary (in case sync re-created it)
  ├─ Delete file on ALL replicas
  ├─ Delete version sidecar on ALL replicas
  └─ Tombstone file itself is synced to replicas via syncAll()
     → Late-joining replicas see the tombstone and delete the file
```

**Why tombstones?** Without them, bi-directional sync treats a deleted local file as "missing → needs to be copied from remote". The tombstone explicitly signals "this file was intentionally deleted" so all replicas honor the deletion. Tombstones are garbage-collected after all backends confirm receipt.

### 11.5 Backend Deduplication

When `readAllBackendDescriptors()` detects two backends with the same `type` + `options` (using stable key ordering) but different IDs:

```
Detected: rs-1 and rs-2 have identical type + options
  │
  ├─ 1. Keep the one with the earliest mtime (created first)
  │
  ├─ 2. For each duplicate:
  │     ├─ Delete descriptor file on ALL replicas directly
  │     │   (prevents sync from pulling it back)
  │     ├─ Delete version sidecar on ALL replicas
  │     └─ Create tombstone + delete local file
  │
  └─ 3. Return deduplicated list (duplicates removed)
```

The stable key function (`backendDedupKey`) sorts object keys recursively, so `{ token: 'a', owner: 'b' }` and `{ owner: 'b', token: 'a' }` produce the same key and are correctly detected as duplicates.

### 11.6 Dynamic Backend Management

**`addBackend(id, type, options)`**:

```
  ├─ 1. Dedup check: reject if same type+options already registered
  ├─ 2. Create backend instance
  ├─ 3. Write descriptor to .meta/backends/{id}.json
  ├─ 4. Create SyncPair (IndexedDB ↔ new replica, bi-directional)
  ├─ 5. syncMetaToReplicas() — full sync FIRST (pull + push)
  └─ 6. watch(pairId) — start monitoring AFTER sync completes
```

**`removeBackend(id)`**:

```
  ├─ 1. Delete descriptor file on the remote backend DIRECTLY
  │     (must happen before removing sync pair — otherwise can't reach remote)
  ├─ 2. Delete version sidecar on remote
  ├─ 3. Create tombstone + delete local descriptor file
  ├─ 4. Remove sync pair (stops watching + disposes)
  ├─ 5. Remove from replicaBackends map
  ├─ 6. Dispose backend instance
  ├─ 7. processTombstones() — propagate deletion to remaining replicas
  └─ 8. flush() — sync + GC tombstones
```

### 11.7 Watch Mode (Auto-Sync)

After initialization, each SyncPair runs in **watch mode** with hybrid change detection:

```
watch() triggers:
  │
  ├─ 1. Register onChange callbacks (if backend supports it)
  │     Local backends (IndexedDB) push change notifications
  │     → triggers debounced sync (default 300ms)
  │
  ├─ 2. buildInitialSnapshots()
  │     ├─ BiDirectional: cache separate source and target snapshots
  │     └─ OneWay: cache source snapshot only
  │
  └─ 3. Start poll timers (if backend supports shouldSync)
       ├─ Remote backends poll shouldSync() every pollIntervalMs (default 30min)
       └─ Fallback: if no onChange and no shouldSync, poll every interval
```

**State guard**: If `unwatch()` is called during `buildInitialSnapshots()` (which is async), the snapshots are discarded — they won't be cached. This prevents stale snapshots from causing sync skips.

**Snapshot comparison** in `syncBidirectional()`:
1. Build current snapshots of both sides (via `getSnapshot()`)
2. Compare each side independently against its own previous snapshot:
   - `srcChanged = !snapshotsEqual(prevSrcSnap, currentSrcSnap)`
   - `tgtChanged = !snapshotsEqual(prevTgtSnap, currentTgtSnap)`
   - If neither changed and both previous snapshots exist → skip sync entirely
3. Cache current snapshots as `prevSrcSnap` and `prevTgtSnap` for next comparison
4. If either side changed, proceed with full diff and file operations

**Key difference from previous design**: The old approach merged source and target snapshots into a single map (`source ∪ target`), which lost information about which filesystem a file belonged to. The new approach keeps them separate, enabling precise per-side change detection and bidirectional deletion propagation (see §11.10).

### 11.8 Standalone Data-Sync Entry — REMOVED

The standalone data-sync entry has been **removed** from the public API (decision A / T5). Data groups are created exclusively via `ConfigRepo.createAppDataGroup` and are always owned by a config-sync repo, whose `.meta/app-data-groups/{appId}/{id}.json` is the authoritative source of the data group's backend topology.

### 11.9 Unified Entry Point (`connect`)

`createConfigRepo` is the lower-level factory for a config-sync repo. The recommended entry point is `connect`, which always anchors on a config-sync repo and dispatches the backend as follows:

```
connect('my-app', options?)
  │
  ├─ 1. Determine config-sync repo (create or reuse) — this always hosts the data groups
  │
  ├─ 2. If options.backendInfo provided, read /.meta/group.json's kind
  │     (fall back to the legacy .config/group-type or .meta/group-type marker)
  │
  ├─ kind=config / "config-sync" → connect the repo to that backend; then load every app
  │                  data group from .meta/app-data-groups/{appId}/*.json (UC2)
  │                  return { groupType: "config-sync", repo, appDataGroups }
  │
  ├─ kind=data / "data-sync"   → keep the config repo local-only; ensure the default data
  │                  group exists and attach the backend to it (UC3). The backend
  │                  info is written back into app-data-groups by addBackend.
  │                  return { groupType: "data-sync", repo, dataGroup }
  │
  └─ absent (no descriptor, no marker, no backendInfo) → local-only config repo + a default data group
     └─ return { groupType: "config-sync" (or options.groupType), repo, dataGroup }
```

**Usage**:

```typescript
import { connect } from 'zen-fs-config';

// Auto-detect: connects to backend, reads group-type, dispatches accordingly
const result = await connect('my-app', {
  backendInfo: {
    type: 'Gitee',
    options: { token: '...', owner: '...', repo: '...', branch: 'main' },
  },
});

if (result.groupType === 'config-sync') {
  // result.repo is a ConfigRepo — full config system
  const repo = result.repo;
  repo.setConfig('/db/host', { hostname: 'localhost' });
} else {
  // result.dataGroup is a config-managed data group (result.repo is its host)
  const dataGroup = result.dataGroup;
  await dataGroup.fs.promises.writeFile('/data.json', '{"key":"value"}');
}

// Explicit override (skip detection, force a specific group type)
const result = await connect('my-app', {
  backendInfo: { type: 'Gitee', options: {...} },
  groupType: 'data-sync',  // force data-sync even if backend has no group-type yet
});
```

**Return type**:

```typescript
interface ConnectResult {
  /** Detected or forced group type */
  groupType: 'config-sync' | 'data-sync';
  /** The config-sync repo — always present; it hosts the data groups */
  repo?: ConfigRepo;
  /** The default app data group (config-managed); present on first launch / data-sync connect */
  dataGroup?: AppDataGroup;
  /** All app data groups loaded for this app (may be empty) */
  appDataGroups?: AppDataGroup[];
}
```

**Offline / zero-parameter mode**: When no `backendInfo` is provided, `connect` defaults to `config-sync`, creates an IndexedDB-only config repo, and also creates a default app data group under it via `createAppDataGroup` (same as `createConfigRepo` with no options, plus the default data group).

### 11.10 Snapshot Optimization Design

This section describes three interrelated optimizations to the sync engine's snapshot mechanism.

#### 11.10.1 FS-Provided `createSnapshot()`

The `SyncableFS` interface now includes an optional `createSnapshot()` method:

```typescript
interface SyncableFS {
  // ... existing methods ...

  /**
   * Optional: Build a filesystem snapshot.
   * Returns a map of relative path → {size, mtimeMs} for all files under root.
   * Returns null if the filesystem is unreachable.
   *
   * Backends that can provide a more efficient snapshot than the generic
   * walkFiles+stat approach should implement this method.
   */
  createSnapshot?(root: string, filter?: SyncFilter): Promise<Map<string, FileSnapshot> | null>;
}
```

The sync engine's `getSnapshot()` helper dispatches to the FS-provided method when available, falling back to the generic `buildSnapshot()` (walkFiles + stat) otherwise:

```typescript
private async getSnapshot(fs: SyncableFS): Promise<Map<string, FileSnapshot> | null> {
  if (fs.createSnapshot) {
    return fs.createSnapshot(this.root, this.options.filter);
  }
  return buildSnapshot(fs, this.root, this.options.filter);
}
```

**Optimization examples**:
- **Gitee/GitHub**: Use Git tree API to fetch all file metadata in a single request instead of walking files one by one
- **IndexedDB**: Use `getAll()` for batch querying instead of individual `stat()` calls
- **InMemory**: Directly iterate the internal Map (no async I/O overhead)

Backends that do not implement `createSnapshot()` are fully supported — the generic fallback produces identical results.

#### 11.10.2 Separate Source and Target Snapshots

**Previous design** (merged snapshots):
- `buildInitialSnapshots()` merged source and target into a single map: `sourceSnapshots = new Map([...srcSnap, ...tgtSnap])`
- `syncBidirectional()` compared `currentMerged` with the cached merged snapshot
- **Problem**: The merged map lost which filesystem a file belonged to. A file present on target but not source could be "new on target" or "deleted from source" — the merged snapshot couldn't distinguish.

**New design** (separate snapshots):
- `buildInitialSnapshots()` caches two independent maps: `prevSrcSnap` and `prevTgtSnap`
- `syncBidirectional()` compares each side independently:
  ```
  srcChanged = !snapshotsEqual(prevSrcSnap, currentSrcSnap)
  tgtChanged = !snapshotsEqual(prevTgtSnap, currentTgtSnap)
  if (!srcChanged && !tgtChanged && prevSrcSnap && prevTgtSnap) → skip sync
  ```
- Each side's change is detected independently, preserving file-location information

#### 11.10.3 Bidirectional Deletion Propagation

When a file exists on one side but not the other, the sync engine uses previous snapshots to distinguish "created" from "deleted":

```
File on target, not on source:
  ├─ Was it on source in the previous snapshot (prevSrcSnap)?
  │   ├─ Yes → file was deleted from source → delete from target too (propagate deletion)
  │   └─ No  → file was created on target → copy to source

File on source, not on target:
  ├─ Was it on target in the previous snapshot (prevTgtSnap)?
  │   ├─ Yes → file was deleted from target → delete from source too (propagate deletion)
  │   └─ No  → file was created on source → copy to target
```

**Without this mechanism**, deleting a file on one side would cause the sync engine to see "the other side still has it → copy it back", effectively undoing the deletion.

**Relationship with tombstones**: The tombstone mechanism (§11.4) and bidirectional deletion propagation operate at different layers and complement each other:

| Mechanism | Layer | Trigger | How It Works |
|-----------|-------|---------|--------------|
| Tombstone | `zen-fs-config` (application) | Application calls `deleteFile()` | Writes a `.meta/.deleted/` marker, physically deletes file on all replicas **before** sync runs |
| Deletion propagation | `zen-fs-sync` (engine) | Sync detects one-side-only file | Compares with previous snapshot to determine if file was created or deleted |

Tombstones handle application-initiated deletions (the common case). Deletion propagation handles deletions that bypass the tombstone flow — e.g., external modifications on the remote backend, or files removed by other sync mechanisms.

#### 11.10.4 `shouldSync()` vs Snapshot Comparison

These two mechanisms are complementary, not interchangeable:

| Mechanism | Purpose | Cost | When Used |
|-----------|---------|------|-----------|
| `shouldSync()` | Fast "has anything changed?" boolean | O(1) for remote (ETag/commit check) | `onRemotePoll()` — decide whether to trigger sync at all |
| Snapshot comparison | "What exactly changed?" detail | O(n) filesystem traversal | `syncBidirectional()` — decide what to copy/delete |

`shouldSync()` is **not** part of the snapshot comparison because:
1. `shouldSync()` updates its internal baseline after each call — calling it again during sync would return stale results
2. `shouldSync()` returning false doesn't guarantee the snapshot is unchanged — it means the FS's own change detection says nothing changed, which could miss edge cases
3. `shouldSync()` returning true doesn't tell us **which** files changed — snapshots are still needed for that

The two-level optimization works as follows:
1. **Level 1**: `shouldSync()` in remote poll → if false, skip sync trigger entirely (saves the O(n) snapshot build)
2. **Level 2**: Separate snapshot comparison in sync → if both sides unchanged, skip file operations (saves I/O)

## 12. Data Flow

### Read Path
```
Application
  → repo.fs.readFileSync('/db/host.json')
  → ZenFS Context (chroot to /app-a/)
  → CachedFileSystem.readFile('/app-a/db/host.json')
  → Cache hit (TTL)? → return cached bytes (0 network)
  → Cache miss/expired? → 304 revalidate with primary backend
  → Deserialize (JSON.parse for .json files)
  → Return typed object
```

### Write Path (auto-synced)
```
Application
  → repo.setConfig('/db/host', { hostname: 'localhost' })
  → Serialize (JSON.stringify)
  → Write config file: /app-a/db/host.json
  → Write version file: /app-a/.db.host.json.version (version++, new hash)
  → CachedFileSystem.writeFile() →穿透 to primary backend → invalidate cache
  → zen-fs-sync watch detects change (poll + debounce)
  → Sync to replicas per sync-rules
```

### Write Path (node-local, synced)
```
Application
  → repo.setNodeConfig('server-1', '/local.json', { ip: '10.0.0.1' })
  → Serialize + write to /nodes/server-1/local.json (local primary)
  → Main bidirectional sync pair replicates /nodes/ to replicas on next poll/flush
  → File is also present on other replicas (sync is not node-scoped)
```

### Publish (one-time sync)
```
Application
  → repo.publishNodeConfig('server-1')
  → Read /nodes/server-1/**/*
  → Create temporary SyncPair with filter: includePrefixes: ['/nodes/server-1/']
  → Execute one sync() call
  → Files pushed to replicas
  → Dispose temporary SyncPair
```

### Mtime Preservation During Sync

**Problem**: When the sync engine copies a file from source to target, it calls `writeFile(path, data)`. The target backend sets its own mtime (typically `Date.now()`), losing the source file's original mtime. This causes the next sync cycle to detect a "modified" file (source mtime ≠ target mtime), triggering unnecessary copies on every sync.

**Solution**: An optional `writeFileWithMtime` method on the `SyncableFS` interface, with automatic fallback to `writeFile` when not implemented:

```typescript
interface SyncableFS {
  // ... existing methods ...

  /**
   * Optional: write file with precise mtime.
   * If implemented, the sync engine uses this instead of writeFile,
   * passing the source file's mtime so the target can preserve it.
   * Backends that don't support precise mtime should not implement this —
   * the sync engine falls back to plain writeFile.
   */
  writeFileWithMtime?(path: string, data: string | Uint8Array, mtime: number): Promise<void>;
}
```

**Sync engine (`zen-fs-sync`)**: A central helper function handles the fallback:

```javascript
async function writeFileWithMtimeFallback(fs, path, data, mtimeMs) {
  if (mtimeMs !== undefined && typeof fs.writeFileWithMtime === "function") {
    await fs.writeFileWithMtime(path, data, mtimeMs);
  } else {
    await fs.writeFile(path, data);
  }
}
```

This helper is used in `copyFile()`, `syncOneWay()`, and `writeFileBoth()`. The source file's mtime is obtained via `stat()` before writing, then passed through to the target.

**Adapters (`zen-fs-config`)**: All three `SyncableFS` adapters implement `writeFileWithMtime`:

| Adapter | Implementation |
|---|---|
| `backendToSyncableFS` | Passes `{ mtime }` as options to `backend.writeFile()` — the backend's `writeFile` calls `touch()` with the provided mtime |
| `zenfsPromisesToSyncableFS` | Calls `promises.writeFile()` then `promises.utimes()` as a fallback (some VFS backends don't support mtime in writeFile) |
| `cachedFSToSyncableFS` | Passes `{ mtime }` as options to `cached.writeFile()` — mtime flows through to the underlying backend |

**RemoteStorage backend (`zen-fs-remotestoragejs`)**: `writeFileWithMtime` delegates to `writeFile(path, data, { mtime })`, which writes the `.mtime` sidecar file to preserve millisecond-precision mtime (see RemoteStorage DESIGN.md §2 for details).

**Data flow**:
```
Source file: /app-a/db.json (mtime=1700000000123)
  │
  ├─ sync engine: stat("/app-a/db.json") → mtimeMs=1700000000123
  ├─ sync engine: readFile("/app-a/db.json") → data
  ├─ sync engine: writeFileWithMtimeFallback(target, "/app-a/db.json", data, 1700000000123)
  │   ├─ target has writeFileWithMtime? → YES → target.writeFileWithMtime(path, data, 1700000000123)
  │   │                                      → backend.writeFile(path, data, { mtime: 1700000000123 })
  │   │                                      → touch(path, { mtimeMs: 1700000000123 })
  │   └─ target has writeFileWithMtime? → NO  → target.writeFile(path, data) [fallback]
  │
  └─ Target file: /app-a/db.json (mtime=1700000000123) ← preserved!
     → Next sync: source.mtimeMs === target.mtimeMs → skip (no spurious copy)
```

### Backend mtime implementation status

The `writeFileWithMtime` mechanism (above) only preserves mtime if the target
backend actually persists it. Implementation status per backend:

| Backend | Protocol can set mtime? | Strategy | `write` path writes sidecar? | Status |
|---|---|---|---|---|
| RemoteStorage (`zen-fs-remotestoragejs`) | No — server `Last-Modified` is the PUT arrival time, client cannot control it | `.mtime` sidecar | **Yes** — `writeFile` writes the sidecar when `preciseMtime` is enabled (default on) | Working |
| Gitee (`zen-fs-gitee`) | No — Git has no per-file mtime | `.mtime` sidecar | **Yes** — `write()` / `writeSync()` and `writeFile` / `writeFileSync` persist it; `createSnapshot()` reads it (write fix since 1.2.17, snapshot fix since 1.2.18) | **Fixed in 1.2.18** |

Consequence of the Gitee gap: files pushed through the normal write path have
no `.mtime` sidecar, so `stat()` falls back to the commit time. That commit
time never equals the source's real mtime, so the sync engine re-PUTs
content-identical files every cycle (empty / "no-diff" commits on Gitee). Fix
tracked in `zen-fs-gitee/DESIGN.md` §5.

## 13. Peer Dependencies

| Package | Role | Version | Required |
|---|---|---|---|
| `@zenfs/core` | Virtual file system, backends, VFS, Context | >=2.3.0 | Yes |
| `@zenfs/dom` | IndexedDB backend (browser) | >=1.0.0 | Yes (browser) |
| `zen-fs-sync` | Cross-backend sync engine | >=0.1.0 | Yes |
| `zen-fs-cache` | Read caching with ETag/304 revalidation | >=1.0.0 | No (optional) |

## 14. Extension Points

### Custom Serializer
```typescript
import { createConfigRepo, type ConfigSerializer } from 'zen-fs-config';

const yamlSerializer: ConfigSerializer = {
  serialize(data: unknown): Uint8Array { ... },
  deserialize(raw: Uint8Array, path: string): unknown { ... },
  canHandle(path: string): boolean { return path.endsWith('.yaml'); }
};
```

### Custom Conflict Resolver
```typescript
const repo = await createConfigRepo('app-a', {
  ...
  onConflict: async (conflict) => {
    // Custom conflict resolution logic
    // Return merged content, or null to use default strategy
    return customMerge(conflict.sourceContent, conflict.targetContent);
  }
});
```

### Custom Backend Registry
```typescript
import { registerBackend } from 'zen-fs-config';

registerBackend('CustomStore', async (options) => {
  const { CustomStoreFS } = await import('custom-store-fs');
  return new CustomStoreFS(options);
});
```

## 15. Secret Storage (Phase 1: Dual Write)

Phase 1 does **not** move secrets into KDBX. It writes the same secret twice: plaintext stays in `options` and an identical copy goes into the group's vault, with `secretRef` recording a hash per field. **Plaintext is authoritative**; the vault is only "the same content, another copy". Deleting the KDBX degrades reads back to plaintext — it never breaks the config.

### 15.1 Three switches, all off by default

- No `secretStore` injected → the whole path is inert; resolution returns `options` unchanged.
- Group-level `features.secretStore` in the group descriptor → whether this group participates.
- Backend-level `secretRef` → whether this backend has "that copy" in the vault.

With any layer off, behaviour is identical to a build without secret storage, so a single group can be rolled out first.

### 15.2 Where the vault lives, and why it is out of sync pairs

- config-sync group: `/.config/secrets.kdbx`
- data-sync group: `/.meta/secrets.kdbx`

The vault is **excluded from ordinary sync pairs**. The library reads and writes it directly and fans out to every writable replica of the group (the local primary counts as one target — otherwise a group with no replicas would hold no bytes at all), stamped with a manifest commit marker. Including it in a sync pair's snapshot comparison would make the KDBX race against itself as a "normal file".

### 15.3 Write order

1. write the plaintext secret field into the KDBX entry;
2. `exportBytes()` obtains the new bytes;
3. `commitVault()` — **only a successful commit writes `secretRef`**;
4. on failure: no ref, record `vault-write-failed`, plaintext untouched.

The order cannot be reversed. Writing the ref before the commit leaves the persisted state "ref points at a non-existent entry", which phase 1 forbids.

### 15.4 Read: conditionally preferred, never unconditional

Resolution hashes the plaintext value (FNV-1a) and compares it with the hash stored in `secretRef`:

- equal → use the vault value (`source: 'kdbx'`);
- mismatched / entry missing / vault unreadable → fall back to plaintext, always with a reason (`source: 'inline'`).

The hash proves "same content", not "authority".

### 15.5 Fallback reasons (mandatory, never silent)

`vault-missing` / `vault-unreadable` / `vault-corrupt` / `vault-unsupported` / `vault-timeout` / `vault-digest-mismatch` / `vault-diverged` / `vault-revision-collision` / `vault-rollback-blocked` / `vault-write-failed` / `entry-missing` / `field-empty` / `field-invalid` / `hash-mismatch` / `vault-ahead` / `not-migrated` / `unexpected-ref`

One `SecretFallbackRecord` (`backendId` / `field` / `reason` / `timestamp`) feeds three surfaces: sync events, `BackendSyncState.secretFallback`, and `getSecretResolution()`. Error messages carry backendId / entry / field / reason only — **never a value**.

### 15.6 Strict mode

`secretFallback: 'strict'` turns any fallback into a thrown `SecretFallbackError`, for tests and hosts that refuse silent degradation. Default is `allow`.

### 15.7 Deliberately out of scope for phase 1

- deleting plaintext;
- entry-level merging (two backends writing one entry is phase 2);
- adding the vault to sync pairs;
- auto-overwriting on `vault-ahead` (currently recorded only);
- KDF worker isolation (a timeout falls back as `vault-timeout`).

The S01–S42 state matrix and the 42 cases of Appendix C live in `C:\codes\docs\agent-todo\tasks\2026\12\task-013\task.md`.

## 16. License

MIT