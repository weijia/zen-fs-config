/**
 * zen-fs-config — 秘密解析（阶段 1：双写 + 读取有条件优先 + 回退留痕）
 *
 * 这里做两件事，都只依赖注入的 `SecretStore` 与一个「提交 vault」回调：
 *
 *  1. `dualWriteSecretOptions()`：后端的密钥字段写成 KDBX 条目，同时在 descriptor
 *     上写 `secretRef`（每字段一个 FNV-1a hash），明文照旧留在 `options` 里。
 *  2. `resolveSecretOptions()`：解析时先比 hash，**只有 hash 一致**才用库里的值；
 *     任何不一致/缺失都回退到明文，并且必须带 reason（`onFallback` 记录）。
 *
 * 阶段 1 的边界（写死在这里，避免以后被悄悄放宽）：
 * - 明文是权威，库只是「同内容的另一份」：绝不因为库里有值就删明文；
 * - 没有 reason 的回退是非法的；`strict` 下任何回退直接抛 `SecretFallbackError`；
 * - 库打不开 / 条目读不到都只影响「用库」，不影响「用明文」；
 * - 异常消息里只出现 backendId / entry / field / reason，不带任何值。
 */

import type { SecretRef, SecretRefField, SecretResolution, SecretStore } from './secret-store';
import {
  SecretFallbackError,
  hashSecretValue,
  parseSecretRef,
  secretEntryName,
  secretReasonFromError,
  vaultPaths,
  type SecretFallbackReason,
} from './secret-store';
import { getSecretFields } from './backend-registry';
import type { BackendDescriptor } from './types';

/** 一次回退的完整记录：事件、`BackendSyncState.secretFallback`、`getSecretResolution()` 共用。 */
export interface SecretFallbackRecord {
  backendId: string;
  field: string;
  reason: SecretFallbackReason;
  timestamp: number;
}

/** `commitVault` 的结果：只要有副本提交成功就能写 `secretRef`。 */
export interface VaultCommitOutcome {
  committed: string[];
  skipped?: string[];
  stale?: { id: string; code: string }[];
}

/** 解析/双写所需的注入项。 */
export interface SecretResolveDeps {
  /** 已解锁的 provider（没注入 = 这个组没开秘密存储，整条链路不生效）。 */
  secretStore?: SecretStore;
  /** vault 归属哪一类组：决定 `secretRef.vault` 与排除前缀。 */
  vaultKind: 'config' | 'data';
  /** `strict` 时任何回退都抛错（测试与「不允许静默降级」的宿主用）。 */
  strict?: boolean;
  now?: () => number;
  /** 回退记录出口（库层会把它接到事件 + 状态 + 诊断接口）。 */
  onFallback?: (record: SecretFallbackRecord) => void;
  /** 把 provider 当前字节提交到组副本；不提供时按「本地已提交」。 */
  commitVault?: (bytes: Uint8Array) => Promise<VaultCommitOutcome>;
}

/** 可以是 `BackendDescriptor`，也可以是数据组那种只带 `id/type/options` 的结构。 */
export type SecretDescriptorLike = Pick<BackendDescriptor, 'id' | 'type' | 'options'> & {
  secretRef?: unknown;
};

export interface SecretResolveResult {
  options: Record<string, unknown>;
  resolutions: SecretResolution[];
}

export interface SecretDualWriteResult {
  /** 幂等：没密钥字段、或库没变化时，返回的就是入参本身。 */
  descriptor: BackendDescriptor;
  resolutions: SecretResolution[];
}

function nowOf(deps: SecretResolveDeps): number {
  return typeof deps.now === 'function' ? deps.now() : Date.now();
}

/** 把 options 里的值按字符串处理；非字符串（数字/布尔）转成文本再算 hash。 */
function valueOf(options: Record<string, unknown>, field: string): string | undefined {
  const raw = options[field];
  if (raw === undefined || raw === null) return undefined;
  return typeof raw === 'string' ? raw : String(raw);
}

/**
 * 解析后端的密钥字段。
 *
 * 返回值里的 `options` 是新的对象（不改入参）；`resolutions` 每个被考察的字段一条，
 * 只有 `source: 'kdbx'` 才是真的用了库。
 */
export async function resolveSecretOptions(
  deps: SecretResolveDeps,
  descriptor: SecretDescriptorLike,
): Promise<SecretResolveResult> {
  const options = { ...(descriptor.options ?? {}) };
  const secretFields = getSecretFields(descriptor.type);
  const resolutions: SecretResolution[] = [];
  if (secretFields.length === 0) return { options, resolutions };

  const rawRef = descriptor.secretRef;
  const ref: SecretRef | null = parseSecretRef(rawRef);

  const fallback = (field: string, reason: SecretFallbackReason): void => {
    const record: SecretFallbackRecord = {
      backendId: descriptor.id,
      field,
      reason,
      timestamp: nowOf(deps),
    };
    deps.onFallback?.(record);
    resolutions.push({
      backendId: descriptor.id,
      field,
      source: 'inline',
      reason,
      ...(ref ? { vault: ref.vault, entry: ref.entry } : {}),
    });
    if (deps.strict) {
      throw new SecretFallbackError({
        reason,
        field,
        backendId: descriptor.id,
        entry: ref?.entry,
      });
    }
  };

  // 没有 provider：整条链路不生效，原样返回（不回退、不留痕）。
  if (!deps.secretStore) return { options, resolutions };

  if (!ref) {
    // 有 secretRef 但形态不合法 → unexpected-ref；完全没有 → not-migrated。
    const reason: SecretFallbackReason =
      rawRef === undefined || rawRef === null ? 'not-migrated' : 'unexpected-ref';
    for (const field of secretFields) {
      if (valueOf(options, field) === undefined) continue;
      fallback(field, reason);
    }
    return { options, resolutions };
  }

  for (const field of secretFields) {
    const inlineValue = valueOf(options, field);
    if (inlineValue === undefined) continue;

    const refHash = ref.fields[field]?.hash;
    if (!refHash) {
      fallback(field, 'not-migrated');
      continue;
    }
    if (inlineValue === '') {
      // 明文空值不是「没配」，是坏数据：绝不拿它当凭据（I7）。
      fallback(field, 'field-empty');
      continue;
    }
    if (hashSecretValue(inlineValue) !== refHash) {
      // 明文改过但没重新双写：库里那份已经不是这份明文的副本了。
      fallback(field, 'hash-mismatch');
      continue;
    }

    let entry: Awaited<ReturnType<SecretStore['getEntry']>>;
    try {
      entry = await deps.secretStore.getEntry(ref.entry);
    } catch (err) {
      fallback(field, secretReasonFromError(err));
      continue;
    }
    if (!entry) {
      fallback(field, 'entry-missing');
      continue;
    }
    const vaultValue = entry.fields[field];
    if (typeof vaultValue !== 'string' || vaultValue === '') {
      fallback(field, 'field-empty');
      continue;
    }
    if (hashSecretValue(vaultValue) !== refHash) {
      // 库里内容与 descriptor 记录的 hash 不一致：库被改过 / 版本落后，一律用明文。
      //
      // 两种情形要区分（阶段 1 都退回明文，但含义完全不同）：
      // - 条目比 ref 新（`vault-ahead`）：有人直接改了 KDBX，或另一台设备只写了库。
      //   这份改动在阶段 1 会被丢掉 —— 必须留一条常驻提示，否则「改了却没生效」
      //   对用户是完全静默的（附录 B · S30，唯一一个「有损」场景）。
      // - 否则（`hash-mismatch`）：明文改过但没重新双写，属于正常的中间态。
      // ref 没带 `updatedAt`（早期版本写的 ref）时无从比较，按 `hash-mismatch` 处理，
      // 免得把「版本差异」误报成「库比描述符新」。
      const refUpdatedAt = typeof ref.updatedAt === 'number' ? ref.updatedAt : 0;
      const entryUpdatedAt = typeof entry.updatedAt === 'number' ? entry.updatedAt : 0;
      const ahead = refUpdatedAt > 0 && entryUpdatedAt > refUpdatedAt;
      fallback(field, ahead ? 'vault-ahead' : 'hash-mismatch');
      continue;
    }

    options[field] = vaultValue;
    resolutions.push({
      backendId: descriptor.id,
      field,
      source: 'kdbx',
      vault: ref.vault,
      entry: ref.entry,
    });
  }

  return { options, resolutions };
}

/**
 * 双写：把明文里的密钥字段写进 KDBX，并在返回的 descriptor 上写 `secretRef`。
 *
 * 顺序必须是「条目 → 回读校验（provider 内部做）→ 提交 vault → descriptor」：
 * 库没提交成功时**不写** `secretRef`，否则会产生指向不存在 blob 的引用。
 */
export async function dualWriteSecretOptions(
  deps: SecretResolveDeps,
  descriptor: SecretDescriptorLike,
): Promise<SecretDualWriteResult> {
  const asBackend = descriptor as BackendDescriptor;
  if (!deps.secretStore) return { descriptor: asBackend, resolutions: [] };

  const secretFields = getSecretFields(descriptor.type);
  if (secretFields.length === 0) return { descriptor: asBackend, resolutions: [] };

  const plaintext = secretFields.filter((field) => {
    const value = valueOf(descriptor.options ?? {}, field);
    return typeof value === 'string' && value !== '';
  });
  if (plaintext.length === 0) return { descriptor: asBackend, resolutions: [] };

  const paths = vaultPaths(deps.vaultKind);
  const entryName = secretEntryName(descriptor.id);
  const now = nowOf(deps);

  const existing = await deps.secretStore.getEntry(entryName);
  const fields: Record<string, string> = { ...(existing?.fields ?? {}) };
  for (const field of plaintext) {
    fields[field] = valueOf(descriptor.options ?? {}, field) as string;
  }
  await deps.secretStore.putEntry(entryName, fields);

  const refFields: Record<string, SecretRefField> = {};
  for (const field of secretFields) {
    const value = valueOf(descriptor.options ?? {}, field);
    if (typeof value !== 'string' || value === '') continue;
    refFields[field] = { hash: hashSecretValue(value) };
  }

  const bytes = await deps.secretStore.exportBytes();
  if (bytes) {
    const outcome = deps.commitVault
      ? await deps.commitVault(bytes)
      : { committed: ['local'] } satisfies VaultCommitOutcome;
    if (!outcome || outcome.committed.length === 0) {
      // 提交失败：不写 secretRef，并留一条回退痕迹（reason 不带值）。
      deps.onFallback?.({
        backendId: descriptor.id,
        field: plaintext[0],
        reason: 'vault-write-failed',
        timestamp: now,
      });
      return { descriptor: asBackend, resolutions: [] };
    }
  }

  const secretRef: SecretRef = {
    vault: paths.vault,
    entry: entryName,
    fields: refFields,
    updatedAt: now,
  };

  return {
    descriptor: { ...asBackend, secretRef },
    resolutions: plaintext.map((field) => ({
      backendId: descriptor.id,
      field,
      source: 'kdbx' as const,
      vault: paths.vault,
      entry: entryName,
    })),
  };
}
