# zen-fs-config — 初始化与同步流程文档

本文档描述 zen-fs-config 的初始化流程、同步引擎内部机制、墓碑删除传播、后端去重等核心逻辑。

> **架构方向（REQUIREMENTS §9 D2）**：核心采用**通用同步组（GenericSyncGroup）+ 能力位（`configHost` / `appData`）**——`config-sync`（`configHost`，承载 `.config/`：数据组登记、引导副本、`group-type`）与 `data-sync`（`appData`，纯文件同步、可经配置同步组纳管）；两者不是包含关系；**后端类型管理与数据后端信息写入仍留在核心 `zen-fs-config`（UI 仅做呈现）**。本文档描述的是**当前实现（两类 repo）**，目标架构以 D2 为准。

---

## 1. 初始化流程

### 1.1 Config-Sync Group（`createConfigRepo`）

```
createConfigRepo('my-app', options?)
  │
  ├─ 1. 创建 IndexedDB 后端（始终创建，ID = 'local-idb'）
  │     storeName = options.idbStoreName || `zen-fs-config-${appId}`
  │
  ├─ 2. 确保 /.meta/ 与 /.config/ 目录存在
  │
  ├─ 3. 清理遗留的 group-type 标记（`/.config/group-type`、`/.meta/group-type`）
  │     └─ 0.9.0 起不再生成标记：组类型只由 .meta/group.json 的 kind 表达
  │        标记仅作旧部署读取兼容（getGroupType / probe 回退分支）
  │
  ├─ 4. 迁移旧版 .meta/backends.json → .meta/backends/*.json（如存在）
  │
  ├─ 5. 如果 options.backendInfo 提供了远程后端：
  │     ├─ 生成副本 ID（options.primaryBackendId 或自动生成）
  │     ├─ 去重检查：相同 type + options（稳定键）是否已注册？
  │     └─ 如非重复，写入描述符到 .meta/backends/{replicaId}.json
  │
  ├─ 6. 读取 .meta/backends/ 下所有后端描述符
  │     └─ 去重：移除重复项（相同 type + options，不同 ID）
  │        ├─ 直接删除所有副本上的重复文件
  │        └─ 创建墓碑 + 删除本地文件
  │
  ├─ 7. 确定 nodeId（显式参数 > 自动生成）
  │
  ├─ 8. 创建最终 ConfigRepo 实例（主后端 = 'local-idb'）
  │
  ├─ 9. setupSync：为每个副本后端：
  │     ├─ 创建后端实例（如 Gitee、RemoteStorage）
  │     ├─ 创建 SyncPair（IndexedDB ↔ 副本，双向同步）
  │     ├─ 注册冲突处理器
  │     └─ 注意：此时不调用 watch()（原因见 §1.2）
  │
  ├─ 10. 从 IndexedDB 加载配置缓存（快速，纯本地）
  │
  ├─ 11. initialSyncAndDedup() — 仅当存在副本时执行：
  │     ├─ unwatchAll()      — 安全措施：清除可能存在的过期快照
  │     ├─ syncAll()         — 完整双向同步（无缓存快照
  │     │                      → 每个文件都会被比较，远端独有文件
  │     │                      会被拉取到本地）
  │     ├─ readAllBackendDescriptors() — 对从远端拉取的重复描述符去重
  │     │   ├─ 直接删除所有副本上的重复文件
  │     │   └─ 为去重的描述符创建墓碑
  │     ├─ processTombstones() — 在所有副本上删除被去重的文件
  │     └─ watchAll()       — 开始监听后续变更
  │         （此时快照反映的是完全同步后的状态）
  │
  ├─ 12. syncMetaToReplicas() — 后台推送 .meta/ 变更
  │     （watcher 已在运行，这只是为了加速初始传播）
  │
  └─ 13. 返回 ConfigRepo 实例
```

### 1.2 为什么必须"先同步再 watch"（关键设计决策）

同步引擎（`zen-fs-sync`）使用**基于快照的变更检测**。当对 SyncPair 调用 `watch()` 时，会触发 `buildInitialSnapshots()`，该函数会：

1. 构建源端（IndexedDB）的快照 — 遍历所有文件，记录 `path`、`size`、`mtimeMs`
2. 构建目标端（远程后端）的快照 — 同样的过程
3. 缓存**分离的**快照：`prevSrcSnap`（源端）和 `prevTgtSnap`（目标端）

在下一次 `syncAll()` 时，`syncBidirectional()` 会将每端的当前快照与各自的上次快照独立比较。如果两端都没有变化 → **判定"无变化" → 跳过同步**。

**问题所在**：`buildInitialSnapshots()` 只是*读取*文件元数据 — 它**不会复制任何文件**。如果远端有本地没有的文件（例如其他节点写入的重复后端描述符），缓存的快照反映的是未同步的状态。后续同步看到"快照已经匹配这个状态"就跳过了 — 文件从未被真正复制到本地，本地的去重逻辑也永远不会执行。

**修复方案**：始终在 `watch()` **之前**执行完整的 `syncAll()`。没有缓存快照时，`syncBidirectional()` 会进行完整比较并复制所有缺失的文件。同步完成后，`watch()` 从已一致的状态构建快照。

此模式在三个地方应用：
- `createConfigRepo()` → `initialSyncAndDedup()`（同步 → 去重 → watch）
- `addBackend()` → 先 `syncMetaToReplicas()` 再 `watch()`（同步 → watch）
- `AppDataGroupImpl.connect()` → 先 `syncAll()` 再 `watchAll()`（同步 → watch）

### 1.3 `flush()` — 手动同步触发

```
flush()
  │
  ├─ 1. processTombstones()
  │     遍历 /.meta/tombstones/ 中的每个墓碑（`.meta/.deleted/` 不再参与）：
  │     ├─ 删除主后端上的实际文件（防止被同步重新创建）
  │     ├─ 删除所有副本上的实际文件
  │     └─ 删除所有副本上的版本 sidecar 文件
  │
  ├─ 2. syncAll()
  │     对每个 SyncPair（IndexedDB ↔ 副本）：
  │     ├─ 构建两端当前快照
  │     ├─ 与缓存快照比较（如有）
  │     ├─ 检测变更：Created / Modified / Deleted
  │     ├─ 解决冲突（source-wins 策略）
  │     └─ 按需双向复制文件
  │
  ├─ 3. readAllBackendDescriptors() — 同步后去重
  │     同步可能从远端拉取了重复的后端描述符。
  │     重新执行去重以捕获并移除它们。
  │     ├─ 直接删除所有副本上的重复文件
  │     └─ 为去重的描述符创建墓碑
  │
  ├─ 4. processTombstones() — 处理步骤 3 产生的新墓碑
  │
  ├─ 5. updateTombstoneConfirmations()
  │     将每个墓碑标记为已由所有副本后端确认
  │
  ├─ 6. gcTombstones()
  │     移除已由拓扑中所有后端确认的墓碑
  │
  └─ 返回 SyncResult[]（每个同步对一个）
```

### 1.4 墓碑删除传播机制

当通过 `deleteFile(path)` 删除文件时：

```
deleteFile('/.meta/backends/old-backend.json')
  │
  ├─ 1. 写入墓碑：/.meta/tombstones/++meta__backends__old-backend++json.json
  │     { path, deletedAt, deletedBy, confirmedBy: [primaryBackendId] }
  │
  ├─ 2. 删除主后端上的实际文件（IndexedDB）
  │
  └─ 3. 删除主后端上的版本 sidecar（.old-backend.json.version）
```

在下一次 `processTombstones()`（由 `flush()` 或 `initialSyncAndDedup()` 调用）时：

```
对每个墓碑：
  ├─ 删除主后端上的文件（防止同步重新创建）
  ├─ 删除所有副本上的文件
  ├─ 删除所有副本上的版本 sidecar
  └─ 墓碑文件本身通过 syncAll() 同步到副本
     → 后加入的副本看到墓碑后会删除对应文件
```

**为什么需要墓碑？** 没有墓碑的话，双向同步会将本地已删除的文件视为"缺失 → 需要从远端复制"。墓碑明确表示"此文件是被有意删除的"，使所有副本尊重删除操作。墓碑在所有后端确认收到后被垃圾回收。

### 1.5 后端去重逻辑

当 `readAllBackendDescriptors()` 检测到两个后端具有相同的 `type` + `options`（使用稳定键排序）但不同 ID 时：

```
检测到：rs-1 和 rs-2 具有完全相同的 type + options
  │
  ├─ 1. 保留 mtime 最早的（最先创建的）
  │
  ├─ 2. 对每个重复项：
  │     ├─ 直接删除所有副本上的描述符文件
  │     │   （防止同步将其拉回）
  │     ├─ 删除所有副本上的版本 sidecar
  │     └─ 创建墓碑 + 删除本地文件
  │
  └─ 3. 返回去重后的列表（重复项已移除）
```

稳定键函数（`backendDedupKey`）递归排序对象键，因此 `{ token: 'a', owner: 'b' }` 和 `{ owner: 'b', token: 'a' }` 会生成相同的键，被正确检测为重复。

### 1.6 动态后端管理

**`addBackend(id, type, options)`**：

```
  ├─ 1. 去重检查：拒绝相同 type+options 的已注册后端
  ├─ 2. 创建后端实例
  ├─ 3. 写入描述符到 .meta/backends/{id}.json
  ├─ 4. 创建 SyncPair（IndexedDB ↔ 新副本，双向同步）
  ├─ 5. syncMetaToReplicas() — 先完整同步（拉取 + 推送）
  └─ 6. watch(pairId) — 同步完成后再开始监听
```

**`removeBackend(id)`**：

```
  ├─ 1. 直接删除远程后端上的描述符文件
  │     （必须在移除同步对之前执行 — 否则无法访问远程）
  ├─ 2. 删除远程上的版本 sidecar
  ├─ 3. 创建墓碑 + 删除本地描述符文件
  ├─ 4. 移除同步对（停止监听 + 释放资源）
  ├─ 5. 从 replicaBackends 映射中移除
  ├─ 6. 释放后端实例
  ├─ 7. processTombstones() — 向剩余副本传播删除
  └─ 8. flush() — 同步 + GC 墓碑
```

### 1.7 Watch 模式（自动同步）

初始化完成后，每个 SyncPair 以 **watch 模式**运行，采用混合变更检测：

```
watch() 触发：
  │
  ├─ 1. 注册 onChange 回调（如后端支持）
  │     本地后端（IndexedDB）推送变更通知
  │     → 触发防抖同步（默认 300ms）
  │
  ├─ 2. buildInitialSnapshots()
  │     ├─ 双向：缓存分离的 source 和 target 快照
  │     └─ 单向：仅快照 source
  │
  └─ 3. 启动轮询定时器（如后端支持 shouldSync）
       ├─ 远程后端每 pollIntervalMs（默认 30 分钟）轮询 shouldSync()
       └─ 兜底：如无 onChange 且无 shouldSync，按间隔轮询
```

**状态守卫**：如果在 `buildInitialSnapshots()`（异步操作）执行期间调用了 `unwatch()`，快照会被丢弃 — 不会被缓存。这防止了过期快照导致同步跳过。

**快照比较** 在 `syncBidirectional()` 中的逻辑：
1. 构建两端当前快照（通过 `getSnapshot()`）
2. 将每端与各自的上次快照独立比较：
   - `srcChanged = !snapshotsEqual(prevSrcSnap, currentSrcSnap)`
   - `tgtChanged = !snapshotsEqual(prevTgtSnap, currentTgtSnap)`
   - 如果两端都没变且都有上次快照 → 跳过同步
3. 缓存当前快照为 `prevSrcSnap` 和 `prevTgtSnap` 供下次比较
4. 如果任一端有变化，执行完整差异比较和文件操作

**与旧设计的区别**：旧方法将 source 和 target 快照合并为一个 Map（`source ∪ target`），丢失了文件属于哪个文件系统的信息。新方法保持分离，实现了精确的按端变更检测和双向删除传播（见 §1.10）。

### 1.8 独立 Data-Sync 入口 — 已移除

独立 data-sync 入口已从公开 API **移除**（决策 A / T5）。数据组一律经 `ConfigRepo.createAppDataGroup` 创建，且始终归属某个配置同步组。

**权威归属（0.6.0）**：数据组自己的 `.meta/backends/{id}.json` 是后端拓扑的**权威定义**（随数据组同步，任何设备连上任一数据后端即可自描述）；配置同步组的 `.config/app-data-groups/{appId}/{id}.json`（旧镜像 `.meta/app-data-groups/{appId}/{id}.json`）降级为**引导副本**，只含组元信息、不含 `backends` 数组；应用后端拆到 `.config/app-data-groups/{appId}/backends/{backendId}.json`（一文件一端点，带 `groupId`），用于「新设备只有配置组凭据」和「数据组本地还没有 `.meta/backends/`」时发现拓扑。回刷时按规范化字节比较、相同则不写。同一 backend id 上「数据组墓碑 vs 后端文件」冲突时**墓碑优先**。

### 1.9 统一入口（`connect`）

`createConfigRepo` 是创建配置同步组的底层工厂。推荐使用 `connect` 入口，它**始终以配置同步组为锚点**并按如下方式分派后端（独立 data-sync 入口已移除，见 §1.8）：

```
connect('my-app', options?)
  │
  ├─ 1. 确定配置同步组（创建或复用）— 它始终承载数据组
  │
  ├─ 2. 若提供了 options.backendInfo，读取 /.meta/group-type
  │
  ├─ "config-sync" → 将该后端连到配置同步组；再按 .config/app-data-groups/{appId}/*.json
  │                  （缺失时回退 .meta/app-data-groups/{appId}/*.json）加载每个数据组（UC2）
  │                  返回 { groupType: "config-sync", repo, appDataGroups }
  │
  ├─ "data-sync"   → 配置同步组保持本地；确保默认数据组存在并把该后端挂上去（UC3）。
  │                  后端信息经 addBackend 回写进 app-data-groups。
  │                  返回 { groupType: "data-sync", repo, dataGroup }
  │
  └─ 不存在（无 backendInfo）→ 本地配置同步组 + 一个默认数据组
     └─ 返回 { groupType: "config-sync"（或 options.groupType）, repo, dataGroup }
```

---

## 2. 同步引擎内部机制

### 2.1 SyncPair 状态机

```
                ┌─────────┐
                │  Idle   │ ← 初始状态 / unwatch 后
                └────┬────┘
                     │ watch()
                     ▼
                ┌──────────┐
        ┌──────│ Watching │ ← 监听中（有轮询定时器）
        │       └────┬─────┘
        │            │ sync() 或 onChange 触发
        │            ▼
        │       ┌──────────┐
        │       │ Syncing  │ ← 同步进行中
        │       └────┬─────┘
        │            │ 同步完成
        │            ▼
        └────────→ Watching
                     │ unwatch()
                     ▼
                   Idle

  特殊状态：
  Disposed — 已销毁，不可恢复
```

### 2.2 双向同步算法（`syncBidirectional`）

```
syncBidirectional()
  │
  ├─ 1. 并行构建两端快照（通过 getSnapshot()）
  │     srcSnap = getSnapshot(source)  → Map<path, {size, mtimeMs}>
  │     tgtSnap = getSnapshot(target)  → Map<path, {size, mtimeMs}>
  │     如任一端不可达（返回 null）→ 跳过同步
  │
  ├─ 2. 分离快照比较
  │     srcChanged = !snapshotsEqual(prevSrcSnap, srcSnap)
  │     tgtChanged = !snapshotsEqual(prevTgtSnap, tgtSnap)
  │     如两端都没变且都有上次快照 → 判定"无变化"，直接返回（跳过同步）
  │
  ├─ 3. 保存旧快照引用（用于删除传播判断）
  │     oldPrevSrcSnap = prevSrcSnap
  │     oldPrevTgtSnap = prevTgtSnap
  │     缓存当前快照：prevSrcSnap = srcSnap, prevTgtSnap = tgtSnap
  │
  ├─ 4. 遍历所有路径（srcSnap ∪ tgtSnap 的并集）
  │     对每个路径：
  │     ├─ 两端都有：
  │     │   ├─ mtime/size 相同 → 跳过
  │     │   └─ mtime/size 不同 → 冲突检测
  │     │       ├─ 内容相同 → 跳过（仅更新 mtime）
  │     │       └─ 内容不同 → 冲突解决（source-wins / merge）
  │     ├─ 仅 source 有：
  │     │   ├─ 上次 target 快照中有此文件 → target 删除了 → 从 source 也删除（传播删除）
  │     │   └─ 上次 target 快照中没有 → source 新建的 → 复制到 target
  │     └─ 仅 target 有：
  │         ├─ 上次 source 快照中有此文件 → source 删除了 → 从 target 也删除（传播删除）
  │         └─ 上次 source 快照中没有 → target 新建的 → 复制到 source
  │
  └─ 5. 返回 SyncResult
       { filesCreated, filesUpdated, filesDeleted, filesSkipped, conflicts }
```

### 2.3 变更检测策略

同步引擎使用**混合变更检测**模式：

| 检测方式 | 适用场景 | 触发机制 | 延迟 |
|---------|---------|---------|------|
| `onChange` 回调 | 本地后端（IndexedDB） | 文件写入后主动推送 | 300ms 防抖 |
| `shouldSync` 轮询 | 远程后端（Gitee、RemoteStorage） | 定时检查远端是否有变更 | 30 分钟 |
| 兜底轮询 | 两端都不支持上述接口 | 定时全量同步 | 30 分钟 |

`onChange` 优先级最高：本地写入后 300ms 防抖触发同步，同时将变更推送到所有副本。`shouldSync` 用于检测远端的外部变更（其他节点写入的文件）。

### 2.4 冲突解决

当同一文件在两端都有修改且内容不同时：

| 策略 | 行为 |
|-----|------|
| `source-wins`（默认） | 源端内容覆盖目标端，目标端内容归档到 `.meta/.conflicts/` |
| `target-wins` | 保留目标端内容，源端内容归档 |
| `merge` | JSON 深度合并，双方原始内容都归档；非 JSON 文件回退为 source-wins |

冲突归档保证任何一方的内容都不会丢失，始终可以从 `.meta/.conflicts/` 恢复。

---

## 3. 版本管理

### 3.1 Sidecar 版本文件

每个配置文件都有配套的版本文件：

```
/app-a/db.json              →  配置内容
/app-a/.db.json.version     →  版本元数据
```

版本文件内容：
```json
{
  "version": 5,
  "hash": "sha256:a1b2c3d4...",
  "author": "app-a/server-1",
  "timestamp": 1689686400000
}
```

### 3.2 版本递增

每次写入时：
1. 读取当前版本文件（如存在）
2. 版本号 +1
3. 计算新内容的 SHA-256 哈希
4. 设置 author 为当前实例的 `{appId}/{nodeId}`
5. 先写配置文件，再写版本文件

崩溃恢复：启动时如果版本文件中的哈希与实际文件内容不匹配，自动递增版本号并更新哈希。

---

## 4. 文件系统结构

### 4.1 Config-Sync Group

```
/
├─ .meta/                               [同步到副本]
│  ├─ group.json                        统一组描述符 { schemaVersion:2, kind, id, name?, features }
│  ├─ backends/                         后端拓扑（配置组与数据组统一，唯一权威）
│  │  ├─ gitee-prod.json                { id, type, options, description }
│  │  └─ ...
│  ├─ app-data-groups/                  旧镜像（只读兼容，不再写入）
│  │  └─ {appId}/
│  │     └─ {dataGroupId}.json
│  ├─ tombstones/                       删除墓碑（删除状态的唯一凭据）
│  │  └─ {encoded-path}.json
│  ├─ .deleted/                         历史归档（不读不写，按普通内容对待）
│  └─ conflicts/                        冲突归档（双方内容都保存）
│
├─ .config/                             配置组专属（数据组不同步）
│  ├─ group-type                        旧标记（0.9.0 起停写，仅读取兼容，见即清）
│  ├─ config-sync-group.json            配置组显示名
│  ├─ app-data-groups/{appId}/{id}.json 数据组登记 + 引导副本（唯一写入位置）
│  └─ backends/                         历史位置（不再读取，仅删除时尽力清理）
│
├─ {appId}/                             [双向同步]
│  ├─ db.json
│  └─ .db.json.version                  版本 sidecar 文件
│
├─ shared/                              [双向同步，跨应用共享]
│  └─ feature-flags.json
│
└─ nodes/                               [同步：双向，不按节点隔离]
   └─ {nodeId}/
      ├─ local.json                     节点本地配置
      └─ env.json
```

### 4.2 目录语义

| 目录 | 同步方向 | 冲突风险 | 用途 |
|-----|---------|---------|------|
| `/{appId}/` | 双向（主 ↔ 副本） | 低（单设备） | 应用私有配置 |
| `/shared/` | 双向 | 可能（多写入者） | 跨应用共享配置 |
| `/nodes/` | 双向（不按节点隔离） | 可能（多节点写入同名路径） | 节点本地配置，按 `/nodes/{nodeId}/` 区分 |
| `/.meta/` | 双向 | 无（拓扑文件） | 后端拓扑、墓碑、冲突归档 |

---

## 5. 快照优化设计

本节描述同步引擎快照机制的三个相互关联的优化。

### 5.1 FS 提供的 `createSnapshot()`

`SyncableFS` 接口新增了可选的 `createSnapshot()` 方法：

```typescript
interface SyncableFS {
  // ... 已有方法 ...

  /**
   * 可选：构建文件系统快照。
   * 返回 root 下所有文件的快照映射（相对路径 → {size, mtimeMs}）。
   * 如果文件系统不可达，返回 null。
   *
   * 能提供比通用 walkFiles+stat 更高效快照方法的后端应实现此方法。
   */
  createSnapshot?(root: string, filter?: SyncFilter): Promise<Map<string, FileSnapshot> | null>;
}
```

同步引擎的 `getSnapshot()` 助手在有 FS 提供的方法时优先使用，否则回退到通用的 `buildSnapshot()`（walkFiles + stat）：

```typescript
private async getSnapshot(fs: SyncableFS): Promise<Map<string, FileSnapshot> | null> {
  if (fs.createSnapshot) {
    return fs.createSnapshot(this.root, this.options.filter);
  }
  return buildSnapshot(fs, this.root, this.options.filter);
}
```

**优化示例**：
- **Gitee/GitHub**：使用 Git tree API 一次性获取所有文件元信息，而非逐个遍历
- **IndexedDB**：使用 `getAll()` 批量查询，而非逐个 `stat()`
- **InMemory**：直接遍历内部 Map（无异步 I/O 开销）

未实现 `createSnapshot()` 的后端完全兼容 — 通用回退产生相同结果。

### 5.2 分离的 Source 和 Target 快照

**旧设计**（合并快照）：
- `buildInitialSnapshots()` 将 source 和 target 合并为一个 Map：`sourceSnapshots = new Map([...srcSnap, ...tgtSnap])`
- `syncBidirectional()` 比较当前合并快照与缓存的合并快照
- **问题**：合并后的 Map 丢失了文件属于哪个文件系统的信息。一个在 target 存在但 source 不存在的文件，可能是"target 新建的"也可能是"source 删除的" — 合并快照无法区分。

**新设计**（分离快照）：
- `buildInitialSnapshots()` 缓存两个独立的 Map：`prevSrcSnap` 和 `prevTgtSnap`
- `syncBidirectional()` 独立比较每端：
  ```
  srcChanged = !snapshotsEqual(prevSrcSnap, currentSrcSnap)
  tgtChanged = !snapshotsEqual(prevTgtSnap, currentTgtSnap)
  if (!srcChanged && !tgtChanged && prevSrcSnap && prevTgtSnap) → 跳过同步
  ```
- 每端的变更独立检测，保留了文件位置信息

### 5.3 双向删除传播

当文件在一端存在、另一端不存在时，同步引擎使用上次快照来区分"新建"和"删除"：

```
文件在 target 存在、source 不存在：
  ├─ 上次 source 快照中有此文件吗？
  │   ├─ 有 → 文件从 source 被删除 → 从 target 也删除（传播删除）
  │   └─ 没有 → 文件在 target 新建 → 复制到 source

文件在 source 存在、target 不存在：
  ├─ 上次 target 快照中有此文件吗？
  │   ├─ 有 → 文件从 target 被删除 → 从 source 也删除（传播删除）
  │   └─ 没有 → 文件在 source 新建 → 复制到 target
```

**没有此机制时**，在一端删除文件会导致同步引擎看到"另一端还有 → 复制回去"，实际上撤销了删除操作。

**与墓碑机制的关系**：墓碑机制（§1.4）和双向删除传播在不同层级工作，互为补充：

| 机制 | 所在层 | 触发方式 | 工作原理 |
|------|-------|---------|---------|
| 墓碑 | `zen-fs-config`（应用层） | 应用调用 `deleteFile()` | 写入 `.meta/tombstones/` 标记，在同步**之前**直接在所有副本上物理删除文件 |
| 删除传播 | `zen-fs-sync`（引擎层） | 同步检测到一端独有文件 | 与上次快照比较，判断文件是新建还是被删除 |

墓碑处理应用主动发起的删除（常见场景）。删除传播处理绕过墓碑流程的删除 — 例如远端后端上的外部修改，或其他同步机制移除的文件。

### 5.4 `shouldSync()` 与快照比较的关系

这两个机制互补而非可互换：

| 机制 | 目的 | 开销 | 使用时机 |
|------|------|------|---------|
| `shouldSync()` | 快速判断"是否有变化" | 远端 O(1)（ETag/commit 检查） | `onRemotePoll()` — 决定是否触发同步 |
| 快照比较 | "具体什么变了"的详情 | O(n) 文件系统遍历 | `syncBidirectional()` — 决定复制/删除哪些文件 |

`shouldSync()` **不参与**快照比较，原因如下：
1. `shouldSync()` 每次调用后更新内部基准 — 在同步中再次调用会返回过期结果
2. `shouldSync()` 返回 false 不保证快照未变 — 它只表示 FS 自身的变更检测认为没变，可能遗漏边界情况
3. `shouldSync()` 返回 true 不告诉我们**哪些**文件变了 — 仍需快照来确定

两级优化工作流程：
1. **第一级**：`shouldSync()` 在远端轮询中 → 如果返回 false，完全跳过同步触发（省去 O(n) 快照构建）
2. **第二级**：分离快照比较在同步中 → 如果两端都没变，跳过文件操作（省去 I/O）

## 6. 秘密存储（阶段 1：双写）

阶段 1 的目标不是「把明文搬进 KDBX」，而是**先把同一个秘密写两份**：读取时按 hash 有条件地优先用库里的那份，每一步都可回退、可留痕。**明文始终是权威**，库只是同内容的另一份副本 —— 删掉 KDBX 不会让配置失效，只会让读取退回明文。

### 6.1 三层开关（默认全关，可单组灰度）

- 不注入 `secretStore` → 整条链路不生效，解析原样返回 `options`；
- 本机组级 `features.secretStore`（写在组描述符里）→ 这一组要不要启用；
- 后端级 `secretRef` → 这个后端在库里有没有「那一份」。

任何一层没开，行为与未引入秘密存储时完全一致。

### 6.2 vault 放在哪、为什么不进同步对

- 配置组：`/.config/secrets.kdbx`
- 数据组：`/.meta/secrets.kdbx`

vault **不进普通同步对**：它由库层直读直写，fan-out 到本组每个可写副本（本地主存储也算一个目标，否则关掉所有副本时库里一份字节都没有），并带 manifest 提交标记。同步对的快照比较里这条路径被固定排除 —— 否则会出现「KDBX 被当成普通文件来回覆盖」的竞争。

### 6.3 写入顺序（双写）

1. 明文密钥字段写入 KDBX 条目；
2. `exportBytes()` 拿到新字节；
3. `commitVault()` —— **只有提交成功才写 `secretRef`**；
4. 提交失败：不写 ref，记 `vault-write-failed`，明文保持不动。

顺序不能倒。先写 ref 再提交，会留下「ref 指向不存在的条目」的持久状态 —— 那是阶段 1 明确禁止的唯一形态。

### 6.4 读取（有条件优先，不是无条件优先）

解析时先算明文值的 FNV-1a hash，与 `secretRef` 里记录的 hash 比较：

- 一致 → 用库里的值（`source: 'kdbx'`）；
- 不一致 / 条目缺失 / 库打不开 → 一律回退明文，并带 reason（`source: 'inline'`）。

hash 证明的是「同内容」，不是「权威」。它只能说明库里的这份与明文一致，不能说明库里那份可以覆盖明文。

### 6.5 回退 reason（必须带，不许静默）

`vault-missing` / `vault-unreadable` / `vault-corrupt` / `vault-unsupported` / `vault-timeout` / `vault-digest-mismatch` / `vault-diverged` / `vault-revision-collision` / `vault-rollback-blocked` / `vault-write-failed` / `entry-missing` / `field-empty` / `field-invalid` / `hash-mismatch` / `vault-ahead` / `not-migrated` / `unexpected-ref`

一条 `SecretFallbackRecord`（`backendId` / `field` / `reason` / `timestamp`）同时供三处使用：同步事件、`BackendSyncState.secretFallback`、`getSecretResolution()`。异常消息里只出现 backendId / entry / field / reason，**永远不带值**。

### 6.6 strict 模式

`secretFallback: 'strict'` 下任何回退直接抛 `SecretFallbackError` —— 给测试和「不允许静默降级」的宿主用。默认 `allow`。

### 6.7 数据组的写入链路（第 9 轮补齐）

配置组与数据组的双写入口不同，规则相同：

- 配置组：`writeBackendDescriptor()` 入口先过 `dualWriteSecretOptions()`，再落清单/影子文件；
- 数据组：`addBackend()` 在「实例建好、pair 建好、`dataBackends` 登记完」之后、写 `.meta/backends/{id}.json` 之前双写。此时 vault 的 fan-out 目标已经包含刚接入的这个根，否则新后端永远拿不到 vault；
- `replaceAppDataGroupBackend()` 换参数后调用 `refreshSecretRefFor()`：同一 entry 覆盖新值、`secretRef` 的 hash 跟着更新。不重写的话旧 hash 与新明文永远对不上，读取会一直回退并刷告警；
- 开关：`enableSecretStore()` / `disableSecretStore()` 只写本机 `.meta/group.json` 的 `features.secretStore`，不进引导副本。数据组的 `dataLocalLayout` 在「有/无远端后端」之间会切换成本地库，重建组（replace / refreshCredentials / 回滚）时用 `localFeatures` 把这份本机状态带过去，避免换一次参数就把开关关掉；
- 事件：数据组的回退发 `groupKind: 'data'` + 真实 `groupId`；回退记录同时写 `BackendSyncState.secretFallback`（连接时解析早于建档的，先挂 `pendingSecretFallbacks`，建档时补上）。

### 6.8 删后端：KDBX 条目软删（S35，第 10 轮）

删后端时条目不能硬删：别的副本 / 别的设备可能还在用同一 entry，硬删会让它们变成 `entry-missing`；手工误删也无法回溯。做法是 `removeBackend()` 在「摘掉 pair、从 `dataBackends` 退登记、不再 fan-out 给它」之后，调 `softDeleteSecretEntry(id)`：`getEntry()` 不存在就直接返回（不写空库、不产生新 revision），存在则 `deleteEntry(name, {soft:true})` → `exportBytes()` → 走该组自己的 `commitVaultBytes`，所以这次软删只会推给剩下的副本。任何失败只 `log.warn`，**绝不让软删失败挡住后端删除**。

### 6.9 `vault-ahead`：库比描述符新（S30，第 10 轮）

`resolveSecretOptions()` 在「库值 hash ≠ ref hash」时再比一次时间戳：条目 `updatedAt` 比 ref 的 `updatedAt` 新 → `vault-ahead`，否则才是 `hash-mismatch`。

- 两者都回退明文（阶段 1 明文是权威），区别只在语义与提示强度：`hash-mismatch` 是「明文改过、还没重新双写」的正常中间态，`vault-ahead` 是**唯一有损场景**——库侧被别的设备或人手工改过的值会被忽略，必须常驻提示。
- ref 没带 `updatedAt`（早期版本写的 ref）时按 `hash-mismatch` 处理，避免把版本差异误报成「库更新」。
- 只记录、不自动覆盖：自动合并留给阶段 2。

### 6.10 开关关着时遇到 `secretRef`（S32 vs S37）

同一句「组开关关着」，两种 ref 必须分开处理：

- 本机自己迁过的（库里 `getEntry(ref.entry)` 还有条目）→ 继续走库。关开关只停「写新 ref」，不改已有 ref 的语义（S37）。
- 别的设备迁过、本机库里没有 → 忽略 ref、用明文，留 `unexpected-ref` 告警（S32）。否则「一台设备开了开关」就会把没装 provider / 没开开关的设备整组拖进依赖 KDBX 的路径。

判定就一次 `getEntry`：读失败 / 没条目一律按 S32 处理（宁可退回明文，也不假装能用库）。数据组同规则，只是告警走 `recordDataSecretFallback()`。

### 6.11 阶段 2 边界（本轮刻意不做）

- 不删明文；
- 不做条目级合并（多个后端写同一 entry 的冲突留给阶段 2）；
- 不把 KDBX 纳入同步对；
- `vault-ahead`（库里比内存新）只记录、不自动覆盖；
- 不做 KDF 的 worker 隔离（超时目前按 `vault-timeout` 回退）。

状态矩阵（S01–S42）与 42 条用例（附录 C）见 `C:\codes\docs\agent-todo\tasks\2026\12\task-013\task.md` 附录 B / C。
