/**
 * Gemini（agy）的权限模式。
 *
 * 前四档是 ACP 的 session/set_mode（agy 1.5 实测：default / accept-edits / auto / plan）。
 * `full`（完全访问）ACP 里没有：agy 只能在进程启动时加 `--dangerously-skip-permissions`，所以这档的
 * 会话跑在另一个带这个开关的 agy 进程里，切进切出要在下一轮前换进程续接（见 session.ts）。
 *
 * `permissionMode` 是给旧 client 看的近似值，见 SessionMeta.engineMode。
 */
import type { EngineMode, PermissionMode } from '@trine/core';

export type GeminiModeId = 'plan' | 'default' | 'accept-edits' | 'auto' | 'full';

/** 新会话默认：完全访问，与 Claude、Codex 的默认一致（用户 2026-11-06 选定的方向） */
export const DEFAULT_GEMINI_MODE: GeminiModeId = 'full';

export const GEMINI_MODES: EngineMode[] = [
  { id: 'plan', label: '计划', description: '先仔细规划再动手' },
  { id: 'default', label: '询问', description: '改文件、跑命令前按 agy 的权限设置询问' },
  { id: 'accept-edits', label: '自动改文件', description: '工作区内改文件不再询问，其他照常询问' },
  { id: 'auto', label: '自动', description: '改文件和安全的命令自动批准，不可逆的操作仍会询问' },
  {
    id: 'full',
    label: '完全访问',
    description: '不再询问，所有工具（含命令、工作区外的文件）自动执行',
    dangerous: true,
    default: true,
  },
];

export function isGeminiMode(value: string | undefined): value is GeminiModeId {
  return value === 'plan' || value === 'default' || value === 'accept-edits' || value === 'auto' || value === 'full';
}

/** 这档模式的会话跑在哪个 agy 进程里 */
export type GeminiProcess = 'main' | 'full';

export function processOf(mode: GeminiModeId | undefined): GeminiProcess {
  return mode === 'full' ? 'full' : 'main';
}

/** 发给 ACP 的 modeId；完全访问由进程开关实现，会话本身用 default */
export function acpModeOf(mode: GeminiModeId): string {
  return mode === 'full' ? 'default' : mode;
}

export function modeFromLegacy(mode: PermissionMode): GeminiModeId {
  if (mode === 'bypassPermissions') return 'full';
  if (mode === 'acceptEdits') return 'accept-edits';
  if (mode === 'plan') return 'plan';
  return 'default';
}

export function legacyFromMode(mode: GeminiModeId | undefined): PermissionMode {
  if (mode === 'full') return 'bypassPermissions';
  if (mode === 'accept-edits' || mode === 'auto') return 'acceptEdits';
  if (mode === 'plan') return 'plan';
  return 'default';
}
