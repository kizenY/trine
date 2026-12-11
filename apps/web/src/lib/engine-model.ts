/**
 * 会话所属引擎及其能力（multi-engine，DECISIONS D20）。
 *
 * 入口是否显示要同时满足两点：这台 agent 够新（各处原有的版本判断）、这个引擎支持
 * （这里）。agent 端也会校验，这里隐藏入口只是体验。
 */
import {
  CLAUDE_ENGINE_ID,
  type EngineCapabilities,
  type EngineRateWindow,
  type EngineSummary,
  type MachineInfo,
  type SessionMeta,
} from '@trine/core';

/** 没带 engines 的旧 agent 只有 Claude Code；能否使用某功能由版本判断决定 */
const CLAUDE_FALLBACK: EngineSummary = {
  id: CLAUDE_ENGINE_ID,
  displayName: 'Claude Code',
  available: true,
  capabilities: {
    interactive: true,
    rewind: ['code', 'conversation', 'both'],
    backgroundTasks: true,
    planMode: true,
    cost: true,
    subagentHistory: true,
    attachments: true,
    mutations: true,
    contextRefresh: true,
  },
};

type Info = Pick<MachineInfo, 'engines'> | null | undefined;
type Meta = Pick<SessionMeta, 'engine'> | undefined;

export function enginesOf(info: Info): readonly EngineSummary[] {
  return info?.engines ?? [CLAUDE_FALLBACK];
}

/**
 * 会话的引擎；不确定时返回 undefined。meta 还没到时，只有一个引擎的机器可以直接确定
 * （只用 Claude 的机器首屏不闪），多引擎的机器要等 meta。
 */
export function engineOf(info: Info, meta: Meta): EngineSummary | undefined {
  const engines = enginesOf(info);
  if (meta === undefined) return engines.length === 1 ? engines[0] : undefined;
  const id = meta.engine ?? CLAUDE_ENGINE_ID;
  return engines.find((e) => e.id === id);
}

/** 会话的引擎能力；引擎不确定或不认识时为空，即什么都不支持 */
export function capabilitiesOf(info: Info, meta: Meta): EngineCapabilities {
  return engineOf(info, meta)?.capabilities ?? {};
}

/** 列表、头部用的短名：「Claude Code」→「Claude」 */
export function engineTag(engine: Pick<EngineSummary, 'displayName'>): string {
  return engine.displayName.split(/\s+/)[0] ?? engine.displayName;
}

/** 机器上不止一个引擎时才需要在界面上区分；只用 Claude 的界面不变 */
export function hasMultipleEngines(info: Info): boolean {
  return enginesOf(info).length > 1;
}

/** 列表行上的引擎标签；不需要区分时为 undefined。不认识的引擎显示原始 id */
export function sessionEngineTag(info: Info, meta: Meta): string | undefined {
  if (!hasMultipleEngines(info)) return undefined;
  const engine = engineOf(info, meta);
  return engine === undefined ? meta?.engine : engineTag(engine);
}

export interface EngineOption {
  id: string;
  label: string;
}

/** 筛选用：所有机器上的引擎并集；少于两个时为空，不显示筛选 */
export function engineFilterOptions(infos: readonly Info[]): EngineOption[] {
  const out = new Map<string, EngineOption>();
  for (const info of infos) {
    for (const engine of enginesOf(info)) {
      if (!out.has(engine.id)) out.set(engine.id, { id: engine.id, label: engineTag(engine) });
    }
  }
  return out.size > 1 ? [...out.values()] : [];
}

/** 限额窗口的短标签：5h、1w；多桶带桶名；什么都没有时写「限额」 */
export function windowLabel(window: Pick<EngineRateWindow, 'durationMins' | 'bucket'>): string {
  const mins = window.durationMins;
  let span = '';
  if (mins !== undefined) {
    if (mins % 10080 === 0) span = `${mins / 10080}w`;
    else if (mins % 1440 === 0) span = `${mins / 1440}d`;
    else if (mins % 60 === 0) span = `${mins / 60}h`;
    else span = `${mins}m`;
  }
  return [window.bucket, span].filter((p) => p !== undefined && p !== '').join(' ') || '限额';
}

/** 带限额的引擎（Claude 的限额仍在 MachineInfo.rateLimits） */
export function enginesWithLimits(info: Info): readonly EngineSummary[] {
  return enginesOf(info).filter((e) => (e.rateLimits?.windows.length ?? 0) > 0);
}

/** 新会话不指定模型：跟随引擎自己的配置（agent 收到后不传 model） */
export const ENGINE_DEFAULT_MODEL = 'default';

/** 这台机器上能新建会话的引擎 */
export function creatableEngines(info: Info): readonly EngineSummary[] {
  return enginesOf(info).filter((e) => e.available && e.capabilities.interactive === true);
}

/** 权限模式的显示名；模式未知（续接外部 thread，组合对不上任何一档）时为 undefined */
export function engineModeLabel(engine: EngineSummary | undefined, modeId: string | undefined): string | undefined {
  if (modeId === undefined) return undefined;
  return engine?.modes?.find((m) => m.id === modeId)?.label ?? modeId;
}

/**
 * 这个引擎、这个模型能选的推理强度；不能选时为 undefined（不显示这一节）。
 * 有模型目录的引擎按模型给选项；无目录的引擎可以提供统一选项。
 */
export function effortOptions(
  engine: Pick<EngineSummary, 'capabilities' | 'models' | 'efforts'> | undefined,
  model: string | undefined,
): { efforts: readonly string[]; defaultEffort?: string | undefined } | undefined {
  if (engine?.capabilities.effort !== true) return undefined;
  if (engine.models === undefined && engine.efforts !== undefined && engine.efforts.length > 0) {
    return { efforts: engine.efforts };
  }
  const entry =
    model === undefined || model === '' || model === ENGINE_DEFAULT_MODEL
      ? engine.models?.find((m) => m.isDefault === true)
      : engine.models?.find((m) => m.id === model);
  if (entry?.efforts === undefined || entry.efforts.length === 0) return undefined;
  return { efforts: entry.efforts, defaultEffort: entry.defaultEffort };
}

/** 没保存默认强度时新会话预选 high（Claude SDK 的默认档；模型不支持时仍跟随引擎配置） */
export const DEFAULT_NEW_SESSION_EFFORT = 'high';

/**
 * 新会话的推理强度：保存的默认值优先，没过能力检查就跟随引擎配置；
 * 没保存过时预选 {@link DEFAULT_NEW_SESSION_EFFORT}（模型支持才选）。
 */
export function preferredEffort(engine: EngineSummary | undefined, model: string, preferred: string | undefined): string | undefined {
  const options = effortOptions(engine, model);
  if (options === undefined) return undefined;
  if (preferred !== undefined) return options.efforts.includes(preferred) ? preferred : undefined;
  return options.efforts.includes(DEFAULT_NEW_SESSION_EFFORT) ? DEFAULT_NEW_SESSION_EFFORT : undefined;
}
