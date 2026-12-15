/**
 * zen-fs-config — 本地主库"历史泄漏巡检"的开关判定
 *
 * 背景（事实，来自各库源码）：
 *
 * - `.keep` 是"存不了空目录"的后端自己的占位机制：Gitee 只在建仓第一次提交时
 *   写一次 `/keep`（`zen-fs-gitee/src/gitee-api.ts`），RemoteStorage 在 `mkdir`
 *   写、`rmdir` 删（`zen-fs-remotestoragejs/src/RemoteStorageFileSystem.ts`）。
 *   两者都在 `readdir` 里隐藏它 —— 它是后端内部元数据，不是用户数据。
 * - `.mtime` sidecar 同理：远端后端用来保存精确 mtime。
 * - **path-keyed 本地副本库（`IndexedDBPath`）两者都不写**：它用完整路径当 key，
 *   空目录天然可存，没有占位需求，也没有 mtime 丢失问题。
 *
 * 但老版本曾把这两类文件漏进本地主库，而 `zen-fs-sync` 出于"内部元数据"的
 * 原因在两侧都跳过它们（`zen-fs-sync/src/utils.ts` 的 `.keep` / `.mtime` 过滤），
 * 于是漏进去的残留永远不会被同步删掉 —— 才有 `purgeKeepFiles` /
 * `purgeMtimeSidecars` 这两段"本地扫一遍"的补丁。
 *
 * 实测（2026-12，浏览器全库 key 扫描）：数据组 path 库 3,000 个 key 里
 * `.keep` 0 条、`.mtime` 0 条；配置组库 760 个 key 同样 0 条。也就是说这段
 * 巡检在 path 布局上每次启动都白扫两趟全树（每目录一次 `readdir`、每文件一次
 * `stat`），纯属给首屏加 IDB 请求。
 *
 * 所以默认策略改为：**只对可能残留的老布局巡检**，path-keyed 副本库跳过；
 * 需要时用 `scanLocalPlaceholders: true` 或公开的
 * `DataSyncGroup.purgeKeepFiles()` 手工兜底。
 */

/** path-keyed 本地副本库的 backend 类型名（见 `folder-backend.ts`）。 */
export const PATH_KEYED_LOCAL_TYPE = 'IndexedDBPath';

export interface PlaceholderScanInput {
  /** 本地主存储实际 backend 类型：`IndexedDBPath` / `IndexedDB` / `Folder` / `InMemory`。 */
  primaryType: string;
  /** 总开关：true 强制扫、false 一律不扫；缺省按 {@link primaryType} 推断。 */
  scan?: boolean;
  /** 只覆盖 `.keep` 巡检（缺省跟随 `scan` / 布局推断）。 */
  keep?: boolean;
  /** 只覆盖 `.mtime` 巡检（缺省跟随 `scan` / 布局推断）。 */
  mtime?: boolean;
}

export interface PlaceholderScanDecision {
  keep: boolean;
  mtime: boolean;
}

/**
 * 是否值得在本次启动时巡检 `.keep` / `.mtime` 残留。
 *
 * 判定顺序：单独开关 > 总开关 > 按本地库类型推断（path-keyed 不扫）。
 */
export function decidePlaceholderScan(input: PlaceholderScanInput): PlaceholderScanDecision {
  const layoutDefault = input.primaryType !== PATH_KEYED_LOCAL_TYPE;
  const pick = (value?: boolean): boolean => value ?? input.scan ?? layoutDefault;
  return { keep: pick(input.keep), mtime: pick(input.mtime) };
}
