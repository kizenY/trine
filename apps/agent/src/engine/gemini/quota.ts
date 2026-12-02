/**
 * Gemini（agy）账号级订阅限额（5h / 1w）：通过 agy 官方公开的 `--settings` + `statusLine`
 * 机制临时启动一次无对话 TUI（PTY），拿到官方 JSON 里的 `quota` 字段后立刻退出。
 *
 * - 不发消息、不调模型、不落盘空会话（实测 conversation_id 为空），耗时约 2~3 秒；
 * - 临时目录独立创建（0700），输出路径通过环境变量传入，不拼进 shell 字符串；
 * - 解析规则：`remaining_fraction`（剩余比例 0..1）→ Trine 的已用百分比 `0..100`；
 *   未激活窗口（`reset_in_seconds <= 0` 或 epoch 0）不填 `resetsAt`；`gemini-*` 作为主窗口
 *   不带桶名（直接显示 5h / 1w），其他桶（如 `3p-*`）仅在已产生消耗或无主窗口时附上。
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EngineRateWindow } from '@trine/core';
import { agyEnv } from './acp.ts';

const PROBE_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 150;
const KILL_GRACE_MS = 1_500;
/** Unix epoch 0（1970-01-01）附近视为未激活的占位时间 */
const MIN_VALID_RESET_MS = 86_400_000;

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface ParsedBucketKey {
  prefix: string;
  durationMins: number | undefined;
}

/** `gemini-5h` → `{ prefix: 'gemini', durationMins: 300 }`；`3p-weekly` → `{ prefix: '3p', durationMins: 10080 }` */
function parseBucketKey(key: string): ParsedBucketKey {
  const lower = key.toLowerCase();
  if (lower.endsWith('-weekly')) return { prefix: key.slice(0, -7), durationMins: 10_080 };
  if (lower.endsWith('-daily')) return { prefix: key.slice(0, -6), durationMins: 1_440 };
  const match = /-(\d+)([mhdw])$/i.exec(key);
  if (match !== null) {
    const n = Number(match[1]);
    const unit = match[2]!.toLowerCase();
    const mult = unit === 'm' ? 1 : unit === 'h' ? 60 : unit === 'd' ? 1_440 : 10_080;
    const durationMins = Number.isInteger(n) && n > 0 ? n * mult : undefined;
    return { prefix: key.slice(0, match.index), durationMins };
  }
  return { prefix: key, durationMins: undefined };
}

function bucketLabel(prefix: string): string | undefined {
  const clean = prefix.trim();
  if (clean === '' || clean.toLowerCase() === 'gemini') return undefined;
  if (clean.toLowerCase() === '3p') return '3P';
  return clean.slice(0, 64);
}

/**
 * agy `statusLine` JSON 的 `quota` 对象 → `EngineRateWindow[]`。
 * 无效、已禁用或缺失 `remaining_fraction` 的条目跳过。
 */
export function quotaToWindows(quota: unknown, now = Date.now()): EngineRateWindow[] {
  if (!isRecord(quota)) return [];
  interface Entry {
    primary: boolean;
    bucketSort: string;
    window: EngineRateWindow;
  }
  const entries: Entry[] = [];
  for (const [id, raw] of Object.entries(quota)) {
    if (!isRecord(raw) || raw['disabled'] === true) continue;
    const rem = raw['remaining_fraction'];
    if (typeof rem !== 'number' || !Number.isFinite(rem)) continue;
    const percent = Math.round(Math.min(100, Math.max(0, (1 - rem) * 100)) * 100) / 100;
    const resetIn = raw['reset_in_seconds'];
    let resetsAt: number | undefined;
    if (!(typeof resetIn === 'number' && resetIn <= 0)) {
      const resetTime = raw['reset_time'];
      const parsed = typeof resetTime === 'string' ? Date.parse(resetTime) : NaN;
      if (Number.isFinite(parsed) && parsed > MIN_VALID_RESET_MS) {
        resetsAt = parsed;
      } else if (typeof resetIn === 'number' && Number.isFinite(resetIn) && resetIn > 0) {
        resetsAt = now + Math.round(resetIn * 1000);
      }
    }
    const { prefix, durationMins } = parseBucketKey(id);
    const bucket = bucketLabel(prefix);
    const primary = bucket === undefined;
    entries.push({
      primary,
      bucketSort: bucket ?? '',
      window: {
        id: id.slice(0, 64),
        percent,
        ...(bucket === undefined ? {} : { bucket }),
        ...(durationMins === undefined ? {} : { durationMins }),
        ...(resetsAt === undefined ? {} : { resetsAt }),
      },
    });
  }
  const hasPrimary = entries.some((e) => e.primary);
  const filtered = hasPrimary
    ? entries.filter((e) => e.primary || e.window.percent > 0 || e.window.resetsAt !== undefined)
    : entries;
  filtered.sort((a, b) => {
    if (a.primary !== b.primary) return a.primary ? -1 : 1;
    if (a.bucketSort !== b.bucketSort) return a.bucketSort.localeCompare(b.bucketSort);
    return (a.window.durationMins ?? Number.MAX_SAFE_INTEGER) - (b.window.durationMins ?? Number.MAX_SAFE_INTEGER);
  });
  return filtered.slice(0, 16).map((e) => e.window);
}

/** 从 statusLine 输出的多行 JSONL 中提取最新一份非空 `quota` */
export function parseQuotaFromJsonl(raw: string, now = Date.now()): EngineRateWindow[] | undefined {
  let latest: EngineRateWindow[] | undefined;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const payload = JSON.parse(trimmed) as unknown;
      if (!isRecord(payload) || !isRecord(payload['quota'])) continue;
      if (Object.keys(payload['quota']).length === 0) continue;
      const windows = quotaToWindows(payload['quota'], now);
      if (windows.length > 0) latest = windows;
    } catch {
      // 可能正在写入半行，等下一轮轮询
    }
  }
  return latest;
}

export interface ProbeQuotaOptions {
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  signal?: AbortSignal;
}

const STATUSLINE_CAPTURE_CMD = 'cat >> "$TRINE_QUOTA_OUT"; printf "\\n" >> "$TRINE_QUOTA_OUT"';

/**
 * 经 agy 官方 `--settings` + `statusLine` 探测一次账号配额。
 * 拿不到或超时返回 undefined（不抛，不影响引擎可用性）。
 */
export async function probeAgyQuota(bin: string, options: ProbeQuotaOptions = {}): Promise<EngineRateWindow[] | undefined> {
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const pollMs = options.pollMs ?? POLL_INTERVAL_MS;
  const now = options.now ?? Date.now;
  if (options.signal?.aborted) return undefined;

  const dir = await mkdtemp(join(tmpdir(), 'trine-agy-quota-'));
  const outPath = join(dir, 'status.jsonl');
  const settings = JSON.stringify({
    statusLine: { type: 'command', command: STATUSLINE_CAPTURE_CMD, enabled: true },
  });

  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let exited = false;
  const killProc = (): void => {
    if (proc === undefined || exited) return;
    try {
      proc.kill('SIGTERM');
    } catch {
      // 进程可能已退出
    }
  };
  const onAbort = (): void => killProc();
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    proc = Bun.spawn([bin, '--settings', settings], {
      cwd: dir,
      // 交互模式启动会触发 agy 自更新：关掉，更新只走 trine 的 agy update
      env: agyEnv({ TRINE_QUOTA_OUT: outPath }),
      terminal: {
        cols: 80,
        rows: 24,
        data() {
          // 忽略 TUI 输出，仅保留 PTY 让 agy 触发 statusLine
        },
      },
    });
    void proc.exited.then(() => {
      exited = true;
    });

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !options.signal?.aborted) {
      const content = await readFile(outPath, 'utf8').catch(() => '');
      if (content !== '') {
        const windows = parseQuotaFromJsonl(content, now());
        if (windows !== undefined) return windows;
      }
      if (exited) break;
      await Bun.sleep(pollMs);
    }
    // 退出前最后读一次，防止进程刚写完就退出
    const finalContent = await readFile(outPath, 'utf8').catch(() => '');
    return finalContent === '' ? undefined : parseQuotaFromJsonl(finalContent, now());
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    killProc();
    if (proc !== undefined && !exited) {
      await Promise.race([
        proc.exited,
        Bun.sleep(KILL_GRACE_MS).then(() => {
          try {
            proc?.kill('SIGKILL');
          } catch {
            // 忽略
          }
        }),
      ]);
    }
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
