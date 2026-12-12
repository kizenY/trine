/**
 * 从 Claude 转录里读**会话设置**：permissionMode 与 effort。
 *
 * 为什么需要：这两项只存在 agent 的 `state.json`（`SessionParams`），而转录
 * 里的每一行本来就带着它们——user 行有顶层 `permissionMode`，assistant 行有
 * 顶层 `effort`（真 claude 2.1.346 实测）。一旦 state.json 损坏 / 丢失
 * （2026-12-12 实测过一次），所有会话都会以 `default` / 无 effort 恢复；
 * 此时转录是唯一还能证明「这个会话上次用什么权限模式跑的」的地方。
 *
 * 口径：
 * - 只读**主链**（`isSidechain !== true`）：子 agent 行混在同一份 jsonl 里，
 *   它们的权限/强度不是父会话的。
 * - 取**最后出现**的值：用户中途切过模式 / 强度，最近一次才是现状。
 * - permissionMode 按协议枚举校验（不认识的值忽略）；effort 是开放字符串，
 *   只校验非空与长度（与 `EngineEffortSchema` 同口径）。
 * - 读不到 / 解析失败返回 undefined，调用方保留原有参数，不抛。
 *
 * 这里只给 **Claude** 用：其他引擎的转录格式不同，调用方按 `params.engine`
 * 自行过滤。
 */
import { stat } from 'node:fs/promises';
import { PermissionModeSchema, type PermissionMode } from '@trine/core';
import { locateTranscript } from './session-origin.ts';

export interface TranscriptSettings {
  permissionMode?: PermissionMode;
  /** 最近一轮的推理强度；缺省 = 转录里没出现过（或最后一轮是默认强度） */
  effort?: string;
}

/** 与 task-notification 的转录扫描同一上限：再大就放弃（那是异常大的文件） */
const MAX_TRANSCRIPT_BYTES = 256 * 1024 * 1024;

/** 逐行扫描器：可流式喂整行，最后取结果 */
class SettingsScanner {
  permissionMode: PermissionMode | undefined = undefined;
  effort: string | undefined = undefined;

  line(line: string): void {
    // 快速预筛：绝大多数行既没有 permissionMode 也没有 effort
    if (!line.includes('permissionMode') && !line.includes('"effort"')) return;
    let row: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed === null || typeof parsed !== 'object') return;
      row = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    if (row['isSidechain'] === true) return;
    if (row['type'] === 'user') {
      const mode = PermissionModeSchema.safeParse(row['permissionMode']);
      if (mode.success) this.permissionMode = mode.data;
    } else if (row['type'] === 'assistant') {
      const value = row['effort'];
      if (typeof value === 'string' && value !== '' && value.length <= 32) this.effort = value;
    }
  }

  result(): TranscriptSettings {
    return {
      ...(this.permissionMode === undefined ? {} : { permissionMode: this.permissionMode }),
      ...(this.effort === undefined ? {} : { effort: this.effort }),
    };
  }
}

/** 纯函数：整份 jsonl 文本 → 最后出现的会话设置（测试与小文件用） */
export function parseTranscriptSettings(text: string): TranscriptSettings {
  const scanner = new SettingsScanner();
  for (const line of text.split('\n')) scanner.line(line);
  return scanner.result();
}

/** 按块流式扫一份转录（与 task-notification.ts 的 scanFile 同一手法） */
async function scanFile(path: string): Promise<TranscriptSettings> {
  const scanner = new SettingsScanner();
  const decoder = new TextDecoder();
  let rest = '';
  const reader = Bun.file(path).stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    rest += decoder.decode(value, { stream: true });
    let start = 0;
    let at = rest.indexOf('\n', start);
    while (at >= 0) {
      scanner.line(rest.slice(start, at));
      start = at + 1;
      at = rest.indexOf('\n', start);
    }
    rest = rest.slice(start);
  }
  rest += decoder.decode();
  if (rest !== '') scanner.line(rest);
  return scanner.result();
}

/** 缓存的转录份数（与 task-notification 的 CACHE_MAX 一致） */
const CACHE_MAX = 8;
const cache = new Map<string, { mtimeMs: number; size: number; result: TranscriptSettings }>();

/** 读会话主转录里的设置；找不到 / 读失败 / 过大返回 undefined */
export async function readTranscriptSettings(
  sessionId: string,
  options: { cwd?: string | undefined; projectsDir?: string } = {},
): Promise<TranscriptSettings | undefined> {
  try {
    const path = await locateTranscript(sessionId, options);
    if (path === undefined) return undefined;
    const info = await stat(path);
    if (info.size > MAX_TRANSCRIPT_BYTES) return undefined;
    const hit = cache.get(path);
    if (hit !== undefined && hit.mtimeMs === info.mtimeMs && hit.size === info.size) {
      cache.delete(path);
      cache.set(path, hit);
      return hit.result;
    }
    const result = await scanFile(path);
    cache.delete(path);
    cache.set(path, { mtimeMs: info.mtimeMs, size: info.size, result });
    while (cache.size > CACHE_MAX) {
      const oldest = cache.keys().next();
      if (oldest.done === true) break;
      cache.delete(oldest.value);
    }
    return result;
  } catch {
    return undefined;
  }
}
