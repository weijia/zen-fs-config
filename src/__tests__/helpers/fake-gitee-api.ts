/**
 * 测试辅助：一个内存版的 Gitee REST API 桩。
 *
 * 目的：让 `GiteeFS` 能在 Node / vitest 里真实实例化并且完全离线运行，
 * 从而把「后端自己的内存索引」和「远端真实树」这两套数据分开观察。
 *
 * 这个桩只做一件事——像真 Gitee 一样，把提交里的树和文件如实存下来。
 * 它**不**维护任何 zen-fs 侧的索引，所以「文件已在远端、但实例索引里没有」
 * 这种状态可以被精确构造出来（等价于：另一台设备刚 push 完，本实例还没重新 getTree）。
 *
 * 仅测试使用，不含任何功能侧改动。
 */

export interface RemoteFile {
  content: Uint8Array;
  sha: string;
  /** 提交时间（commit date），GiteeFS 在没有 .mtime 边车时用它当 mtime。 */
  date: string;
}

function notFound(path: string): Error {
  const err = new Error(`Gitee API 404: ${path} not found`) as any;
  err.status = 404;
  err.httpStatus = 404;
  return err;
}

export class FakeGiteeApi {
  /** 远端真实存在的文件：'/a/b.txt' → 内容 + sha + 提交时间。 */
  readonly files = new Map<string, RemoteFile>();
  /** 远端真实存在的空目录（没有文件时 getTree 也需要能表达它）。 */
  readonly dirs = new Set<string>();

  /** GiteeFS.init() 会读这两个标志，桩里恒为 false。 */
  fellBackToDefaultBranch = false;
  autoInitializedEmptyRepo = false;
  currentBranch = 'main';

  private seq = 0;

  private norm(p: string): string {
    return p.startsWith('/') ? p : `/${p}`;
  }

  private nextSha(): string {
    this.seq += 1;
    return `fakesha${String(this.seq).padStart(8, '0')}`;
  }

  /** 在远端放一个文件（相当于一次 push），不触碰任何本地索引。 */
  seed(path: string, text: string | Uint8Array): string {
    return this.seedBytes(
      path,
      typeof text === 'string' ? new TextEncoder().encode(text) : text,
    );
  }

  seedBytes(path: string, bytes: Uint8Array): string {
    const full = this.norm(path);
    const sha = this.nextSha();
    this.files.set(full, {
      content: bytes,
      sha,
      date: new Date().toISOString(),
    });
    // 父目录自动登记，getTree 才能返回 tree 条目
    const segs = full.slice(1).split('/');
    for (let i = 1; i < segs.length; i += 1) {
      this.dirs.add(`/${segs.slice(0, i).join('/')}`);
    }
    return sha;
  }

  /** 在远端放一个空目录。 */
  seedDir(path: string): void {
    this.dirs.add(this.norm(path));
    this.seq += 1; // 目录也是一次提交，分支头会动
  }

  has(path: string): boolean {
    return this.files.has(this.norm(path));
  }

  readText(path: string): string | undefined {
    const f = this.files.get(this.norm(path));
    return f ? new TextDecoder().decode(f.content) : undefined;
  }

  /** 模拟一次真实的 git rm。 */
  remove(path: string): boolean {
    const ok = this.files.delete(this.norm(path));
    // 删除同样产生一次提交 —— 分支头 SHA 必须变，否则实例的
    // getLatestCommitSha() 探针会认为「远端没动」而跳过刷新。
    if (ok) this.seq += 1;
    return ok;
  }

  // ---- GiteeAPI 兼容方法 -------------------------------------------------

  async getTree(_recursive?: boolean): Promise<any[]> {
    const out: any[] = [];
    for (const d of this.dirs) {
      out.push({ path: d.slice(1), mode: '040000', type: 'tree', sha: `dirsha-${d}` });
    }
    for (const [p, f] of this.files) {
      out.push({
        path: p.slice(1),
        mode: '100644',
        type: 'blob',
        sha: f.sha,
        size: f.content.length,
      });
    }
    return out;
  }

  async getRaw(path: string): Promise<Uint8Array> {
    const f = this.files.get(this.norm(path));
    if (!f) throw notFound(path);
    return f.content;
  }

  async getContents(path: string): Promise<any> {
    const full = this.norm(path);
    const f = this.files.get(full);
    if (!f) return [];
    return {
      type: 'file',
      name: full.slice(full.lastIndexOf('/') + 1),
      path: full.slice(1),
      sha: f.sha,
      size: f.content.length,
    };
  }

  async getFileSha(path: string): Promise<string | null> {
    return this.files.get(this.norm(path))?.sha ?? null;
  }

  async getLastCommit(path: string): Promise<any | null> {
    const f = this.files.get(this.norm(path));
    if (!f) return null;
    return { sha: f.sha, date: f.date, message: 'fake commit' };
  }

  async getLatestCommitSha(): Promise<string> {
    return `fakecommit${String(this.seq).padStart(8, '0')}`;
  }

  async readRepoState(): Promise<any> {
    return { exists: true, defaultBranch: 'main', branches: ['main'], empty: false };
  }

  async createFile(path: string, content: Uint8Array, _message?: string): Promise<string> {
    return this.seedBytes(path, content);
  }

  async updateFile(
    path: string,
    content: Uint8Array,
    _sha?: string,
    _message?: string,
  ): Promise<string> {
    return this.seedBytes(path, content);
  }

  async deleteFile(path: string, _sha?: string, _message?: string): Promise<void> {
    if (this.files.delete(this.norm(path))) this.seq += 1;
  }

  /** Whether the most recent getTree() was partial — the stub never truncates. */
  lastTreeTruncated = false;
}