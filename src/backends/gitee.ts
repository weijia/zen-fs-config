/**
 * `zen-fs-config/backends/gitee`
 *
 * 静态注册 Gitee 后端。存在的唯一理由：让打包器（Vite / Rollup / webpack）能
 * **静态看到** `zen-fs-gitee`。核心库的 importOptionalBackend() 只能做运行时
 * `import(pkg)`，变量形式的 specifier 打包器无法解析，浏览器会把裸包名当模块
 * 说明符而抛 `Failed to resolve module specifier`，随后被包装成误导性的
 * "Backend package \"zen-fs-gitee\" is not available"。
 *
 * 宿主用法（执行一次，且必须早于第一次 createBackend()）：
 *
 *   import 'zen-fs-config/backends/gitee'
 *
 * 后端字段 / identityFields 等元数据仍由核心库的 GITEE_BACKEND_METADATA 提供，
 * 本入口只覆盖工厂，不会产生第二份定义（不会造成去重规则漂移）。
 */
import { registerGiteeBackend } from '../backend-registry';

registerGiteeBackend(() => import('zen-fs-gitee'));
