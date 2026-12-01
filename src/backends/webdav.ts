/**
 * `zen-fs-config/backends/webdav`
 *
 * 静态注册 WebDAV 后端，让打包器能静态解析 `zen-fs-webdav`
 * （原因见 `zen-fs-config/backends/gitee` 的说明）。
 *
 * 宿主用法（执行一次，且必须早于第一次 createBackend()）：
 *
 *   import 'zen-fs-config/backends/webdav'
 */
import { registerWebdavBackend } from '../backend-registry';

registerWebdavBackend(() => import('zen-fs-webdav'));
