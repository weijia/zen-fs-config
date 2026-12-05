/**
 * L3 原语与 L2 适配器的契约用例（§6.7 / §6.10）。
 *
 * 这里用真实的 `@zenfs/core` InMemory（StoreFS 家族），不是 mock：要验的是
 * "基类给出的语义"，mock 会把被测对象本身替换掉。
 *
 * 覆盖面说明：Gitee / GitHub 都不重写 `createFile`，继承 `IndexFS.create`，
 * 而后者在 `index.has(path)` 时抛 EEXIST（`@zenfs/core/dist/internal/index_fs.js:148-151`），
 * 所以这两条对它们同样成立；Gitee 侧的等价断言另有 `gitee-writefile-contract.test.ts`。
 */
import { describe, it, expect } from 'vitest';
import { InMemory, resolveMountConfig } from '@zenfs/core';
import { wrapZenFSFileSystem } from '../backend-registry';

let seq = 0;

async function mountInMemory(): Promise<any> {
  return resolveMountConfig({ backend: InMemory, name: `contract-inmem-${seq++}` } as any);
}

describe('L3 原语：createFile 对已存在路径抛 EEXIST（§6.7）', () => {
  it('第二次 createFile 不得静默覆盖', async () => {
    const fs = await mountInMemory();
    await fs.createFile('/a.txt', { uid: 0, gid: 0, mode: 0o644 });

    await expect(
      fs.createFile('/a.txt', { uid: 0, gid: 0, mode: 0o644 }),
    ).rejects.toMatchObject({ code: 'EEXIST' });
  });

  it('父目录缺失抛 ENOENT', async () => {
    const fs = await mountInMemory();
    await expect(
      fs.createFile('/missing/a.txt', { uid: 0, gid: 0, mode: 0o644 }),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('适配器：stat.size 与 readFile 字节数一致（§6.10）', () => {
  it('写入后 stat.size === readFile 长度 === 写入长度', async () => {
    const fs = await mountInMemory();
    const backend: any = await wrapZenFSFileSystem({ backend: InMemory, name: `contract-inmem-${seq++}` });

    const payload = 'x'.repeat(137);
    await backend.writeFile('/group/d/doc.json', payload);

    const st = await backend.stat('/group/d/doc.json');
    expect(st.size).toBe(137);
    expect(typeof st.mtimeMs).toBe('number');

    const text = await backend.readFile('/group/d/doc.json', 'utf-8');
    expect(text).toHaveLength(137);
    expect(new TextEncoder().encode(text).byteLength).toBe(st.size);
  });
});