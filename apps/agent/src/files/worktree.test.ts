import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decryptBlob, sodiumReady } from '@trine/core/crypto';
import { FakeBlobs } from '../testing/fake-blobs.ts';
import { FileAccess, FileAccessError } from './access.ts';
import { FileService } from './service.ts';
import { TrustStore } from './trust-store.ts';
import { discoverGitWorktrees } from './worktree.ts';

let base: string;
let osHome: string;
let repo: string;
let outside: string;
let trineHome: string;
let blobs: FakeBlobs;

/** 在主仓 `.git/worktrees/<name>` 与 `<wtDir>/.git` 之间建一对真实的 git worktree 双向指向 */
function attachWorktree(mainRepo: string, name: string, wtDir: string, options: { relative?: boolean } = {}): void {
  const entryDir = join(mainRepo, '.git', 'worktrees', name);
  mkdirSync(entryDir, { recursive: true });
  mkdirSync(wtDir, { recursive: true });
  writeFileSync(join(entryDir, 'commondir'), '../..\n');
  writeFileSync(join(entryDir, 'gitdir'), `${join(wtDir, '.git')}\n`);
  const ptr = options.relative === true ? join('..', '..', '..', '.git', 'worktrees', name) : entryDir;
  writeFileSync(join(wtDir, '.git'), `gitdir: ${ptr}\n`);
}

function makeService(opts: { allow?: string[]; trusted?: string[] } = {}): FileService {
  const store = TrustStore.memory((opts.trusted ?? []).map((path) => ({ path, addedAt: 1 })));
  return new FileService({
    access: new FileAccess({
      allow: opts.allow ?? [],
      trusted: () => store.list().map((d) => d.path),
      osHome,
      trineHome,
    }),
    maxBytes: 1024 * 1024,
    blobs: () => blobs,
    trust: store,
  });
}

async function errCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (err) {
    if (err instanceof FileAccessError) return `${err.code}:${err.reason ?? '-'}`;
    throw err;
  }
}

beforeAll(async () => {
  await sodiumReady();
});

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'trine-worktree-test-')));
  osHome = join(base, 'home');
  repo = join(osHome, 'workspace', 'repo');
  outside = join(base, 'outside');
  trineHome = join(osHome, '.trine');
  mkdirSync(join(repo, '.git', 'worktrees'), { recursive: true });
  mkdirSync(join(repo, 'docs'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(trineHome, { recursive: true });
  writeFileSync(join(repo, 'README.md'), '# Main Repo\n');
  writeFileSync(join(outside, 'secret.md'), 'outside-secret');
  blobs = new FakeBlobs();
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('discoverGitWorktrees 双向校验', () => {
  test('识别主仓与双向校验通过的 linked worktree，拒绝伪造的单向 gitdir', async () => {
    const wtNested = join(repo, '.claude', 'worktrees', 'feat-a');
    attachWorktree(repo, 'feat-a', wtNested, { relative: true });

    // 伪造条目：指向 outside（但 outside 里没有指向 repo/.git/worktrees/forged 的 .git 文件）
    const forged = join(repo, '.git', 'worktrees', 'forged');
    mkdirSync(forged, { recursive: true });
    writeFileSync(join(forged, 'gitdir'), `${join(outside, '.git')}\n`);

    const info = await discoverGitWorktrees(repo);
    expect(info).toBeDefined();
    expect(info?.isWorktree).toBe(false);
    expect(info?.worktrees.map((w) => w.real)).toEqual([wtNested]);
  });

  test('符号链接伪造的 <wt>/.git 被拒绝', async () => {
    const entry = join(repo, '.git', 'worktrees', 'sym');
    const fakeWt = join(outside, 'fake-wt');
    const realPtr = join(repo, 'ptr');
    mkdirSync(entry, { recursive: true });
    mkdirSync(fakeWt, { recursive: true });
    writeFileSync(join(entry, 'gitdir'), `${join(fakeWt, '.git')}\n`);
    writeFileSync(realPtr, `gitdir: ${entry}\n`);
    symlinkSync(realPtr, join(fakeWt, '.git'));

    const info = await discoverGitWorktrees(repo);
    expect(info?.worktrees).toEqual([]);
  });
});

describe('worktree 文件读取与列目录回退', () => {
  test('主仓 cwd 读相对路径 / 主仓绝对路径：主仓不存在时回退到活跃 worktree', async () => {
    const wt = join(repo, '.claude', 'worktrees', 'feat-a');
    attachWorktree(repo, 'feat-a', wt);
    mkdirSync(join(wt, 'docs'), { recursive: true });
    writeFileSync(join(wt, 'docs', 'new-spec.md'), '# From Worktree\n');

    const files = makeService();
    const rel = await files.read(repo, 'docs/new-spec.md');
    expect(rel.path).toBe(join(wt, 'docs', 'new-spec.md'));
    expect(new TextDecoder().decode(decryptBlob(blobs.store.get(rel.blobId)!, rel.key))).toBe('# From Worktree\n');

    // 模型拼出主仓绝对路径但文件只在 worktree 里：同样回退到 worktree
    const abs = await files.read(repo, join(repo, 'docs', 'new-spec.md'));
    expect(abs.path).toBe(join(wt, 'docs', 'new-spec.md'));

    // 目录列表也会回退到 worktree
    mkdirSync(join(wt, 'new-dir'), { recursive: true });
    writeFileSync(join(wt, 'new-dir', 'a.ts'), 'export {};\n');
    const listed = await files.list(repo, 'new-dir');
    expect(listed.path).toBe(join(wt, 'new-dir'));
    expect(listed.entries.map((e) => e.name)).toEqual(['a.ts']);

    // 主仓本来就有的文件照常优先读主仓
    writeFileSync(join(wt, 'README.md'), '# Worktree README\n');
    const mainFile = await files.read(repo, 'README.md');
    expect(mainFile.path).toBe(join(repo, 'README.md'));
  });

  test('多个 worktree 都有同名文件：取最近修改的一份', async () => {
    const wt1 = join(repo, '.claude', 'worktrees', 'older');
    const wt2 = join(repo, '.claude', 'worktrees', 'newer');
    attachWorktree(repo, 'older', wt1);
    attachWorktree(repo, 'newer', wt2);
    writeFileSync(join(wt1, 'plan.md'), 'old');
    writeFileSync(join(wt2, 'plan.md'), 'new');
    utimesSync(join(wt1, 'plan.md'), new Date(1_000_000), new Date(1_000_000));
    utimesSync(join(wt2, 'plan.md'), new Date(2_000_000), new Date(2_000_000));

    const f = await makeService().read(repo, 'plan.md');
    expect(f.path).toBe(join(wt2, 'plan.md'));
  });

  test('外部 linked worktree（如 ~/.codex/worktrees）：双向校验后主仓会话可直接访问与回退，但不放宽 ..', async () => {
    const codexWt = join(osHome, '.codex', 'worktrees', 'ab12', 'repo');
    attachWorktree(repo, 'codex-ab12', codexWt);
    mkdirSync(join(codexWt, 'docs'), { recursive: true });
    writeFileSync(join(codexWt, 'docs', 'codex.md'), '# Codex WT\n');
    writeFileSync(join(codexWt, '.env'), 'SECRET=1');

    const files = makeService();
    // 绝对路径直接可读
    const direct = await files.read(repo, join(codexWt, 'docs', 'codex.md'));
    expect(direct.path).toBe(join(codexWt, 'docs', 'codex.md'));
    // 相对路径回退命中
    const rel = await files.read(repo, 'docs/codex.md');
    expect(rel.path).toBe(join(codexWt, 'docs', 'codex.md'));
    // 密钥类文件与上级目录仍然拒绝
    expect(await errCode(files.read(repo, join(codexWt, '.env')))).toBe('denied:sensitive');
    expect(await errCode(files.list(repo, '..'))).toBe('denied:out_of_scope');
    expect(await errCode(files.read(repo, join(outside, 'secret.md')))).toBe('denied:out_of_scope');
  });

  test('安全边界：cwd 是子目录且仓库根未受信任时，不借 worktree 扩大到兄弟目录', async () => {
    const sub = join(repo, 'apps', 'web');
    mkdirSync(sub, { recursive: true });
    const wt = join(osHome, '.codex', 'worktrees', 'xy99', 'repo');
    attachWorktree(repo, 'xy99', wt);
    writeFileSync(join(wt, 'secret-sibling.md'), 'nope');

    const files = makeService();
    expect(await errCode(files.read(sub, join(wt, 'secret-sibling.md')))).toBe('denied:out_of_scope');
    expect(await errCode(files.read(sub, 'secret-sibling.md'))).toBe('not_found:-');
  });

  test('worktree 内符号链接逃逸到范围外：回退跳过、不泄露', async () => {
    const wt = join(repo, '.claude', 'worktrees', 'feat-escape');
    attachWorktree(repo, 'feat-escape', wt);
    symlinkSync(join(outside, 'secret.md'), join(wt, 'leak.md'));

    const files = makeService();
    expect(await errCode(files.read(repo, 'leak.md'))).toBe('not_found:-');
    expect(await errCode(files.read(repo, join(wt, 'leak.md')))).toBe('denied:out_of_scope');
  });

  test('已合并删除的嵌套 worktree 路径：回退到主仓同名文件；worktree 仍在时不误回退', async () => {
    const files = makeService();
    writeFileSync(join(repo, 'docs', 'merged.md'), '# Merged\n');

    // worktree 已删：回退到主仓
    const gone = join(repo, '.claude', 'worktrees', 'removed-wt', 'docs', 'merged.md');
    const f = await files.read(repo, gone);
    expect(f.path).toBe(join(repo, 'docs', 'merged.md'));

    // worktree 仍在但里面刻意删了文件：不回退到主仓
    const aliveWt = join(repo, '.claude', 'worktrees', 'alive-wt');
    attachWorktree(repo, 'alive-wt', aliveWt);
    expect(await errCode(files.read(repo, join(aliveWt, 'docs', 'merged.md')))).toBe('not_found:-');
  });

  test('会话 cwd 本身是 worktree：未信任主仓时不越界；信任主仓后可回退读主仓独有文件（如 .margin）', async () => {
    const wt = join(repo, '.claude', 'worktrees', 'feat-b');
    attachWorktree(repo, 'feat-b', wt);
    mkdirSync(join(repo, '.margin', 'tasks', 't1'), { recursive: true });
    writeFileSync(join(repo, '.margin', 'tasks', 't1', 'README.md'), '# Task\n');

    // 未信任主仓：上级拒绝，相对路径找不到
    const untrusted = makeService();
    expect(await errCode(untrusted.list(wt, '..'))).toBe('denied:out_of_scope');
    expect(await errCode(untrusted.read(wt, '.margin/tasks/t1/README.md'))).toBe('not_found:-');

    // 主仓已在信任目录中：相对路径可回退命中主仓
    const trusted = makeService({ trusted: [repo] });
    const hit = await trusted.read(wt, '.margin/tasks/t1/README.md');
    expect(hit.path).toBe(join(repo, '.margin', 'tasks', 't1', 'README.md'));
  });

  test('会话 cwd 对应的嵌套 worktree 已被删且父目录受信任：相对路径回退到主仓', async () => {
    const deletedWtCwd = join(repo, '.claude', 'worktrees', 'old-wt');
    const trusted = makeService({ trusted: [join(osHome, 'workspace')] });
    const hit = await trusted.read(deletedWtCwd, 'README.md');
    expect(hit.path).toBe(join(repo, 'README.md'));

    // 未信任父目录时绝不扩大范围
    const untrusted = makeService();
    expect(await errCode(untrusted.read(deletedWtCwd, 'README.md'))).toBe('denied:out_of_scope');
  });
});
