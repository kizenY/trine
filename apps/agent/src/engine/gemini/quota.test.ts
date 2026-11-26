import { describe, expect, test } from 'bun:test';
import { parseQuotaFromJsonl, quotaToWindows } from './quota.ts';

describe('Gemini 配额解析（statusLine quota）', () => {
  const now = Date.parse('2026-11-26T11:20:00Z');

  test('gemini-5h 与 gemini-weekly 转已用百分比和重置时间；未使用的 3p 桶不占显示位', () => {
    const windows = quotaToWindows(
      {
        '3p-5h': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
        '3p-weekly': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
        'gemini-weekly': { remaining_fraction: 0.985, reset_time: '2026-12-03T07:24:44Z', reset_in_seconds: 590_628 },
        'gemini-5h': { remaining_fraction: 0.97, reset_time: '2026-11-26T12:24:44Z', reset_in_seconds: 3_828 },
      },
      now,
    );
    expect(windows).toEqual([
      { id: 'gemini-5h', durationMins: 300, percent: 3, resetsAt: Date.parse('2026-11-26T12:24:44Z') },
      { id: 'gemini-weekly', durationMins: 10_080, percent: 1.5, resetsAt: Date.parse('2026-12-03T07:24:44Z') },
    ]);
  });

  test('3p 桶有消耗时带 3P 桶名附上；禁用的桶忽略；未激活的主桶不填 epoch 0 重置时间', () => {
    const windows = quotaToWindows(
      {
        'gemini-5h': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
        'gemini-weekly': { remaining_fraction: 0.5, reset_in_seconds: 1000 },
        '3p-5h': { remaining_fraction: 0.8, reset_time: '2026-11-26T15:00:00Z', reset_in_seconds: 13_200 },
        'disabled-5h': { remaining_fraction: 0.1, disabled: true },
      },
      now,
    );
    expect(windows).toEqual([
      { id: 'gemini-5h', durationMins: 300, percent: 0 },
      { id: 'gemini-weekly', durationMins: 10_080, percent: 50, resetsAt: now + 1_000_000 },
      { id: '3p-5h', bucket: '3P', durationMins: 300, percent: 20, resetsAt: Date.parse('2026-11-26T15:00:00Z') },
    ]);
  });

  test('只有非 gemini 桶时全部保留；fraction 越界钳位到 0..100', () => {
    const windows = quotaToWindows(
      {
        '3p-daily': { remaining_fraction: -0.2 },
        '3p-5h': { remaining_fraction: 1.5 },
      },
      now,
    );
    expect(windows).toEqual([
      { id: '3p-5h', bucket: '3P', durationMins: 300, percent: 0 },
      { id: '3p-daily', bucket: '3P', durationMins: 1_440, percent: 100 },
    ]);
  });

  test('parseQuotaFromJsonl 跳过坏行和空 quota，取最后一条有效数据', () => {
    const raw = [
      '{"agent_state":"initializing"}',
      '{"quota":{}}',
      '{"quota":{"gemini-5h":{"remaining_fraction":0.9}}}',
      '{"truncated',
      '{"quota":{"gemini-5h":{"remaining_fraction":0.75},"gemini-weekly":{"remaining_fraction":0.8}}}',
    ].join('\n');
    expect(parseQuotaFromJsonl(raw, now)).toEqual([
      { id: 'gemini-5h', durationMins: 300, percent: 25 },
      { id: 'gemini-weekly', durationMins: 10_080, percent: 20 },
    ]);
    expect(parseQuotaFromJsonl('{"quota":{}}\n', now)).toBeUndefined();
  });
});
