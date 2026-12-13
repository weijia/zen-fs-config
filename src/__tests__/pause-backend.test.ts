/**
 * 暂停 / 恢复某个后端在**本机**的同步。
 *
 * 契约：
 * - 暂停是本地事实：只写 `.meta/local/paused-backends.json`，绝不进
 *   `.meta/backends/{id}.json`，且 `.meta/local/` 本身在同步排除表里；
 * - 暂停期间该后端不搬运任何内容，状态显示 Paused，且不报错；
 * - 恢复时做一次全量对账，把暂停期间两侧各自的改动补齐；
 * - 重启后暂停依旧生效，且**不建同步对**（零网络）。
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerBackend, createBackend, type BackendInstance } from '../backend-registry';
import { createConfigRepo } from '../config-repo';

let remotes: BackendInstance[] = [];

beforeAll(async () => {
  // Node 下没有 IndexedDB，配置组的本地 primary 用 InMemory 顶替。
  registerBackend('IndexedDB', async (options) =>
    createBackend({
      type: 'InMemory',
      options: { label: `mock-idb-${options.storeName ?? Date.now()}` },
    }),
  );

  registerBackend('PauseRemote', async () => {
    const instance = await createBackend({
      type: 'InMemory',
      options: { label: `pause-remote-${Date.now()}-${Math.random()}` },
    });
    remotes.push(instance);
    return instance;
  }, {
    type: 'PauseRemote',
    label: 'PauseRemote',
    icon: '\u{23F8}',
    fields: [],
    defaultOptions: {},
    identityFields: ['label'],
  });
});

beforeEach(() => {
  remotes = [];
});

async function exists(fsLike: any, p: string): Promise<boolean> {
  const api = fsLike?.promises ?? fsLike;
  try {
    await api.stat(p);
    return true;
  } catch {
    return false;
  }
}

async function existsOnAnyRemote(p: string): Promise<boolean> {
  for (const r of remotes) {
    if (await exists(r, p)) return true;
  }
  return false;
}

async function until(pred: () => Promise<boolean>, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return pred();
}

async function writeText(fsLike: any, p: string, text: string): Promise<void> {
  const api = fsLike?.promises ?? fsLike;
  await api.writeFile(p, text);
}

async function readText(fsLike: any, p: string): Promise<string> {
  const api = fsLike?.promises ?? fsLike;
  const raw: any = await api.readFile(p);
  if (typeof raw === 'string') return raw;
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  return new TextDecoder().decode(bytes);
}

function uniqueApp(tag: string): string {
  return `pause-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

describe('暂停某个后端在本机的同步', () => {
  it('config: 暂停后内容不出去、状态为 paused；恢复后补齐', async () => {
    const appId = uniqueApp('config');
    const primaryDir = path.join(os.tmpdir(), `${appId}-primary`);
    const repo = (await createConfigRepo(appId, {
      folderPath: primaryDir,
      backendInfo: { type: 'PauseRemote', options: { label: 'shared' } },
      nodeId: 'pause-node',
    })) as any;
    try {
      await repo.whenReplicasReady();
      const backendId = repo.listBackends()[0].id;

      // 基线：暂停前写的内容能同步过去。
      await writeText(repo.rootFS, `/${appId}/before.txt`, 'before');
      await repo.flush();
      expect(await until(() => existsOnAnyRemote(`/${appId}/before.txt`))).toBe(true);

      await repo.setBackendPaused(backendId, true);
      expect(repo.listBackends().find((b: any) => b.id === backendId)?.paused).toBe(true);
      // 暂停清单是本机事实，落在本地主存储上。
      expect(await exists(repo.rootFS, '/.meta/local/paused-backends.json')).toBe(true);
      const ledger = JSON.parse(await readText(repo.rootFS, '/.meta/local/paused-backends.json'));
      expect(ledger.ids).toContain(backendId);

      // 暂停期间写入：flush 也不该把它带出去。
      await writeText(repo.rootFS, `/${appId}/during-pause.txt`, 'during');
      await repo.flush();
      await new Promise((r) => setTimeout(r, 200));
      expect(await existsOnAnyRemote(`/${appId}/during-pause.txt`)).toBe(false);

      const statuses = [...repo.getSyncStatuses().values()] as any[];
      expect(statuses.some((s) => s.state === 'paused')).toBe(true);
      // 暂停不是错误：状态里不该挂 error。
      expect(repo.getBackendSyncStates().get(backendId)?.error).toBeUndefined();

      // 恢复：立即全量对账，暂停期间的差异补上。
      await repo.setBackendPaused(backendId, false);
      expect(repo.listBackends().find((b: any) => b.id === backendId)?.paused).toBeUndefined();
      await repo.flush();
      expect(await until(() => existsOnAnyRemote(`/${appId}/during-pause.txt`))).toBe(true);
    } finally {
      await repo.dispose().catch(() => {});
      fs.rmSync(primaryDir, { recursive: true, force: true });
    }
  });

  it('config: 重启后暂停仍然生效，且不建同步对（零网络）', async () => {
    const appId = uniqueApp('restart');
    const primaryDir = path.join(os.tmpdir(), `${appId}-primary`);
    const options = {
      folderPath: primaryDir,
      backendInfo: { type: 'PauseRemote', options: { label: 'shared' } },
      nodeId: 'pause-node',
    } as const;

    const first = (await createConfigRepo(appId, options)) as any;
    await first.whenReplicasReady();
    const backendId = first.listBackends()[0].id;
    await first.setBackendPaused(backendId, true);
    await first.dispose();

    const second = (await createConfigRepo(appId, options)) as any;
    try {
      await second.whenReplicasReady();
      const listed = second.listBackends().find((b: any) => b.id === backendId);
      expect(listed?.paused).toBe(true);
      // 没有建过同步对：整张状态表里看不到这个后端。
      const statuses = [...second.getSyncStatuses().values()] as any[];
      expect(statuses.filter((s) => s.state !== 'paused').length).toBe(0);
      // 暂停期间写入的东西依然不出网。
      await writeText(second.rootFS, `/${appId}/paused-on-boot.txt`, 'x');
      await second.flush();
      await new Promise((r) => setTimeout(r, 200));
      expect(await existsOnAnyRemote(`/${appId}/paused-on-boot.txt`)).toBe(false);
    } finally {
      await second.dispose().catch(() => {});
      fs.rmSync(primaryDir, { recursive: true, force: true });
    }
  });

  it('data group: 暂停后数据不上远端，恢复后补齐', async () => {
    const appId = uniqueApp('group');
    const repo = (await createConfigRepo(appId, { nodeId: 'pause-node' })) as any;
    const group = (await repo.createAppDataGroup('pause-group', [
      { id: 'remote-1', type: 'PauseRemote', options: { label: 'shared' } },
    ])) as any;
    try {
      await group.whenBackendsReady?.();
      await group.fs.promises.mkdir('/struct', { recursive: true });
      await group.fs.promises.writeFile('/struct/before.txt', 'before');
      await group.flush();
      expect(await until(() => existsOnAnyRemote('/struct/before.txt'))).toBe(true);

      await group.setBackendPaused('remote-1', true);
      expect(group.listDeclaredBackends()[0].paused).toBe(true);
      expect(group.listBackends().length).toBe(0);
      const ledger = JSON.parse(await readText(group.localFS, '/.meta/local/paused-backends.json'));
      expect(ledger.ids).toContain('remote-1');

      await group.fs.promises.writeFile('/struct/during-pause.txt', 'during');
      await group.flush();
      await new Promise((r) => setTimeout(r, 200));
      expect(await existsOnAnyRemote('/struct/during-pause.txt')).toBe(false);

      await group.setBackendPaused('remote-1', false);
      await group.flush();
      expect(await until(() => existsOnAnyRemote('/struct/during-pause.txt'))).toBe(true);
    } finally {
      await repo.dispose().catch(() => {});
    }
  });
});
