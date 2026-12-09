/**
 * 内容寻址的后端键（BACKEND-KEY.zh-CN.md）。
 *
 * 锁住的不变量：
 * - K1 同身份 → 同键：键序无关、多余的非身份字段无关、`baseUrl` 空与默认等价；
 * - K2 键不含自身：description / createdAt / 旧 id 变化不影响键；
 * - K3 键可解析、可自校验（篡改 hash 必须验不过）；
 * - K4 写入幂等：同内容写两次，第二次 changed=false；
 * - K5 删除幂等：删不存在的键成功且 changed=false；
 * - K6 顺序无关：打乱输入后状态逐字节相同；
 * - K7 去重稳定：同键多条时保留 `createdAt → legacyId` 决定的那条。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import {
  GITEE_BACKEND_METADATA,
  registerBackend,
  REMOTESTORAGE_BACKEND_METADATA,
} from '../backend-registry';
import {
  applyBackendOps,
  computeBackendKey,
  dedupeBackends,
  diffBackendKeys,
  parseBackendKey,
  slugOf,
  stableStringify,
  verifyBackendKey,
} from '../backend-key';

const gitee = (options: Record<string, unknown> = {}) => ({
  type: 'Gitee',
  options: {
    owner: 'weijia432',
    repo: 'configs',
    branch: 'master',
    token: 't',
    ...options,
  },
});

const remoteStorage = (options: Record<string, unknown> = {}) => ({
  type: 'RemoteStorage',
  options: {
    href: 'https://storage.5apps.com/weijia/',
    basePath: '/app_data/golf',
    token: 'f22b',
    ...options,
  },
});

beforeAll(() => {
  const stub = async () => {
    throw new Error('not used in unit test');
  };
  registerBackend('Gitee', stub as never, GITEE_BACKEND_METADATA);
  registerBackend('GitHub', stub as never, {
    ...GITEE_BACKEND_METADATA,
    identityFields: ['owner', 'repo', 'branch', 'baseUrl'],
  });
  registerBackend('RemoteStorage', stub as never, REMOTESTORAGE_BACKEND_METADATA);
});

describe('K1 同身份 → 同键', () => {
  it('options 键序不同，键相同', () => {
    const a = computeBackendKey({ type: 'Gitee', options: { owner: 'o', repo: 'r', branch: 'master' } });
    const b = computeBackendKey({ type: 'Gitee', options: { branch: 'master', repo: 'r', owner: 'o' } });
    expect(a).toBe(b);
  });

  it('多余的非身份字段不影响键', () => {
    const a = computeBackendKey(gitee());
    const b = computeBackendKey(gitee({ persistCache: true, maxSize: 4096 }));
    expect(a).toBe(b);
  });

  it('baseUrl 未设 / 空串 / 显式默认 / 尾部斜杠 视为同一个', () => {
    const keys = [
      gitee({ baseUrl: undefined }),
      gitee({ baseUrl: '' }),
      gitee({ baseUrl: 'https://gitee.com/api/v5' }),
      gitee({ baseUrl: 'https://gitee.com/api/v5/' }),
      gitee({ baseUrl: 'https://gitee.com/api/v5//' }),
    ].map((d) => computeBackendKey(d));
    expect(new Set(keys).size).toBe(1);
  });

  it('RemoteStorage 的 basePath / href 尾斜杠归一', () => {
    const a = computeBackendKey(remoteStorage({ basePath: '/app_data/golf' }));
    const b = computeBackendKey(remoteStorage({ basePath: '/app_data/golf/' }));
    const c = computeBackendKey(remoteStorage({ href: 'https://storage.5apps.com/weijia' }));
    expect(a).toBe(b);
    expect(a).toBe(c);
  });
});

describe('K2 键不含自身', () => {
  it('description / createdAt 变化不影响键', () => {
    const a = computeBackendKey({ ...gitee(), description: '主仓', createdAt: 1 });
    const b = computeBackendKey({ ...gitee(), description: '改了描述', createdAt: 999999 });
    expect(a).toBe(b);
  });

  it('Gitee 的 token 不属于身份字段', () => {
    const a = computeBackendKey(gitee({ token: 'old' }));
    const b = computeBackendKey(gitee({ token: 'new' }));
    expect(a).toBe(b);
  });

  it('不同的仓库 / 分支 → 不同的键', () => {
    const base = computeBackendKey(gitee());
    expect(computeBackendKey(gitee({ repo: 'other' }))).not.toBe(base);
    expect(computeBackendKey(gitee({ branch: 'dev' }))).not.toBe(base);
    expect(computeBackendKey(gitee({ owner: 'someone' }))).not.toBe(base);
  });
});

describe('K3 键可解析与自校验', () => {
  it('形如 <slug>#<hash12>', () => {
    const key = computeBackendKey(gitee());
    const parsed = parseBackendKey(key);
    expect(parsed).not.toBeNull();
    expect(parsed!.hash).toMatch(/^[0-9a-f]{12}$/);
    expect(key.startsWith(`${slugOf(gitee())}#`)).toBe(true);
  });

  it('格式不合法返回 null', () => {
    expect(parseBackendKey('no-hash')).toBeNull();
    expect(parseBackendKey('#abcdef123456')).toBeNull();
    expect(parseBackendKey('slug#XYZ')).toBeNull();
  });

  it('篡改 hash 后自校验失败', () => {
    const key = computeBackendKey(gitee());
    const parsed = parseBackendKey(key)!;
    const tampered = `${parsed.slug}#${'0'.repeat(12)}`;
    expect(verifyBackendKey(key, gitee())).toBe(true);
    expect(verifyBackendKey(tampered, gitee())).toBe(false);
  });
});

describe('K4/K5 写与删的幂等', () => {
  const key = computeBackendKey(gitee());
  const entry = { type: 'Gitee', label: '主仓' };

  it('同一份内容写两次，第二次 changed=false', () => {
    const first = applyBackendOps<typeof entry>({}, [{ op: 'put', key, entry }]);
    expect(first.changed).toBe(true);
    const second = applyBackendOps<typeof entry>(first.state, [{ op: 'put', key, entry }]);
    expect(second.changed).toBe(false);
    expect(stableStringify(second.state)).toBe(stableStringify(first.state));
  });

  it('字段顺序不同但内容相同的 put 也算无操作', () => {
    const first = applyBackendOps<Record<string, unknown>>({}, [{ op: 'put', key, entry: { a: 1, b: 2 } }]);
    const second = applyBackendOps<Record<string, unknown>>(first.state, [
      { op: 'put', key, entry: { b: 2, a: 1 } },
    ]);
    expect(second.changed).toBe(false);
  });

  it('删除不存在的键：成功且 changed=false', () => {
    const result = applyBackendOps<typeof entry>({}, [{ op: 'delete', key }]);
    expect(result.changed).toBe(false);
    expect(result.state).toEqual({});
  });

  it('删除两次：第二次 changed=false', () => {
    const put = applyBackendOps<typeof entry>({}, [{ op: 'put', key, entry }]);
    const del = applyBackendOps<typeof entry>(put.state, [{ op: 'delete', key }]);
    expect(del.changed).toBe(true);
    const again = applyBackendOps<typeof entry>(del.state, [{ op: 'delete', key }]);
    expect(again.changed).toBe(false);
  });
});

describe('K6 顺序无关（仅限不同键）', () => {
  it('不同键的操作任意交换顺序，状态逐字节相同', () => {
    const k1 = computeBackendKey(gitee());
    const k2 = computeBackendKey(gitee({ repo: 'other' }));
    const k3 = computeBackendKey(remoteStorage());
    const ops = [
      { op: 'put' as const, key: k1, entry: { n: 1 } },
      { op: 'put' as const, key: k2, entry: { n: 2 } },
      { op: 'put' as const, key: k3, entry: { n: 3 } },
      { op: 'delete' as const, key: computeBackendKey(gitee({ repo: 'gone' })) },
    ];
    const permutations = [ops, [...ops].reverse(), [ops[2], ops[0], ops[3], ops[1]]];
    const results = permutations.map((p) => stableStringify(applyBackendOps<Record<string, unknown>>({}, p).state));
    expect(new Set(results).size).toBe(1);
    const keys = Object.keys(applyBackendOps<Record<string, unknown>>({}, ops).state);
    expect(keys).toEqual([...keys].sort());
  });

  it('同一键在批次内多次出现时按「最后一次生效」——幂等不等于可交换', () => {
    const key = computeBackendKey(gitee());
    const putThenDelete = applyBackendOps<Record<string, unknown>>({}, [
      { op: 'put', key, entry: { n: 1 } },
      { op: 'delete', key },
    ]);
    const deleteThenPut = applyBackendOps<Record<string, unknown>>({}, [
      { op: 'delete', key },
      { op: 'put', key, entry: { n: 1 } },
    ]);
    expect(putThenDelete.state).toEqual({});
    expect(deleteThenPut.state).toEqual({ [key]: { n: 1 } });
    // 两台设备分别提交 put / delete 属于真冲突，必须靠 revision 前置条件裁决，
    // 不接受「合并后都一样」这种假象。
  });
});

describe('K7 去重稳定', () => {
  const key = computeBackendKey(gitee());

  it('同键多条：保留 createdAt 最早的一条，与输入顺序无关', () => {
    const input = [
      { key, createdAt: 200, legacyId: 'B' },
      { key, createdAt: 100, legacyId: 'A' },
    ];
    const forward = dedupeBackends(input);
    const backward = dedupeBackends([...input].reverse());
    expect(forward.kept).toEqual([key]);
    expect(forward.merged).toEqual([{ from: 'B', into: key }]);
    expect(backward.merged).toEqual(forward.merged);
  });

  it('createdAt 相同时按 legacyId 字典序决定，与输入顺序无关', () => {
    const input = [
      { key, createdAt: 100, legacyId: 'zeta' },
      { key, createdAt: 100, legacyId: 'alpha' },
    ];
    expect(dedupeBackends(input).merged).toEqual([{ from: 'zeta', into: key }]);
    expect(dedupeBackends([...input].reverse()).merged).toEqual([{ from: 'zeta', into: key }]);
  });
});

describe('差集：新增 / 删除 / 修改', () => {
  it('新增与删除按集合计算，与顺序无关', () => {
    const a = computeBackendKey(gitee());
    const b = computeBackendKey(gitee({ repo: 'other' }));
    expect(diffBackendKeys([a], [a, b])).toEqual({ added: [b], removed: [] });
    expect(diffBackendKeys([a, b], [b])).toEqual({ added: [], removed: [a] });
    expect(diffBackendKeys([], [])).toEqual({ added: [], removed: [] });
  });

  it('改配置 = 删旧建新（键必然变化，引用需要同一次提交里迁移）', () => {
    const before = computeBackendKey(remoteStorage({ basePath: '/app_data/golf' }));
    const after = computeBackendKey(remoteStorage({ basePath: '/app_data/golf2' }));
    const diff = diffBackendKeys([before], [after]);
    expect(diff.added).toEqual([after]);
    expect(diff.removed).toEqual([before]);
  });
});
