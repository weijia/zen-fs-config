/**
 * `zen-fs-config/backends/github`
 *
 * 静态注册 GitHub 后端，让打包器能静态解析 `zen-fs-github`（原因见
 * `zen-fs-config/backends/gitee` 的说明）。
 *
 * 宿主用法（执行一次，且必须早于第一次 createBackend()）：
 *
 *   import 'zen-fs-config/backends/github'
 */
import { registerGithubBackend } from '../backend-registry';

registerGithubBackend(() => import('zen-fs-github'));
