/**
 * 内存版 `SecretStore` 替身：用于解析/双写用例，不引 kdbx 依赖。
 *
 * 与真实 provider 的语义对齐的几点：
 * - `putEntry` 会合并字段（真实 provider 也是整条覆盖写，未给出的字段视为删除）；
 *   这里按「传入即权威」覆盖，和 provider 一致；
 * - `exportBytes()` 只在有写入时返回字节，写完立刻变回 `null`（避免重复 fan-out）；
 * - 可以按需抛指定错误码，模拟锁着 / 坏库 / 超时。
 */

import type { SecretStore, SecretStoreEntry, SecretPutResult } from '../../secret-store';

export interface FakeSecretStore extends SecretStore {
  /** 直接读原始字段表（断言用）。 */
  raw(): Map<string, { fields: Record<string, string>; updatedAt: number; deletedAt?: number }>;
  /** 导出次数（断言幂等：没改就不该导出）。 */
  exportCount(): number;
  /** `getEntry` 调用次数（断言「关着开关时真的没读库」）。 */
  getCount(): number;
}

export interface FakeSecretStoreOptions {
  entries?: Record<string, Record<string, string>>;
  /** 每次 `getEntry` 抛这个错误码。 */
  throwOnGet?: string;
  /** 每次 `putEntry` 抛这个错误码。 */
  throwOnPut?: string;
  identity?: string;
  /**
   * 条目时间戳来源。默认从 1000 起自增（远小于 `Date.now()`，适合「库比 ref 旧」的用例）；
   * 要测 `vault-ahead`（条目比 ref 新）就传一个大于当前时间的值。
   */
  now?: () => number;
}

export function createFakeSecretStore(options: FakeSecretStoreOptions = {}): FakeSecretStore {
  const map = new Map<string, { fields: Record<string, string>; updatedAt: number; deletedAt?: number }>();
  let clock = 1000;
  const nextStamp = (): number => (options.now ? options.now() : (clock += 1));
  let dirty = false;
  let exports = 0;
  let gets = 0;

  for (const [name, fields] of Object.entries(options.entries ?? {})) {
    map.set(name, { fields: { ...fields }, updatedAt: nextStamp() });
  }

  const fail = (code?: string) => {
    if (!code) return;
    const err = new Error(`fake secret store error: ${code}`);
    (err as any).code = code;
    throw err;
  };

  const store: FakeSecretStore = {
    async getEntry(name: string): Promise<SecretStoreEntry | null> {
      gets += 1;
      fail(options.throwOnGet);
      const entry = map.get(name);
      return entry ? { fields: { ...entry.fields }, updatedAt: entry.updatedAt } : null;
    },
    async putEntry(name: string, fields: Record<string, string>): Promise<SecretPutResult> {
      fail(options.throwOnPut);
      const existing = map.get(name);
      const same = existing
        && Object.keys(fields).every((key) => existing.fields[key] === fields[key])
        && Object.keys(existing.fields).every((key) => fields[key] === existing.fields[key]);
      clock += 1;
      const stamp = nextStamp();
      // 复用同一个条目名时（后端删了又加回来）软删标记要清掉，与 provider 的复活语义一致。
      map.set(name, { fields: { ...fields }, updatedAt: stamp });
      if (!same) dirty = true;
      return { updatedAt: stamp, changed: !same };
    },
    /**
     * `soft: true` 只打 `deletedAt` 标记、保留字段；默认硬删。
     * 阶段 1 的 `removeBackend()` 走软删（S35），所以这个分支要被真实测到。
     */
    async deleteEntry(name: string, options?: { soft?: boolean }): Promise<void> {
      if (options?.soft) {
        const existing = map.get(name);
        if (!existing) return;
        existing.deletedAt = nextStamp();
        dirty = true;
        return;
      }
      const had = map.delete(name);
      if (had) dirty = true;
    },
    async listEntries(): Promise<string[]> {
      return Array.from(map.keys());
    },
    async exportBytes(): Promise<Uint8Array | null> {
      exports += 1;
      if (!dirty) return null;
      dirty = false;
      return new TextEncoder().encode(JSON.stringify(Array.from(map.entries())));
    },
    identityFingerprint(): string {
      return options.identity ?? 'fake-identity';
    },
    raw() {
      return map;
    },
    exportCount() {
      return exports;
    },
    getCount() {
      return gets;
    },
  };

  return store;
}
