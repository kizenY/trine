/**
 * 助手页用量统计的展示逻辑（零 React，`bun test` 覆盖）。
 *
 * 数据口径见 core `MachineUsageStats`：费用是 agent 按 ~/.trine/pricing.json 逐请求估算的 USD；
 * 助手页用量弹层固定按人民币（¥）显示，token 用紧凑中文单位。
 */
import type { MachineInfo, UsageDay, UsageTokenStats } from '@trine/core';
import { agentAtLeast } from '@/components/list/session-actions.ts';

/** 首个支持 machine.usage.stats.request 的 agent 版本 */
export const USAGE_STATS_MIN_AGENT = '0.34.0';

export function supportsUsageStats(info: Pick<MachineInfo, 'agentVersion'> | null | undefined): boolean {
  return agentAtLeast(info, USAGE_STATS_MIN_AGENT);
}

/** 紧凑 token 数：万 / 亿；小于一万给带千分位的整数 */
export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`;
  if (n >= 1e4) return `${(n / 1e4).toFixed(1)} 万`;
  return Math.round(n).toLocaleString('en-US');
}

export function cacheTokens(stats: Pick<UsageTokenStats, 'cacheRead' | 'cacheWrite'>): number {
  return stats.cacheRead + stats.cacheWrite;
}

export function totalTokens(stats: Pick<UsageTokenStats, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>): number {
  return stats.input + stats.output + stats.cacheRead + stats.cacheWrite;
}

export type TrendRange = 7 | 30;

/** 取近 range 天（days 旧→新，含今天）；不足时按已有的返回 */
export function trendDays(days: readonly UsageDay[], range: TrendRange): UsageDay[] {
  if (range >= days.length) return [...days];
  return days.slice(days.length - range);
}

/** 柱状图高度百分比（0–100）；有值至少 3% 保证可见 */
export function trendBarPercent(value: number, max: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (!Number.isFinite(max) || max <= 0) return 0;
  return Math.max(3, Math.min(100, Math.round((value / max) * 100)));
}

/** 趋势柱子的数值：费用为 0（如未定价模型）时退回请求数，避免整排空白 */
export function trendValue(day: UsageTokenStats): number {
  return day.costUsd > 0 ? day.costUsd : day.requests;
}

export function trendMax(days: readonly UsageTokenStats[]): number {
  return days.reduce((max, day) => Math.max(max, trendValue(day)), 0);
}

/** 日期键 YYYY-MM-DD → MM-DD */
export function shortDay(date: string): string {
  return date.length >= 10 ? date.slice(5) : date;
}

/** 是否有可展示的用量（近 30 天有请求） */
export function hasUsageData(stats: Pick<UsageTokenStats, 'requests'>): boolean {
  return stats.requests > 0;
}
