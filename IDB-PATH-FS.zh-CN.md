# IDB-PATH-FS：按路径存文件的本地后端（设计说明 v1）

> 替代现状：`IndexedDB` 后端 = `@zenfs/dom` 的 `IndexedDBStore` + `@zenfs/core` 的 `StoreFS`。
> 替换后 `idb-alloc.ts`、`idb-repair.ts` 一并删除。
> 本文件只定键布局、事务边界与测试清单，不含实现代码。

## 1. 为什么换

StoreFS 把库当块设备：文件名记在"父目录清单"这条共享记录里，清单里写的是 ino，ino 再指向 inode 记录和内容块。于是：

- 建一个文件要同时写三处（inode、内容块、父目录清单），任何一处丢失就是幽灵条目或孤儿；
- 目录清单是一条**共享可变记录**，两个上下文同时改就互相覆盖；
- 新号靠"打开时遍历全树取 max + 2"，遍历可以残缺，发号前又不校验占用 → 撞号覆盖；
- 目录本身也是内容块，被顶掉就是整棵子树消失。

我们要的东西只有"路径 → 内容 + 属性"，不需要 POSIX 的 inode 语义（无硬链接、无稀疏写、配置仓没有大文件）。

## 2. 键布局（三条硬规则）

1. **路径即 key，一个文件一条记录。**
2. **目录单独占一条 key，以 `/` 结尾。**
3. **不存任何"目录里有哪些名字"的数组**；`readdir` 靠 key 前缀区间扫描。

记录形状：

```
key   : "/.config/backends/Gitee-replica.json"     // 文件：不带尾斜杠
value : { t: "f", data: Uint8Array, mode: 33188, mtimeMs: 1795577765279 }
          // t=f，mode 含 0o100000（普通文件）

key   : "/.config/backends/"                        // 目录：带尾斜杠
value : { t: "d", mode: 16877, mtimeMs: 1795577765279 }
          // t=d，mode 含 0o40000（目录）
```

key 就是字符串，IndexedDB 天然按字典序排，前缀区间扫描 O(区间)。

**为什么目录必须单独留一条**：`stat('/a/b')`、`exists('/a/b')` 变成一次 `get`，不用扫。归一化后两者互斥：目录 key 带 `/`，文件 key 不带，同一路径不可能同时有两种形态。

### 键归一化

```
normalize(p):
  p 不以 "/" 开头 → 补 "/"
  折叠连续 "/"
  去掉尾斜杠（根除外）
文件 key = normalize(p)
目录 key = normalize(p) === "/" ? "/" : normalize(p) + "/"
```

## 3. 各操作的事务边界

**硬约束：以下每条操作的全部读写必须在同一个 `readwrite` 事务里完成，事务中不得 `await` 任何非 IDB 的 Promise（会让事务失活）。**

| 方法 | 单事务内容 |
| --- | --- |
| `exists(p)` | `get(文件key)`，或 `get(目录key)`，任一命中即真 |
| `stat(p)` | `get(文件key)` → `get(目录key)`；组装 `{mode,size,mtimeMs}` |
| `readFile(p)` | `get(文件key)` |
| `writeFile(p, data, {mtime})` | `put(文件key)`；父目录占位不存在则先 `put(目录key占位)`（逐级） |
| `unlink(p)` | `delete(文件key)` |
| `mkdir(p, {recursive})` | 逐级 `put(目录key占位)`；已存在则幂等 |
| `rmdir(p)` | `getAllKeys([p+"/", p+"/\uffff"])` 判空 → `delete(目录key)` |
| `readdir(p)` | `getAllKeys([p+"/", p+"/\uffff"])`，**只取 key，不读 value** |
| `rename(old, new)` | `get` 源 → `put` 目标 → `delete` 源；源是目录时在同一事务里扫子树、逐个改 key |

`readdir` 的解析规则（用 `getAllKeys`，返回的 key 已排序）：

```
prefix = dirKey            // 如 "/a/b/"
for k of keys in [prefix, prefix + "\uffff"]:
  rest = k.slice(prefix.length)
  if rest === ""            → 跳过（目录自身）
  if rest.endsWith("/")     → 子目录，名字 = rest.slice(0, -1)
  else if !rest.includes("/") → 文件，名字 = rest
  else                      → 更深层，跳过（由子目录自己列）
```

`"/a/b"` 与 `"/a/bc"` 不会串：区间是 `["/a/b/", "/a/b/\uffff"]`，`"/a/bc/..."` 排在 `"/a/b/"` 之后但不在区间上界内（`"c" > "/"`），这点**必须有测试**。

## 4. 并发语义（与现状的差别）

IndexedDB 对同一 object store 的 `readwrite` 事务是串行的。因此"读—判断—写"放在一个事务里，跨标签页也是真正的原子操作。

- 两个页面写**不同路径** → 不同 key，互不接触，**不可能互相破坏**。
- 两个页面写**同一路径** → 后写覆盖前写，只影响这一条；记录整体写入，不会出现半截内容。
- 一个页面删除后另一个页面写回 → 那是应用层的同步冲突，不是存储层损坏。
- **仍建议**在应用层用 `navigator.locks` 按库名串行化"写会话"，但那属于体验优化，不再是数据安全的前提。

对比现状：现在目录清单是一条共享记录，不加锁就会互相覆盖；换实现后锁从"必须"降为"最好有"。

## 5. 打开时的不检查与可检查

- 不做事前全量扫描。单键结构的坏记录只影响自己那一条，不会让整棵树读不出来。
- 提供后台任务 `verify()`：全量扫 key，校验 value 形状（`t`、`data` 类型、目录 key 带斜杠），输出坏记录清单；不做"自动修改"。

## 6. 与现有接口的对齐

对外只实现 `BackendInstance`（`backend-registry.ts:36`），不继承 `@zenfs/core` 的 `FileSystem`：

| BackendInstance | 实现 |
| --- | --- |
| `readFile` / `writeFile` | 见 §3 |
| `readdir` | 前缀扫 key |
| `stat` | 见 §3，`mode` 自己造（dir=0o40000\|0o755，file=0o100000\|0o644） |
| `exists` / `mkdir` / `unlink` / `rmdir` | 见 §3 |
| `rename?` | 见 §3（很少用，仅 `.version` 边车迁移） |

`adapters.ts` 里的 `backendToSyncableFS` 不用改。`zen-fs-sync` 只用 `SyncableFS` 那 7 个方法，也不受影响。

## 7. 不做迁移：当这台设备从没缓存过

结论（2026-12-09 定）：不写迁移脚本，不解读老库的 inode，也不修它。

理由：本地主存储里装的是远端的副本，不是权威数据。所以要换实现，最干净的做法
不是"把老库搬过来"，而是**换一个库名，让新库从空开始**——语义上等价于
"这台设备第一次装上这个 app"，由同步引擎从远端全量拉一次。

- 库名：`<storeName>__path`（例：`zen-fs-config-config-admin__path`），与老库
  `<storeName>` 分开。老库原地不动、也不再被打开，随时可以手工删掉。
- 判断逻辑只有一条：**新库里有数据就用它，新库是空的就从远端拉**。没有迁移
  状态机、没有 schemaVersion、没有单写者锁。
- 一个例外：配置仓自己的接入凭据（Gitee/RemoteStorage 的 owner/repo/token）
  只存在本地，远端没有 `.config/backends/`，所以必须**手工重配一次**。之后各
  组描述符与各组自己的后端定义都会从远端回来。
- 数据组：**有远端后端就一起换**（`dataLocalLayout: 'auto'` 默认）。组里有副本
  可重建，本地库就只是缓存；一个远端后端都没有的组保持老布局 —— 那种组的本地
  库是唯一一份，换库等于让它凭空变空。也可以 `'path'` / `'storefs'` 强制。
  边缘情况：给一个原本零后端、但有本地数据的组**新加**后端，下一次打开会切到空
  的 path 库；旧库仍在磁盘上，可手工取回。

## 8. 测试清单（先写测试，再写实现）

1. 建文件 → `exists` / `stat` / `readFile` / `readdir` 全对。
2. 删文件 → `readdir` 不含它，且 `getAllKeys` 区间里无残留。
3. 前缀陷阱：`/a/b` 与 `/a/bc` 两个目录，`readdir('/a/b')` 只列自己的。
4. 目录占位：`mkdir('/x/y')` 后 `stat('/x/y')` 直接命中，不需要扫。
5. 两个连接（模拟两个标签页）并发写同目录不同文件 → 两个都在，`readdir` 都能看到。
6. 两个连接并发写同一文件 → 内容完整（等于其中一份，不能是交集或空）。
7. 目录改名 → 子树全部迁到新前缀，旧前缀区间为空。
8. 写入失败（伪造超长 key / 无效 value）→ 其它 key 不受影响。
9. `rmdir` 非空目录 → `ENOTEMPTY`。
10. ~~迁移 fixture~~ → 换成：拿老库真实数据做一次**只读取证**，证明清了不丢东西
    （2026-12-09 已完成：231 个本地文件里 199 个与远端逐字节一致，其余 32 个全部
    能解释成共享 ino 覆盖现场 / 冲突快照 / 墓碑字段差异，没有一条是本地独有的
    业务数据）。

## 9. 落地顺序

1. ✅ 本文档过审。
2. ✅ 写 §8 的测试（`src/__tests__/idb-path-fs.test.ts`，用 fake-indexeddb）。
3. ✅ 实现 `src/idb-path-fs.ts`，注册为新后端类型 `IndexedDBPath`。
4. ✅ 布局选择：`createConfigRepo(..., { localLayout: 'path' })` → `resolveLocalPrimary`
   返回 `IndexedDBPath` + `<storeName>__path`；默认仍是老布局，由 app 显式开。
5. ✅ 线上验证：admin 传 `localLayout: 'path'`，新库为空 → 手工重配一次 Gitee
   后端 → 全量拉回。
6. ✅ 数据组：`dataLocalLayout` 默认 `'auto'`（有远端后端就换 path-keyed 库）。
7. 后续：零后端的数据组各自确认后强制 `'path'`。全部切换完成后删 `idb-alloc.ts`、
   `idb-repair.ts`、`withAllocId` 与老 `IndexedDB` 后端。

## 10. 不做的事

- 不做硬链接、不做稀疏写、不做按 offset 的局部写（全部整条覆盖）。
- 不做"号段预占"（没有号了）。
- **不做迁移**（见 §7）：不读老库、不改老库、不生成迁移报告。
- 不做自动修复（只报告，不猜）。
