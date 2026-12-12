/**
 * agent 本地状态持久化：`~/.trine/state.json`。
 *
 * 存三样东西（方案 §4b）：
 * - `outSeq`  ——出站 seq 每 scope 的最后已用值（EventEmitter 是内存态，重启即归 1，
 *   服务端会以 seq_not_monotonic 拒收整条流的后续帧）；
 * - `inCursors`——入站游标（AgentNode.cursors 快照；重启后据此逐流 sync.request，
 *   并让重放防护不清零）；
 * - `sessions` ——每个会话的 {cwd, model, permissionMode}（重启后远端再发消息时
 *   能 resume，不必先 listSessions 慢查）。
 *
 * ## 这是快路径，不是正确性依赖
 *
 * 文件丢了 / 坏了 / machineId 对不上 → 一律当作空状态 + warn，**不阻止启动**：
 * - outSeq 起点错了会被服务端 relay.reject{expectedAfter} 纠正（outbox.ts 自愈）；
 * - inCursors 空了只是多补发一轮、重放防护回到进程起点（回退方向只多丢重放帧）；
 * - sessions 空了退化为 metaOf / listSessions 兜底。
 * 因此恢复时 outSeq 还会额外 +RESTART_GAP：只为省掉大概率会发生的那一次
 * reject 往返（进程崩溃时 debounce 里那 ≤300ms 的几帧没落盘），起点偏高在协议上
 * 只是子流跳号，无害。
 *
 * ## 主文件损坏 → 退到 `.bak`
 *
 * 2026-12-12 实测到一次 `state.json` 被写成非法 JSON（启动日志：
 * `状态文件损坏`），整份 sessions 参数随之清空：所有会话的 permissionMode /
 * effort 退回默认，各端看到的设置不一致。outSeq / inCursors 能自愈，但会话
 * 设置不能——所以每次**会话参数变化**的落盘同时更新一份 `state.json.bak`：
 * 主文件解析失败时先把坏文件另存为 `state.json.corrupt-<时间戳>`（留作
 * 现场），再从备份恢复；恢复出来的内容立即写回主文件。启动成功时也刷新
 * 一次备份，覆盖「升级前没有备份」的老状态。
 *
 * 主文件**不存在**不恢复备份：那是用户主动重置（写盘是 tmp+rename，正常
 * 路径丢不了主文件），此时连备份一起清掉，免得重置被备份偷偷撤销。
 *
 * ## 写策略
 *
 * debounce ≤300ms 合并写（assistant.delta 期间每帧都动 outSeq，逐帧落盘会把
 * 磁盘打成瓶颈）；`flush()` 立即写（退出路径）；不 fsync。tmp+rename、0600——
 * 里面有 cwd 绝对路径，泄露面在 0600 下可接受（方案明写）。
 */
import { randomBytes } from 'node:crypto';
import { copyFile, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { PermissionModeSchema } from '@trine/core';
import type { SeqScope } from '../bridge/types.ts';

/** 恢复出站 seq 时额外跳过的余量（见文件头「快路径」） */
export const RESTART_GAP = 100;
/** 合并写的窗口 */
export const STATE_WRITE_DEBOUNCE_MS = 300;
/** 会话参数变化时同步写的主文件备份后缀（见文件头「主文件损坏」） */
export const STATE_BACKUP_SUFFIX = '.bak';

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

export const SessionParamsSchema = z.object({
  cwd: z.string().min(1),
  model: z.string().min(1),
  permissionMode: PermissionModeSchema,
  /**
   * 是否已经发过消息（SDK 侧因此有转录可 resume）。省略视为 true——历史会话
   * 都是从 listSessions 查来的、必然有转录；只有本进程 session.create 出来、
   * 还没发过第一条消息的会话是 false。对没有转录的会话 resume 会让 SDK 找不到
   * 会话，所以 resume 与否要看它。
   */
  started: z.boolean().optional(),
  /** 引擎；省略 = Claude Code。旧版 agent 回滚时会 strip 掉，不影响解析 */
  engine: z.string().min(1).optional(),
  /** 非 Claude 引擎的权限模式；permissionMode 是它的近似值 */
  engineMode: z.string().min(1).optional(),
  /** 推理强度；省略 = 跟随引擎自己的配置 */
  effort: z.string().min(1).optional(),
});
export type SessionParams = z.infer<typeof SessionParamsSchema>;
export type RewindPoint = z.infer<typeof RewindPointSchema>;

const SeqMapSchema = z.record(z.string(), z.number().int().nonnegative());

/**
 * 待生效的对话截断点（回退对话后、下一条消息之前；见 bridge/session.ts「回退」）。
 * 必须落盘：CLI 只在新分支写出消息后才记住截断，agent 重启 / 空闲回收后若不带上，
 * 下次 resume 会回到回退前的长链。
 */
export const RewindPointSchema = z.object({
  resumeAt: z.string().min(1),
  dropFrom: z.string().min(1),
});

export const AgentStateFileSchema = z.object({
  v: z.literal(1),
  /** 与 identity.machineId 绑定：换了身份的旧状态文件不能沿用 */
  machineId: z.string().min(1),
  /** scope key（会话 sessionId；机器级空串）→ 最后已用 seq */
  outSeq: SeqMapSchema,
  /** SeqCursors.snapshot() 原样：key 含 NUL 分隔符 */
  inCursors: SeqMapSchema,
  sessions: z.record(z.string(), SessionParamsSchema),
  /** sessionId → 待生效的截断点（加法字段，省略 = 没有） */
  rewinds: z.record(z.string(), RewindPointSchema).optional(),
});
export type AgentStateFile = z.infer<typeof AgentStateFileSchema>;

/** 机器级 scope 在 outSeq 里的键（与 emitter.ts 的 MACHINE_SCOPE_KEY 一致） */
const MACHINE_SCOPE_KEY = '';

export interface AgentStateOptions {
  path: string;
  machineId: string;
  log?: (line: string) => void;
  debounceMs?: number;
}

export class AgentState {
  readonly #path: string;
  readonly #log: (line: string) => void;
  readonly #debounceMs: number;
  #data: AgentStateFile;
  #dirty = false;
  #timer: ReturnType<typeof setTimeout> | undefined = undefined;
  /**
   * 会话参数（或截断点）改过：下一次落盘的同时刷新 `.bak`。
   * outSeq / inCursors 每 300ms 都会变，那些不值得备份（丢了能自愈），
   * 只有靠不回来的设置才需要。
   */
  #backupDirty = false;
  /** 本次启动时主文件损坏（备份恢复或空状态） */
  readonly #corrupted: boolean;
  /** 串行化写盘：上一次还没写完就不开始下一次，避免 tmp 文件互相覆盖 */
  #writing: Promise<void> = Promise.resolve();

  private constructor(options: AgentStateOptions, data: AgentStateFile, corrupted = false) {
    this.#path = options.path;
    this.#log = options.log ?? (() => {});
    this.#debounceMs = options.debounceMs ?? STATE_WRITE_DEBOUNCE_MS;
    this.#data = data;
    this.#corrupted = corrupted;
  }

  /**
   * 本次启动是否遇到过主文件损坏。router 用它决定「从转录恢复设置」时
   * 是否也接受 bypassPermissions——正常状态下没见过的外部会话，宁可按
   * default 起（bypass 要用户两击确认），但已知状态丢失时恢复用户自己的设置。
   */
  get recoveredFromCorruption(): boolean {
    return this.#corrupted;
  }

  /**
   * 读盘装载。不存在 / 损坏 / machineId 不符 → 空状态 + warn（见文件头）。
   *
   * 主文件解析失败时：坏文件另存为 `state.json.corrupt-<时间戳>` 留现场，
   * 再试 `.bak`（只接受同一 machineId）；从备份恢复出来的内容立即写回
   * 主文件。装载成功也刷新一次 `.bak`，让「升级前没有备份」的老状态有一份。
   */
  static async load(options: AgentStateOptions): Promise<AgentState> {
    const log = options.log ?? (() => {});
    const empty = emptyState(options.machineId);
    const backupPath = `${options.path}${STATE_BACKUP_SUFFIX}`;
    let missing = false;
    const mainRaw = await readFile(options.path, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') missing = true;
      else log(`[state] 读取失败，按空状态启动：${(err as Error).message}`);
      return undefined;
    });
    if (mainRaw !== undefined) {
      const read = readState(mainRaw, options.machineId);
      if (read.kind === 'ok') {
        const state = new AgentState(options, read.data);
        // 启动时刷新备份（写失败不阻止启动；下次参数变化还会再写）
        await writeAtomic(backupPath, JSON.stringify(read.data, null, 2)).catch((err: unknown) =>
          log(`[state] 写备份失败：${(err as Error).message}`),
        );
        return state;
      }
      if (read.kind === 'foreign') {
        log(
          `[state] 状态文件属于另一台机器（${read.machineId} ≠ ${options.machineId}），忽略`,
        );
        return new AgentState(options, empty);
      }
      log(
        `[state] 状态文件损坏，尝试从备份恢复（无备份则空状态启动，出站 seq 由服务端 reject 纠正）：${read.error}`,
      );
      await preserveCorrupt(options.path).catch((err: unknown) =>
        log(`[state] 另存损坏文件失败：${(err as Error).message}`),
      );
      // 只有「主文件在、但坏了」才退备份。主文件不存在视为用户主动重置
      // （写盘是 tmp+rename，正常路径不会丢主文件），此时连备份一起清掉，
      // 否则重置之后一次损坏又会把旧状态复活。
      const backupRaw = await readFile(backupPath, 'utf8').catch(() => undefined);
      const backup = backupRaw === undefined ? undefined : readState(backupRaw, options.machineId);
      if (backup?.kind === 'ok') {
        log('[state] 已从备份 state.json.bak 恢复');
        // 主文件还是坏的：把恢复出来的内容写回去，下次启动不必再靠备份
        await writeAtomic(options.path, backupRaw!).catch((err: unknown) =>
          log(`[state] 恢复后写回主文件失败：${(err as Error).message}`),
        );
        return new AgentState(options, backup.data, true);
      }
      return new AgentState(options, empty, true);
    }
    if (missing) {
      // 主文件不存在 = 主动重置：把旧备份也清掉（删除失败无所谓，下次损坏
      // 恢复前还会校验 machineId；正常重置后写新状态时也会覆盖它）
      await rm(backupPath, { force: true }).catch(() => undefined);
      return new AgentState(options, empty);
    }
    // 读取失败但文件可能还在（权限 / 被锁）：别当重置清备份，尽量用备份
    const backupRaw = await readFile(backupPath, 'utf8').catch(() => undefined);
    const backup = backupRaw === undefined ? undefined : readState(backupRaw, options.machineId);
    if (backup?.kind === 'ok') {
      log('[state] 主文件读取失败，已从备份 state.json.bak 恢复');
      return new AgentState(options, backup.data, true);
    }
    return new AgentState(options, empty);
  }

  /** 是否有尚未落盘的改动（测试用） */
  get dirty(): boolean {
    return this.#dirty;
  }

  // -------------------------------------------------------------------------
  // 出站 seq
  // -------------------------------------------------------------------------

  /**
   * 给 `EventEmitter.restore()` 用的起点：每 scope = 最后已用 + 1 + RESTART_GAP。
   * emitter 的快照语义是「下一个待分配」，这里算好再交出去，调用方不必自己加减。
   */
  outSeqForRestore(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [key, last] of Object.entries(this.#data.outSeq)) {
      out[key] = last + 1 + RESTART_GAP;
    }
    return out;
  }

  /** 记一帧已用的出站 seq（只进不退） */
  noteOutSeq(scope: SeqScope, seq: number): void {
    const key = scope ?? MACHINE_SCOPE_KEY;
    const last = this.#data.outSeq[key];
    if (last !== undefined && seq <= last) return;
    this.#data.outSeq[key] = seq;
    this.#markDirty();
  }

  // -------------------------------------------------------------------------
  // 入站游标
  // -------------------------------------------------------------------------

  /** 给 `SeqCursors.restore()` 用（原样） */
  inCursorsForRestore(): Record<string, number> {
    return { ...this.#data.inCursors };
  }

  /** 整份替换入站游标快照（AgentNode.cursors.snapshot() 的产物） */
  setInCursors(snapshot: Record<string, number>): void {
    this.#data.inCursors = { ...snapshot };
    this.#markDirty();
  }

  // -------------------------------------------------------------------------
  // 会话参数
  // -------------------------------------------------------------------------

  get sessions(): Readonly<Record<string, SessionParams>> {
    return this.#data.sessions;
  }

  sessionParams(sessionId: string): SessionParams | undefined {
    return this.#data.sessions[sessionId];
  }

  rememberSession(sessionId: string, params: SessionParams): void {
    const previous = this.#data.sessions[sessionId];
    if (
      previous !== undefined &&
      previous.cwd === params.cwd &&
      previous.model === params.model &&
      previous.permissionMode === params.permissionMode &&
      previous.started === params.started &&
      previous.engine === params.engine &&
      previous.engineMode === params.engineMode &&
      previous.effort === params.effort
    ) {
      return;
    }
    this.#data.sessions[sessionId] = { ...params };
    this.#backupDirty = true;
    this.#markDirty();
  }

  /** 部分更新（setModel / setPermissionMode / setCwd 之后） */
  updateSession(sessionId: string, patch: Partial<SessionParams>): void {
    const current = this.#data.sessions[sessionId];
    if (current === undefined) return;
    this.rememberSession(sessionId, { ...current, ...patch });
  }

  /**
   * 永久删除会话时移除它的参数（session.delete 级联清理，评审 B4）。
   * 不动 outSeq / inCursors：seq 计数保守保留（与 emitter 不 dropScope 同取向，
   * D10），墓碑会挡住后续指向它的帧。
   */
  forgetSession(sessionId: string): void {
    this.setPendingRewind(sessionId, undefined);
    if (!Object.hasOwn(this.#data.sessions, sessionId)) return;
    delete this.#data.sessions[sessionId];
    this.#backupDirty = true;
    this.#markDirty();
  }

  // -------------------------------------------------------------------------
  // 待生效的对话截断点
  // -------------------------------------------------------------------------

  pendingRewind(sessionId: string): RewindPoint | undefined {
    const rewinds = this.#data.rewinds;
    return rewinds !== undefined && Object.hasOwn(rewinds, sessionId) ? rewinds[sessionId] : undefined;
  }

  /** 记下 / 清掉（undefined）截断点 */
  setPendingRewind(sessionId: string, point: RewindPoint | undefined): void {
    const current = this.pendingRewind(sessionId);
    if (point === undefined) {
      if (current === undefined) return;
      const { [sessionId]: _gone, ...rest } = this.#data.rewinds ?? {};
      if (Object.keys(rest).length === 0) delete this.#data.rewinds;
      else this.#data.rewinds = rest;
    } else {
      if (current?.resumeAt === point.resumeAt && current.dropFrom === point.dropFrom) return;
      this.#data.rewinds = { ...this.#data.rewinds, [sessionId]: { ...point } };
    }
    this.#backupDirty = true;
    this.#markDirty();
  }

  // -------------------------------------------------------------------------
  // 落盘
  // -------------------------------------------------------------------------

  /** 立即落盘（退出路径）；没有改动时不写 */
  async flush(): Promise<void> {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    if (this.#dirty) this.#enqueueWrite();
    await this.#writing;
  }

  #markDirty(): void {
    this.#dirty = true;
    if (this.#timer !== undefined) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#enqueueWrite();
    }, this.#debounceMs);
    // 不拖住进程退出：退出路径会显式 flush()
    (this.#timer as { unref?: () => void }).unref?.();
  }

  #enqueueWrite(): void {
    // 先复位 dirty 再序列化：写盘期间新来的改动会重新置脏、触发下一轮
    this.#dirty = false;
    const payload = JSON.stringify(this.#data, null, 2);
    // 备份与主文件写的是同一份快照；两个标记都在快照之后复位，
    // 写盘期间的新改动会重新置位、由下一轮写入带上
    const backup = this.#backupDirty;
    this.#backupDirty = false;
    this.#writing = this.#writing
      .then(async () => {
        await writeAtomic(this.#path, payload);
        if (!backup) return;
        try {
          await writeAtomic(`${this.#path}${STATE_BACKUP_SUFFIX}`, payload);
        } catch (err) {
          // 备份失败不影响主文件已落盘的事实：留痕，下一次参数变化再试
          this.#log(`[state] 写备份失败：${(err as Error).message}`);
          this.#backupDirty = true;
        }
      })
      .catch((err: unknown) => {
        // 写失败不致命（快路径），但要留痕；标回 dirty 让下一次改动再试
        this.#log(`[state] 落盘失败：${(err as Error).message}`);
        this.#dirty = true;
        if (backup) this.#backupDirty = true;
      });
  }
}

type ReadStateResult =
  | { kind: 'ok'; data: AgentStateFile }
  | { kind: 'foreign'; machineId: string }
  | { kind: 'invalid'; error: string };

/** 解析一份状态文本；区分「另一台机器」与「真损坏」（日志口径不同） */
function readState(raw: string, machineId: string): ReadStateResult {
  let parsed: AgentStateFile;
  try {
    parsed = AgentStateFileSchema.parse(JSON.parse(raw));
  } catch (err) {
    return { kind: 'invalid', error: (err as Error).message };
  }
  if (parsed.machineId !== machineId) return { kind: 'foreign', machineId: parsed.machineId };
  return { kind: 'ok', data: parsed };
}

/**
 * 主文件损坏时另存现场。用 copy 而不是 rename：主文件留在原处，
 * 下一次落盘会正常覆盖它；copy 失败也不影响启动。
 */
async function preserveCorrupt(path: string): Promise<void> {
  // 冒号在 Windows 文件名里非法：ISO 时间戳里的冒号换成短横线
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await copyFile(path, `${path}.corrupt-${stamp}`);
}

function emptyState(machineId: string): AgentStateFile {
  return { v: 1, machineId, outSeq: {}, inCursors: {}, sessions: {} };
}

/** tmp + rename + 0600，与 identity.ts 同一套手法 */
async function writeAtomic(path: string, payload: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: DIR_MODE });
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmp, payload, { mode: FILE_MODE });
  await chmod(tmp, FILE_MODE);
  await rename(tmp, path);
}
