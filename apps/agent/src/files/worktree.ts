/**
 * Git worktree 探测与回退路径计算（只读文件系统，不起 git 子进程）。
 *
 * ## 为什么需要它
 *
 * 会话常常在主仓库根目录（如 `/repo`）启动，随后在 worktree（如 `/repo/.claude/worktrees/feat-x`
 * 或 `~/.codex/worktrees/<id>/repo`）里新建 / 修改文件，回复里继续写相对路径 `docs/plan.md`。
 * 按会话 cwd 直接找会报 `not_found`（文件不存在）。反过来，worktree 合并删除后，旧消息里的
 * `/repo/.claude/worktrees/feat-x/docs/plan.md` 也可能已经回到主仓库 `/repo/docs/plan.md`。
 *
 * ## 安全约束
 *
 * 绝不盲信 `.git/worktrees/<name>/gitdir` 里写的任意路径（恶意仓库可能伪造指向 `/etc` 的条目）：
 * 每个 linked worktree 都做**双向校验**：
 * 1. `<commonGitDir>/worktrees/<name>/gitdir` 指向 `<wt>/.git`；
 * 2. `<wt>/.git` 必须是普通文件（不是符号链接），其 `gitdir:` 经 `realpath` 解析后必须指回同一个
 *    `<commonGitDir>/worktrees/<name>`；
 * 3. 调用方仍须走 `FileAccess` 的密钥类路径、根目录与符号链接校验。
 */
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

/** 向上找 `.git` 的最大层数 */
const MAX_WALK_UP = 64;
/** 单个仓库最多扫描的 linked worktree 数量 */
const MAX_WORKTREES = 64;
/** `.git` / `gitdir` / `commondir` 文本文件的读取上限（避免读到大文件） */
const GIT_FILE_MAX_BYTES = 8192;

const GITDIR_LINE = /^gitdir:\s*(.+)$/m;
/** 常见嵌套 worktree 目录模式（用于识别已被清理的 worktree 路径） */
const NESTED_WORKTREE_REL = /^(\.claude\/worktrees|\.worktrees)\/([^/]+)(?:\/(.+))?$/;
const NESTED_WORKTREE_ABS = /^(\/.+?)\/(?:\.claude\/worktrees|\.worktrees)\/[^/]+(?:\/(.*))?$/;

export interface WorktreeDir {
  /** 字面路径（resolve 过） */
  path: string;
  /** realpath */
  real: string;
}

export interface GitWorktreeInfo {
  /** cwd 所在工作树根（主仓库或当前 worktree） */
  repoRoot: string;
  repoReal: string;
  /** cwd 相对 repoRoot 的子路径（`''` 表示 cwd 就是 repoRoot） */
  cwdRel: string;
  /** cwd 所在工作树本身是不是 linked worktree */
  isWorktree: boolean;
  /** 主仓库根（commonGitDir 形如 `<main>/.git` 时存在） */
  mainRoot?: WorktreeDir;
  /** 经双向校验的其他 linked worktree（不含 repoRoot 自身） */
  worktrees: WorktreeDir[];
}

async function readSmallFile(path: string): Promise<string | undefined> {
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.size > GIT_FILE_MAX_BYTES) return undefined;
    return await readFile(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** 解析 `.git` 文件里的 `gitdir: ...` */
async function readGitDirPointer(dotGitFile: string, baseDir: string): Promise<string | undefined> {
  const text = await readSmallFile(dotGitFile);
  if (text === undefined) return undefined;
  const match = GITDIR_LINE.exec(text);
  if (match === null) return undefined;
  const raw = match[1]!.trim();
  return raw === '' ? undefined : resolve(baseDir, raw);
}

/** 向上查找 cwd 所属的 git 仓库与 commonGitDir */
async function findGitRepo(
  cwd: string,
): Promise<{ repoRoot: string; repoReal: string; commonGitDir: string; isWorktree: boolean } | undefined> {
  let dir = resolve(cwd);
  for (let i = 0; i < MAX_WALK_UP; i++) {
    const dotGit = join(dir, '.git');
    const st = await lstat(dotGit).catch(() => undefined);
    if (st !== undefined) {
      if (st.isDirectory()) {
        const [repoReal, commonGitDir] = await Promise.all([
          realpath(dir).catch(() => undefined),
          realpath(dotGit).catch(() => undefined),
        ]);
        if (repoReal !== undefined && commonGitDir !== undefined) {
          return { repoRoot: dir, repoReal, commonGitDir, isWorktree: false };
        }
        return undefined;
      }
      if (st.isFile()) {
        const gitDir = await readGitDirPointer(dotGit, dir);
        if (gitDir === undefined) return undefined;
        const commonText = await readSmallFile(join(gitDir, 'commondir'));
        const commonCandidate = commonText === undefined || commonText.trim() === '' ? gitDir : resolve(gitDir, commonText.trim());
        const [repoReal, commonGitDir] = await Promise.all([
          realpath(dir).catch(() => undefined),
          realpath(commonCandidate).catch(() => undefined),
        ]);
        if (repoReal !== undefined && commonGitDir !== undefined) {
          return { repoRoot: dir, repoReal, commonGitDir, isWorktree: true };
        }
        return undefined;
      }
      // `.git` 是符号链接等异常类型：不采信
      return undefined;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/**
 * 扫描 `<commonGitDir>/worktrees/` 下所有**双向校验通过**的 linked worktree。
 * 排除 `excludeReal`（调用方当前所在的 repoReal）并按 realpath 去重。
 */
async function listVerifiedWorktrees(commonGitDir: string, excludeReal: string): Promise<WorktreeDir[]> {
  const worktreesDir = join(commonGitDir, 'worktrees');
  const names = await readdir(worktreesDir).catch(() => undefined);
  if (names === undefined || names.length === 0) return [];

  const out: WorktreeDir[] = [];
  const seen = new Set<string>([excludeReal]);
  for (const name of names.slice(0, MAX_WORKTREES)) {
    const entryDir = join(worktreesDir, name);
    const entryReal = await realpath(entryDir).catch(() => undefined);
    if (entryReal === undefined) continue;
    const gitdirText = await readSmallFile(join(entryReal, 'gitdir'));
    if (gitdirText === undefined) continue;
    const rawTarget = gitdirText.trim();
    if (rawTarget === '') continue;
    const wtGitFile = resolve(entryReal, rawTarget);
    const wtDir = dirname(wtGitFile);

    // 双向校验：<wt>/.git 必须是普通文件且指向同一个 worktrees/<name>
    const backTarget = await readGitDirPointer(wtGitFile, wtDir);
    if (backTarget === undefined) continue;
    const backReal = await realpath(backTarget).catch(() => undefined);
    if (backReal !== entryReal) continue;

    const wtReal = await realpath(wtDir).catch(() => undefined);
    if (wtReal === undefined || wtReal === '/' || seen.has(wtReal)) continue;
    const wtStat = await stat(wtReal).catch(() => undefined);
    if (wtStat === undefined || !wtStat.isDirectory()) continue;

    seen.add(wtReal);
    out.push({ path: resolve(wtDir), real: wtReal });
  }
  return out;
}

/**
 * 探测 `cwd` 所在 git 仓库及其所有经双向校验的 linked worktree。
 * `cwd` 不存在或不在 git 仓库里时返回 `undefined`。
 */
export async function discoverGitWorktrees(cwd: string): Promise<GitWorktreeInfo | undefined> {
  const cwdReal = await realpath(cwd).catch(() => undefined);
  if (cwdReal === undefined) return undefined;
  const repo = await findGitRepo(cwd);
  if (repo === undefined) return undefined;

  const rel = relative(repo.repoReal, cwdReal);
  const cwdRel = rel === '.' || rel.startsWith('..') || isAbsolute(rel) ? '' : rel;

  let mainRoot: WorktreeDir | undefined;
  if (basename(repo.commonGitDir) === '.git') {
    const mainPath = dirname(repo.commonGitDir);
    const mainReal = await realpath(mainPath).catch(() => undefined);
    if (mainReal !== undefined && mainReal !== '/') {
      const mainStat = await stat(mainReal).catch(() => undefined);
      if (mainStat?.isDirectory() === true) {
        mainRoot = { path: resolve(mainPath), real: mainReal };
      }
    }
  }

  const worktrees = await listVerifiedWorktrees(repo.commonGitDir, repo.repoReal);
  return {
    repoRoot: repo.repoRoot,
    repoReal: repo.repoReal,
    cwdRel,
    isWorktree: repo.isWorktree,
    ...(mainRoot === undefined ? {} : { mainRoot }),
    worktrees,
  };
}

/**
 * 识别已被删除的嵌套 worktree 路径（`<repo>/.claude/worktrees/<name>/<rel>` 或 `<repo>/.worktrees/<name>/<rel>`）。
 * 仅当该 worktree 目录本身已不存在时返回其内部相对路径 `<rel>`；worktree 仍在时返回 `undefined`
 * （不把 worktree 里刻意删除的文件误映射回主仓库）。
 */
export async function deletedNestedWorktreeRel(absPath: string, repoRoot: string): Promise<string | undefined> {
  const rel = relative(repoRoot, absPath);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return undefined;
  const match = NESTED_WORKTREE_REL.exec(rel);
  if (match === null || match[3] === undefined || match[3] === '') return undefined;
  const wtDir = join(repoRoot, match[1]!, match[2]!);
  const exists = await lstat(wtDir).then(() => true, () => false);
  return exists ? undefined : match[3];
}

/**
 * 已被删除的 worktree `cwd`（如 `/repo/.claude/worktrees/feat-x`）→ 推断主仓库根与子路径。
 * 调用方必须校验返回的主仓库已在允许的 roots 范围内，绝不借此扩大范围。
 */
export function parseDeletedWorktreeCwd(cwd: string): { mainRoot: string; subRel: string } | undefined {
  const match = NESTED_WORKTREE_ABS.exec(resolve(cwd));
  if (match === null) return undefined;
  return { mainRoot: match[1]!, subRel: match[2] ?? '' };
}
