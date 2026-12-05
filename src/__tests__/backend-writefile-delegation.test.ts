/**
 * 适配器（L2）的 `writeFile` 实现路径选择（契约 §3.2）。
 *
 * 规则：后端显式声明 `writeFileReplaces: true` → 直接透传它的 `writeFile`，
 * 一次请求写完，不存在 `unlink → createFile → write` 之间的 0 字节窗口；
 * 未声明 → 保持原来的合成路径（B 类）。
 *
 * 这两条都要验：只验"透传"会漏掉"没声明的后端别被误透传"，而后者正是
 * 会把合并语义后端写坏的地方。
 */
import { describe, it, expect, vi } from 'vitest';
import { GiteeFS } from 'zen-fs-gitee';
import { wrapZenFSFileSystem } from '../backend-registry';
import { FakeGiteeApi } from './helpers/fake-gitee-api';

async function createWrapped(
  api: FakeGiteeApi,
  repo: string,
  replace: boolean,
): Promise<any> {
  const fs = new GiteeFS({
    token: 'fake-token',
    owner: 'fake-owner',
    repo,
    branch: 'main',
    disableAsyncCache: true,
    indexTtlMs: 60_000,
  } as any);
  (fs as any).api = api;
  await fs.ready();

  return wrapZenFSFileSystem(
    {
      backend: {
        name: 'Gitee',
        options: {},
        isAvailable: () => true,
        create: async () => fs,
      },
      token: 'fake-token',
      owner: 'fake-owner',
      repo,
      branch: 'main',
      ...(replace ? { writeFileReplaces: true } : {}),
    },
    `delegation-${repo}`,
  );
}

describe('适配器 writeFile：声明了整块替换就透传', () => {
  it('writeFileReplaces=true：只发一次 update，不做 unlink/createFile', async () => {
    const api = new FakeGiteeApi();
    api.seed('/d/doc.json', 'A'.repeat(148));
    const instance = await createWrapped(api, 'delegate-yes', true);

    const del = vi.spyOn(api, 'deleteFile');
    const create = vi.spyOn(api, 'createFile');
    const update = vi.spyOn(api, 'updateFile');

    await instance.writeFile('/d/doc.json', 'B'.repeat(90));

    expect(del, '透传路径不应删文件').not.toHaveBeenCalled();
    // 数据文件本身不该被 createFile 重建（sidecar 的 createFile 是正常的）。
    expect(create.mock.calls.some((c: any[]) => c[0] === '/d/doc.json')).toBe(false);
    expect(update.mock.calls.filter((c: any[]) => c[0] === '/d/doc.json')).toHaveLength(1);
    expect(api.readText('/d/doc.json')).toBe('B'.repeat(90));
    expect(api.files.get('/d/doc.json')!.content.length).toBe(90);
  });

  it('透传路径也把 mtime 带过去（§3.4）', async () => {
    const api = new FakeGiteeApi();
    const instance = await createWrapped(api, 'delegate-mtime', true);
    const mtime = 1700000000456;

    await instance.writeFile('/d/note.txt', 'abc', { mtime });

    expect(api.readText('/d/note.txt.mtime')).toBe(String(mtime));

    // 冷启动复核：新实例只看远端也能拿到这个 mtime。
    const cold = new GiteeFS({
      token: 'fake-token',
      owner: 'fake-owner',
      repo: 'delegate-mtime-cold',
      branch: 'main',
      disableAsyncCache: true,
      indexTtlMs: 60_000,
    } as any);
    (cold as any).api = api;
    await cold.ready();
    const st: any = await cold.stat('/d/note.txt');
    expect(st.mtimeMs).toBe(mtime);
  });
});

describe('适配器 writeFile：未声明时保持合成路径', () => {
  it('writeFileReplaces 缺省：仍然走 unlink + createFile + write（B 类）', async () => {
    const api = new FakeGiteeApi();
    api.seed('/d/doc.json', 'A'.repeat(148));
    const instance = await createWrapped(api, 'delegate-no', false);

    const del = vi.spyOn(api, 'deleteFile');
    const create = vi.spyOn(api, 'createFile');

    await instance.writeFile('/d/doc.json', 'B'.repeat(90));

    expect(del, 'B 路径的第一步就是删文件').toHaveBeenCalled();
    expect(create, 'B 路径会重建文件').toHaveBeenCalled();
    // 结果仍然正确：unlink 清掉了旧内容缓存，因此 write 不会合并出尾巴。
    expect(api.readText('/d/doc.json')).toBe('B'.repeat(90));
    expect(api.files.get('/d/doc.json')!.content.length).toBe(90);
  });
});