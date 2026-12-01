/**
 * `zen-fs-config/backends/remotestorage`
 *
 * 静态注册 RemoteStorage 后端，让打包器能静态解析 `zen-fs-remotestoragejs`
 * （原因见 `zen-fs-config/backends/gitee` 的说明）。
 *
 * 宿主用法（执行一次，且必须早于第一次 createBackend()）：
 *
 *   import 'zen-fs-config/backends/remotestorage'
 */
import { registerRemoteStorageBackend } from '../backend-registry';

registerRemoteStorageBackend(() => import('zen-fs-remotestoragejs'));
