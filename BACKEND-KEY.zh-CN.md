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

六条可测不变量（对应 `src/__tests__/backend-key.test.ts`）：

1. **同内容同键**（K1）：键序、多余字段、默认端点差异都不改变键。
2. **键不含自身**（K2）：改 `description` / `createdAt` / 旧 id，键不变。
3. **写入幂等**（K4）：同字节写两次，第二次 `changed=false`。
4. **删除幂等**（K5）：删不存在的键成功且无操作。
5. **顺序无关**（K6）：**不同键**之间可交换。
6. **去重稳定**（K7）：同键多条时保留 `createdAt` 最早者，`createdAt` 相同按 `legacyId` 字典序。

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
               │没落地 ──► 重读 → 只重放本次 ops → 再写，最多 5 次
               │全落地
               ▼
        committed=true
```

三条硬约束：

1. **不新增接口、不认识后端**：只需要 `readFile` / `writeFile`。不引入 `getRevision` / `putWithRevision`，不读 Gitee 的 blob `sha`、不解析 RemoteStorage 的 `ETag`，也不写 `if (type === 'Gitee')`。任何能读写文件的后端都能承载清单。
2. **只在成功那次 +1**：同一批 ops 重放不会让 `revision` 连跳；内容没变连写请求都不发。
3. **写后校验 + 重试耗尽必须报错**：宁可报冲突，也不假装写入成功。

`validate` 钩子在写之前跑整份清单校验（键唯一、引用完整、零后端策略），抛错即中止、不写远端。

**这个协议放弃的东西（必须说清）**：`readFile`/`writeFile` 之上没有原子的「比较并交换」。两个人同时写时，后写的会覆盖先写的；能发现是因为写完读回对不上，然后重读重放。窗口存在期间的一次写入仍可能丢失（丢失方会看到 `ManifestConflictError`）。要彻底消除，只能靠后端提供的条件写——那正是当初被否掉的「新增接口」，所以不在这里偷偷加回来。

## 5. 场景矩阵

### A. 单端变化（本地 / 远端对称）

| 场景 | 判定方式 | 结果 |
| --- | --- | --- |
| 新增后端 | 集合差 `added` | 清单加一条，`revision+1` |
| 删除后端 | 集合差 `removed` | 清单少一条；本机 `dispose` 拆对，**不删数据** |
| 改配置 | 键必然变化 | 表现为「删旧 + 建新」，引用必须同一次提交里迁移；不迁移就悬空 |
| 两条旧文件内容相同 | `mergeLegacyDescriptors` | 收敛成一条，旧 id 记入 `aliases` |
| 同名不同内容 | 不同键 | 两条并存，slug 相同、hash 不同 |

### B. 并发

| 场景 | 结果 |
| --- | --- |
| A 加 X、B 加 Y | 后写者读回校验失败 → 重读重放 → 两条都在，`revision` 只 +1 |
| A 删 X、B 改 X | 真冲突：改 = 删旧建新，键不同，两条各自成立（旧键被删、新键存在） |
| A 改字段 p、B 改字段 q（同键） | **不允许发生**：配置不可变，「改」不存在，只能删旧建新 |
| A 删 X、B 删 X | 后写者 `changed=false`，不写，`revision` 不变 |
| 同键不同内容（脏数据） | 解析阶段 `key mismatch` 隔离，不猜哪条对 |
| 双方持续互相覆盖 | `maxRetries` 耗尽 → 抛 `ManifestConflictError`，远端保留对手那份完整清单，不是半截 |

### C. 写后校验

| 场景 | 结果 |
| --- | --- |
| 第一次写入被覆盖、第二次成功 | 写入两次，`attempts=1`，`revision` 只 +1 |
| 连续被覆盖 | 按 `maxRetries` 耗尽 → 抛错，远端无半截数据 |
| 响应丢失后重发 | 内容已一致 → `committed=false`，不产生第二次写入 |

### D. 过渡期

| 场景 | 结果 |
| --- | --- |
| 清单缺失、有旧 `*.json` | 一次性导入并生成 `aliases`，之后清单是唯一权威 |
| 老客户端只认旧文件 | `projectLegacyFiles()` 按清单投影影子文件（id = `slug-hash`，合法文件名） |
| 影子文件被老客户端改 | 不读回；下一次投影覆盖，改动作废（过渡期已知代价） |
| 数据组从 1 个后端删到 0 个 | 提交前校验拦下，否则 `dataLocalLayout: 'auto'` 会切到另一个空库 |
| 登记表引用了被删的键 | `validate` 拒绝提交，要求同一次提交里先迁移引用 |

## 6. 过渡期与回退

- 清单文件：`.meta/backends.manifest.json`（`version: 2`）。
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
6. **清单本身仍走文件同步（过渡形态）**：清单在 `.meta/` 下，和其它文件一样由 `zen-fs-sync` 同步。也就是说「写后读回校验」看的是本地副本，跨设备并发写最终仍由同步层的 last-write-wins 裁决，可能丢一条。要真正单写者，下一步是**清单直读远端**：对已注册的后端直接 `readFile`/`writeFile` 那份清单，读回校验才落在远端上；触点仍是 `readFile`/`writeFile`，不需要给任何后端补接口。

## 8. 实现落点

| 文件 | 职责 |
| --- | --- |
| `src/backend-key.ts` | 归一化、`computeBackendKey`、`parseBackendKey`、`verifyBackendKey`、`applyBackendOps`、`dedupeBackends`、`diffBackendKeys` |
| `src/backend-manifest.ts` | 清单序列化 / 容错解析、`ManifestFileSystem`（= ZenFS 的 `readFile`/`writeFile`）、`commitBackendOps`、`opsLanded`、`mergeLegacyDescriptors`、`projectLegacyFiles` |
| `src/config-repo.ts` | 接线：`readAllBackendDescriptors()` 读清单（缺失时读旧文件并一次性导入）、`writeBackendDescriptor()` / `removeBackendDescriptor()` / `updateBackends()` 走清单提交、影子文件按清单重投影；`removeBackend()` 不再写墓碑 |
| `src/__tests__/backend-key.test.ts` | K1–K7 共 20 条 |
| `src/__tests__/backend-manifest.test.ts` | M1–M9 共 20 条 |
| `src/__tests__/backend-manifest-repo.test.ts` | B1–B6 共 6 条（导入 / 幂等 / 删除 / 改内容 / 清单损坏 / 内容重复） |

已接线（配置组后端列表）。剩余：

- 数据组元数据复用同一套（数据组自己的 `.meta/backends/` 与登记表）；
- 清单直读远端（第 7 节第 6 条），否则并发写仍受同步层裁决；
- 旧文件清理（第 6 节第 3 步），等新版本铺开后再做。


