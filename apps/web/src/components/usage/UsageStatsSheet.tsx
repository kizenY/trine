/**
 * 助手页用量统计底部弹层（/assistant 头部小按钮打开）。
 *
 * 不占聊天主区域：关闭时零渲染；打开后按需向 agent 发 `machine.usage.stats.request`。
 * 展示今日请求数 / 输入 / 输出 / 缓存 token / 估算费用（固定按人民币换算显示，
 * 不跟随其他页面的全局币种开关；余额保持原币种），近 7 天与 30 天汇总、每日趋势、
 * 近 30 天按模型拆分，以及扩展缓存的 DeepSeek 余额（有则显示）。
 */
import { useEffect, useState } from 'react';
import { RefreshCwIcon, XIcon } from 'lucide-react';
import type { MachineUsageStats, UsageDay, UsageTokenStats } from '@trine/core';
import { useClient } from '@/app/runtime.ts';
import { formatCostIn } from '@/lib/currency.ts';
import { formatRelativeTime } from '@/lib/format.ts';
import { cn } from '@/lib/utils.ts';
import {
  cacheTokens,
  formatTokenCount,
  hasUsageData,
  shortDay,
  totalTokens,
  trendBarPercent,
  trendDays,
  trendMax,
  trendValue,
  type TrendRange,
} from './usage-stats-model.ts';

interface LoadState {
  machineId: string;
  stats?: MachineUsageStats;
  loading: boolean;
  refreshing: boolean;
  error?: string;
}

function StatCell({ label, value, sub }: { label: string; value: string; sub?: string }): React.JSX.Element {
  return (
    <div className="bg-surface-2 rounded-xl px-2.5 py-2">
      <div className="text-text-3 text-[11px]">{label}</div>
      <div className="tabular text-text mt-0.5 text-[15px] font-semibold">{value}</div>
      {sub !== undefined && <div className="text-text-3 mt-0.5 text-[10px]">{sub}</div>}
    </div>
  );
}

function SheetSkeleton(): React.JSX.Element {
  return (
    <div className="space-y-3" aria-hidden data-testid="usage-skeleton">
      <div className="bg-surface-2 h-24 motion-safe:animate-pulse rounded-xl" />
      <div className="grid grid-cols-2 gap-2">
        <div className="bg-surface-2 h-16 motion-safe:animate-pulse rounded-xl" />
        <div className="bg-surface-2 h-16 motion-safe:animate-pulse rounded-xl" />
        <div className="bg-surface-2 h-16 motion-safe:animate-pulse rounded-xl" />
        <div className="bg-surface-2 h-16 motion-safe:animate-pulse rounded-xl" />
      </div>
      <div className="bg-surface-2 h-28 motion-safe:animate-pulse rounded-xl" />
    </div>
  );
}

function RangeSummary({ label, stats }: { label: string; stats: UsageTokenStats }): React.JSX.Element {
  return (
    <div className="border-border rounded-xl border px-3 py-2" data-testid="usage-range">
      <div className="text-text-3 text-[11px]">{label}</div>
      <div className="tabular mt-1 text-[15px] font-semibold">
        <span data-testid="usage-cost" data-currency="CNY">
          {formatCostIn(stats.costUsd, 'CNY')}
        </span>
      </div>
      <div className="text-text-3 tabular mt-0.5 text-[11px]">
        {stats.requests} 次 · {formatTokenCount(totalTokens(stats))} tokens
      </div>
    </div>
  );
}

function TrendChart({ days, range }: { days: readonly UsageDay[]; range: TrendRange }): React.JSX.Element {
  const visible = trendDays(days, range);
  const max = trendMax(visible);
  return (
    <div
      className="flex items-end gap-1 pt-1"
      role="img"
      aria-label={`近 ${range} 天用量趋势`}
      data-testid="usage-trend"
    >
      {visible.map((day) => {
        const pct = trendBarPercent(trendValue(day), max);
        return (
          <div
            key={day.date}
            className="flex min-w-0 flex-1 flex-col items-center gap-1"
            title={`${day.date}：${day.requests} 次请求 · ${formatCostIn(day.costUsd, 'CNY')}`}
            data-testid="usage-trend-bar"
            data-date={day.date}
          >
            <div className="flex h-20 w-full items-end">
              <div
                className={cn('w-full rounded-t-sm', pct > 0 ? 'bg-brand/70' : 'bg-surface-2')}
                style={{ height: pct > 0 ? `${pct}%` : '2px' }}
              />
            </div>
            {range === 7 ? (
              <span className="text-text-3 tabular text-[9px] leading-none">{shortDay(day.date).slice(3)}</span>
            ) : (
              <span className="text-text-3 tabular h-2 text-[9px] leading-none">
                {day === visible[0] || day === visible[visible.length - 1] ? shortDay(day.date) : ''}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function UsageStatsSheet({
  machineId,
  open,
  onClose,
}: {
  machineId: string;
  open: boolean;
  onClose: () => void;
}): React.JSX.Element | null {
  const client = useClient();
  const [state, setState] = useState<LoadState>({ machineId, loading: false, refreshing: false });
  const [reload, setReload] = useState(0);
  const [range, setRange] = useState<TrendRange>(7);

  // Esc 关闭
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // 打开 / 重试时取一次；关闭不请求
  useEffect(() => {
    if (!open || client === null) return;
    let cancelled = false;
    setState((prev) => {
      const hasCurrent = prev.machineId === machineId && prev.stats !== undefined;
      return {
        machineId,
        ...(hasCurrent ? { stats: prev.stats } : {}),
        loading: !hasCurrent,
        refreshing: hasCurrent,
        ...(prev.error === undefined ? {} : { error: prev.error }),
      };
    });
    const api = (client as unknown as {
      usageStats?: (m: string) => Promise<{ ok: boolean; stats?: MachineUsageStats; error?: { message?: string } }>;
    }).usageStats;
    const run = async (): Promise<void> => {
      if (typeof api !== 'function') throw new Error('当前客户端不支持用量统计');
      return await api.call(client, machineId).then((res) => {
        if (cancelled) return;
        if (!res.ok || res.stats === undefined) {
          setState((prev) => ({
            machineId,
            ...(prev.machineId === machineId && prev.stats !== undefined ? { stats: prev.stats } : {}),
            loading: false,
            refreshing: false,
            error: res.error?.message ?? '读取用量失败',
          }));
          return;
        }
        setState({ machineId, stats: res.stats, loading: false, refreshing: false });
      });
    };
    void run().catch((err: unknown) => {
      if (cancelled) return;
      setState((prev) => ({
        machineId,
        ...(prev.machineId === machineId && prev.stats !== undefined ? { stats: prev.stats } : {}),
        loading: false,
        refreshing: false,
        error: err instanceof Error ? err.message : String(err),
      }));
    });
    return () => {
      cancelled = true;
    };
  }, [open, machineId, client, reload]);

  const stats = state.machineId === machineId ? state.stats : undefined;
  const scanning = stats?.scanning === true;

  // 还在补扫历史转录时自动接着取，直到扫描完成
  useEffect(() => {
    if (!open || !scanning) return;
    const timer = setTimeout(() => setReload((n) => n + 1), 1500);
    return () => clearTimeout(timer);
  }, [open, scanning, reload]);

  if (!open) return null;

  const busy = state.loading || state.refreshing;
  const empty = stats !== undefined && !hasUsageData(stats.last30) && !stats.scanning;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/30 sm:items-center sm:p-4"
      onClick={onClose}
      data-testid="usage-sheet-backdrop"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="usage-sheet-title"
        className="border-border bg-surface text-text safe-bottom relative flex max-h-[88vh] w-full max-w-md flex-col overflow-hidden rounded-t-2xl border shadow-lg sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
        data-testid="usage-sheet"
      >
        <div className="border-border flex items-center gap-2 border-b px-4 py-3">
          <h2 id="usage-sheet-title" className="min-w-0 flex-1 text-[15px] font-semibold">
            用量统计
          </h2>
          <button
            type="button"
            onClick={() => setReload((n) => n + 1)}
            disabled={busy || client === null}
            aria-label="刷新用量统计"
            title="刷新"
            className="text-text-2 hover:text-text flex size-11 items-center justify-center rounded-lg disabled:opacity-50"
            data-testid="usage-refresh"
          >
            <RefreshCwIcon className={cn('size-4', busy && 'motion-safe:animate-spin')} aria-hidden />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭用量统计"
            className="text-text-2 hover:text-text flex size-11 items-center justify-center rounded-lg"
            data-testid="usage-close"
          >
            <XIcon className="size-4" aria-hidden />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {state.error !== undefined && (
            <div
              className="border-border bg-surface-2 mb-3 flex items-start gap-2 rounded-xl border px-3 py-2 text-[12px]"
              role="alert"
              data-testid="usage-error"
            >
              <span className="text-red min-w-0 flex-1">加载失败：{state.error}</span>
              <button
                type="button"
                onClick={() => setReload((n) => n + 1)}
                className="text-text shrink-0 font-medium underline underline-offset-2"
              >
                重试
              </button>
            </div>
          )}

          {state.loading && stats === undefined && <SheetSkeleton />}

          {!state.loading && stats === undefined && state.error === undefined && (
            <p className="text-text-3 py-6 text-center text-[13px]">暂无数据</p>
          )}

          {stats !== undefined && (
            <div className="space-y-4">
              {scanning && (
                <p className="text-text-3 text-[11px]" data-testid="usage-scanning">
                  正在补扫历史转录{stats.pendingFiles > 0 ? `，还剩 ${stats.pendingFiles} 个文件` : ''}…
                </p>
              )}

              {stats.balance !== undefined && (
                <div
                  className="border-border flex items-center justify-between gap-3 rounded-xl border px-3 py-2 text-[12px]"
                  data-testid="usage-balance"
                >
                  <span className="text-text-2">
                    DeepSeek 余额{' '}
                    <span className="text-text tabular font-semibold">
                      {stats.balance.currency === 'CNY' ? '¥' : stats.balance.currency === 'USD' ? '$' : ''}
                      {stats.balance.total}
                    </span>
                  </span>
                  <span className="text-text-3 text-[11px]">
                    {stats.balance.stale === true ? '缓存值 · ' : ''}
                    {formatRelativeTime(stats.balance.at, Date.now())}
                  </span>
                </div>
              )}

              {empty ? (
                <div
                  className="border-border bg-surface-2 rounded-xl border px-3 py-4 text-center text-[13px]"
                  data-testid="usage-empty"
                >
                  <p className="text-text-2">近 30 天还没有用量记录</p>
                  <p className="text-text-3 mt-1 text-[11px]">
                    新会话调用模型后会自动出现；首次打开可能需要几秒扫描历史转录。
                  </p>
                </div>
              ) : (
                <>
                  <section aria-label="今日用量" data-testid="usage-today">
                    <div className="mb-2 flex items-baseline justify-between gap-2">
                      <h3 className="text-text-2 text-[12px] font-medium">今日</h3>
                      <span className="text-text-3 text-[11px]">
                        估算费用{' '}
                        <span
                          className="text-text tabular text-[14px] font-semibold"
                          data-testid="usage-cost"
                          data-currency="CNY"
                        >
                          {formatCostIn(stats.today.costUsd, 'CNY')}
                        </span>
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <StatCell label="请求数" value={String(stats.today.requests)} />
                      <StatCell label="输入" value={formatTokenCount(stats.today.input)} />
                      <StatCell label="输出" value={formatTokenCount(stats.today.output)} />
                      <StatCell
                        label="缓存"
                        value={formatTokenCount(cacheTokens(stats.today))}
                        sub={`读 ${formatTokenCount(stats.today.cacheRead)} · 写 ${formatTokenCount(stats.today.cacheWrite)}`}
                      />
                    </div>
                    {(stats.today.unpricedRequests ?? 0) > 0 && (
                      <p className="text-amber mt-1.5 text-[11px]">
                        含 {stats.today.unpricedRequests} 次未配置价目的请求，费用未计入。
                      </p>
                    )}
                  </section>

                  <section className="grid grid-cols-2 gap-2" aria-label="区间汇总">
                    <RangeSummary label="近 7 天" stats={stats.last7} />
                    <RangeSummary label="近 30 天" stats={stats.last30} />
                  </section>

                  <section aria-label="用量趋势">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <h3 className="text-text-2 text-[12px] font-medium">趋势</h3>
                      <div className="inline-flex rounded-lg border border-border p-0.5" role="group" aria-label="趋势范围">
                        {([7, 30] as const).map((value) => (
                          <button
                            key={value}
                            type="button"
                            aria-pressed={range === value}
                            onClick={() => setRange(value)}
                            className={cn(
                              'rounded-md px-2 py-0.5 text-[11px]',
                              range === value ? 'bg-surface-2 text-text' : 'text-text-3 hover:text-text',
                            )}
                            data-testid={`usage-range-${value}`}
                          >
                            {value} 天
                          </button>
                        ))}
                      </div>
                    </div>
                    <TrendChart days={stats.days} range={range} />
                    <p className="text-text-3 mt-1 text-[10px]">柱高按每日估算费用（未定价时按请求数）。</p>
                  </section>

                  {stats.byModel.length > 0 && (
                    <section aria-label="按模型拆分">
                      <h3 className="text-text-2 mb-2 text-[12px] font-medium">按模型（近 30 天）</h3>
                      <ul className="space-y-2">
                        {stats.byModel.map((model) => (
                          <li
                            key={model.model}
                            className="border-border rounded-xl border px-3 py-2"
                            data-testid="usage-model-row"
                            data-model={model.model}
                          >
                            <div className="flex items-baseline justify-between gap-2">
                              <span className="text-text min-w-0 truncate font-mono text-[12px]">{model.model}</span>
                              <span className="tabular shrink-0 text-[13px] font-semibold">
                                {model.unpricedRequests !== undefined && model.unpricedRequests >= model.requests
                                  ? '未定价'
                                  : formatCostIn(model.costUsd, 'CNY')}
                              </span>
                            </div>
                            <div className="text-text-3 tabular mt-0.5 text-[11px]">
                              {model.requests} 次 · 输入 {formatTokenCount(model.input)} · 输出 {formatTokenCount(model.output)} · 缓存{' '}
                              {formatTokenCount(cacheTokens(model))}
                            </div>
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}
                </>
              )}

              <p className="text-text-3 text-[10px] leading-snug">
                统计本机 Claude Code 转录（~/.claude/projects），费用按 ~/.trine/pricing.json 逐请求估算；不含其他机器上的调用。
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
