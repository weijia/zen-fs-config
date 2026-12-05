# 术语表（GLOSSARY）

> **定位**：这份文档只定义**词**，不描述流程。所有后端（Gitee / GitHub / RemoteStorage / WebDAV …）共用同一套词。
> **约束**：文中每一条都对应**已经生效的代码**，标注了代码位置；不写「计划中」「应该」。推断而非事实的地方会显式标注「未核实」。
> **关键前提**：下面的 L1–L4 是**角色**，不是固定实现。同一个角色由谁填、填不填，随后端不同而不同（见 §3）。**「缓存」不是一个层，是一组位置。**

---

## 1. 分层（按角色）

```
┌─────────────────────────────────────────────┐
│ L1 本地主存储  Local Primary Store            │  cachedFS / rootFS
│     用户文件 + /.meta/tombstones/            │
└───────────────────┬─────────────────────────┘
                    │  SyncPair（双向同步）
┌───────────────────▼─────────────────────────┐
│ L2 副本缓存包装层  Replica Cache Wrapper      │  CachedFileSystem — 可选
└───────────────────┬─────────────────────────┘
┌───────────────────▼─────────────────────────┐
│ L3 副本后端实例  Replica Backend Instance     │  GiteeFS / WebDAV FS …
│     ├── 目录结构来源（索引 / 列表缓存 / 直连） │  ← 各后端不同
│     └── 自带缓存（内容 / SHA / mtime）        │  ← 各后端不同
└───────────────────┬─────────────────────────┘
                    │  HTTP / 协议
┌───────────────────▼─────────────────────────┐
│ L4 远端仓库  Remote Repository               │  Gitee repo / WebDAV 服务 …
└─────────────────────────────────────────────┘
```

- **L2 是可选的**：只有 `this.cacheOptions` 为真才 `wrapWithCache(...)`（`config-repo.ts:2212`），否则 `fsInstance = instance`，这一层根本不存在。
- **L3 不是透明通道**：它可能自带缓存，也可能完全不带，见 §3。
- **L1 与 L2/L3 之间是同步；L3 与 L4 之间是读写。**

---

## 2. 核心术语

| 术语 | English | 定义 | 代码位置 |
|---|---|---|---|
| **本地主存储** | Local Primary Store | 配置组的权威本地文件系统，用户读写的对象，墓碑也存这里。 | `src/config-repo.ts`（`rootFS` / `cachedFS`） |
| **副本后端** | Replica Backend | 注册进同步组的一个远端后端，每个对应一个 `SyncPair`。 | `.meta/backends/{id}.json` |
| **副本缓存包装层** | Replica Cache Wrapper | `CachedFileSystem` 包装，缓存内容、目录列表、`stat`，靠 `getRevision` 重校验。**可选、全局开关、未按后端区分**。 | `src/cache-wrapper.ts:27`；`config-repo.ts:2212` |
| **副本后端实例** | Replica Backend Instance | 具体后端对象，如 `new GiteeFS(opts)`。 | 例：`gitee-fs.js:106` |
| **内存索引** | Backend Index | Gitee/GitHub 型后端内部的 `Index`（路径 → inode）。`readdir`/`stat`/`exists` 读它。**不落盘**。 | `gitee-fs.js:243` |
| **后端自带缓存** | Backend-Owned Cache | 后端自己维护的缓存，形态各异：内容 Map、SHA Map、目录列表缓存。**不属于 L2**。 | 见 §3 |
| **目录列表缓存** | Directory Listing Cache | 按目录缓存 `readdir` 结果的缓存（RemoteStorage 型）。 | `zen-fs-remotestoragejs/dist/index.js:1994` |
| **远端仓库** | Remote Repository | 后端背后的真实存储。只有树/原始内容/写接口会碰它。 | — |
| **墓碑** | Tombstone | 删除的可传递表示，写在 L1 的 `/.meta/tombstones/<编码路径>.json`。 | `src/group-meta.ts:580` |
| **墓碑预取与合并** | Tombstone Prefetch & Merge | 读副本上的 `/.meta/tombstones/`，把 L1 缺失的补写进去。 | `config-repo.ts:1042` |
| **墓碑判定** | Tombstone Verdict | 三态判定：应删 / 已被重建 / 未知。输入是 L1 与各 L3 的 `stat`、`readdir`。 | `config-repo.ts:1285` |
| **清理** | Purge | 在 L1 与每个副本上物理删除被判「应删」的路径。 | `config-repo.ts:1437` |
| **副本确认** | Replica Confirmation | 记录哪些副本确认某路径不存在，并作为 GC 法定人数。 | `config-repo.ts:1671`、`:1715` |
| **初始化** | Initialization (`init()`) | 恢复持久层缓存 → `getTree` 一次 → 建索引 → 记基线 commit。**只发生一次**。 | `gitee-fs.js:194` |
| **就绪** | Ready (`ready()`) | 幂等的「确保已初始化」，随后（除非 `disableAsyncCache`）预取内容。 | `gitee-fs.js:374` |
| **预同步钩子** | Pre-Sync Hook | 每轮同步前执行，当前承担墓碑处理。 | `zen-fs-sync/dist/index.js:427` |
| **索引型后端** | Index-Shaped Backend | 能用一次调用给出全树权威快照（`createSnapshot` → `getTree`）的后端。接入时**包进适配器**：`readFile` 由适配器用 `stat + read` 合成，`createSnapshot`/`getRevision`/`shouldSync` 直通。 | `backend-registry.ts:287`（包装）、`:807`（Gitee） |
| **对象型后端** | Object-Shaped Backend | 只有按目录/按文件的原子操作（PROPFIND、listing + GET），拿不到全树快照的后端。它自己就是 `SyncableFS`，接入时**直接返回实例**，`readFile` 必须自带。 | `backend-registry.ts:907`（RemoteStorage）、`:966`（WebDAV） |

---

## 3. 各后端的 L3 内部结构（关键差异）

**这一节是本文档存在的主要理由**：L3 不等价于「一个索引 + 三套缓存」。

| | Gitee / GitHub | RemoteStorage | WebDAV |
|---|---|---|---|
| 目录结构怎么回答 | **内存索引**，`init()` 建一次 | **目录列表缓存** `dirListingCache`，按目录命中；miss 时经根版本校验后回源 | **无缓存**，每次 `readdir` 走 `PROPFIND` |
| 内容缓存 | `contentCache`（+ IDB） | 未核实 | 无 |
| 版本 / SHA 缓存 | `shaCache`（+ IDB） | 未核实 | 无（仅 `rootEtag` 作 `shouldSync` 基线） |
| mtime 缓存 | `mtimeCache`（+ IDB，配 `.mtime` 边车） | `mtimeCache` | 未核实 |
| 持久化 | IndexedDB：`zen-fs-gitee:{owner}/{repo}` | 未核实 | 无 |
| 陈旧风险 | **高**：索引建完不刷新，`readdir` 零网络 | **中**：列表缓存有新鲜度校验 | **低**：每次都问远端，代价是每次都要网络 |

由此得到一条**不能推广**的结论：

> 「`readdir` 读的是陈旧索引」只对 **Gitee / GitHub 型**成立。对 WebDAV 不成立（没有索引），对 RemoteStorage 也不成立（有校验机制）。

所以讨论时必须**点名后端类型**：说「Gitee 型实例的 `readdir` 读内存索引」，而不是「后端的 `readdir` 读索引」。

---

## 4. 读路径

以 Gitee 型后端为例（`cacheOptions` 开启时的完整链路）：

| 入口 | 经过 | 数据源 | 网络 |
|---|---|---|---|
| `readdir(path)` | L2 → L3 | 内存索引 | 无 |
| `stat(path)` | L2 → L3 | 内存索引 | 无 |
| `exists(path)` | L2 → L3 | 由 `stat` 推导 | 无 |
| `readFile(path)` | L2 → L3 | `contentCache`，未命中才 `getRaw` | 未命中时有 |
| `createSnapshot(root)` | L3 → L4 | `getTree` 现取 | 有 |
| 墓碑预取 | L3 的 `readdir` | 内存索引 | 无 |
| 墓碑判定 | L1 + 各 L3 | L1 自身；副本走各自 §3 的目录来源 | 视后端 |

换成 WebDAV：`readdir` / `stat` 直接落到 L4，**判定链每一步都要网络**。
换成 RemoteStorage：落到目录列表缓存，**命中与否取决于新鲜度校验结果**。

两条共性结论（不依赖后端）：

1. **`readdir` 与 `createSnapshot` 不同源**：前者走 §3 的目录来源，后者一律现取远端树。
2. **墓碑预取走的是 `readdir`**，它能看见什么，完全由该后端的目录来源决定。

---

## 5. 刷新时机（Gitee / GitHub 型）

| 动作 | 内存索引 | 自带缓存 |
|---|---|---|
| `init()` | 全量重建 | 从 IDB 恢复；SHA 变则内容失效 |
| `createSnapshot()` | **不动** | 顺带写 `mtimeCache` |
| `write()` | **不动**（只有 `index.get` + `inode.update`） | 更新 sha / content |
| `unlink()` / `remove()` | **删除对应条目** | 清理三套缓存 |
| 周期性刷新 | **不存在** | — |

写入与删除对索引的处理**不对称**：删除会移除条目，写入不会补登记。

> RemoteStorage / WebDAV 的刷新时机由各自实现决定，未在本文档统一，需按后端分别核实。

---

## 6. 已知限制（代码事实，限 Gitee / GitHub 型）

1. **内存索引只在 `init()` 建一次，此后无刷新路径。** 实例对「自己写入的路径」与「初始化后远端新增的路径」的 `readdir` / `stat` / `exists` 都是盲的。
2. **`write()` 不向索引登记新条目。** `writeFile` → `write` 只有 `index.get`（命中则 `inode.update`）与缓存更新，从不 `index.set`。结果：内容到了 L4、`readFile` 读得到，但 `exists` / `readdir` 看不见。
3. **L2 补偿不了。** `CachedFileSystem.readdir` 靠 `getRevision` 复核，而 `GiteeFS.getRevision` 返回 `shaCache.get(path)`；目录没有 SHA 条目 → 恒 `undefined` → 复核失败 → 透传到 L3（仍是索引）。`ttlMs` 默认 0，TTL 捷径也不生效。
4. **`createSnapshot` 不回写索引。** 拿到最新树只用一次就丢。

> 对应失败用例：`src/__tests__/gitee-index-consistency.test.ts`、`src/__tests__/gitee-replica-real-backend.test.ts`。

---

## 7. 用词约定

| 不要说 | 要说 |
|---|---|
| 「副本」「云端」「服务器上」 | **副本后端实例**（L3）或**远端仓库**（L4），必须区分 |
| 「挂载」 | **初始化（`init()`）**；等它完成说**就绪（`ready()`）** |
| 「缓存」 | 明确是**副本缓存包装层**（L2）、**后端自带缓存**（内容/SHA/mtime）、**目录列表缓存**，还是**内存索引** |
| 「后端读索引」 | 点名：「**Gitee 型实例**的 `readdir` 读内存索引」 |
| 「同步过去了」 | 说明方向与层：**L1 → 副本后端实例**，或**副本后端实例 → 远端仓库** |
| 「文件没了」 | 说明观测层：**索引里没有** / **缓存里没有** / **远端仓库里没有** |

判断标准：**把句中的名词换成本表术语后，句子仍然成立且没有歧义。**

---

## 8. 一个完整例子（Gitee 型，用术语表述）

> 设备 A 在**本地主存储**删除 `/x.json`，墓碑写进 L1 的 `/.meta/tombstones/`。同步把墓碑经**副本后端实例**推到**远端仓库**。
>
> 设备 B 的**副本后端实例**在初始化时 `getTree` 过一次，那一刻**远端仓库**还没有 `/.meta/tombstones` 目录，因此**内存索引**里也没有它。此后**内存索引**未刷新。
>
> 墓碑预取经由**副本后端实例**的 `readdir`，落到**内存索引**，未命中 → 空集 → **本地主存储**没拿到这条墓碑。
>
> 下一轮同步看到「L1 有、L4 没有」，没有墓碑解释该差异，于是把文件重新推上去。

对照的错误说法：「副本上的墓碑没合并进来」——「副本」指 L3 还是 L4 不明，且掩盖了真正原因：**Gitee 型实例的内存索引未刷新**。