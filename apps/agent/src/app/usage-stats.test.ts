/**
 * 用量统计：转录解析 / 去重 / 按日与按模型汇总 / 价目估算 / 增量索引 / 余额缓存。
 * 全部用临时目录与合成转录，不读真实 ~/.claude。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PriceTable } from '../bridge/pricing.ts';
import { UsageStatsService, parseUsageLine, priceRequest, usageDayKey } from './usage-stats.ts';

const PRICE_TABLE: PriceTable = {
  peakHoursUtc: [[1, 4], [6, 10]],
  peakWeekdaysOnly: true,
  models: {
    'deepseek-flash': { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
    'gemini-3.8-flash': { input: 0.5, output: 1, cacheRead: 0.1, cacheWrite: 0.5 },
  },
};

const DAY = 24 * 3600 * 1000;

function line(input: {
  id: string;
  ts: number;
  model: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: new Date(input.ts).toISOString(),
    message: {
      id: input.id,
      model: input.model,
      usage: {
        input_tokens: input.input ?? 0,
        output_tokens: input.output ?? 0,
        cache_read_input_tokens: input.cacheRead ?? 0,
        cache_creation_input_tokens: input.cacheWrite ?? 0,
      },
    },
  });
}

let dir: string;
let projects: string;
let home: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'trine-usage-stats-'));
  projects = join(dir, 'projects');
  home = join(dir, 'home');
  await mkdir(join(projects, 'proj-a'), { recursive: true });
  await mkdir(home, { recursive: true });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** 本地时间当天中午，避免 UTC 跨日 */
function localNoon(daysAgo: number): number {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - daysAgo);
  return d.getTime();
}

describe('用量统计', () => {
  test('parseUsageLine：只认带 model + usage 的 assistant 行，跳过 synthetic / 坏行', () => {
    const ts = localNoon(0);
    const parsed = parseUsageLine(
      line({ id: 'm1', ts, model: 'deepseek-flash', input: 10, output: 5, cacheRead: 20, cacheWrite: 1 }),
    );
    expect(parsed).toMatchObject({
      key: 'i:m1',
      model: 'deepseek-flash',
      tokens: { input: 10, output: 5, cacheRead: 20, cacheWrite: 1 },
    });
    expect(parseUsageLine('{not json')).toBeNull();
    expect(parseUsageLine(JSON.stringify({ message: { role: 'assistant' } }))).toBeNull();
    expect(parseUsageLine(line({ id: 'm2', ts, model: '<synthetic>', input: 10 }))).toBeNull();
    expect(parseUsageLine(line({ id: 'm3', ts, model: 'deepseek-flash' }))).toBeNull();
  });

  test('priceRequest：精确 / 去 [1m] / 未定价', () => {
    const ts = localNoon(0);
    const tokens = { input: 100, output: 50, cacheRead: 200, cacheWrite: 10 };
    expect(priceRequest('deepseek-flash', ts, tokens, PRICE_TABLE)).toBeCloseTo(0.00023, 9);
    expect(priceRequest('deepseek-flash[1m]', ts, tokens, PRICE_TABLE)).toBeCloseTo(0.00023, 9);
    expect(priceRequest('unknown-model', ts, tokens, PRICE_TABLE)).toBeUndefined();
    expect(priceRequest('deepseek-flash', ts, tokens, undefined)).toBeUndefined();
  });

  test('快照：今日 / 近 7 天 / 近 30 天、去重、按模型、空日、余额', async () => {
    const now = localNoon(0);
    const file = join(projects, 'proj-a', 'session.jsonl');
    const lines = [
      line({ id: 'today-1', ts: now, model: 'deepseek-flash', input: 100, output: 50, cacheRead: 200, cacheWrite: 10 }),
      // 同一条消息重复出现：只计一次
      line({ id: 'today-1', ts: now, model: 'deepseek-flash', input: 100, output: 50, cacheRead: 200, cacheWrite: 10 }),
      line({ id: 'synthetic', ts: now, model: '<synthetic>', input: 999 }),
      line({ id: 'two-days', ts: localNoon(2), model: 'gemini-3.8-flash', input: 1000, output: 100 }),
      line({ id: 'ten-days', ts: localNoon(10), model: 'unknown-model', input: 500, output: 0 }),
    ];
    await writeFile(file, lines.join('\n') + '\n', 'utf8');
    await writeFile(
      join(home, 'deepseek-usage-index.json'),
      JSON.stringify({
        version: 1,
        balance: { currency: 'CNY', total: '12.34', granted: '2.00', toppedUp: '10.34', available: true, at: now - 60_000 },
      }),
      'utf8',
    );

    const service = new UsageStatsService({
      projectsRoot: projects,
      home,
      priceTable: PRICE_TABLE,
      now: () => now,
      scanBudgetMs: 5000,
    });
    const stats = await service.snapshot();

    expect(stats.scanning).toBe(false);
    expect(stats.pendingFiles).toBe(0);
    expect(stats.today.requests).toBe(1);
    expect(stats.today.input).toBe(100);
    expect(stats.today.output).toBe(50);
    expect(stats.today.cacheRead).toBe(200);
    expect(stats.today.cacheWrite).toBe(10);
    expect(stats.today.costUsd).toBeCloseTo(0.00023, 9);

    expect(stats.last7.requests).toBe(2);
    expect(stats.last30.requests).toBe(3);
    expect(stats.last30.unpricedRequests).toBe(1);
    expect(stats.last30.costUsd).toBeCloseTo(0.00023 + 0.0006, 9);

    expect(stats.days).toHaveLength(30);
    expect(stats.days[0]!.date < stats.days[29]!.date).toBe(true);
    expect(stats.days[29]!.date).toBe(usageDayKey(now));
    expect(stats.days[29]!.requests).toBe(1);
    expect(stats.days.find((d) => d.date === usageDayKey(localNoon(1)))!.requests).toBe(0);

    expect(stats.byModel.map((m) => m.model)).toEqual(['gemini-3.8-flash', 'deepseek-flash', 'unknown-model']);
    expect(stats.byModel.find((m) => m.model === 'unknown-model')!.unpricedRequests).toBe(1);
    expect(stats.byModel.find((m) => m.model === 'unknown-model')!.costUsd).toBe(0);

    expect(stats.balance).toEqual({
      currency: 'CNY',
      total: '12.34',
      granted: '2.00',
      toppedUp: '10.34',
      available: true,
      at: now - 60_000,
    });

    // 增量：追加新行后只读新增部分，不重复累计旧行
    const after = localNoon(0) + 1000;
    await writeFile(
      file,
      lines.join('\n') + '\n' + line({ id: 'today-2', ts: now, model: 'deepseek-flash', input: 10, output: 5 }) + '\n',
      'utf8',
    );
    const again = await new UsageStatsService({
      projectsRoot: projects,
      home,
      priceTable: PRICE_TABLE,
      now: () => after,
      scanBudgetMs: 5000,
    }).snapshot();
    expect(again.today.requests).toBe(2);
    expect(again.today.input).toBe(110);
    expect(again.today.output).toBe(55);
  });

  test('扫描预算：首次没扫完标 scanning / pendingFiles，下次从索引断点续扫', async () => {
    const now = localNoon(0);
    const file = join(projects, 'proj-a', 'session.jsonl');
    await writeFile(
      file,
      line({ id: 'm1', ts: now, model: 'deepseek-flash', input: 100, output: 50 }) + '\n',
      'utf8',
    );

    const paused = await new UsageStatsService({
      projectsRoot: projects,
      home,
      priceTable: PRICE_TABLE,
      now: () => now,
      scanBudgetMs: 0,
    }).snapshot();
    expect(paused.scanning).toBe(true);
    expect(paused.pendingFiles).toBe(1);
    expect(paused.last30.requests).toBe(0);

    const resumed = await new UsageStatsService({
      projectsRoot: projects,
      home,
      priceTable: PRICE_TABLE,
      now: () => now,
      scanBudgetMs: 5000,
    }).snapshot();
    expect(resumed.scanning).toBe(false);
    expect(resumed.today.requests).toBe(1);
    expect(resumed.today.costUsd).toBeCloseTo((100 * 1 + 50 * 2) / 1e6, 9);
  });

  test('历史文件按 mtime 过滤；坏文件不影响其他文件', async () => {
    const now = localNoon(0);
    await writeFile(join(projects, 'proj-a', 'bad.jsonl'), '{ 坏行\n"not usage"\n', 'utf8');
    await writeFile(
      join(projects, 'proj-a', 'good.jsonl'),
      line({ id: 'm1', ts: now, model: 'deepseek-flash', input: 1000, output: 0 }) + '\n',
      'utf8',
    );
    const stats = await new UsageStatsService({
      projectsRoot: projects,
      home,
      priceTable: PRICE_TABLE,
      now: () => now,
      scanBudgetMs: 5000,
    }).snapshot();
    expect(stats.today.requests).toBe(1);
    expect(stats.today.input).toBe(1000);
    expect(stats.days).toHaveLength(30);
  });
});
