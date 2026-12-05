/**
 * 适配器（L2）`readFile` 的两条契约（§3.3 中间态、§3.6 错误）。
 *
 * 1. 同实例读必须先等该路径的在途写结算：B 类写路径是「unlink → createFile →
 *    write」，中间天然存在一个 size = 0 的窗口。若读在这时 stat，会拿到 0，
 *    读回 0 字节；把空串当结果返回，就把「正在写」误判成「已被清空」——
 *    墓碑被读成空 body、进而被当作已删除，就是这么来的。
 * 2. stat 说 size > 0、底层实际给 0 字节 → 必须抛 EIO，不得返回空串。
 *
 * 这里用 mock 的 isolated FS（而不是真后端），因为要复现的正是"时序"：
 * 只有在写卡在 gate 上时才能稳定观察到中间态。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@zenfs/core', () => ({
  resolveMountConfig: vi.fn(),
  InMemory: class FakeInMemory {},
}));

import { wrapZenFSFileSystem } from '../backend-registry';
import { resolveMountConfig } from '@zenfs/core';

function createMockIsolatedFS(overrides: Record<string, any> = {}): any {
  return {
    stat: vi.fn().mockResolvedValue({ size: 0, mode: 0o100644, mtimeMs: 0 }),
    read: vi.fn().mockResolvedValue(0),
    write: vi.fn().mockResolvedValue(0),
    exists: vi.fn().mockResolvedValue(true),
    mkdir: vi.fn().mockResolvedValue(undefined),
    createFile: vi.fn().mockResolvedValue(undefined),
    touch: vi.fn().mockResolvedValue(undefined),
    readdir: vi.fn().mockResolvedValue([]),
    unlink: vi.fn().mockResolvedValue(undefined),
    rmdir: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

const PATH = '/group/d/doc.json';

/** 一个按「unlink → createFile → write」时序变化的最小文件状态机。 */
function createStatefulFS(gate: Promise<void>, seed?: string) {
  let state = seed
    ? { size: new TextEncoder().encode(seed).byteLength, data: new TextEncoder().encode(seed) }
    : { size: 0, data: new Uint8Array() };
  const fs = createMockIsolatedFS();

  fs.stat.mockImplementation(async () => ({ size: state.size, mode: 0o100644, mtimeMs: 0 }));
  fs.exists.mockImplementation(async () => state.size > 0);
  fs.unlink.mockImplementation(async () => {
    state = { size: 0, data: new Uint8Array() };
  });
  fs.createFile.mockImplementation(async () => {
    state = { size: 0, data: new Uint8Array() };
  });
  fs.write.mockImplementation(async (_p: string, bytes: Uint8Array) => {
    await gate; // 写卡在这里，模拟"写到一半"
    state = { size: bytes.byteLength, data: new Uint8Array(bytes) };
    return bytes.byteLength;
  });
  fs.read.mockImplementation(async (_p: string, buf: Uint8Array) => {
    const n = Math.min(buf.byteLength, state.data.byteLength);
    buf.set(state.data.subarray(0, n));
    return n;
  });
  fs.touch.mockImplementation(async () => undefined);

  return fs;
}

describe('适配器 readFile：等在途写（§3.3）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('写入进行中并发读，不得返回空串（读到的必须是写完成后的内容）', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const isolatedFS = createStatefulFS(gate, 'OLD'); // 已有旧内容 → 写走「已存在」分支
    vi.mocked(resolveMountConfig).mockResolvedValue(isolatedFS);

    const backend: any = await wrapZenFSFileSystem({});

    const writePromise = backend.writeFile(PATH, 'NEWDATA!');
    // 让写推进到 gate 之前：此时 unlink + createFile 已完成，size = 0
    await new Promise((r) => setTimeout(r, 0));
    expect(isolatedFS.stat, '写窗口内 stat 应为 0（前提成立）');

    const readPromise = backend.readFile(PATH, 'utf8');
    release();
    await writePromise;

    await expect(readPromise).resolves.toBe('NEWDATA!');
    await expect(readPromise, '并发读绝不能拿到空串').not.toBe('');
  });

  it('写已结算的 0 字节文件仍读成空串，不得误报错误（§3.3 末条）', async () => {
    const isolatedFS = createMockIsolatedFS();
    isolatedFS.exists.mockResolvedValue(false);
    isolatedFS.stat.mockResolvedValue({ size: 0, mode: 0o100644, mtimeMs: 0 });
    isolatedFS.read.mockResolvedValue(0);
    vi.mocked(resolveMountConfig).mockResolvedValue(isolatedFS);

    const backend: any = await wrapZenFSFileSystem({});

    await expect(backend.readFile(PATH, 'utf8')).resolves.toBe('');
    const raw = await backend.readFile(PATH);
    expect(raw).toBeInstanceOf(Uint8Array);
    expect(raw.byteLength).toBe(0);
  });
});

describe('适配器 readFile：size > 0 却读回 0 字节 → EIO（§3.6）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('底层 read 返回 0 字节时抛 EIO，而不是返回空串', async () => {
    const isolatedFS = createMockIsolatedFS();
    isolatedFS.stat.mockResolvedValue({ size: 10, mode: 0o100644, mtimeMs: 0 });
    isolatedFS.read.mockResolvedValue(0);
    vi.mocked(resolveMountConfig).mockResolvedValue(isolatedFS);

    const backend: any = await wrapZenFSFileSystem({});

    await expect(backend.readFile(PATH)).rejects.toMatchObject({ code: 'EIO' });
  });

  it('底层正常返回字节数时不误报', async () => {
    const isolatedFS = createMockIsolatedFS();
    isolatedFS.stat.mockResolvedValue({ size: 5, mode: 0o100644, mtimeMs: 0 });
    isolatedFS.read.mockImplementation(async (_p: string, buf: Uint8Array) => {
      buf.set(new TextEncoder().encode('hello'));
      return 5;
    });
    vi.mocked(resolveMountConfig).mockResolvedValue(isolatedFS);

    const backend: any = await wrapZenFSFileSystem({});

    await expect(backend.readFile(PATH, 'utf8')).resolves.toBe('hello');
  });
});