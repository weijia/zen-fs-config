# 后端契约（Backend Contract）

本文件定义 **L3 后端实例**与 **L2 适配器（`BackendInstance`）** 之间的接口与行为。

- 术语沿用 `GLOSSARY.zh-CN.md`：L1 本地主存储 / L2 副本缓存包装层 / L3 副本后端实例 / L4 远端仓库。
- 本文件只规定 L2 ↔ L3 边界。同步引擎的冲突、墓碑判定等属于消费侧，不在此列。
- **冲突处理**：代码与本文件不一致时，以本文件为准；实现要么改代码，要么改本文件并说明版本。

---

## 1. 分层的职责边界

| 层 | 是什么 | 谁负责 | 本文件是否约束 |
|---|---|---|---|
| 后端原语 | `@zenfs/core` 的 `FileSystem` 子类方法（`read`/`write`/`stat`/…） | 各后端包 | **是**（§2.1） |
| 适配器 | `wrapZenFSFileSystem()` 产出的 `BackendInstance` | `zen-fs-config` | **是**（§2.3、§3） |
| 消费方 | 同步引擎、墓碑、配置读写 | `zen-fs-config` | 否（仅引用 §3.3） |

**关键区分**：L3 的原语是 `pwrite` 语义（按偏移写、只增不减），L2 的 `writeFile` 是应用层语义（整份替换）。二者**不是同一件事**，§3.1/§3.2 就是补这道差。

---

## 2. 接口

### 2.1 L3 必须实现的原语

| 方法 | 语义 | 不变量 | 错误 |
|---|---|---|---|
| `stat(path)` | 返回 `Inode` | `size` 是该路径内容长度的**唯一权威** | `ENOENT` |
| `readdir(path)` | 返回子项名字数组 | 不含 `.` / `..`；顺序不保证 | `ENOENT`、`ENOTDIR` |
| `exists(path)` | 布尔 | 必须与 `stat` 不抛错等价 | 不抛 |
| `read(path, buf, start, end)` | 把 `[start, end)` 拷进 `buf` | **不改变长度**，不改变 mtime | `ENOENT` |
| `write(path, data, offset)` | 在 `offset` 处写 `data` | **只增不减**：`size = max(old, offset + len)`；不截断旧内容 | `ENOENT` |
| `createFile(path, opts)` | 建普通文件，`size = 0` | 路径已存在必须 `EEXIST`（不得静默覆盖） | `EEXIST`、`ENOENT`（父目录缺失） |
| `unlink(path)` / `rmdir(path)` | 删除 | `rmdir` 非空必须 `ENOTEMPTY` | `ENOENT`、`EISDIR`、`ENOTEMPTY` |
| `mkdir(path, opts)` | 建目录 | 父目录缺失 `ENOENT` | `EEXIST`、`ENOENT` |

**幂等性**：以上方法均**不要求**原子，也**不要求**可重入。调用方负责串行（§3.8）。

### 2.2 L3 可选能力

| 能力 | 语义 | 缺失时契约要求的降级 |
|---|---|---|
| `touch(path, meta)` | 只改元数据（`size`/`mtimeMs`/`mode`），不动数据块 | 适配器跳过；`stat` 的 `size` 由后端自身维护 |
| `rename(from, to)` | 改名 | 适配器不暴露 `rename`（`BackendInstance.rename` 是可选字段） |
| `createSnapshot(root, filter)` | 直接给出 `path → {size, mtimeMs}` 全量快照 | 消费侧退回 `walkFiles + stat` |
| `getRevision(path)` | 内容变更令牌，变则变、不变则不变 | 缓存层退回 `readFileMeta` 或直接失效 |
| `readFileMeta(path)` | 只读元数据、不读正文 | 缓存层退回 `getRevision` 或 `stat` |
| `writeFileWithMtime(path, data, mtime)` | 带 mtime 的整份写 | 适配器退回 `writeFile(path, data, {mtime})` |
| `shouldSync()` | 报告"远端可能被外部改过" | 该后端不参与远端轮询 |
| `onChange(cb)` | 本实例写入后回调 | 该后端不触发即时同步，只能等定时轮询 |
| `dispose()` | 释放连接 / 定时器 | 无 |

**注意**：`writeFile` **不是** L3 原语（`FileSystem` 基类没有它，只有 `node/` 与 `vfs/` 层有）。某个后端自带 `writeFile` 属于该后端的额外方法，不得据此认为"后端已支持整份替换"——必须按 §3.1 检查它的实际行为。

### 2.3 L2 适配器对外接口（`BackendInstance`）

```ts
interface BackendInstance {
  readFile(path: string, ...args: any[]): Promise<any>;          // §3.5
  writeFile(path: string, data: string | Uint8Array | ArrayBuffer, options?: { mtime?: number }): Promise<void>; // §3.1–§3.4
  readdir(path: string): Promise<string[]>;
  stat(path: string, ...args: any[]): Promise<{ mode?: number; size: number; mtimeMs: number }>;
  exists(path: string): Promise<boolean>;
  mkdir(path: string, options?: any): Promise<any>;
  unlink(path: string): Promise<void>;
  rmdir(path: string): Promise<void>;
  rename?(oldPath: string, newPath: string): Promise<void>;
  readFileMeta?(path: string, opts?: any): Promise<any>;
  getRevision?(path: string): Promise<string | number | undefined>;
  dispose?(): Promise<void>;
}
```

对外承诺（逐条可测）：

1. `readdir` 只返回名字，不含路径前缀，不含 `.` / `..`。
2. `stat` 至少给出 `size` 与 `mtimeMs`，`size` 必须是**当前可读内容的字节数**。
3. `readFile(path)` 无 encoding → `Uint8Array`；`readFile(path, 'utf-8' | 'utf8' | {encoding})` → `string`。
4. `writeFile` 完成后，`stat(path).size === 写入字节数`，且 `readFile` 返回的内容与写入内容**逐字节相等**。
5. 导入 `ArrayBuffer` / `Uint8Array` 时必须先拷贝：某些后端会对传入 buffer 做 `transfer()`，复用同一 buffer 会导致后续写入拿到 detached buffer。
6. `rename` 缺失时，调用方必须自行实现"读 → 写 → 删"。

### 2.4 形态选择：包进适配器，还是直接返回实例

接入一个新后端时，第一件事不是写方法，是**判定它属于哪种形态**。判据只有一条：

> 这个后端能不能用**一次**调用给出全树的、权威的 `path → {size, mtimeMs}` 快照？

- **能 → 索引型**：`return wrapZenFSFileSystem({ backend, ... })`。适配器替它合成 `readFile`（`stat` + `read`）、补编码兼容、串行同路径写；`createSnapshot` / `getRevision` / `shouldSync` 直通。
- **不能 → 对象型**：`return new XxxFS(options)`，注册处直接返回实例。它自己就是 `SyncableFS`，必须在自己的类里实现 §2.3 的**全套**接口。

判断依据是"读一个文件要付几次往返"，不是品牌，也不是历史：

| 形态 | `stat` 的代价 | `stat + read` 合成 `readFile` | 代表 |
|---|---|---|---|
| 索引型 | 命中内存索引（可能带 TTL 探针） | 常见路径零额外往返，**划算** | InMemory / IndexedDB（索引即权威）、Gitee / GitHub（tree API） |
| 对象型 | 一次协议请求（PROPFIND / listing） | 读一个文件从 1 次请求变 2 次，**不划算** | WebDAV、RemoteStorage |

两条硬约束：

1. **对象型必须自己补齐 `readFile` 的三种调用形态**（`'utf-8'` / `'utf8'` / `{encoding}`）——适配器那层兼容逻辑不再覆盖它。
2. **对象型不再受适配器的写队列保护**，同路径并发写要自己串行，或确认底层 API 有等价的冲突处理。

不要"因为它是 Git 后端"或"因为它历史代码这么写"来选形态；换实现可以改形态，但改形态必须同时更新 §4 矩阵中对应那一行。

---

## 3. 行为模式（统一语义）

### 3.1 `writeFile` = 整份替换

写入完成后必须同时满足：

- `stat(path).size === bytes.length`（**变短必须变短**）；
- `readFile(path)` 返回恰好 `bytes.length` 字节；
- 旧内容不得以任何形式残留（不允许出现"新内容 + 旧尾巴"）。

这条是本契约与 L3 原语的**唯一实质差异**，也是适配器存在的理由。

### 3.2 实现路径（按后端能力三选一）

判定依据是**后端属性**，不是品牌名：

- **C 类：后端自带整块替换的 `writeFile`** → 直接调用，一次请求写全量。声明方式：注册时传 `writeFileReplaces: true`。
- **A 类：长度由元数据决定**（`stat.size` 生效、`read` 按请求长度返回、`touch` 可改 `size`）
  → `touch({size: n})` → `write(path, bytes, 0)`。不需要重建 inode。
- **B 类：长度由数据块决定**（blob 长度即文件长度，`write` 只会 `max(old, new)`）
  → `unlink` → `createFile` → `write` → `touch({size})` 校正。

规则：

1. 声明了 `writeFileReplaces` 走 C；否则若声明了 `truncate` 走 A。
2. 未声明任何能力时，**默认走 B**（保守，正确性优先）。
3. 走 B 时，`createFile` 与 `write` 之间必然存在一个 `size = 0` 的真实文件，处理见 §3.3。C 类没有这个窗口。
4. **不得靠方法名探测 `writeFile`**。反例：`@zenfs/dom` 的 `FileSystemAccess.writeFile` 存在，但底层是 `createWritable({ keepExistingData: true })`（合并写入），且方法标注 `@deprecated @internal`；透传它就会静默留尾。所以能力必须由接入方显式声明，默认关闭。

### 3.3 中间态：`size = 0` 不等于"空文件"

B 类路径下写窗口内存在 0 字节文件。契约规定：

- **同实例**：`readFile(path)` 必须先等待该路径的在途写完成（适配器按路径有写队列），再 `stat`。
- **跨实例**：读到 `size === 0` 且 `mtimeMs` 距今小于 `RECREATE_AFTER_DELETE_SKEW_MS`（3000ms）时，调用方**不得**把内容当作空串，必须返回"未知 / 本轮延后"。
- `size === 0` 只在**写入窗口内**（刚被重建、写尚未完成）不可信；写已结算的 0 字节文件本来就该读成空，不得因此报错。

这条让"变短"在没有原子性的前提下也能正确：靠读侧不误判，而不是靠写侧原子。

### 3.4 mtime

- `writeFile(path, data, { mtime })` 必须把 `mtime` 持久化到跨会话可读回的位置（inode 或 sidecar）。
- 未提供时用 `Date.now()`。
- `stat().mtimeMs` 是权威。除非后端显式声明"用提交时间当 mtime"，否则不得以提交时间替代。

### 3.5 0 字节文件

- 后端无法存 0 字节时（如 Gitee 用 `\n` 占位），**占位符不得外泄**：`stat.size` 必须报 0，`read` 必须返回空。
- 占位符的存在只能在 L3 内部可见。

### 3.6 错误

- 统一使用 errno 字符串：`ENOENT` / `EISDIR` / `ENOTDIR` / `ENOTEMPTY` / `EEXIST` / `EACCES` / `EIO`。
- 网络错误、限流、鉴权失败**不得**映射为 `ENOENT`，也**不得**被适配器吞成空数组 / 空串。
- 已 `stat` 得到 `size > 0`，实际读回 0 字节 → 必须抛 `EIO`，**不得返回空串**（这是 §3.3 的兜底）。

### 3.7 并发

- 适配器保证：同一路径的写串行。
- 适配器不保证：跨路径、跨实例、跨标签的并发。
- L3 不要求任何并发安全。

### 3.8 路径

- 绝对路径、以 `/` 开头、无尾斜杠、已规范化、不含 `..`。
- 相对路径由调用方转绝对后再进入适配器。

---

## 4. 能力矩阵

| 后端 | `write` 语义 | 原生 `writeFile` | 形态（§2.4）/ 路径（§3.2） | 判定 |
|---|---|---|---|---|
| InMemory / IndexedDB（StoreFS） | `max(old, end)`（`store/fs.js:612`） | 无 | 索引型 · B | 满足 §3.1（结果），写窗口见 §3.3 |
| GitHub（`zen-fs-github`） | `max(existing, offset+len)`（`github-fs.js:183`） | 无 | 索引型 · B | 满足 §3.1（结果）；`remove()` 会清 `contentCache`（`:135`），所以 B 路径不会留尾 |
| Gitee ≥1.3.3 | `max(existing, offset+len)`（`gitee-fs.ts:769`） | 有，一次 `updateFile`/`createFile` 写全量（`:1008`） | 索引型 · C | 满足 §3.1 / §3.4 / §3.5 |
| WebDAV（`SyncableWebDAVFS`） | 原生 `writeFile` 单次 PUT 全量（`index.js:1054`） | 有，且 `writeFileWithMtime`（`:1111`） | 对象型 · 原生 `writeFile` | 满足 §3.1 / §3.5 / §6.5 / §6.6 / §6.10；mtime 只经 `writeFileWithMtime`（`zen-fs-webdav/src/__tests__/contract.test.ts`，7 条，内存 WebDAV 桩） |
| RemoteStorage | 原生 `writeFile` 单次 PUT 全量（`index.js:723`） | 有，接受 `{mtime}`、`{flag:'wx'}` | 对象型 · 原生 `writeFile` | 满足 §3.1 / §3.4 / §3.5 / §6.5 / §6.6 / §6.10；`wx` 抛 `FileExistsError`（`zen-fs-remotestoragejs/tests/contract.test.ts`，9 条，状态化 fetch 桩） |
| FileSystemAccess（`@zenfs/dom`） | `createWritable({keepExistingData:true})` → 合并（`access.js:142`） | 有，但 `@deprecated @internal`，内部就是 `write(…,0)`（`:187`） | 未注册（若接入必为对象型） | **不可透传**，会留尾 |

结论：**只有 Gitee 同时满足"有原生 `writeFile`"和"整块替换"**，所以目前 `writeFileReplaces: true` 只在 Gitee 注册点声明；其余（含 GitHub、StoreFS）继续走 B 路径。WebDAV / RemoteStorage 是对象型，不经过适配器，各自直接用原生 `writeFile`。

可选能力（§2）的分布：`createSnapshot` / `getRevision` / `shouldSync` / `writeFileWithMtime` 目前只有 Gitee 实现；`writeFileWithMtime` 另有 WebDAV。`rename` 在 IndexFS 系（Gitee / GitHub）存在但**非原子**（读→删→写），不得用于"原子替换"，见 §5。

---

## 5. 已知不满足项（按本契约判定的缺陷）

1. **~~`GiteeFS.writeFile` 不满足 §3.1~~（已修复，zen-fs-gitee v1.3.3）**：`writeFile` 曾直接调 `write(path, buf, 0, mtime)`，走 `max` 合并，写短内容会留旧尾巴。现已改为 `replaceFile()`：一次 `api.updateFile` / `createFile` 写全量，并补齐本地索引登记与 `.keep` 清理。验收见 `zen-fs-gitee/tests/gitee-writefile-contract.test.ts`（10 条）。
2. **~~适配器 `readFile` 不满足 §3.3 / §3.6~~（已修复）**：原实现直接 `stat` 后按 `size` 读，`size = 0` 时返回空 buffer。B 类写路径是「unlink → createFile → write」，中间那个 0 字节窗口里读一次就会拿到空串，墓碑被当成已删除。
   修复：`readFile` 先 `await` 该路径在途写（`writeQueues`），再 `stat`；`size > 0` 而底层返回 0 字节时抛 `EIO`（`code: 'EIO'`），不再返回空串。验收见 `src/__tests__/adapter-readfile-contract.test.ts`（4 条，含"去掉等待即报红"的负向验证）。
   注：Gitee 走 §3.2 的 C 类路径，写窗口本来就不产生；这条实际保护 B 类后端（InMemory / IndexedDB / GitHub）。
3. **消费侧把失败当空**：`group-meta.ts:607` 在 `readdir` 失败时 `return []`。虽然不在本契约范围内，但违反同一原则（失败 ≠ 空），建议一并按 §3.6 处理。
4. **~~RemoteStorage `readFile` 忽略 encoding~~（已修复）**：`RemoteStorageFileSystem.readFile(path)` 原本只接受一个参数，无论调用方传 `'utf-8'` 还是 `'utf8'` 都返回 `Uint8Array`。上层按 string 用就会炸（`JSON.parse` 抛错或静默跳过）。已改为双重重载（不传 encoding → `Uint8Array`，传了 → `string`），验收见 `zen-fs-remotestoragejs/tests/contract.test.ts`。
   附带发现（不是缺陷，是环境坑）：`zen-fs-webdav` 在缺全局 `TextDecoder` 的环境（jsdom、老浏览器）会退回"逐字节 `String.fromCharCode`"的 ASCII 回退（`webdav-fs.ts:44-52`），UTF-8 内容会读成乱码（"中文" → "ä¸­æ–‡"）。浏览器有 `TextDecoder`，所以线上不触发；写 WebDAV 测试时要用 node 环境，否则测到的是回退路径。
5. **GitHub 用提交时间替代 mtime（§3.4）**：`zen-fs-github` 的 `stat` 对普通文件无条件用 Commits API 的提交时间覆盖 `mtimeMs`（`dist/github-fs.js:242-263`），没有任何开关。按 §3.4「除非后端显式声明」判定，这属于**未声明的替代**，是缺陷。对照：Gitee 有 `useCommitTimeAsMtime` 选项（`gitee-fs.ts` 里 sidecar 写入处按此开关跳过），属于合规的显式声明。
   影响：GitHub 副本上"远端新提交"与"内容改动"在 mtime 上无法区分，三路判定的 mtime 兜底会失真（有基线指纹时不受影响）。
6. **~~副本视图刷新被包装层吞掉~~（已修复）**：墓碑判定前要靠 `instance.createSnapshot('/')` 无条件对齐远端（`config-repo.refreshReplicaSurfaces`）。但副本默认被 `CachedFileSystem` 包一层，而该包装只转发 `shouldSync` / `writeFileWithMtime`，**没有 `createSnapshot`** ⇒ 刷新被 `typeof !== 'function'` 静默跳过。后果：索引陈旧时目录墓碑把「远端已重建的目录」判成没重建，接着 `purgePathOnBackend` 按陈旧视图 `readdir` 得到空目录、`rmdir` 后**谎报已清干净**，远端文件没人管，墓碑也撤不掉 —— 表现为该目录每轮都被"删"。
   修复：`cache-wrapper.ts` 转发 `createSnapshot`；`purgePathOnBackend` 在目录枚举失败（非 `ENOENT`）时返回 `false`，不再谎报成功。验收见 `src/__tests__/tombstone-dir-recreated-with-cache.test.ts`（2 条：转发存在性 + 陈旧窗口下远端新增文件后目录保留、墓碑撤销）。
7. **判定与远端提交之间仍有短窗口（已知限制，不修）**：`createSnapshot` 与随后的 `readdir` 是两次调用，远端若恰好在这之间提交，本轮仍会读到旧视图。要彻底消除只能靠远端提供原子读一致的目录版本号；现有后端都没有。窗口从「整个 TTL（默认 5s，可配更大）」缩到「一次往返」。

---

## 6. 验收清单

每条至少一个用例，放在契约测试里，断言的是**正常情况下应有的结果**，不得把失败写成预期。

1. 写 148 字节 → 改写 90 字节 → `stat.size === 90`，`readFile` 长度 90，且无旧尾巴。
2. 写 0 字节 → `stat.size === 0`，`readFile` 为空；Gitee 上检查远端仍有个占位符但对外不可见。
3. 写 `{mtime: 1700000000123}` → 重新 `init()` 后 `stat.mtimeMs` 仍为 `1700000000123`。
4. 写入进行中并发 `readFile` → 不得返回空串；要么等到写完，要么报"未知"。
5. `readFile(path, 'utf8')` 与 `readFile(path, 'utf-8')` 都返回 string。
6. `readdir` 结果不含 `.` / `..` / 路径前缀。
7. `createFile` 到已存在路径 → `EEXIST`，不得覆盖。
8. 后端缺 `rename` / `createSnapshot` / `getRevision` 时，适配器不暴露或降级，且消费方行为不变。
9. 读一个 `size > 0` 但底层返回 0 字节的路径 → `EIO`。
10. `stat` 返回值至少含 `size` 与 `mtimeMs`，且 `size` 与 `readFile` 字节数一致。

### 落地情况

- `zen-fs-gitee/tests/gitee-writefile-contract.test.ts`（后端侧，10 条）：覆盖 1、2、3、6、10。每条都直接断言桩里"远端真实落下来的字节"，并用第二个实例做冷启动复核——同实例读不到旧尾巴，只有冷启动才暴露。
- `src/__tests__/backend-writefile-delegation.test.ts`（适配器路径选择，3 条）：`writeFileReplaces: true` 时只发一次 `updateFile`、不 `unlink`、不重建数据文件；mtime 经透传仍落到 sidecar；**未声明时仍走 B 路径**（断言确实 `unlink` + `createFile`），防止把合并语义后端误透传。
- `src/__tests__/gitee-backend-contract.test.ts`（适配器侧，4 条）：覆盖 5、6、10 的一部分。
- `src/__tests__/adapter-readfile-contract.test.ts`（适配器侧，4 条）：覆盖 4（写入进行中并发读，不得返回空串）、9（`size > 0` 读回 0 字节 → `EIO`），外加"已结算的 0 字节文件仍读成空串"与"正常返回字节数时不误报"。做过"把等待改成 `if (false && …)` 用例即报红"的负向验证。
- `src/__tests__/l3-primitive-contract.test.ts`（L3 原语，3 条）：覆盖 7（重复 `createFile` → `EEXIST`、父目录缺失 → `ENOENT`）与 10（真实 InMemory 上 `stat.size === readFile` 字节数）。
- 8（缺能力降级）由 `src/__tests__/adapters.test.ts` 的"does not add createSnapshot / shouldSync when isolated FS lacks them"覆盖。
- `zen-fs-webdav/src/__tests__/contract.test.ts`（后端侧，7 条）：覆盖 1、2、5、6、10。桩是仓库自带的 `MemoryWebDAVServer` + `createMemoryHttpClient`（走 `WebDAVOptions.httpClient` 公开注入点），测的是真实 `SyncableWebDAVFS`，只有"网络"被替换。用 `@jest-environment node`——jsdom 缺 `TextDecoder`，会落到 ASCII 回退。
- `zen-fs-remotestoragejs/tests/contract.test.ts`（后端侧，9 条）：覆盖 1、2、3、5、6、10，外加冷启动读回 mtime。桩是状态化的 `global.fetch`（GET 文件 / GET 目录 JSON-LD / PUT / DELETE + ETag/304），因为 RS 没有 httpClient 注入点。原本 `readFile` 忽略 encoding，这 9 条里的 2 条把它打红，已修（§5 第 4 条）。
- 十条现在都有对应用例；仍待补的是 **GitHub 的 `useCommitTimeAsMtime` 等价声明**（§5 第 5 条），属后端侧改动，不在本仓库。

---

## 7. 演进规则

- 可选能力**只增不改**：新增可选方法不构成破坏性变更。
- 已有方法的语义变更（例如 §3.1 的判定口径）必须升 major。
- 新增后端必须提供一份"能力矩阵"行（§4），并跑通 §6 全部用例；缺项要在矩阵里写"无"，不得留空。
- 新增后端必须在矩阵里先填**形态**（§2.4 索引型 / 对象型）并附判据依据（有没有一次调用的全树权威快照）。形态变了要同时改注册代码和矩阵，不能只改一边。