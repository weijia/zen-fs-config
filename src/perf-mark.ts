/**
 * 极轻量的阶段标记：只往 `performance` 打一条 mark，供外部探针（zip-browser 的
 * `web/perf-probe.js`）归因「这段时间花在哪一步」。
 *
 * 约定：
 * - 纯观测，不改任何行为；`performance` 不存在（Node、老浏览器）或抛错时静默跳过；
 * - 名字统一以 `zb:` 开头，探针会把 mark 名字当作后续 IDB 操作的阶段标签；
 * - 不要在这里做耗时计算或聚合，聚合留给探针侧。
 */
export function perfMark(name: string): void {
  try {
    const perf = (globalThis as { performance?: { mark?: (n: string) => void } }).performance;
    if (perf && typeof perf.mark === 'function') perf.mark(name);
  } catch {
    /* 探针永远不能影响主流程 */
  }
}
