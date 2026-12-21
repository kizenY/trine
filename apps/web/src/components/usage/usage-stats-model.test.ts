import { describe, expect, test } from 'bun:test';
import type { UsageDay, UsageTokenStats } from '@trine/core';
import {
  USAGE_STATS_MIN_AGENT,
  cacheTokens,
  formatTokenCount,
  hasUsageData,
  shortDay,
  supportsUsageStats,
  totalTokens,
  trendBarPercent,
  trendDays,
  trendMax,
  trendValue,
} from './usage-stats-model.ts';

const zero: UsageTokenStats = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };

function day(date: string, partial: Partial<UsageDay> = {}): UsageDay {
  return { date, ...zero, ...partial };
}

describe('用量统计展示模型', () => {
  test('能力探测：agent ≥ 0.34.0 才显示入口', () => {
    expect(supportsUsageStats({ agentVersion: '0.34.0' })).toBe(true);
    expect(supportsUsageStats({ agentVersion: '0.35.1' })).toBe(true);
    expect(supportsUsageStats({ agentVersion: '0.33.0' })).toBe(false);
    expect(supportsUsageStats({ agentVersion: 'bad' })).toBe(false);
    expect(supportsUsageStats(undefined)).toBe(false);
    expect(USAGE_STATS_MIN_AGENT).toBe('0.34.0');
  });

  test('token 紧凑格式与缓存合计', () => {
    expect(formatTokenCount(0)).toBe('0');
    expect(formatTokenCount(-5)).toBe('0');
    expect(formatTokenCount(1234)).toBe('1,234');
    expect(formatTokenCount(12_345)).toBe('1.2 万');
    expect(formatTokenCount(345_000_000)).toBe('3.45 亿');
    const stats = { input: 100, output: 50, cacheRead: 200, cacheWrite: 10 };
    expect(cacheTokens(stats)).toBe(210);
    expect(totalTokens(stats)).toBe(360);
  });

  test('趋势窗口、柱高与空态判断', () => {
    const days = Array.from({ length: 30 }, (_, i) => day(`2026-12-${String(i + 1).padStart(2, '0')}`, { requests: i + 1 }));
    expect(trendDays(days, 7)).toHaveLength(7);
    expect(trendDays(days, 7)[0]!.date).toBe('2026-12-24');
    expect(trendDays(days, 30)).toHaveLength(30);
    expect(trendDays(days.slice(0, 3), 7)).toHaveLength(3);

    expect(trendBarPercent(0, 10)).toBe(0);
    expect(trendBarPercent(1, 10)).toBe(10);
    expect(trendBarPercent(1, 1000)).toBe(3);
    expect(trendBarPercent(20, 10)).toBe(100);
    expect(trendBarPercent(5, 0)).toBe(0);

    expect(trendValue({ ...zero, costUsd: 0, requests: 4 })).toBe(4);
    expect(trendValue({ ...zero, costUsd: 0.5, requests: 4 })).toBe(0.5);
    expect(trendMax([{ ...zero, costUsd: 0.1 }, { ...zero, costUsd: 0.3 }])).toBe(0.3);
    expect(trendMax([{ ...zero, requests: 2 }, { ...zero, requests: 5 }])).toBe(5);

    expect(shortDay('2026-12-19')).toBe('12-19');
    expect(shortDay('bad')).toBe('bad');
    expect(hasUsageData({ requests: 0 })).toBe(false);
    expect(hasUsageData({ requests: 1 })).toBe(true);
  });
});
