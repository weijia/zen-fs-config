# 后端键与清单（BACKEND-KEY）

> 把「后端是谁」从**文件名**改成**内容指纹**，把「后端列表」从**多个文件的双向同步**改成**一份清单的单写者提交**。

## 1. 为什么不能再拿文件名当身份

现状是 `.meta/backends/{id}.json`，`id` 由每台设备各自生成（`gitee`、`Gitee-replica`、`Gitee-primary`、`remotestorage-1739…`）。同一个远端在 A 设备叫 `gitee`、在 B 设备叫 `Gitee-primary`，于是：

- 两端互相认为对方是「新后端」，各建一条，列表越同步越长；
- 按「保留最早一份」去重后，被保留下来的那条可能是 token 已经失效的；
- 改名只能表现为「删一个 + 加一个」，中间态会让引用悬空；
- 文件级双向同步没有版本概念，只能靠墓碑（`.meta/tombstones`）防止删除被回填。

文件名既不是身份、也不是内容，却同时承担了「主键、引用键、显示名、磁盘路径」四件事——这是全部麻烦的根源。

## 2. 键的构成

```
<slug>#<hash12>
gitee:weijia432/configs@master#24569acb43fa
remotestorage:storage.5apps.com/app_data/golf#abafd68b4bc5
```

- **hash**：对 `{ type, identityOptions(type, options) }` 做稳定序列化（键升序、丢弃 `undefined`）后取 FNV-1a 64 位，截前 12 位十六进制。
- **slug**：人可读段，只用于辨认，**不参与唯一性判定**。同 slug 不同 hash 就是两条不同的后端。
- `identityOptions()` 只保留该类型的 `identityFields`：

| 类型 | 身份字段 |
| --- | --- |
| Gitee / GitHub | `owner`、`repo`、`branch`、`baseUrl` |
| RemoteStorage | `href`、`token`、`basePath` |
| WebDAV | `baseUrl` |
| IndexedDB / IndexedDBPath | `storeName` |

归一化规则（不归一就一定会「同内容不同键」）：

- options 键序无关、`undefined` 丢弃、多余的非身份字段无关；
- Gitee / GitHub：`baseUrl` 未设、空串、显式默认值、带尾斜杠 → 同一个；
- RemoteStorage：`href` 与 `basePath` 的尾斜杠归一（`basePath` 空 → `/`）。

**键不含自身**：`id`、`description`、`createdAt` 都不参与哈希。否则「算键需要 id、生成 id 需要键」就成自指回环。

## 3. 幂等到底指什么

幂等不是「一模一样的结果」，拆成三层：

| 层 | 含义 | 落点 |
| --- | --- | --- |
| 操作幂等 | 同一操作作用两次 = 作用一次 | `applyBackendOps()`：内容相同 → `changed=false`；删不存在的键 → `changed=false` |
| 重试幂等 | 响应丢失后重发，不产生第二次写入 | `commitBackendOps()`：无变化直接返回，不发写请求 |
| 收敛幂等 | 任意到达顺序，最终状态一致 | 清单按键升序序列化；去重按 `createdAt → legacyId` 决定 |

七组可测不变量（`src/__tests__/backend-key.test.ts`）：

1. **同内容同键**（K1）：键序、多余字段、默认端点差异都不改变键。
2. **键不含自身**（K2）：改 `description` / `createdAt` / 旧 id，键不变。
3. **键可解析自校验**（K3）：`<slug>#<hash12>`；篡改 hash 校验失败。
4. **写入幂等**（K4）：同字节写两次，第二次 `changed=false`。
5. **删除幂等**（K5）：删不存在的键成功且无操作。
6. **顺序无关**（K6）：**不同键**之间可交换。
7. **去重稳定**（K7）：同键多条时保留 `createdAt` 最早者，`createdAt` 相同按 `legacyId` 字典序。

### 一条必须说清的反例：幂等 ≠ 可交换

```
put k, delete k   →  {}
delete k, put k   →  { k }
```

同一键的 `put` 与 `delete` **不可交换**，这不是 bug。两台设备分别提交「新增」和「删除」属于真冲突，只能靠 revision 前置条件裁决（后写者拿到 409 后重读，看到对方已删就不再写）。把它「合并成一个确定结果」等于静默吞掉一次写入。

## 4. 单写者提交协议

```
        ┌──────────────────┐
read ──►│ manifest (文本)   │
        └──────────────────┘
               │  applyBackendOps(本地 ops)
               ▼
        changed? ──否──► 直接返回 committed=false（不写）
               │是
               ▼
       writeFile(整份清单)  ← 只用 ZenFS 已有的写能力
               │
               ▼
       读回并逐条核对自己的 ops（opsLanded）
               │没落地 ──► 重读 → 只重放本次 ops → 再写，最多 maxRetries 次
               │全落地
               ▼
        committed=true
```

（`maxRetries` 模块默认 5；`config-repo` 接线时传 3 —— 本地盘上的并发窗口很短，三次足够，超过就是真出问题了。）

提交成功之后还有一步：`pushManifestToAll()` 把这份清单**直写**到每个已连接的副本并读回确认。清单不在同步流里，这一步不做，别的设备就永远看不到这次变更。连接时反过来：`reconcileManifestWith()` 先读远端那份，按 `revision` → `updatedAt` → 文本字典序决定「采用远端 / 推送本地」，然后才允许写。

三条硬约束：

1. **不新增接口、不认识后端**：只需要 `readFile` / `writeFile`。不引入 `getRevision` / `putWithRevision`，不读 Gitee 的 blob `sha`、不解析 RemoteStorage 的 `ETag`，也不写 `if (type === 'Gitee')`。任何能读写文件的后端都能承载清单。
2. **只在成功那次 +1**：同一批 ops 重放不会让 `revision` 连跳；内容没变连写请求都不发。
3. **写后校验 + 重试耗尽必须报错**：宁可报冲突，也不假装写入成功。

`validate` 钩子在写之前跑整份清单校验（键唯一、引用完整、零后端策略），抛错即中止、不写远端。

**这个协议放弃的东西（必须说清）**：`readFile`/`writeFile` 之上没有原子的「比较并交换」。两个人同时写时，后写的会覆盖先写的；能发现是因为写完读回对不上，然后重读重放。窗口存在期间的一次写入仍可能丢失（丢失方会看到 `ManifestConflictError`）。要彻底消除，只能靠后端提供的条件写——那正是当初被否掉的「新增接口」，所以不在这里偷偷加回来。

## 5. 场景矩阵

### 5.1 身份与引用是两件事

| 概念 | 是什么 | 谁在用 | 会不会变 |
| --- | --- | --- | --- |
| **键** `<slug>#<hash12>` | 身份：`type` + `identityFields` 归一后的指纹 | 合并、去重、删旧建新、清单里的唯一键 | 内容变则变（改配置 = 换键） |
| **legacyId**（`gitee`、`remote-1`…） | 引用：组描述符的 `accountBackendId`、UI 路由、影子文件名 | `getBackends()` 返回的 `id`、`.meta/backends/{id}.json` | 不随内容变，只随条目创建 |

规则：

- 一个条目 = 一个键，可以有 0 或 1 个 `legacyId`；缺省时用 `legacyIdOf(key)` 派生。
- 同键多个不同 `legacyId` ⇒ 同一后端的重复描述符，**不是**两个后端：按下面 A5 的赢家规则收敛成一条。
- 键**不包含** `legacyId`（否则改名就换身份，K2）。

### A. 单端变化（`updateBackends` / `writeBackendDescriptor` / `removeBackend`）

| # | 场景 | 判定 / 落点 | 结果 | 测试 |
| --- | --- | --- | --- | --- |
| A1 | 新增一条 | 目标键不在当前集合 → `put` | 清单 +1，`revision+1`，影子文件写入 | B1/B2 |
| A2 | 原样重提同一份列表 | `applyBackendOps` 判 `changed=false` | **不写**，`revision` 与字节都不变 | B2、M1/M2 |
| A3 | 删一条 | 当前有、目标没有 → `delete` + 影子文件 `unlink` | 清单少一条；**不写墓碑** | B3 |
| A4 | 改配置（同 id 换参数） | 键必然变化 → 一批里 `put` 新键 + `delete` 旧键 | 只剩一条，`legacyId` 沿用，键变了 | B4、K「改配置 = 删旧建新」 |
| A5 | 两条描述符内容相同、id 不同 | 同键 → `pickManifestWinner`：`createdAt` 早者胜，缺失/相同则 `legacyId` 字典序 | 收敛成一条；被并掉的 id **不落影子文件**（否则会被自己反复造出来） | B6、K7、M7 |
| A6 | slug 相同、内容不同 | hash 不同 | 两条并存 | K「不同仓库/分支 → 不同键」 |
| A7 | 目标列表只剩本地主存储 | `replicas` 为空 → 全 `delete` | 清单清空，本地主存储不写入清单 | node-config「only local primary」 |
| A8 | `updateBackends({backends: []})` | 空列表早退 | 什么都不做（不是"删光"） | node-config「no-op for empty list」 |

### B. 并发（两台设备 / 两个进程）

| # | 场景 | 判定 / 落点 | 结果 | 测试 |
| --- | --- | --- | --- | --- |
| B1 | A 加 X、B 加 Y（不同键） | 后写者读回发现自己 ops 没全落地 → 重读整份、只重放自己的 ops | 两条都在，后写者 `revision` 只 +1 | M3、K6 |
| B2 | A 删 X、B 改 X | 改 = 删旧建新，键不同 | 旧键消失、新键存在，两条规则各自成立 | K「改配置 = 删旧建新」、M3 |
| B3 | A 新增 X、B 删 X（同键） | `put`/`delete` 不可交换 | 真冲突：不做"合并成确定结果"，靠读回校验发现被覆盖 → 重放 → 仍冲突则耗尽报错 | K「同键批次内最后一次生效」、M4 |
| B4 | A 删 X、B 删 X | 后写者 `changed=false` | 不写，`revision` 不变 | M5 |
| B5 | 同键不同内容（脏数据/手改） | 解析阶段 `key mismatch` | 隔离该条进 `problems`，其余照常读，不猜哪条对 | M6 |
| B6 | 双方持续互相覆盖 | `maxRetries` 耗尽 | 抛 `ManifestConflictError`；远端留对手那份完整清单，不是半截 | M4 |
| B7 | **新节点第一次连上：本地没有基线** | 建对前先 `reconcileManifestWith()` 读远端清单；本地空 → 整份采用远端 | 新页面加的第一个后端**并入**远端已有列表，不覆盖；远端一条不少 | B8（`backend-manifest-new-node.test.ts`） |
| B8 | 本地有未推送的提交（本地 `revision` > 远端） | 对账规则：大的赢 | 把本地清单推到该远端，不丢本地 | B8（同文件覆盖推送分支） |
| B9 | `revision` 相同、内容不同（两边各自 +1） | `updatedAt` 晚者赢；再相同按文本字典序 | 两端收敛到同一份，不需要额外协调 | B8 |
| B10 | 远端没有清单、本地有 | 对账规则：本地是唯一有内容的一方 | 推送本地清单到该远端 | B8（首次连接分支） |
| B11 | 远端清单坏了（半截/手改） | `isUnusableManifest` | 用本地完整清单覆盖修复，不是采用坏的那份 | — |

### C. 写后校验

| # | 场景 | 判定 / 落点 | 结果 | 测试 |
| --- | --- | --- | --- | --- |
| C1 | 第一次写入被覆盖、第二次成功 | `opsLanded` 为 false → 重读重放 | 写两次，`attempts=1`，`revision` 只 +1 | M3 |
| C2 | 连续被覆盖 | 重试耗尽 | 抛错，远端无半截数据 | M4 |
| C3 | 响应丢失后重发 | 内容已一致 | `committed=false`，不产生第二次写入 | M1/M2 |
| C4 | "落地"的判定 | `put`：条目在且逐字节相同；`delete`：键不在 | 一致才 `true` | M9 |

### D. 过渡期与异常

| # | 场景 | 判定 / 落点 | 结果 | 测试 |
| --- | --- | --- | --- | --- |
| D1 | 清单缺失、有旧 `*.json` | 读旧文件 → 一次性导入清单 | 列表不变、`legacyId` 保留、**旧文件不删** | B1 |
| D2 | 清单缺失、也没有旧文件 | `readManifest` 返回 `text=null` | 空列表，不凭空造清单文件 | M6「不存在的文件」 |
| D3 | 清单半截写入 / 非法 JSON | `isUnusableManifest` | **不当成零后端**：本次退回旧文件读；下一次写会自愈成完整清单 | B5、M6 |
| D4 | 清单里某条键与内容不符 | `parseManifest` | 隔离该条，其余照读 | M6 |
| D5 | 删掉的旧文件被同步回来 | 清单是权威 | 无害：文件在但清单没这条 ⇒ 不成为后端，也不会"复活" | B3、dedup-fix「不会顶上来」 |
| D6 | 老客户端只认旧文件 | `projectLegacyFiles()` 按清单重投影 | 影子文件沿用旧文件名（`legacyId`），老客户端可读 | M8 |
| D7 | 老客户端改了影子文件 | 不读回 | 下次投影覆盖，改动作废（过渡期已知代价） | M8（投影确定性） |
| D8 | 回退开关 `ZENFS_BACKEND_MANIFEST='legacy'` | 只切读写路径 | 回到「一后端一文件」，不删任何文件 | D8 |
| D9 | 数据组从 1 个后端删到 0 个 | 需要 `validate` 拦（否则 `dataLocalLayout:'auto'` 切空库） | 配置组允许删到 0；数据组的校验**尚未接线** | 未覆盖（数据组接线时补） |
| D10 | 登记表引用了被删的键 | 需要 `validate` 拦 | 同上，**尚未接线** | 未覆盖 |

"未覆盖"的两种情况都写在这里而不是藏在代码里：D9/D10 属于数据组那一层还没接线（配置组的清单已经直读直写了）。

**为什么 B7–B10 必须存在**：清单在 `.meta/` 下，最初它和其它文件一样被同步搬运。那样的话，新页面第一次同步时本地没有基线，用户"先加一个后端"写出的清单是**最新 mtime、只有一条**的，同步按 mtime 判等就会把它推上去，覆盖远端已有的列表；反过来老机器下次同步又被改回去，两台机器开始互相改同一个文件，中间产物是 `.meta/conflicts/*`。所以清单被**移出同步**（`PERMANENT_SYNC_EXCLUSIONS`），改成"连接时直读对账 + 提交后推送"，B8 就是这条的回归用例。

## 6. 过渡期与回退

- 清单文件：`.meta/backends.manifest.json`（`version: 2`）。
- **清单不参与文件同步**：它在 `PERMANENT_SYNC_EXCLUSIONS` 里，同步对不会搬它（否则"谁最后写谁赢"会用它覆盖掉别人的后端列表）。交换方式只有两条：连接时 `reconcileManifestWith()` 直读远端对账；提交后 `pushManifestTo()` 直写并读回确认。
- 影子文件：`.meta/backends/{legacyId}.json`（沿用旧文件名，不制造新文件），字段与旧格式一致，老客户端可读。过渡期**清单与影子文件都写**，但只有清单决定身份。
- 回退开关：`globalThis.ZENFS_BACKEND_MANIFEST = 'legacy'` 退回「一后端一文件」。它只切换读写路径，不删任何文件，随时可以来回切。
- 删除顺序（**不能反**）：
  1. 写清单并读回校验；
  2. 读路径切到清单（本版已做）；
  3. 才清旧文件 —— 普通 `unlink`，**不写墓碑**（删除的事实由「清单里没有这条」表达，墓碑反而会去别的设备上误删同一份配置的另一个 id）。

  第 3 步等新版本发出去、各端都读清单之后再做；先删后切的设备会真的看不到后端。

## 7. 已知风险与未决

1. **RemoteStorage 的 `token` 在身份字段里**：轮换 token 会换键，表现为「删旧建新」。这与「同端点同一个后端」的直觉相反。当前选择沿用现有 `identityFields` 语义，轮换靠 `aliases` 承接；若要改成「token 不进身份」，需要同时改 admin 的后端注册与去重，属于破坏性变更。
2. **数据面未动**：本期只把**元数据**从文件同步里拿出来。数据文件仍走 `zen-fs-sync` 的逐文件比对、`mtimeMs + size` 判等。
3. **`revision` 单调性**只保证单写者链内成立；两台设备同时提交时，后写者拿到的是「对方 +1」的值，不是「自己之前 +1」，所以不能用 `revision` 当因果时钟。
4. **`createdAt` 是唯一的时间依据**：没有它就无法在两份「同内容」的旧文件里确定保留哪一条。清单里缺 `createdAt` 时按「最老」处理，可能保留一条凭据已失效的描述符（现有 `backfillDuplicateBackendCredentials` 就是为这个兜底的）。
5. **没有原子条件写**：`readFile`/`writeFile` 之上不存在 CAS，并发窗口里的写入可能被覆盖；靠「写后读回校验 + 重读重放」把丢失变成可观测的冲突，而不是静默吞掉。要彻底消除只能给后端加条件写接口——这是被明确否掉的方向。
6. **清单已移出同步，但推送仍不是 CAS**：清单的读写直接在远端上发生（不再由同步层搬运），对账按 `revision` → `updatedAt` → 文本字典序收敛。但"写完读回比对整份文本"依然不是原子的比较并交换：两台设备同时推送时，后写的赢，先写方要到下次对账（重连或下次提交）才会发现并补回。要彻底消除仍是同一句话——需要条件写接口，而那是被否掉的方向。

## 8. 实现落点

| 文件 | 职责 |
| --- | --- |
| `src/backend-key.ts` | 归一化、`computeBackendKey`、`parseBackendKey`、`verifyBackendKey`、`applyBackendOps`、`dedupeBackends`、`diffBackendKeys` |
| `src/backend-manifest.ts` | 清单序列化 / 容错解析、`ManifestFileSystem`（= ZenFS 的 `readFile`/`writeFile`）、`commitBackendOps`、`opsLanded`、`mergeLegacyDescriptors`、`projectLegacyFiles` |
| `src/backend-pool.ts` | 副本后端实例的共享池：身份键、引用计数 acquire/release、并发合并、失败可重试、诊断统计（见第 9 节） |
| `src/config-repo.ts` | 接线：`readAllBackendDescriptors()` 读清单（缺失时读旧文件并一次性导入）、`writeBackendDescriptor()` / `removeBackendDescriptor()` / `updateBackends()` 走清单提交、影子文件按清单重投影；`removeBackend()` 不再写墓碑 |
| `src/__tests__/backend-key.test.ts` | K1–K7 共 20 条 |
| `src/__tests__/backend-manifest.test.ts` | M1–M9 共 21 条 |
| `src/__tests__/backend-manifest-repo.test.ts` | B1–B6 + D8 共 7 条（导入 / 幂等 / 删除 / 改内容 / 清单损坏 / 内容重复 / 回退开关） |
| `src/__tests__/backend-manifest-new-node.test.ts` | B7 共 1 条（新页面先加后端、再首次连同一个远端，远端列表不被覆盖） |
| `src/__tests__/backend-pool.test.ts` | E1–E8 共 13 条（共享 / 隔离 / 引用计数 / 重建 / 并发 / 失败重试 / key 稳定 / 幂等释放） |
| `src/__tests__/tombstone-legacy-deletedAt.test.ts` | L1–L5 共 5 条（旧墓碑不到期 / 读取补时间 / GC 不回收 / 重复删幂等 / 重建后刷新，见第 10 节） |
| `src/__tests__/conflict-archive-sync.test.ts` | 2 条（冲突归档 `.meta/conflicts`、`.meta/.conflicts` 默认不参与同步：配置组与数据组各一条，含"普通数据仍同步"的对照） |

已接线（配置组后端列表）：清单权威、连接时直读对账、提交后推送到各副本、清单移出文件同步。

剩余：

- 数据组元数据复用同一套（数据组自己的 `.meta/backends/` 与登记表，含 D9/D10 的校验）；
- 旧文件清理（第 6 节第 3 步），等新版本铺开后再做。

## 9. 副本后端实例共享（引用计数池）

### 9.1 问题

一个 `ConfigRepo` 绑定一个 appId；admin 每打开一个 app 的数据组就多一个 repo。这些 repo 读的是**同一条后端描述符**（同一个仓库、同一个 token、同一个 basePath），却各自 `createBackend()` 出一个实例：

- 各自一份树索引 → 各自一次 `git/trees?recursive=1`（线上表现为同一 URL 被拉十次左右）；
- 一个实例写入后，其它实例要等自己的 `head` 探测发现变化，再整体重拉；
- 实例之间的索引不一致，会放大同步层的「远端新增」误判。

共享的是**远端地址与凭据**，不共享的是**连接与索引**——这是冗余的根源。

### 9.2 方案

只改装配层，不动任何后端接口，也不按后端类型分支：

- 身份 = `type` + `options`（剔除 `label` / `description` / `createdAt` / `updatedAt` / `lastUsedAt` / `enabled` 这些纯展示字段，其余语义字段一个不剔）的稳定序列化哈希，形如 `Gitee#<hash12>`；
- `acquireSharedBackend()` 按身份取实例，引用计数 +1；`release()` 归零才真正 `dispose()`；
- 并发 acquire 共用一个创建 Promise；创建失败不进池，下次重试；
- 凭据在身份里 → 换 token 天然得到新实例，旧实例归零后释放；
- 本地主库不参与：它的 `storeName` 由 appId 决定，本来就是不同键，且必须每 repo 独立。

### 9.3 场景矩阵（E）

| # | 场景 | 行为 | 测试 |
| --- | --- | --- | --- |
| E1 | 两个 repo 用同一条后端（id/label 不同） | 同一个实例，工厂只调用一次 | `backend-pool.test.ts` |
| E2 | token / basePath / 其它语义参数不同 | 两个实例，互不影响 | 同上 |
| E3 | 两个持有者，先释放一个 | 不 dispose，另一个仍可用 | 同上 |
| E4 | 引用归零后再 acquire | 新建实例，不复用已销毁的 | 同上 |
| E5 | 同时 acquire 同一后端 | 只有一个创建 Promise | 同上 |
| E6 | 创建失败 | 不进池、不残留，下次 acquire 重试 | 同上 |
| E7 | options 键顺序不同 / 带展示字段 | 同一个 key；key 不含明文凭据 | 同上 |
| E8 | 重复 release | 只减一次引用 | 同上 |

### 9.4 接线与生命周期

| 位置 | 变化 |
| --- | --- |
| `ConfigRepo.setupSync()` | 副本实例改走池；归属冲突、创建超时都 `release()`（超时后迟到的实例也交还，不漏引用） |
| `ConfigRepo.setupReplica()`（`addBackend` / `replaceBackend`） | 同上；换参数时先释放旧实例再建新的 |
| `ConfigRepo.dispose()` / `removeBackend()` / `replaceBackend()` | 池化实例只 `release()`，不再直接 `dispose()`，避免拆掉别的 repo 在用的连接 |
| 缓存包装 `wrapWithCache` | 仍按副本 id 各包一层：命中判定依赖后端返回的 revision（Git blob SHA / ETag），共享底层实例不会导致读到陈旧内容 |

### 9.5 仍未覆盖

- 数据组（`DataSyncGroup`）的自建实例暂未接入池：它们的远端根通常就是组自己的子树，收益小于配置组，且涉及 `runRemoteSetup` 的两阶段实例复用，留作后续。
- 池只在页面生命周期内有效；刷新后重新按需建实例，这符合「打开哪个 app 才付哪个 app 的代价」。

## 10. 墓碑年龄未知（`deletedAt: 0`）导致的提交抖动

### 10.1 现场

`weijia432/configs-store` 里 `/.meta/tombstones/++config__backends__Gitee-replica++json.json` 每 8–15 分钟一对 `Create` / `Delete`，内容恒为：

```json
{ "path": "/.config/backends/Gitee-replica.json", "deletedAt": 0,
  "deletedBy": "local-idb", "confirmedBy": ["local-idb", "..."], "type": "directory" }
```

`Create` 提交里的 `mtime` 一直是同一个值（首次重建时刻），说明推上去的是**同一份旧副本**，不是新写的墓碑。同一模式还出现在 `golf` / `dir-struct-gen` 的 `backends/*.json`、`golf/default.json` 上。

### 10.2 为什么停不下来

| 环节 | 代码 | 旧行为 | 后果 |
| --- | --- | --- | --- |
| 保留期判断 | `isTombstoneRetentionElapsed` | `deletedAt` 非法 → **视为已到期** | 旧墓碑永远「可回收」，防线失效 |
| GC | `gcTombstones`（`flush()` 内） | 到期 + 各副本确认不存在 → 从本地与全部副本 `unlink` | 一对 `Delete` 提交 |
| 删除传播 | 同步引擎 | 墓碑文件自身被删时没有墓碑保护，远端缺失 = 「本地新增」 | 还持有该副本的实例把它原样推回，一对 `Create` 提交 |
| 覆盖面 | `gcTombstones` | 只清「本实例 primary + 本实例配置的副本」 | 其它 appId 实例 / 标签页 / 设备本地库清不到 |

四个环扣在一起就是无限循环：删得掉远端，删不掉别人的本地库；而那份本地副本又永远「可删」，于是每轮都重来一遍。

### 10.3 规则（L）

| # | 场景 | 行为 | 测试 |
| --- | --- | --- | --- |
| L1 | `deletedAt` 为 0 / 负数 / 缺失 | 保留期判断返回「未到期」，GC 不回收 | `tombstone-legacy-deletedAt.test.ts` |
| L2 | 读到旧墓碑 | 规范化成真实时间：墓碑文件 `mtime`，取不到用当前时间 | 同上 |
| L3 | 旧墓碑 + 目标早已不存在 + 连跑三轮 GC | 墓碑始终保留（旧实现第二轮就删） | 同上 |
| L4 | 对同一条已不存在的路径重复 `deleteFile` | 已有有效墓碑 → 不重写，不产生提交 | 同上 |
| L5 | 目标路径又出现后再删 | 刷新 `deletedAt`（旧时间不能当这次删除的基准） | 同上 |

### 10.4 落点

| 文件 | 变化 |
| --- | --- |
| `src/group-meta.ts` | `isTombstoneRetentionElapsed`：非法 `deletedAt` 改为**不算到期**（原「视为已到期」正是抖动根源）；`readTombstonesFromFs` 读取时补齐非法 `deletedAt`；新增 `readTombstoneWriteTime`（`stat` 是可选能力，取不到退回当前时间） |
| `src/config-repo.ts` | `writeTombstoneFor` 幂等：同目标已有保留期内的同型墓碑、且目标不在本地 → 直接返回；新增 `hasActiveTombstone` |

### 10.5 未做

- 「墓碑文件自身删除的传播」仍是结构性问题（删墓碑没有墓碑）。当前靠 7 天保留期覆盖「一周内会回来的滞后端」；超期设备仍需人工清理。彻底方案是给 `.meta/tombstones/**` 单独一条权威通道（排除出文件同步 + 显式推送），尚未实施。
- 线上已有的 `deletedAt: 0` 墓碑不会自动重写；读取侧规范化即可让它们停止抖动。若要把仓库弄干净，可以手工删掉那几条（目标路径都已废弃）。


