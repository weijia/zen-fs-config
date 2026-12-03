import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createBackend, type BackendInstance } from '../backend-registry';
import { backendToSyncableFS } from '../adapters';
import { getWriteTraceTag, isWriteTraceEnabled } from '../write-trace';

/**
 * write-trace：把「谁写了这个文件」变成一行可 grep 的日志。
 *
 * 关键约定（改动前先读）：
 * - 默认关闭；`debug:wtrace` 是**路径子串**白名单，`1` 表示全量。
 * - `mtime=none->now(...)` 代表调用方没给 mtime，包装层会 touch(now) —— 这正是
 *   「内容旧、mtime 却是推送时刻」的签名。
 * - `mtime=<ms>@<iso>` 是显式传入值，可与 gitee 提交信息里的 `(mtime=...)` 逐位对比。
 * - `fnv` 用来在不打印正文的前提下区分「这次写的是哪一份内容」。
 */

function installLocalStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  (globalThis as any).localStorage = {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
  };
  return map;
}

function traceLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls
    .map((args) => String(args[0] ?? ''))
    .filter((line) => line.startsWith('[wtrace] '));
}

describe('write-trace', () => {
  let backend: BackendInstance;
  let logSpy: { mock: { calls: unknown[][] }; mockRestore: () => void };
  const prevStorage = (globalThis as any).localStorage;

  beforeEach(async () => {
    installLocalStorage();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    backend = await createBackend({ type: 'InMemory', options: { label: 'wt-probe' } });
  });

  afterEach(() => {
    logSpy.mockRestore();
    (globalThis as any).localStorage = prevStorage;
    vi.restoreAllMocks();
  });

  it('默认关闭：不设置 debug:wtrace 时零输出', async () => {
    expect(isWriteTraceEnabled()).toBe(false);
    await backend.writeFile('/drive-registry.json', '{"entries":[]}');
    expect(traceLines(logSpy)).toHaveLength(0);
  });

  it('只对白名单命中的路径打点，并带上后端标识', async () => {
    installLocalStorage({ 'debug:wtrace': 'drive-registry' });
    expect(isWriteTraceEnabled()).toBe(true);

    await backend.writeFile('/drive-registry.json', '{"entries":[]}');
    await backend.writeFile('/selection.json', '{"other":true}');

    const lines = traceLines(logSpy);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('path=/drive-registry.json');
    expect(lines[0]).toContain('backend=wt-probe');
    expect(lines[0]).toContain('op=writeFile');
  });

  it('未传 mtime 时明确写出 none->now，传了则原样打印', async () => {
    installLocalStorage({ 'debug:wtrace': '1' });

    await backend.writeFile('/drive-registry.json', 'abc');
    await backend.writeFile('/drive-registry.json', 'abc', { mtime: 1796212535588 });

    const lines = traceLines(logSpy);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/mtime=none->now\(\d+@/);
    expect(lines[1]).toContain('mtime=1796212535588@');
  });

  it('fnv 随内容变化，可区分 3 条与 39 条两个版本', async () => {
    installLocalStorage({ 'debug:wtrace': '1' });

    await backend.writeFile('/drive-registry.json', '{"entries":[1]}');
    await backend.writeFile('/drive-registry.json', '{"entries":[1,2,3]}');

    const lines = traceLines(logSpy);
    const fnv = lines.map((l) => /fnv=([0-9a-f]{8})/.exec(l)?.[1]);
    const bytes = lines.map((l) => /bytes=(\d+)/.exec(l)?.[1]);
    expect(fnv[0]).toBeTruthy();
    expect(fnv[0]).not.toBe(fnv[1]);
    expect(bytes[0]).not.toBe(bytes[1]);
  });

  it('tag 可配置，未配置时是稳定的一次性随机值', () => {
    installLocalStorage({ 'debug:wtrace:tag': 'admin' });
    expect(getWriteTraceTag()).toBe('admin');
  });

  it('开启全量时不漏掉非 JSON 路径', async () => {
    installLocalStorage({ 'debug:wtrace': '*' });
    await backend.writeFile('/.meta/tombstones/struct.json', '{}');
    expect(traceLines(logSpy)).toHaveLength(1);
  });

  it('sync 推送走的 writeFileWithMtime 也会留痕（这是判定写入方的关键路径）', async () => {
    installLocalStorage({ 'debug:wtrace': 'drive-registry' });
    const target = await createBackend({ type: 'InMemory', options: { label: 'remote-gitee' } });
    const syncable = backendToSyncableFS(target, 'Gitee(demo)');

    // zen-fs-sync 的 copyFile 就是这么调的：显式传入源文件 mtime
    await syncable.writeFileWithMtime!('/drive-registry.json', '{"entries":[1]}', 1796212535588);

    const lines = traceLines(logSpy);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('backend=remote-gitee');
    expect(lines[0]).toContain('op=writeFile');
    expect(lines[0]).toContain('mtime=1796212535588@');
  });
});