# zen-fs-config：本地 / 远端数据不一致时的处理全景（流程图版）

> 代码基线：`zen-fs-config` 0.9.8（`src/config-repo.ts` 5269 行）+ `zen-fs-sync` 0.4.x（`src/sync-pair.ts`、`src/utils.ts`）。
> 本文所有判定都来自当前源码，文末给出「结论 → 代码行」索引。文档里**没有**"计划中/待实现"的行为，只描述现在已经生效的逻辑。

---

## 1. 一页结论

1. **配置组、数据组都走同一套同步内核**：本地主存储（IndexedDB / Folder）作为 `source`，每个远端副本各建一个 `SyncPair`，方向 `bi-directional`，冲突策略传的是 `source-wins`。
   但**双向同步里并不按"本地优先"判**：两边都有、mtime 不同时是**新者胜**（`sync-pair.ts:647-696`）；`source-wins` 只在"mtime 相同、size 不同、内容也不同"这一种无法判新旧的场景才真正生效（`sync-pair.ts:697-718`）。

2. **"某端没有这个文件"不等于删除**。只有当上一轮快照里该端**曾经有**这个路径时，才判成"那一端删了"，并把删除传播到另一端；否则一律当成"这一端新增"复制过去（`sync-pair.ts:569-640`）。首次同步（无历史快照）因此是**并集合并**，不会互相删文件。

3. **删除靠墓碑账本，不靠"文件消失"**。`deleteFile()` 先写 `/.meta/tombstones/`，把路径同时塞进同步排除表，再在每一轮同步前后到所有副本上按树清理（`config-repo.ts:836-903`、`946-964`、`1049-1171`）。

4. **"删除后又被写入"是合法的撤销**。路径 mtime 晚于 `deletedAt`（留 3s 时钟容差）就判墓碑失效并删掉墓碑，文件保留（`config-repo.ts:1020-1037`、`1149-1163`）。

5. **本地 / 远端身份不同时，绝不合并数据**。建同步对之前先读远端 `/.meta/group.json`：`kind` 不同、`id` 不同、`instanceId` 不同、读不到，全部判 `conflict` 并**跳过该后端**（不建对 = 数据永不搬运）；只有"远端还没有身份"才由本组认领（`group-identity.ts:161-244`、`config-repo.ts:3126-3170`）。

6. **配置组会留冲突档，数据组默认不留**。配置组给每个 `SyncPair` 注册了 `conflict` 处理器，落 `/.meta/conflicts/<ts>_<path>/source|target|meta.json`；数据组没有注册该处理器，`features.conflicts` 默认也是 `false`（`config-repo.ts:2016-2019`、`193-199`、`186-191`）。**冲突归档本身不参与同步**（`PERMANENT_SYNC_EXCLUSIONS`，含旧的 `.meta/.conflicts`）：它只是本机排查用的备份，推到对端只会被再当成"本地多出来的文件"制造新冲突。

---

## 2. 组合矩阵：本地与远端的每一种"不一样"

下表是 `syncBidirectional()` 的完整分支（配置组、数据组行为一致，除最后一列）。"上一次快照"指本进程内 `prevSrcSnap` / `prevTgtSnap`。

| # | 本地 | 远端 | 上一次快照线索 | 判定 | 实际动作 | 留冲突档 |
|---|---|---|---|---|---|---|
| 1 | 无 | 无 | — | 无变化 | 不做任何事 | 否 |
| 2 | 有 | 无 | 远端上一轮也没有 | 本地新增 | 复制到远端（先建上级目录） | 否 |
| 3 | 有 | 无 | 远端上一轮有 | 远端删除 | `unlink` 本地 | 否 |
| 4 | 有 | 无 | 该路径命中墓碑排除表 | 不参与同步 | 由 `processTombstones()` 清远端残留 | 否 |
| 5 | 无 | 有 | 本地上一轮也没有 | 远端新增 | 复制到本地 | 否 |
| 6 | 无 | 有 | 本地上一轮有 | 本地删除 | `unlink` 远端 | 否 |
| 7 | 有 | 有 | mtime、size 都相同 | 视为一致 | 直接跳过（**不读内容**） | 否 |
| 8 | 有 | 有 | mtime 不同、size 不同 | 读内容 | 内容相同 → 两端 mtime 归一成较小值 | 否 |
| 9 | 有 | 有 | mtime 不同、size 不同 | 读内容 | 内容不同 → **新 mtime 一方覆盖另一方** | 否 |
| 10 | 有 | 有 | mtime 相同、size 不同 | 读内容 | 内容不同 → 走 `DefaultConflictResolver`（`source-wins`），两端写入同一份结果 | **是**（仅配置组） |
| 11 | 有 | 有 | mtime 相同、size 相同 | 视为一致 | 跳过；**同长度不同内容不会被发现** | 否 |
| 12 | 任一端不可达 | — | `buildSnapshot` 返回 `null` | 本轮整对跳过 | 不推断删除、不写任何一端 | 否 |
| 13 | root 目录不存在 | — | `DirectoryNotFoundError` / `ENOENT` | 视为空目录 | 继续同步（首次上传可建目录） | 否 |

补充：`mtime` 只到毫秒、且对 Gitee / RemoteStorage 这类后端是**边车记录的"真实 mtime"**，所以第 8 行的"归一"是把两端都写成较小值，避免下一轮反复读写（`sync-pair.ts:662-675`、`836-844`）。

---

## 3. 图 1：单个文件的两端判定（核心）

先看"某条路径只在其中一端存在"：删除与新增加以区分，全靠"上一轮快照"这一条线索。

```mermaid
flowchart TD
    A["【图 1a】某条路径只在一端存在"] --> B{"该路径命中墓碑排除表？"}
    B -->|"是"| C["本轮不参与同步：交给 processTombstones 清另一端残留"]
    B -->|"否"| D{"哪一端有？"}
    D -->|"只有本地有"| E{"远端上一轮快照里有这条？"}
    E -->|"有"| E1["判远端删除：unlink 本地"]
    E -->|"没有，或没有上一轮快照"| E2["判本地新增：复制到远端，先建上级目录"]
    D -->|"只有远端有"| F{"本地上一轮快照里有这条？"}
    F -->|"有"| F1["判本地删除：unlink 远端"]
    F -->|"没有，或没有上一轮快照"| F2["判远端新增：复制到本地"]
```

两端都存在时，先比 mtime / size，再决定要不要读内容、要不要留冲突档。

```mermaid
flowchart TD
    A["【图 1b】两端都有这条路径"] --> B{"mtime 与 size 都相同？"}
    B -->|"是"| Z1["视为一致：跳过，不读内容；同长度不同内容不会被发现"]
    B -->|"否"| C{"mtime 相同？"}
    C -->|"否：大小也可能不同"| D1["读两端内容"]
    C -->|"是：只可能 size 不同"| D2["读两端内容"]
    D1 --> E1{"内容相同？"}
    D2 --> E2{"内容相同？"}
    E1 -->|"是"| Z2["视为一致：两端 mtime 归一成较小值，仅在支持 writeFileWithMtime 的端生效"]
    E1 -->|"否"| F1["新 mtime 的一方覆盖另一方，不留冲突档"]
    E2 -->|"是"| Z3["视为一致：跳过，不写"]
    E2 -->|"否"| F2["DefaultConflictResolver 解析：配置组与数据组都传 source-wins"]
    F2 --> G["解析结果同时写入两端，mtime 设为当前时间"]
    G --> H["发出 conflict 事件：配置组归档，数据组只进 SyncResult"]
```

要点：

- 第 3 / 6 行用"上一次快照"区分"另一端新增"和"这一端删除"，这就是**离线期间互不干扰**的来源；进程重启后快照为空，首轮退化成并集合并。
- 复制前会先比一次目标端内容，内容相同就只计数 `filesSkipped`，不写网络（`sync-pair.ts:447-459`、`776-805`）。
- 单向同步（`publishNodeConfig`）走 `syncOneWay()`：`Modified` 且内容不同就直接按 `source-wins` 覆盖并**每次都发 conflict 事件**（`sync-pair.ts:405-470`）。

---

## 4. 图 2：快照能不能建出来（不可达 ≠ 空）

```mermaid
flowchart TD
    A["buildSnapshot(fs, root, filter)"] --> B{"readdir(root) 抛错？"}
    B -->|"抛错"| C{"是哪种错误？"}
    C -->|"DirectoryNotFoundError 或 ENOENT"| D1["当作空目录：返回空快照，继续同步"]
    C -->|"其它：网络 / 鉴权 / 5xx"| D2["返回 null：这一端不可达"]
    D2 --> D3["本轮整对跳过：不推断删除，不写任何一端"]

    subgraph OK["没抛错：正常建快照"]
        direction TD
        E["walkFiles 递归遍历"] --> F["跳过 .zenfs-sync；按 excludePrefixes / includePrefixes / includeGlobs 过滤"]
        F --> G["跳过泄漏的 .mtime 边车与 .keep 占位并告警"]
        G --> H["逐文件 stat：收集 path、size、mtimeMs"]
    end

    B -->|"没抛错"| E
    H --> I["进入 diffSnapshots"]
    D1 --> I
```

`walkFiles()` 与 `buildSnapshot()` 见 `utils.ts:123-240`；两个 `null` 的短路见 `utils.ts:349-357`、`sync-pair.ts:512-521`。

---

## 5. 图 3：一轮同步对内部（preSyncHook → 比对 → postSyncHook）

```mermaid
flowchart TD
    A["SyncPair.sync()"] --> B{"当前状态是 Syncing？"}
    B -->|"是"| C["直接返回上一次结果，不重入"]
    B -->|"否"| D["state=Syncing，发 sync:start"]
    D --> E["preSyncHook：processTombstones，先在副本上删掉被删路径"]
    E --> F{"direction"}
    F -->|"bi-directional"| G["syncBidirectional：两边各建快照后逐路径判定"]
    F -->|"one-way"| H["syncOneWay：只扫源端变化，推给目标"]
    G --> I["postSyncHook：再跑 processTombstones + updateTombstoneConfirmations"]
    H --> I
    I --> J["写 lastResult；有错误记 lastError，本轮干净则清空"]
    J --> K["state 回到 Watching 或 Idle，发 sync:end"]
    E -.->|"hook 抛错"| L["只记日志，不中断本轮"]
    I -.->|"抛错"| M["state 复位，记 lastError，发 sync:error 并抛出"]
```

`sync()` 见 `sync-pair.ts:113-204`；配置组注册的 hook 见 `config-repo.ts:1985-2001`。注意 `postSyncHook` **不调用** `gcTombstones()`，GC 只在 `flush()` 里做，给墓碑留出多轮传播时间。

---

## 6. 图 4：配置组一次 flush 的固定顺序

```mermaid
flowchart TD
    A["flush()"] --> B{"副本还在后台建对？"}
    B -->|"是"| C["等 replicaSetupPromise 结束"]
    B -->|"否"| D
    C --> D{"后台首同步还在跑？"}
    D -->|"是"| E["等 initialSyncPromise，避免并发 syncAll"]
    D -->|"否"| F
    E --> F["processTombstones：本轮清理所有副本上的墓碑路径"]
    F --> G["healEmptyBootstrapDescriptors：空引导副本不许覆盖远端拓扑"]
    G --> H["syncEngine.syncAll：各副本对并行同步"]
    H --> I["invalidations：墓碑缓存失效"]
    I --> J["readAllBackendDescriptors：读时去重，保留 mtime 最早的一份"]
    J --> K["再 processTombstones：处理刚从远端拉来的新墓碑"]
    K --> L["updateTombstoneConfirmations：只确认本轮真正清干净的副本"]
    L --> M["gcTombstones：保留期到 + 副本现场复核都通过才删墓碑"]
    M --> N["返回各对 SyncResult"]
```

`flush()` 见 `config-repo.ts:772-804`；启动路径的 `initialSyncAndDedup()` 顺序为 `unwatchAll → healEmpty → syncAll → readAllBackendDescriptors → processTombstones → watchAll`（`1377-1385`）。

---

## 7. 图 5：冲突归档与人工裁决

```mermaid
flowchart TD
    A["同步判定为冲突：mtime 相同、size 不同、内容不同"] --> B["写 /.meta/conflicts/&lt;时间戳&gt;_&lt;路径&gt;/source 与 /target"]
    B --> C["写 meta.json：conflictPath、时间、sourceVersion、策略、备份相对路径"]
    C --> D{"构造时传了 onConflict 回调？"}
    D -->|"没有"| E["冲突留档结束：两端已是 source-wins 结果"]
    D -->|"有"| F["回调拿到解析后的 source / target"]
    F --> G{"回调返回合并内容？"}
    G -->|"null 或 undefined"| E
    G -->|"有"| H["resolveConflict：写回配置、版本号 +1、写版本边车"]
    H --> I["写 resolved 备份，meta.json 记 resolvedBackupPath"]
    I --> J["下一轮同步把合并结果推到所有副本"]
```

`handleConflict()` 见 `config-repo.ts:2131-2195`；`resolveConflict()` 见 `1658-1708`；JSON 深合并规则（数组整体替换、源端覆盖原始值）见 `zen-fs-sync/src/utils.ts:309-322`。

---

## 8. 图 6：删除如何变成墓碑

```mermaid
flowchart TD
    A["删除入口：repo.fs.unlink / rmdir，或 deleteFile()"] --> B{"任一表面 stat 判定是目录？"}
    B -->|"是"| C["写一条目录墓碑 type=directory"]
    B -->|"否"| D["写一条文件墓碑"]
    C --> E["本地也按树清理：含 .keep / .keep.mtime 占位与所有子项"]
    D --> F["unlink 本地文件 + 版本边车 + .mtime 边车"]
    E --> G["墓碑缓存失效，路径进入同步排除表"]
    F --> G
    G --> H["500ms 防抖后触发 syncAll：preSyncHook 立即到副本上删"]
```

目录只写一条墓碑而不是给每个子文件各写一条：应用时按树清理，能连带删掉"本地没看见"的远端独有子项（`config-repo.ts:836-862`、`1188-1225`）。

---

## 9. 图 7：墓碑每轮处理与回收

```mermaid
flowchart TD
    A["processTombstones：遍历 /.meta/tombstones/*.json"] --> B{"是 .mtime 边车或 .keep 占位？"}
    B -->|"是"| B1{"它的数据文件仍然存在？"}
    B1 -->|"是：活边车"| B2["保留不动：写入路径直接覆写，避免删了又建的提交抖动"]
    B1 -->|"否"| B3["无条件 unlink：这类路径 exists 不可靠，unlink 成功才算清掉"]
    B -->|"否"| C{"路径在 deletedAt 之后又被写入？mtime 大于 deletedAt + 3s"}
    C -->|"是"| C1["墓碑失效：从存储删掉墓碑，路径恢复参与同步"]
    C -->|"否"| D["本地按树清理，目录墓碑连 .keep 与 .keep.mtime 一起清"]
    D --> E["逐个副本 purgePathOnBackend，版本边车一并清理"]
    E --> F["记录本轮确认集合"]
    B2 --> F
    B3 --> F
    F --> G["postSync：只把本轮核对通过的副本写进 confirmedBy"]
    G --> H{"保留期到？普通 24h，占位类 10min"}
    H -->|"否"| I["保留，下一轮继续清"]
    H -->|"是"| J{"所有副本现场复核都不存在？"}
    J -->|"否"| I
    J -->|"是"| K["删本地墓碑 + 各副本墓碑文件，GC 完成"]
```

保留期常量见 `group-meta.ts:60-88`；确认/GC 见 `config-repo.ts:1414-1472`、`1482-1530`；副本清理失败时墓碑必然保留（`1136-1143`）。

---

## 10. 图 8：启动装配（createConfigRepo）

```mermaid
flowchart TD
    A["connect() / createConfigRepo"] --> B["解析本地主存储：浏览器 IndexedDB，Node Folder"]
    B --> C["清理本地泄漏的 .mtime 边车与 .keep 占位"]
    C --> D["确保 /.meta/ 存在"]
    D --> E{"本地 .meta/group.json 的 kind 是 data？"}
    E -->|"是"| F["就地纠正为 kind=config，instanceId 原样保留"]
    E -->|"否"| G
    F --> G["清掉遗留 group-type 标记；初始化不预置 instanceId"]
    G --> H["旧 backends.json 迁移成 .meta/backends/{id}.json"]
    H --> I["读全部后端描述符：同端点去重，保留 mtime 最早"]
    I --> J{"options.backendInfo 提供了副本？"}
    J -->|"未登记且端点不重复"| K["写描述符"]
    J -->|"已存在 / 端点重复"| L
    K --> L["确定 nodeId"]
    L --> M["new ConfigRepo + load()：只读本地配置缓存，不碰网络"]
    M --> N{"deferReplicaSetup，默认 true"}
    N -->|"true"| O["后台建对并立刻返回：本地已可用"]
    N -->|"false"| P["同步 setupSync → 版本边车迁移 → 后台首同步 + syncMetaToReplicas"]
    O -.-> Q["后台：setupSync → 版本边车迁移 → initialSyncAndDedup → watchAll"]
```

`createConfigRepo()` 见 `config-repo.ts:5388-5701`；"不预置身份"的理由写在 `5523-5539`。

---

## 11. 图 9：建同步对之前先验身份

```mermaid
flowchart TD
    A["setupSync：过滤掉主存储 / enabled=false / 重复 id"] --> B["并发 createBackend + bindBackendIdentity，每项 15s 超时"]
    B --> C{"归属判定"}
    C -->|"match 或 claimed"| D["进入 prepared"]
    C -->|"conflict / 超时 / 异常"| E["记进 backendStates 与 skippedBackends，不建对"]
    D --> F["按描述符顺序：可选 CachedFileSystem 包装"]
    F --> G["addPair：本地 ↔ 副本，双向，source-wins，墓碑过滤，pre/post hook"]
    G --> H["注册 conflict 归档 + sync:error / sync:end 状态"]
    H --> I["把可用 token 回填到同端点的重复描述符"]
    I --> J["先不 watch：等首同步跑完再 watchAll，否则空快照会把远端独有文件跳过"]
```

`setupSync()` 见 `config-repo.ts:1878-2044`；"不 watch 的原因"注释见 `2022-2027`。

---

## 12. 图 10：远端根归属判定（match / claimed / conflict）

```mermaid
flowchart TD
    A["准备建对，读远端 /.meta/group.json"] --> B{"读到了？"}
    B -->|"否：网络 / 权限"| X1["conflict unreadable：跳过，不建对"]
    B -->|"是，含确认空仓库"| C{"远端 kind 与本组一致？"}
    C -->|"否"| X2["conflict kind-mismatch"]
    C -->|"是"| D{"本地 instanceId 有效？"}
    D -->|"否：尚未分配"| X3["conflict local-unset：既不比对也不认领"]
    D -->|"是"| E{"远端有 instanceId？"}
    E -->|"有且相同"| OK1["match：建对，正常同步"]
    E -->|"有但不同"| F{"远端 id 也相同？"}
    F -->|"否"| X4["conflict id-mismatch：同一远端根被另一个逻辑组占用"]
    F -->|"是"| X5["conflict instance-mismatch"]
    E -->|"没有：老仓库或空仓库"| G["认领：写入本组 kind / id / instanceId，保留远端 name"]
    G --> H{"写入成功？"}
    H -->|"是"| OK2["claimed：建对，之后的设备都按同一身份"]
    H -->|"否：只读或无权限"| X6["conflict claim-failed：宁可跳过，不假装认领成功"]
```

判定顺序与文案见 `group-identity.ts:151-244`；配置组侧记录冲突详情见 `config-repo.ts:3126-3170`。

---

## 13. 图 11：本地没有身份时怎么定（首启 / 清过本地库）

```mermaid
flowchart TD
    A["本地 .meta/group.json 没有有效 instanceId"] --> B["只读收集：每个已注册后端根的 group.json"]
    B --> C["按 kind 与 id 过滤，取 instanceId 候选"]
    C --> D{"有后端，但一个都读不到？"}
    D -->|"是"| E["不分配身份、不写本地、不碰任何远端；标 identityUnsettled，本轮跳过所有后端"]
    D -->|"否"| F{"去重后的候选数"}
    F -->|"0：本地与远端全空"| G["生成一次 UUID v4，写入本地 group.json"]
    F -->|"1"| H["采用该值，一致"]
    F -->|"2 个及以上且不同"| I["暂用第一个候选，标 identityUnsettled；不改写任何根，等用户裁决"]
    E --> J["UI 提示后由用户设置"]
    G --> K["后续建对按图 10 判定"]
    H --> K
    I --> J
```

`resolveGroupIdentity()` 见 `config-repo.ts:2852-2931`；候选收集见 `2937-3004`（候选来源必须是**真实落盘**的 `.meta/backends`，不能用未 hydrate 的缓存）。

---

## 14. 图 12：用户裁决身份冲突

```mermaid
flowchart TD
    A["身份 / 归属冲突挂起"] --> B{"用户选择"}
    B -->|"adopt-remote-instance"| C{"远端 kind 与 id 都与本组相同？"}
    C -->|"是"| D["本地 instanceId 改成远端值，写本地 group.json 与引导副本"]
    C -->|"否"| E["拒绝：类型不同或组 id 不同，不能只对齐实例身份"]
    B -->|"rewrite-remote-identity"| F{"远端 kind 与本组相同？"}
    F -->|"是"| G["把远端 group.json 改写成本组身份；共享该根的其它副本会受影响，必须先告警"]
    F -->|"否"| E
    B -->|"setGroupInstanceId + rewriteRoots"| H["写本地身份，再逐根改写同 kind / id 的根，逐根回报 ok 与原因"]
    D --> I["冲突记录清除，重新 init 才建对"]
    G --> I
    H --> I
```

`resolveRemoteIdentity()` 见 `group-identity.ts:270-333`；配置组与数据组的写入口分别见 `config-repo.ts:3059-3120`、`4439-4521`。

---

## 15. 图 13：数据组 init 与远端阶段

```mermaid
flowchart TD
    A["AppDataGroupImpl.init"] --> B["解析本组独立本地存储：非 default 组按 groupId 隔离"]
    B --> C{"本地存储不可用？"}
    C -->|"是"| D["抛 LocalStorageUnavailableError：可识别、可修复，不降级成组不存在"]
    C -->|"否"| E["清理本组 .mtime / .keep 泄漏；建墓碑、版本、冲突存储"]
    E --> F["loadBackendDescriptors：组内 .meta/backends 权威，目录缺失才用引导副本回填"]
    F --> G["读本地 group.json 作为身份候选之一"]
    G --> H["同端点后端去重保留最早，变化则落盘并回刷引导副本"]
    H --> I{"deferRemote？"}
    I -->|"是"| J["立即返回，远端阶段后台跑"]
    I -->|"否"| K
    J -.-> K["runRemoteSetup 阶段 1：并发建实例 + 只读 group.json，每项 15s 超时"]
    K --> L["阶段 2-3：finalizeIdentity：引导副本优先，其次本地，再次远端；全空才生成"]
    L --> M["阶段 4：写一次 group.json，字节相同不写"]
    M --> N["阶段 6：逐后端归属校验，通过才建双向对 + 墓碑 hook"]
    N --> O["首同步 syncAll，然后 watchAll"]
```

`init()` 见 `config-repo.ts:4592-4766`；`runRemoteSetup()` 见 `4779-4910`；`finalizeIdentity()` 见 `4351-4420`；数据组每轮 flush 为 `tombstone pass → syncAll → tombstone pass → confirm → gc`（`4932-4947`）。

---

## 16. 图 14：引导副本"只升不降"

```mermaid
flowchart TD
    A["配置组同步 / flush"] --> B{"本地 .config/app-data-groups/&lt;app&gt;/&lt;id&gt;.json 的 backends 是空数组？"}
    B -->|"否"| C["按普通内容双向同步，冲突走图 1"]
    B -->|"是"| D{"本会话里用户显式清空过这个组？"}
    D -->|"是"| E["允许把空副本推上去：这是用户真实意图"]
    D -->|"否"| F{"任一副本上同路径带着非空 backends？"}
    F -->|"是"| G["采用远端拓扑写回本地：不覆盖远端既有设置"]
    F -->|"否"| E
    G --> H["随后正常参与同步"]
    C --> I["描述符被改写后，下一轮事件循环触发一次 flush 尽快推送"]
    E --> I
```

`healEmptyBootstrapDescriptors()` 见 `config-repo.ts:3898-3941`；显式清空白名单与推送见 `3558-3608`。

---

## 17. 图 15：同一个端点被登记了多次

```mermaid
flowchart TD
    A["读 .meta/backends/*.json"] --> B["按 type + 端点身份字段生成去重键"]
    B --> C{"同键多份？"}
    C -->|"否"| D["全部采用"]
    C -->|"是"| E["只采用 mtime 最早的一份，其余仅告警"]
    E --> F["重复文件保留在盘上：不删除、不建墓碑，避免两端互相删对方的标准文件"]
    F --> G["某份成功建对后，把可用 token 回填到同键其它描述符"]
    A --> H["JSON 损坏或缺少 id / type：只告警，不删除"]
```

`readAllBackendDescriptors()` 见 `config-repo.ts:2399-2452`；凭据回填见 `2466-2501`；损坏文件只报告的理由见 `2405-2410`。

---

## 18. 配置组与数据组的差异（同一套内核，不同开关）

| 维度 | 配置组（ConfigRepo） | 数据组（AppDataGroupImpl） |
|---|---|---|
| 双向同步内核 | 同一个 `SyncPair`，`source-wins` | 同 |
| 冲突归档 | 有：`/.meta/conflicts/...`，可 `resolveConflict` 写回 | 无：未注册 `conflict` 处理器，冲突只在 `SyncResult` 与日志 |
| 版本记录 | 每个文件 `<file>.version` 边车，写入即递增 | `features.versions` 默认 `false`，`recordVersion` 直接返回 |
| 墓碑 | `/.meta/tombstones`，24h / 占位 10min | 同上，另一份 `TombstoneStore` 实现，语义一致 |
| 身份边界 | `kind=config`、`id=config` | `kind=data`、`id=groupId` |
| 引导副本 | 写入者：`.config/app-data-groups/...` | 读取者：只用于发现拓扑，权威仍是组内 `.meta/backends` |
| 额外排除项 | 永久排除 `/.meta/group.json`、冲突归档 `/.meta/conflicts`、`/.meta/.conflicts` | 永久排除 `/.config`、`/nodes`、`/shared`、`/.meta/group.json`、`/.meta/conflicts`、`/.meta/.conflicts` |

---

## 19. 明确"不处理"的边界（避免误以为有兜底）

1. **mtime 与 size 完全相同、内容却不同**：跳过，不做内容比对，也不报冲突（图 1 的 M1 → M2）。这是性能取舍。
2. **双向同步里 mtime 不同、内容不同**：直接新者胜，**不留冲突档**，旧内容不会备份（只有"mtime 相同、size 不同"才进归档）。
   例外见 §19.1：数据组开了 `mergeStaleSubsetDocs` 的登记表文档，`drive-registry.json`、`annotations.json` 这类，会先做子集并集合并。
3. **mtime 在毫秒精度上相同但实际是两次不同写入**：按第 10 行处理，即 `source-wins`——此时"谁新"无法判断，规范上偏向本地。
4. **副本不可达**：整轮跳过，不推断删除、不写任何一端；墓碑也会因为"没确认"而保留。
5. **同一远端根被两个组共用**：创建阶段直接拒绝（`assertNoSharedRemote`，含远端 `group.json` 归属探测，fail-closed），运行阶段靠身份校验拒绝建对。

### 19.1 登记表文档：陈旧子集合并（`mergeStaleSubsetDocs`）

数据组里有一类文件是"整份重写"的登记表：`drive-registry.json`、`annotations.json`、`selection.json`。
每个客户端都会按**自己认识的条目**把整份文档重建一遍再写回。只认识 3 个驱动的客户端写回的文档，
是另一端（认识 39 个驱动）文档的**真子集**，而它的 mtime 更新 —— 按"新者胜"会把另外 36 条静默删掉，
既不报冲突也不留档。`gitee.com/weijia432/folders` 的 `drive-registry.json` 就是这样在 39 条 / 3 条之间来回跳了五天，
`annotations.json` 在 8434 字节 / 98 字节之间来回跳。

数据组的同步对因此打开 `mergeStaleSubsetDocs`（`zen-fs-sync` ≥ 0.4.21）：

| 两端的差异形态 | 处理 |
|---|---|
| 一侧的条目键集合 ⊂ 另一侧 | 按键取并集，同键取条目 `updatedAt` 较新的一份；结果写回两端 |
| 两侧各自有对方没有的条目 | 真分叉，不合并，仍走冲突 / 新者胜 |
| 顶层形状不同（键完全不同） | 不合并 |
| 条目写进了文档的 `deleted` 账本，且条目不晚于删除时间 | 允许删除，不复活 |

数组按身份键对齐（`id` / `dir` / `path` / `name` / `key`，都取不到就用整条序列化），
对象按自身键对齐（`tags`、`paths` 这类路径表）。

代价：**条目级删除必须有 `deleted` 账本**。没有账本的条目消失，会被当成"漏写"合并回来 ——
这正是这条规则想要的取舍：宁可少删一条，也不静默丢数据。

---

## 20. 结论 → 代码位置索引

| 行为 | 位置 |
|---|---|
| 双向逐路径判定、新者胜、同 mtime 冲突 | `zen-fs-sync/src/sync-pair.ts:504-738` |
| 单向同步（发布节点配置） | `zen-fs-sync/src/sync-pair.ts:369-502` |
| 内容相同则跳过写、保留源 mtime | `zen-fs-sync/src/sync-pair.ts:447-459`、`776-805` |
| mtime 归一 | `zen-fs-sync/src/sync-pair.ts:662-675`、`836-844` |
| 快照构建、`null` 语义、root 缺失 | `zen-fs-sync/src/utils.ts:123-240` |
| 快照差异比较 | `zen-fs-sync/src/utils.ts:349-389` |
| 默认冲突解析器 | `zen-fs-sync/src/strategy/default.ts:12-50` |
| 增量检测器（手动同步也用它） | `zen-fs-sync/src/detector/incremental.ts:15-50` |
| 配置组 flush 顺序 | `zen-fs-config/src/config-repo.ts:772-804` |
| 删除 → 墓碑 | `zen-fs-config/src/config-repo.ts:836-903` |
| 墓碑排除表 | `zen-fs-config/src/config-repo.ts:946-964` |
| 删除后重建判定 | `zen-fs-config/src/config-repo.ts:1020-1037` |
| 墓碑处理 | `zen-fs-config/src/config-repo.ts:1049-1171`、`1188-1225` |
| 墓碑确认与 GC | `zen-fs-config/src/config-repo.ts:1414-1472`、`1482-1530` |
| 冲突归档 / 解决 | `zen-fs-config/src/config-repo.ts:2131-2195`、`1658-1708` |
| 启动装配 | `zen-fs-config/src/config-repo.ts:5388-5701` |
| 建对与身份校验 | `zen-fs-config/src/config-repo.ts:1878-2044`、`3126-3170` |
| 归属判定规则 | `zen-fs-config/src/group-identity.ts:161-244`、`270-333` |
| 首次身份分配 | `zen-fs-config/src/config-repo.ts:2852-3004` |
| 身份写入口 | `zen-fs-config/src/config-repo.ts:3059-3120`、`4439-4521` |
| 身份写入守卫（写一次） | `zen-fs-config/src/group-type-guard.ts:102-153` |
| 数据组 init / 远端阶段 | `zen-fs-config/src/config-repo.ts:4592-4766`、`4779-4910` |
| 数据组 flush | `zen-fs-config/src/config-repo.ts:4932-4947` |
| 引导副本只升不降 | `zen-fs-config/src/config-repo.ts:3898-3941` |
| 后端描述符去重（读时） | `zen-fs-config/src/config-repo.ts:2399-2452` |
| 墓碑保留期 | `zen-fs-config/src/group-meta.ts:60-88` |
| 数据组墓碑 store | `zen-fs-config/src/group-meta.ts:789-963` |
| 版本递增 / 哈希边车 | `zen-fs-config/src/version.ts:232-256` |
| 跨组共用远端拒绝 | `zen-fs-config/src/config-repo.ts:3416-3482` |
