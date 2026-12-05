/**
 * 场景：L2 副本缓存包装层（`CachedFileSystem`）到底能不能兜住 L3 的索引陈旧。
 *
 * `CachedFileSystem.readdir` 会先用 `getRevision` 复核缓存条目，但这个依据来自
 * L3 自己的 `shaCache`；目录没有 SHA 条目 → `getRevision` 恒为 `undefined`
 * → 复核必然失败 → 直接透传给 L3。于是 L2 的结论永远等于 L3 的结论。
 *
 * 两条断言分开写：
 *   - 「透传」这一条应当通过（证明包装层本身没坏，只是没能力发现问题）；
 *   - 「能看见远端新增」这一条应当失败（证明 L2 补偿不了 L3）。
 *
 * 注意：本文件只描述期望，不含任何功能侧改动。
 */
import { describe, it, expect } from 'vitest';
import { GiteeFS } from 'zen-fs-gitee';
import { wrapWithCache } from '../cache-wrapper';
import { FakeGiteeApi } from './helpers/fake-gitee-api';

function createFs(api: FakeGiteeApi): GiteeFS {
  const fs = new GiteeFS({
    token: 'fake-token',
    owner: 'fake-owner',
    repo: 'fake-repo',
    branch: 'main',
    disableAsyncCache: true,
    useCommitTimeAsMtime: true,
    indexTtlMs: 0,
  } as any);
  (fs as any).api = api;
  return fs;
}

describe('L2 副本缓存包装层 · 无法补偿 L3 的索引陈旧', () => {
  it('包装层的 readdir 结论必须等于底层实例，且必须看见远端新增', async () => {
    const api = new FakeGiteeApi();
    api.seed('/a.txt', 'aaa');
    const inner = createFs(api);
    await inner.ready();

    // 与 config-repo 的做法一致：先建实例并就绪，再套包装层
    const wrapped: any = wrapWithCache(inner, 'gitee-test', {
      storeType: 'Memory',
    } as any);

    // 初始化之后，远端多了一个文件（另一台设备 push）
    api.seed('/b.txt', 'bbb');

    const viaInner: string[] = await inner.readdir('/');
    const viaWrapper: string[] = await wrapped.readdir('/');

    // 对照（应绿）：包装层原样透传，说明它没有引入额外错误
    expect(
      [...viaWrapper].sort(),
      '包装层不应改变底层 readdir 的结果（它只是缓存 + 透传）',
    ).toEqual([...viaInner].sort());

    // 主断言（应红）：L2 存在与否，结论都还是旧世界
    expect(
      viaWrapper,
      '套上 L2 之后 readdir 依然必须看到远端新增的 /b.txt，否则 L2 等于没有',
    ).toContain('b.txt');
  });
});