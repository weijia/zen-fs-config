/**
 * 场景：Gitee 型副本后端实例（L3）内部有两套「现在有什么」——
 *   1) 内存索引 `this.index`（IndexFS 的 Map）—— `readdir` / `stat` / `exists` 读它；
 *   2) 远端仓库（L4）的真实树 —— `createSnapshot()` 每次现取 `getTree`。
 *
 * 断言的全部是**使用者能感知到的正确行为**，不是「预测它会失败」：
 * 自己写进去的东西必须立刻被自己看见；远端变了，自己也必须跟着变；
 * 同一时刻 `readdir` 和 `createSnapshot` 必须给出同一批文件。
 *
 * 每条用例只断言一件事，互不遮蔽（早先版本里一条用例挂第一句就中止，
 * 后面的断言等于没跑）。
 *
 * 注意：本文件只描述期望，不含任何功能侧改动。
 */
import { describe, it, expect } from 'vitest';
import { GiteeFS } from 'zen-fs-gitee';
import { FakeGiteeApi } from './helpers/fake-gitee-api';

function createFs(api: FakeGiteeApi): GiteeFS {
  const fs = new GiteeFS({
    token: 'fake-token',
    owner: 'fake-owner',
    repo: 'fake-repo',
    branch: 'main',
    // 关掉内容预取，测试只需要索引行为；也关掉 .mtime 边车写入，避免额外 API 噪声
    disableAsyncCache: true,
    useCommitTimeAsMtime: true,
    indexTtlMs: 0,
  } as any);
  (fs as any).api = api;
  return fs;
}

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;

/** 递归地把 readdir 的结果展开成 '/a/b.txt' 形式的路径集合。 */
async function walk(fs: any, dir = '/'): Promise<string[]> {
  const out: string[] = [];
  for (const name of await fs.readdir(dir)) {
    const child = dir === '/' ? `/${name}` : `${dir}/${name}`;
    const st = await fs.stat(child);
    if ((st.mode & S_IFMT) === S_IFDIR) out.push(...(await walk(fs, child)));
    else out.push(child);
  }
  return out;
}

describe('GiteeFS · write() 必须把自己写入的路径登记进内存索引', () => {
  it('writeFile 之后 exists() 必须为 true', async () => {
    const api = new FakeGiteeApi();
    const fs = createFs(api);
    await fs.ready();

    await fs.mkdir('/d');
    await fs.writeFile('/d/a.txt', 'hello');

    expect(api.has('/d/a.txt'), '前置条件：远端确实收到了这个文件').toBe(true);
    expect(
      await fs.exists('/d/a.txt'),
      '本实例刚写入 /d/a.txt，exists() 必须为 true（不能只在 readFile 里可见）',
    ).toBe(true);

    await (fs as any).close?.();
  });

  it('writeFile 之后 readdir() 必须列出它', async () => {
    const api = new FakeGiteeApi();
    const fs = createFs(api);
    await fs.ready();

    await fs.mkdir('/d');
    await fs.writeFile('/d/a.txt', 'hello');

    expect(
      await fs.readdir('/d'),
      '本实例刚写入 /d/a.txt，readdir("/d") 必须包含 "a.txt"',
    ).toContain('a.txt');

    await (fs as any).close?.();
  });

  it('writeFile 之后 stat() 必须给出正确的 size', async () => {
    const api = new FakeGiteeApi();
    const fs = createFs(api);
    await fs.ready();

    await fs.mkdir('/d');
    await fs.writeFile('/d/a.txt', 'hello');

    const st = await fs.stat('/d/a.txt').catch((e: any) => {
      throw new Error(
        `写入后 stat("/d/a.txt") 抛了 ${e?.code ?? e?.message}；它必须已经在内存索引里`,
      );
    });
    expect(st.size, 'stat("/d/a.txt").size 必须等于写入长度 5').toBe(5);

    await (fs as any).close?.();
  });
});

describe('GiteeFS · 远端仓库变化后，内存索引必须跟着变', () => {
  it('远端新增的文件必须出现在 readdir 里', async () => {
    const api = new FakeGiteeApi();
    api.seed('/a.txt', 'aaa');
    const fs = createFs(api);
    await fs.ready();

    api.seed('/c.txt', 'ccc'); // 另一台设备 push

    expect(
      await walk(fs),
      '远端已有 /c.txt，readdir 必须能看到，否则判定链拿旧世界当事实',
    ).toContain('/c.txt');

    await (fs as any).close?.();
  });

  it('远端新建目录里的新文件也必须出现在 readdir 里', async () => {
    const api = new FakeGiteeApi();
    api.seed('/a.txt', 'aaa');
    const fs = createFs(api);
    await fs.ready();

    // 另一台设备在一个全新目录下提交了一个文件
    api.seed('/newdir/x.txt', 'xxx');

    // `Index.directoryEntries()` 在目录自身不在索引里时直接抛 ENOENT，
    // 所以这里既要能看到目录，也要能看到目录里的文件。
    const paths = await walk(fs).catch((e: any) => {
      throw new Error(`遍历时抛了 ${e?.code ?? e?.message}；新目录必须也被登记进索引`);
    });
    expect(paths, '远端新目录下的新文件必须可见').toContain('/newdir/x.txt');

    await (fs as any).close?.();
  });

  it('远端修改同一文件后，stat 的 size 必须更新', async () => {
    const api = new FakeGiteeApi();
    api.seed('/a.txt', 'aaa'); // 3 字节
    const fs = createFs(api);
    await fs.ready();

    api.seed('/a.txt', 'aaaaaaa'); // 同一路径被改写，7 字节

    const st = await fs.stat('/a.txt');
    expect(st.size, '远端内容已变成 7 字节，stat().size 不能还停在 3').toBe(7);

    await (fs as any).close?.();
  });

  it('远端删除的文件必须从 exists / readdir 里消失', async () => {
    const api = new FakeGiteeApi();
    api.seed('/a.txt', 'aaa');
    const fs = createFs(api);
    await fs.ready();

    api.remove('/a.txt'); // 另一台设备删除

    expect(
      await fs.exists('/a.txt'),
      '远端已删除 /a.txt，exists() 必须为 false',
    ).toBe(false);
    expect(
      await fs.readdir('/'),
      '远端已删除 /a.txt，readdir("/") 不能再列出它',
    ).not.toContain('a.txt');

    await (fs as any).close?.();
  });
});

describe('GiteeFS · readdir 与 createSnapshot 必须同源', () => {
  it('同一实例、同一时刻，两者必须是同一批文件', async () => {
    const api = new FakeGiteeApi();
    api.seed('/a.txt', 'aaa');
    const fs = createFs(api);
    await fs.ready();

    await fs.writeFile('/b.txt', 'bbb'); // 挂载后又写了一个

    const snapshot = await fs.createSnapshot('/' as any, {} as any);
    const snapshotPaths = new Set((snapshot ?? new Map()).keys());
    const readdirPaths = await walk(fs);

    expect(
      snapshotPaths.has('b.txt'),
      'createSnapshot 从远端现取，必然包含 /b.txt',
    ).toBe(true);
    expect(
      readdirPaths.map((p) => p.slice(1)).sort(),
      'readdir 走内存索引、createSnapshot 走远端树；两者必须是同一批文件',
    ).toEqual([...snapshotPaths].sort());

    await (fs as any).close?.();
  });
});

describe('GiteeFS · 对照组（应当通过）', () => {
  it('删除后 readdir 与 exists 同步消失', async () => {
    const api = new FakeGiteeApi();
    api.seed('/a.txt', 'aaa');
    const fs = createFs(api);
    await fs.ready();

    expect(await fs.readdir('/'), 'init 时树里的文件必须可见').toContain('a.txt');

    await fs.unlink('/a.txt');

    expect(api.has('/a.txt'), '远端应当已经删除').toBe(false);
    expect(await fs.exists('/a.txt'), '删除后 exists 必须为 false').toBe(false);
    expect(await fs.readdir('/'), '删除后 readdir 不能再列出它').not.toContain('a.txt');

    await (fs as any).close?.();
  });
});