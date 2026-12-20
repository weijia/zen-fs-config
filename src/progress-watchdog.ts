/**
 * progress-watchdog.ts — 建实例的「无进展看门狗」
 *
 * 背景：给副本初始化套一个**定长**超时（旧实现是 15s）会把「慢但一直在推进」
 * 的后端误判成坏的。手机冷缓存 + 移动网络下，一个要预载几百个文件的 Gitee
 * 仓库几分钟都算正常；用户看到的是「数据组后端 Gitee 创建实例 超时（15s）」，
 * 而它其实一直在正常下载。
 *
 * 这里把判据从「总共花了多久」换成「有多久没动静」：
 *
 * - 后端每完成一个阶段 / 每下完一个文件就 `report()` 一次，计时器随之重置；
 * - 连续 `idleMs`（默认 60s）没有任何进展 → 判失败，报「无进展 60s（最后进展：…）」；
 * - 另有一个很宽的 `hardCapMs`（默认 10 分钟）只作最终保护，正常走不到；
 * - 判失败时 `abort()` 掉 signal，后端据此停止后续下载；推迟到达的实例由调用方
 *   自行 dispose（见 config-repo 里的 `createBackendWatched`）。
 */

/** 进展阶段：读本地缓存 / 拉远端树 / 预载内容 / 其它。 */
export type BackendProgressPhase = 'cache' | 'tree' | 'preload' | 'other';

/** 一次进展事件。 */
export interface BackendProgress {
  phase: BackendProgressPhase;
  /** 已完成数量（phase=preload 时有意义）。 */
  done?: number;
  /** 总数（phase=preload 时有意义）。 */
  total?: number;
  /** 自定义说明，优先于 phase 的默认文案。 */
  detail?: string;
}

/** 调用方在建实例时注入的运行时上下文。 */
export interface BackendCreateContext {
  /** 后端上报进展：每次调用重置「无进展」计时。 */
  onProgress?: (info: BackendProgress) => void;
  /** 判失败后置为 aborted，后端应尽快放弃。 */
  signal?: AbortSignal;
}

/** 默认「无进展」判死时长：一分钟没动静才认为真的坏了。 */
export const DEFAULT_IDLE_TIMEOUT_MS = 60_000;

/** 默认总时长上限：仅作最终保护（一个实例不该跑十分钟以上）。 */
export const DEFAULT_HARD_CAP_MS = 10 * 60_000;

/** 把一次进展翻译成给人看的一小段文字。 */
export function describeProgress(info?: BackendProgress | null): string {
  if (!info) return '一直没有收到进展信号';
  if (info.detail) return info.detail;
  switch (info.phase) {
    case 'cache':
      return '读本地缓存';
    case 'tree':
      return '拉取远端树';
    case 'preload': {
      const done = info.done ?? 0;
      const total = info.total ?? 0;
      return total > 0 ? `预载内容 ${done}/${total}` : `预载内容 ${done}`;
    }
    default:
      return '推进中';
  }
}

export interface ProgressWatchdogOptions {
  /** 报错前缀，例如「数据组后端 gitee 创建实例」。 */
  what: string;
  /** 连续多久没有进展就判失败（默认 60s）。 */
  idleMs?: number;
  /** 总时长上限（默认 10 分钟），仅作最终保护。 */
  hardCapMs?: number;
  /** 旁路观察者：进度同时转给上层（例如写进 backendStates 供 UI 显示）。 */
  onProgress?: (info: BackendProgress) => void;
}

function seconds(ms: number): string {
  return String(Math.round(ms / 1000));
}

/**
 * 跑一个「会一直报进展」的任务，按无进展判死。
 *
 * `task` 拿到 `report` 和 `signal`：前者每次调用都重置计时，后者在判失败后
 * aborted（任务应尽快退出）。
 */
export function withProgressWatchdog<T>(
  task: (report: (info: BackendProgress) => void, signal: AbortSignal) => Promise<T>,
  options: ProgressWatchdogOptions,
): Promise<T> {
  const idleMs = Math.max(1, options.idleMs ?? DEFAULT_IDLE_TIMEOUT_MS);
  const hardCapMs = Math.max(idleMs, options.hardCapMs ?? DEFAULT_HARD_CAP_MS);
  const controller = new AbortController();

  let lastProgress: BackendProgress | null = null;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let capTimer: ReturnType<typeof setTimeout> | undefined;

    const clearTimers = (): void => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      if (capTimer !== undefined) {
        clearTimeout(capTimer);
        capTimer = undefined;
      }
    };

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      fn();
    };

    const fail = (message: string): void => {
      finish(() => {
        // 先 abort 再 reject：后端看到 signal 就不再发新请求。
        try {
          controller.abort(new Error(message));
        } catch {
          /* 老环境可能不支持 reason，忽略 */
        }
        reject(new Error(message));
      });
    };

    const armIdle = (): void => {
      if (settled) return;
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        fail(`${options.what} 无进展 ${seconds(idleMs)}s（最后进展：${describeProgress(lastProgress)}）`);
      }, idleMs);
    };

    const report = (info: BackendProgress): void => {
      if (settled) return;
      lastProgress = info;
      armIdle();
      try {
        options.onProgress?.(info);
      } catch {
        /* 旁路观察者出错不影响建实例 */
      }
    };

    capTimer = setTimeout(() => {
      fail(
        `${options.what} 超过总时长上限 ${Math.round(hardCapMs / 60_000)} 分钟` +
        `（最后进展：${describeProgress(lastProgress)}）`,
      );
    }, hardCapMs);

    // 计时从「开始」就生效：连第一个进展都等不到，同样算没有动静。
    armIdle();

    task(report, controller.signal).then(
      (value) => finish(() => resolve(value)),
      (err) => finish(() => reject(err instanceof Error ? err : new Error(String(err)))),
    );
  });
}
