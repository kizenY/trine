/**
 * 本机用量统计（usage-stats）：扫描 CC 转录里的 assistant usage，按自然日和模型汇总。
 *
 * 数据来源与口径：
 * - 转录：`~/.claude/projects/**\/*.jsonl` 中带 `message.model` + `message.usage` 的行；
 *   同一条 assistant 消息在转录里可能出现多次，按 `message.id`（缺省按时间+token）
 *   在每个文件的尾部去重。
 * - 费用：`~/.trine/pricing.json` 的价目表，逐请求按发生时刻套峰谷价（见 bridge/pricing.ts）；
 *   没配价目的模型只计 token，`unpricedRequests` 计数，costUsd 不包含它们。
 * - 增量索引：`{trineHome}/usage-stats-index.json` 按文件记录 offset 与贡献，每次请求
 *   最多扫描一小段预算（默认 1200ms），没扫完在 `scanning` / `pendingFiles` 里标明，
 *   下次请求从断点继续；文件被截断/重写时先扣掉旧贡献再重扫。
 * - 余额：只读 `{trineHome}/deepseek-usage-index.json` 里扩展缓存的 DeepSeek 余额，
 *   agent 不碰 API key、不发起网络请求。
 */
import { mkdir, open, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { MachineUsageStats, UsageBalance, UsageDay, UsageModel, UsageTokenStats } from '@trine/core';
import { costOfTokens, loadPriceTable, ratesFor, type PriceEntry, type PriceTable, type TokenCounts } from '../bridge/pricing.ts';

const INDEX_VERSION = 1;
const CHUNK = 1 << 20;
const TAIL_KEYS = 500;
const SCAN_DAYS = 35;
const WINDOW_DAYS = 30;
export const DEFAULT_SCAN_BUDGET_MS = 1200;

interface Bucket extends TokenCounts {
  requests: number;
  costUsd: number;
  unpricedRequests: number;
}

type ModelBuckets = Record<string, Bucket>;

interface FileIndex {
  size: number;
  mtimeMs: number;
  offset: number;
  tailKeys: string[];
  /** 该文件已计入 index.days 的贡献（截断重扫时从这里扣） */
  days: Record<string, ModelBuckets>;
}

interface UsageIndex {
  version: number;
  updatedAt: number;
  days: Record<string, ModelBuckets>;
  files: Record<string, FileIndex>;
  pending?: string[] | undefined;
}

export interface UsageStatsOptions {
  /** 转录根目录（默认 ~/.claude/projects） */
  projectsRoot: string;
  /** agent home（索引与余额缓存所在目录） */
  home: string;
  priceTable?: PriceTable | undefined;
  balancePath?: string | undefined;
  scanBudgetMs?: number | undefined;
  scanDays?: number | undefined;
  now?: (() => number) | undefined;
  log?: ((line: string) => void) | undefined;
}

interface ParsedRequest {
  key: string;
  ts: number;
  model: string;
  tokens: TokenCounts;
}

function emptyBucket(): Bucket {
  return { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, unpricedRequests: 0 };
}

function emptyIndex(): UsageIndex {
  return { version: INDEX_VERSION, updatedAt: 0, days: {}, files: {}, pending: undefined };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 本地自然日键 YYYY-MM-DD */
export function usageDayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 最近 count 天的日期键（旧→新，按本地日历日计算，避免夏令时跨日偏差） */
function recentDayKeys(nowMs: number, count: number): string[] {
  const base = new Date(nowMs);
  base.setHours(12, 0, 0, 0);
  const out: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const day = new Date(base);
    day.setDate(base.getDate() - i);
    out.push(usageDayKey(day.getTime()));
  }
  return out;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** 解析一行转录；不是带 usage 的模型回复返回 null */
export function parseUsageLine(line: string): ParsedRequest | null {
  if (!line.includes('"usage"') || !line.includes('"model"')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  const row = record(parsed);
  const message = record(row?.['message']);
  const usage = record(message?.['usage']);
  const model = message?.['model'];
  if (usage === undefined || typeof model !== 'string' || model === '' || model === '<synthetic>') return null;
  const tsRaw = row?.['timestamp'];
  const ts = typeof tsRaw === 'string' ? Date.parse(tsRaw) : Number.NaN;
  if (!Number.isFinite(ts)) return null;
  // 转录里常见 provider 前缀或大小写差异，只做 trim
  const cleanModel = model.trim().slice(0, 128);
  if (cleanModel === '' || cleanModel === '<synthetic>') return null;
  const tokens: TokenCounts = {
    input: num(usage['input_tokens']),
    output: num(usage['output_tokens']),
    cacheRead: num(usage['cache_read_input_tokens']),
    cacheWrite: num(usage['cache_creation_input_tokens']),
  };
  if (tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite <= 0) return null;
  const id = message?.['id'];
  const key =
    typeof id === 'string' && id !== ''
      ? `i:${id}`
      : `t:${tsRaw}|${tokens.input}|${tokens.output}|${tokens.cacheRead}|${tokens.cacheWrite}`;
  return { key, ts, model: cleanModel, tokens };
}

/** 按模型名找价目项：精确 → 忽略大小写 → 去掉 [1m] 等窗口后缀再匹配 */
function findPriceEntry(model: string, table: PriceTable): PriceEntry | undefined {
  const entries = Object.entries(table.models);
  const exact = entries.find(([name]) => name === model);
  if (exact !== undefined) return exact[1];
  const lower = model.toLowerCase();
  const ci = entries.find(([name]) => name.toLowerCase() === lower);
  if (ci !== undefined) return ci[1];
  const base = lower.split('[', 1)[0]!.trim();
  const baseMatch = entries.find(([name]) => name.toLowerCase().split('[', 1)[0]!.trim() === base);
  return baseMatch?.[1];
}

/** 单次请求的美元估价；没配价目返回 undefined */
export function priceRequest(
  model: string,
  ts: number,
  tokens: TokenCounts,
  table: PriceTable | undefined,
): number | undefined {
  if (table === undefined) return undefined;
  const entry = findPriceEntry(model, table);
  if (entry === undefined) return undefined;
  return costOfTokens(tokens, ratesFor(entry, ts, table));
}

function addToBucket(target: Bucket, source: Bucket, sign = 1): void {
  target.requests += sign * source.requests;
  target.input += sign * source.input;
  target.output += sign * source.output;
  target.cacheRead += sign * source.cacheRead;
  target.cacheWrite += sign * source.cacheWrite;
  target.costUsd += sign * source.costUsd;
  target.unpricedRequests += sign * source.unpricedRequests;
  if (target.requests <= 0) target.requests = 0;
  if (target.unpricedRequests <= 0) target.unpricedRequests = 0;
}

function addContribution(
  days: Record<string, ModelBuckets>,
  date: string,
  model: string,
  bucket: Bucket,
  sign = 1,
): void {
  const day = (days[date] ??= {});
  const target = (day[model] ??= emptyBucket());
  addToBucket(target, bucket, sign);
  if (target.requests <= 0) delete day[model];
  if (Object.keys(day).length === 0) delete days[date];
}

function subtractDays(target: Record<string, ModelBuckets>, contributions: Record<string, ModelBuckets>): void {
  for (const [date, models] of Object.entries(contributions)) {
    for (const [model, bucket] of Object.entries(models)) addContribution(target, date, model, bucket, -1);
  }
}

function normalizeIndex(raw: unknown): UsageIndex {
  const obj = record(raw);
  if (obj === undefined || obj['version'] !== INDEX_VERSION) return emptyIndex();
  return {
    version: INDEX_VERSION,
    updatedAt: typeof obj['updatedAt'] === 'number' ? obj['updatedAt'] : 0,
    days: (record(obj['days']) as Record<string, ModelBuckets> | undefined) ?? {},
    files: (record(obj['files']) as Record<string, FileIndex> | undefined) ?? {},
    pending: Array.isArray(obj['pending']) ? (obj['pending'] as string[]) : undefined,
  };
}

function summarizeBucket(bucket: Bucket): UsageTokenStats {
  return {
    requests: bucket.requests,
    input: bucket.input,
    output: bucket.output,
    cacheRead: bucket.cacheRead,
    cacheWrite: bucket.cacheWrite,
    costUsd: bucket.costUsd,
    ...(bucket.unpricedRequests > 0 ? { unpricedRequests: bucket.unpricedRequests } : {}),
  };
}

function sumBuckets(buckets: readonly Bucket[]): Bucket {
  const total = emptyBucket();
  for (const bucket of buckets) addToBucket(total, bucket);
  return total;
}

function toStats(bucket: Bucket): UsageTokenStats {
  return summarizeBucket(bucket);
}

function addParsedRequest(
  contributionDays: Record<string, ModelBuckets>,
  request: ParsedRequest,
  priceTable: PriceTable | undefined,
): void {
  const cost = priceRequest(request.model, request.ts, request.tokens, priceTable);
  const bucket: Bucket = {
    requests: 1,
    input: request.tokens.input,
    output: request.tokens.output,
    cacheRead: request.tokens.cacheRead,
    cacheWrite: request.tokens.cacheWrite,
    costUsd: cost ?? 0,
    unpricedRequests: cost === undefined ? 1 : 0,
  };
  addContribution(contributionDays, usageDayKey(request.ts), request.model, bucket);
}

interface ScanFileResult {
  offset: number;
  days: Record<string, ModelBuckets>;
  tailKeys: string[];
  done: boolean;
}

async function scanFile(
  path: string,
  from: number,
  tailKeys: readonly string[],
  deadline: number,
  priceTable: PriceTable | undefined,
  now: () => number,
): Promise<ScanFileResult> {
  const days: Record<string, ModelBuckets> = {};
  const keys = new Set(tailKeys);
  let offset = from;
  let rest = Buffer.alloc(0);
  let done = false;
  let fd: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fd = await open(path, 'r');
    const buf = Buffer.alloc(CHUNK);
    for (;;) {
      if (now() > deadline) break;
      const { bytesRead } = await fd.read(buf, 0, CHUNK, offset + rest.length);
      if (bytesRead <= 0) {
        done = true;
        break;
      }
      const incoming = buf.subarray(0, bytesRead);
      const chunk = rest.length === 0 ? incoming : Buffer.concat([rest, incoming]);
      const lastNl = chunk.lastIndexOf(0x0a);
      if (lastNl === -1) {
        rest = Buffer.from(chunk);
        continue;
      }
      const complete = chunk.subarray(0, lastNl).toString('utf8');
      rest = Buffer.from(chunk.subarray(lastNl + 1));
      for (const line of complete.split('\n')) {
        if (line === '') continue;
        const req = parseUsageLine(line);
        if (req === null || keys.has(req.key)) continue;
        keys.add(req.key);
        addParsedRequest(days, req, priceTable);
        if (keys.size > TAIL_KEYS) {
          const oldest = keys.values().next().value;
          if (oldest !== undefined) keys.delete(oldest);
        }
      }
      offset += lastNl + 1;
      // 让出事件循环：大文件分块读取不阻塞其他机器级帧
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  } catch {
    // 读失败按没扫到处理
  } finally {
    if (fd !== undefined) {
      try {
        await fd.close();
      } catch {
        // ignore
      }
    }
  }
  return { offset, days, tailKeys: [...keys], done };
}

interface TranscriptFile {
  path: string;
  size: number;
  mtimeMs: number;
}

async function listTranscripts(root: string, maxAgeDays: number, nowMs: number): Promise<TranscriptFile[]> {
  const cutoff = nowMs - maxAgeDays * 24 * 3600 * 1000;
  const out: TranscriptFile[] = [];
  let dirs;
  try {
    dirs = await readdir(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const fullDir = join(root, dir.name);
    let names: string[];
    try {
      names = await readdir(fullDir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const path = join(fullDir, name);
      let info: Awaited<ReturnType<typeof stat>>;
      try {
        info = await stat(path);
      } catch {
        continue;
      }
      if (!info.isFile() || info.mtimeMs < cutoff) continue;
      out.push({ path, size: info.size, mtimeMs: info.mtimeMs });
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function readBalance(raw: unknown): UsageBalance | undefined {
  const obj = record(raw);
  const balance = record(obj?.['balance']);
  if (balance === undefined) return undefined;
  const currency = balance['currency'];
  const total = balance['total'];
  const at = balance['at'];
  if (typeof currency !== 'string' || currency === '' || typeof total !== 'string' || typeof at !== 'number') return undefined;
  return {
    currency: currency.slice(0, 8),
    total: total.slice(0, 32),
    ...(typeof balance['granted'] === 'string' ? { granted: balance['granted'].slice(0, 32) } : {}),
    ...(typeof balance['toppedUp'] === 'string' ? { toppedUp: balance['toppedUp'].slice(0, 32) } : {}),
    available: balance['available'] !== false,
    at,
    ...(balance['stale'] === true ? { stale: true } : {}),
  };
}

export class UsageStatsService {
  readonly #projectsRoot: string;
  readonly #home: string;
  readonly #priceTable: PriceTable | undefined;
  readonly #balancePath: string;
  readonly #scanBudgetMs: number;
  readonly #scanDays: number;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  #index: UsageIndex | undefined;
  #inflight: Promise<MachineUsageStats> | undefined;

  constructor(options: UsageStatsOptions) {
    this.#projectsRoot = options.projectsRoot;
    this.#home = options.home;
    this.#priceTable = options.priceTable ?? loadPriceTable(join(options.home, 'pricing.json'), options.log);
    this.#balancePath = options.balancePath ?? join(options.home, 'deepseek-usage-index.json');
    this.#scanBudgetMs = Math.max(0, options.scanBudgetMs ?? DEFAULT_SCAN_BUDGET_MS);
    this.#scanDays = Math.max(1, options.scanDays ?? SCAN_DAYS);
    this.#now = options.now ?? (() => Date.now());
    this.#log = options.log ?? (() => {});
  }

  get indexPath(): string {
    return join(this.#home, 'usage-stats-index.json');
  }

  /** 取一次用量快照；同时只跑一个扫描，后来的请求复用同一结果 */
  snapshot(): Promise<MachineUsageStats> {
    if (this.#inflight !== undefined) return this.#inflight;
    const task = this.#snapshot().finally(() => {
      this.#inflight = undefined;
    });
    this.#inflight = task;
    return task;
  }

  async #loadIndex(): Promise<UsageIndex> {
    if (this.#index !== undefined) return this.#index;
    try {
      const raw = await readFile(this.indexPath, 'utf8');
      this.#index = normalizeIndex(JSON.parse(raw));
    } catch {
      this.#index = emptyIndex();
    }
    return this.#index;
  }

  async #saveIndex(index: UsageIndex): Promise<void> {
    try {
      await mkdir(dirname(this.indexPath), { recursive: true });
      const tmp = `${this.indexPath}.tmp-${process.pid}`;
      await writeFile(tmp, JSON.stringify(index), 'utf8');
      await rename(tmp, this.indexPath);
    } catch (err) {
      this.#log(`[usage-stats] 写索引失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async #advance(index: UsageIndex, nowMs: number): Promise<void> {
    const deadline = nowMs + this.#scanBudgetMs;
    const files = await listTranscripts(this.#projectsRoot, this.#scanDays, nowMs);
    if (!index.pending) index.pending = files.map((f) => f.path);
    const known = new Set(files.map((f) => f.path));
    index.pending = index.pending.filter((p) => known.has(p));
    // 新文件 / 有追加的文件插到最前，保证「今天」的数据最先可读
    for (let i = files.length - 1; i >= 0; i--) {
      const file = files[i]!;
      const previous = index.files[file.path];
      const changed = previous === undefined || previous.size !== file.size || previous.mtimeMs !== file.mtimeMs;
      if (changed && !index.pending.includes(file.path)) index.pending.unshift(file.path);
    }

    while (index.pending.length > 0 && this.#now() < deadline) {
      const filePath = index.pending[0]!;
      const info = files.find((f) => f.path === filePath);
      if (info === undefined) {
        index.pending.shift();
        continue;
      }
      const previous = index.files[filePath];
      let from = previous?.offset ?? 0;
      let previousDays: Record<string, ModelBuckets> = previous?.days ?? {};
      let tailKeys = previous?.tailKeys ?? [];
      if (previous !== undefined && info.size < previous.size) {
        // 文件被截断/重写：先扣掉旧贡献再从头扫
        subtractDays(index.days, previousDays);
        from = 0;
        previousDays = {};
        tailKeys = [];
      }
      const result = await scanFile(filePath, from, tailKeys, deadline, this.#priceTable, this.#now);
      for (const [date, models] of Object.entries(result.days)) {
        for (const [model, bucket] of Object.entries(models)) addContribution(index.days, date, model, bucket);
      }
      const merged: Record<string, ModelBuckets> = {};
      for (const [date, models] of Object.entries(previousDays)) {
        for (const [model, bucket] of Object.entries(models)) addContribution(merged, date, model, bucket);
      }
      for (const [date, models] of Object.entries(result.days)) {
        for (const [model, bucket] of Object.entries(models)) addContribution(merged, date, model, bucket);
      }
      index.files[filePath] = {
        size: info.size,
        mtimeMs: info.mtimeMs,
        offset: result.offset,
        tailKeys: result.tailKeys,
        days: merged,
      };
      if (result.done) index.pending.shift();
      else break;
    }
    index.updatedAt = nowMs;
  }

  async #readBalance(): Promise<UsageBalance | undefined> {
    try {
      const raw = await readFile(this.#balancePath, 'utf8');
      return readBalance(JSON.parse(raw));
    } catch {
      return undefined;
    }
  }

  async #snapshot(): Promise<MachineUsageStats> {
    const nowMs = this.#now();
    const index = await this.#loadIndex();
    try {
      await this.#advance(index, nowMs);
    } catch (err) {
      this.#log(`[usage-stats] 扫描转录失败：${err instanceof Error ? err.message : String(err)}`);
    }
    await this.#saveIndex(index);

    const days: UsageDay[] = [];
    for (const date of recentDayKeys(nowMs, WINDOW_DAYS)) {
      const models = index.days[date] ?? {};
      const bucket = sumBuckets(Object.values(models));
      days.push({ date, ...toStats(bucket) });
    }
    const dayBuckets: Bucket[] = days.map((day) => ({
      requests: day.requests,
      input: day.input,
      output: day.output,
      cacheRead: day.cacheRead,
      cacheWrite: day.cacheWrite,
      costUsd: day.costUsd,
      unpricedRequests: day.unpricedRequests ?? 0,
    }));
    const todayBucket = dayBuckets[dayBuckets.length - 1] ?? emptyBucket();
    const last7Bucket = sumBuckets(dayBuckets.slice(-7));
    const last30Bucket = sumBuckets(dayBuckets);

    const modelTotals = new Map<string, Bucket>();
    for (const day of days) {
      const models = index.days[day.date] ?? {};
      for (const [model, bucket] of Object.entries(models)) {
        let total = modelTotals.get(model);
        if (total === undefined) {
          total = emptyBucket();
          modelTotals.set(model, total);
        }
        addToBucket(total, bucket);
      }
    }
    const byModel: UsageModel[] = [...modelTotals.entries()]
      .map(([model, bucket]) => ({ model, ...toStats(bucket) }))
      .sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests || a.model.localeCompare(b.model));

    const balance = await this.#readBalance();
    return {
      generatedAt: nowMs,
      today: toStats(todayBucket),
      last7: toStats(last7Bucket),
      last30: toStats(last30Bucket),
      days,
      byModel,
      scanning: (index.pending?.length ?? 0) > 0,
      pendingFiles: index.pending?.length ?? 0,
      ...(balance === undefined ? {} : { balance }),
    };
  }
}
