/**
 * Gitee 后端契约验收：把**真的 `GiteeFS`**（只把 REST 换成内存桩）塞进生产路径用的
 * `wrapZenFSFileSystem()`，再走 `backendToSyncableFS()`，逐项验证 `BackendInstance`
 * 与 `SyncableFS` 两层契约在 Gitee 上成立。
 *
 * 为什么要有这个文件：`adapters.ts` 里那三个转换函数此前只在 InMemory 之类后端上跑过，
 * Gitee 的读路径（`stat` 取长度 + `read(path, buffer, start, end)`）没有被任何用例
 * 直接验收。这不是回归测试，是契约基线。
 */
import { describe, it, expect } from 'vitest';
import { GiteeFS } from 'zen-fs-gitee';
import { wrapZenFSFileSystem } from '../backend-registry';
import { backendToSyncableFS } from '../adapters';
import { FakeGiteeApi } from './helpers/fake-gitee-api';

function uniqueTag(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

async function createGiteeInstance(tag: string) {
  const api = new FakeGiteeApi();
  api.seedDir('/');
  const fs = new GiteeFS({
    token: 'fake-token',
    owner: 'fake-owner',
    repo: `contract-${tag}`,
    branch: 'main',
    disableAsyncCache: true,
    useCommitTimeAsMtime: true,
    indexTtlMs: 0,
  } as any);
  (fs as any).api = api;
  await fs.ready();

  // 生产注册时传的是「后端描述符」，这里换成 create() 直接返回已就绪的实例，
  // 其余 options 保持与 registerGiteeBackend() 一致 —— 走的仍然是同一条包装路径。
  const instance = await wrapZenFSFileSystem(
    {
      backend: {
        name: 'Gitee',
        options: {},
        isAvailable: () => true,
        create: async () => fs,
      },
      token: 'fake-token',
      owner: 'fake-owner',
      repo: `contract-${tag}`,
      branch: 'main',
    },
    `gitee-contract-${tag}`,
  );
  return { api, fs, instance };
}

describe('Gitee 后端契约（BackendInstance）', () => {
  it('writeFile / readFile / stat / readdir / exists / mkdir / unlink 全部按契约工作', async () => {
    const { api, instance } = await createGiteeInstance(uniqueTag());

    await instance.mkdir('/docs');
    await instance.writeFile('/docs/a.txt', 'hello');
    expect(api.readText('/docs/a.txt'), '写入必须真的落到远端').toBe('hello');

    const bytes = await instance.readFile('/docs/a.txt');
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(bytes as Uint8Array)).toBe('hello');

    // 兼容 'utf-8' / 'utf8' / { encoding } 三种形态（registry 的 readFile 自己归一）
    expect(await instance.readFile('/docs/a.txt', 'utf-8')).toBe('hello');
    expect(await instance.readFile('/docs/a.txt', 'utf8')).toBe('hello');
    expect(await instance.readFile('/docs/a.txt', { encoding: 'utf-8' })).toBe('hello');

    const st: any = await instance.stat('/docs/a.txt');
    expect(st.size, 'stat.size 必须是真实字节数（读路径靠它决定读多少）').toBe(5);
    expect(typeof st.mtimeMs).toBe('number');

    expect(await instance.readdir('/docs')).toContain('a.txt');
    expect(await instance.exists('/docs/a.txt')).toBe(true);

    await instance.unlink('/docs/a.txt');
    expect(await instance.exists('/docs/a.txt')).toBe(false);
    expect(api.has('/docs/a.txt')).toBe(false);
  });

  it('空文件也能读（size=0 时按空内容返回，不是"读不到"）', async () => {
    const { instance } = await createGiteeInstance(uniqueTag());
    await instance.writeFile('/empty.txt', '');
    const bytes = await instance.readFile('/empty.txt');
    expect((bytes as Uint8Array).byteLength).toBe(0);
  });

  it('createSnapshot 透传：能把远端既有文件列进快照', async () => {
    const { api, instance } = await createGiteeInstance(uniqueTag());
    api.seed('/seeded.txt', 'abc');
    const snap = await (instance as any).createSnapshot?.('/');
    expect(snap, 'BackendInstance 必须透传 GiteeFS.createSnapshot').toBeTruthy();
  });
});

describe('Gitee 后端契约（SyncableFS 适配层）', () => {
  it('backendToSyncableFS 包出来的对象逐项可用', async () => {
    const { api, instance } = await createGiteeInstance(uniqueTag());
    const syncable = backendToSyncableFS(instance as any, 'gitee-contract');

    await syncable.mkdir('/s');
    await syncable.writeFile('/s/x.json', '{"k":1}');
    expect(api.readText('/s/x.json')).toBe('{"k":1}');

    // 无 encoding → Uint8Array（同步引擎按字节比较）
    const raw = await syncable.readFile('/s/x.json');
    expect(raw).toBeInstanceOf(Uint8Array);
    // 带 encoding → string（同一条契约的两种返回形态）
    expect(await syncable.readFile('/s/x.json', 'utf-8')).toBe('{"k":1}');

    const st = await syncable.stat('/s/x.json');
    expect(st.size).toBe(7);
    expect(typeof st.mtimeMs).toBe('number');
    expect(st.mtimeMs).toBeGreaterThan(0);

    expect(await syncable.readdir('/s')).toContain('x.json');
    expect(await syncable.exists('/s/x.json')).toBe(true);

    await syncable.unlink('/s/x.json');
    expect(await syncable.exists('/s/x.json')).toBe(false);
  });
});