import { describe, it, expect, beforeAll } from 'vitest';
import { createConfigRepo } from '../config-repo';
import { createBackend, registerBackend } from '../backend-registry';
import { deriveGroupInstanceId } from '../group-identity';

const GROUP_ID = 'ro-group';

const sharedStores = new Map<string, any>();

beforeAll(() => {
  registerBackend('TestRoBackend', async (options) => {
    const label = String(options.label ?? 'ro-default');
    if (!sharedStores.has(label)) {
      sharedStores.set(label, await createBackend({ type: 'InMemory', options: { label } }));
    }
    return sharedStores.get(label);
  }, {
    type: 'TestRoBackend',
    label: 'Read-only capable test backend',
    icon: '🧪',
    fields: [{ key: 'label', label: 'Label', type: 'text', required: true }],
    defaultOptions: { label: '' },
    identityFields: ['label'],
    accessModes: ['rw', 'ro'],
  });
});

async function seedRemote(label: string, appId: string, files: Record<string, string>) {
  const remote: any = await createBackend({ type: 'TestRoBackend', options: { label } });
  const instanceId = deriveGroupInstanceId('data', { appId, groupId: GROUP_ID });
  await remote.mkdir('/.meta');
  await remote.writeFile('/.meta/group.json', new TextEncoder().encode(JSON.stringify({
    schemaVersion: 2,
    kind: 'data',
    id: GROUP_ID,
    instanceId,
  })));
  for (const [path, content] of Object.entries(files)) {
    const dir = path.substring(0, path.lastIndexOf('/'));
    if (dir) await remote.mkdir(dir, { recursive: true });
    await remote.writeFile(path, new TextEncoder().encode(content));
  }
  return remote;
}

describe('accessMode: ro（只读镜像数据后端）', () => {
  it('远端已有的文件会被拉到本地，本地写入不推回也不删除本地文件', async () => {
    const appId = `ro-app-${Date.now().toString(36)}`;
    const label = `ro-store-${Date.now().toString(36)}`;
    const remote = await seedRemote(label, appId, { '/hello.txt': 'from-remote' });

    const repo = await createConfigRepo(appId, { nodeId: 'n' });
    const group = await repo.createAppDataGroup(GROUP_ID, [
      {
        id: 'ro-1',
        type: 'TestRoBackend',
        options: { label },
        accessMode: 'ro',
      },
    ]);

    await group.whenBackendsReady?.();
    // whenBackendsReady 在初始远端阶段尚未启动时会立即 resolve，轮询等文件落地。
    for (let i = 0; i < 50 && !(await (group.fs.promises as any).exists('/hello.txt')); i++) {
      await group.flush();
      await new Promise((r) => setTimeout(r, 20));
    }

    const pulled = await group.fs.promises.readFile('/hello.txt', 'utf8') as string;
    expect(pulled).toBe('from-remote');
    expect(pulled).toBe('from-remote');

    await group.fs.promises.writeFile('/local-only.txt', 'local-edit');
    await group.flush();

    // 只读：本地内容没有被推到远端
    await expect(remote.readFile('/local-only.txt', 'utf-8')).rejects.toThrow();
    // 只读：本地多出来的文件不会被同步删掉
    const stillLocal = await group.fs.promises.readFile('/local-only.txt', 'utf8') as string;
    expect(stillLocal).toBe('local-edit');

    // accessMode 已落盘
    const stored = JSON.parse(
      await group.fs.promises.readFile('/.meta/backends/ro-1.json', 'utf8') as string,
    );
    expect(stored.accessMode).toBe('ro');

    await repo.dispose();
  });

  it('远端没有本组 group.json 时拒绝接入（不会尝试认领）', async () => {
    const appId = `ro-empty-${Date.now().toString(36)}`;
    const label = `ro-empty-store-${Date.now().toString(36)}`;
    const remote: any = await createBackend({ type: 'TestRoBackend', options: { label } });

    const repo = await createConfigRepo(appId, { nodeId: 'n' });
    const group = await repo.createAppDataGroup(GROUP_ID, [
      {
        id: 'ro-2',
        type: 'TestRoBackend',
        options: { label },
        accessMode: 'ro',
      },
    ]);
    await group.whenBackendsReady?.();
    for (let i = 0; i < 50 && !group.listBackendConflicts().some((c) => c.backendId === 'ro-2'); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const conflicts = group.listBackendConflicts();
    expect(conflicts.find((c) => c.backendId === 'ro-2')?.reason).toContain('只读');
    // 绝不写远端（连 group.json 都没有被认领出来）
    await expect(remote.readFile('/.meta/group.json', 'utf-8')).rejects.toThrow();

    await repo.dispose();
  });

  it('不支持只读的后端类型会被拒绝', async () => {
    const repo = await createConfigRepo(`ro-unsupported-${Date.now().toString(36)}`, { nodeId: 'n' });
    await expect(
      repo.resolveAppDataBackendOptions({
        id: 'x',
        type: 'InMemory',
        options: { label: 'x' },
        accessMode: 'ro',
      }),
    ).rejects.toThrow(/不支持只读模式/);
    await repo.dispose();
  });
});
