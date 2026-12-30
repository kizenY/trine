/**
 * 手机助手模式（/assistant）。
 *
 * 聊天气泡视图：主管消息在左（点朗读按钮朗读，点气泡本身不朗读），Carl 发出的话在右；最新在底部，
 * 新消息默认跟到底，用户上滑看历史时不抢滚动，出现「回到最新」。输入框固定在
 * 底部，草稿按机器 + 会话落 localStorage，刷新 / 切到桌面再回来不会丢。
 *
 * 数据来源：
 * - 主管消息：现有 supervisor-inbox 的 workspacePanel 视图（useExtRead）。每条取
 *   `detail`，没有就拼 `title + subtitle`；时间优先从 `m-<base36 时间>-` 的 id 解析。
 *   扩展只读 `~/.claude-float/inbox.json`，天然只有主管 → Carl 一个方向。视图带
 *   `limit` 分页读取（默认最近 20 条，点「加载更早消息」再按页扩大），不再每次轮询
 *   都把整份收件箱（最多 200 条全文）拉一遍。
 * - Carl 消息：读取主管会话的 client 时间线（`kind: 'user'`，含本机乐观条目、
 *   其他设备回显、CLI 注入的语音转写和历史页），实时订阅 `timeline`，并像聊天页
 *   一样打开会话、自动拉一页本机历史。发送仍走 `client.sendInput`；发送状态取
 *   时间线条目（sending / queued / confirmed / failed），失败可重试。
 * - localStorage 的已发送记录（上限 200 条）保留作兜底：时间线暂时没有时
 *   （旧记录 / 同步前）仍能显示，与服务端条目按 id 去重。
 *
 * 交互补充：头部固定「阿书 · 主管」+ 机器/会话短 id，连接状态可点开卡片（最近同步 /
 * 刷新 / 已读游标）；主管消息用完整 Markdown 渲染（表格、代码、JSON / 链接卡片、
 * 图片灯箱、长文折叠、安全链接），点朗读按钮才播报；Carl 消息支持排队中撤回与附件；
 * 日期分隔、已读游标、未读标记与离线提示条；音色选择器收进输入区设置弹层，不常驻占位。
 */
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { NavLink, useSearchParams } from 'react-router';
import {
  ArrowDownIcon,
  BarChart3Icon,
  CopyIcon,
  InboxIcon,
  PaperclipIcon,
  QuoteIcon,
  RotateCcwIcon,
  SendIcon,
  SlidersHorizontalIcon,
  Volume2Icon,
  VolumeXIcon,
  WifiOffIcon,
  XIcon,
} from 'lucide-react';
import type { ExtCatalogItem, ExtWireItem, ExtWireView, HistoryAttachment, SessionMeta } from '@trine/core';
import { useClient, useTrine } from '@/app/runtime.ts';
import { LiteMarkdown } from '@/components/assistant/LiteMarkdown.tsx';
import { AttachmentStrip } from '@/components/composer/AttachmentStrip.tsx';
import { useAttachmentDrafts } from '@/components/composer/use-attachment-drafts.ts';
import { MessageAttachments, type AttachmentActions } from '@/components/chat/Attachments.tsx';
import { Markdown } from '@/components/chat/Markdown.tsx';
import { useExtCatalog, useExtRead } from '@/components/ext/use-ext.ts';
import { AppHead } from '@/components/shell/AppHead.tsx';
import { UsageStatsSheet } from '@/components/usage/UsageStatsSheet.tsx';
import { supportsUsageStats } from '@/components/usage/usage-stats-model.ts';
import { Button } from '@/components/ui/button.tsx';
import { attachmentRefs, draftRefs } from '@/lib/attachment-model.ts';
import { isLongMessage } from '@/lib/assistant-markdown.ts';
import { copyText } from '@/lib/clipboard.ts';
import { capabilitiesOf } from '@/lib/engine-model.ts';
import { extensionsFor } from '@/lib/ext-model.ts';
import { formatClock, formatDayLabel, formatRelativeTime, isSameDay } from '@/lib/format.ts';
import {
  agentSupportsAttachments,
  emptyTimeline,
  shouldAutoLoadHistory,
  type Timeline,
} from '@/lib/reducer.ts';
import { setSupervisorSessionForPush } from '@/lib/push-supervisor.ts';
import { timelineKey } from '@/lib/storage.ts';
import { cn } from '@/lib/utils.ts';
import {
  chineseVoiceTier,
  chineseVoices,
  getSpeechVoices,
  resolveChineseVoice,
  selectedVoiceId,
  setSelectedVoiceId,
  speak,
  speechSupported,
  stopSpeech,
  voiceId,
  type ChineseVoiceTier,
} from '@/lib/speech.ts';

const EXT_ID = 'supervisor-inbox';

/** 本地已发送消息上限（与收件箱历史口径一致） */
export const SENT_LIMIT = 200;

/** 主管收件箱每次读取只拉最近这么多条，点「加载更早消息」再按同样步长扩大窗口 */
export const SUPERVISOR_PAGE_SIZE = 20;

/** 页面可见且在线时强制刷新主管收件箱的间隔 */
export const POLL_INTERVAL_MS = 3000;

/** 关掉「去系统设置下载增强音色」提示的本地开关 */
export const VOICE_HINT_KEY = 'trine.assistant.voiceHintDismissed';

/** 最近一次通过 `?session=` 进入的会话：PWA 从主屏重开时没有 query，用这个兜底 */
export const PINNED_SESSION_KEY = 'trine.assistant.pinned';

/** 已读游标按机器 + 会话分开存 */
export const READ_CURSOR_PREFIX = 'trine.assistant.read.';

/** 页面标题：固定身份，不随会话变 */
export const SUPERVISOR_TITLE = '阿书 · 主管';

/**
 * 本地消息状态：
 * - sending：已交给 client，等 agent 回执
 * - queued：机器离线 / agent 忙，排队中（仍可撤回或等待）
 * - sent：agent 已确认
 * - failed：发送失败，可点重试
 */
export type DeliveryStatus = 'sending' | 'queued' | 'sent' | 'failed';

export interface SentMessage {
  id: string;
  text: string;
  at: number;
  /** 旧版本存下的记录没有这个字段，按 sent 处理 */
  status?: DeliveryStatus;
  failReason?: string;
  attachments?: HistoryAttachment[];
  recalling?: boolean;
  parkedSeq?: number;
}

export interface AssistantMessage {
  id: string;
  text: string;
  at: number | undefined;
  /** 扩展视图给的展示时间（旧消息 id 里解析不出时间时兜底） */
  time: string;
  side: 'supervisor' | 'carl';
  status?: DeliveryStatus;
  failReason?: string;
  attachments?: HistoryAttachment[];
  recalling?: boolean;
  parkedSeq?: number;
}

export type AssistantConnection = 'unpaired' | 'discovering' | 'reconnecting' | 'offline' | 'online';

/**
 * 连接状态四态 + 未配对。机器离线仍允许输入（消息进 outbox 队列），
 * 所以 offline 只是提示，不禁用输入框。
 */
export function assistantConnectionState(input: {
  paired: boolean;
  connection: string;
  discovering: boolean;
  machineId: string | null;
  machineOnline: boolean | undefined;
}): AssistantConnection {
  if (!input.paired) return 'unpaired';
  if (input.machineId === null) return input.discovering ? 'discovering' : 'offline';
  if (input.connection !== 'open') return 'reconnecting';
  return input.machineOnline === true ? 'online' : 'offline';
}

const CONNECTION_LABEL: Record<AssistantConnection, string> = {
  unpaired: '未配对',
  discovering: '连接中…',
  reconnecting: '重连中…',
  offline: '机器离线',
  online: '在线',
};

const CONNECTION_TONE: Record<AssistantConnection, string> = {
  unpaired: 'text-text-3',
  discovering: 'text-text-3',
  reconnecting: 'text-amber',
  offline: 'text-text-3',
  online: 'text-green',
};

const DELIVERY_LABEL: Record<DeliveryStatus, string> = {
  sending: '发送中…',
  queued: '已排队',
  sent: '已送达',
  failed: '发送失败',
};

const CONNECTION_DETAIL: Record<AssistantConnection, string> = {
  unpaired: '还没有配对机器。',
  discovering: '正在查找提供主管收件箱的 agent…',
  reconnecting: '与服务端的连接中断，正在重连。',
  offline: '这台机器当前离线，消息会先排队。',
  online: '已连接，消息实时同步。',
};

/** 气泡状态文案：最新一条已送达的 Carl 消息要说明「等待回复 / 处理中」 */
export function deliveryLabel(
  status: DeliveryStatus,
  options: { recalling?: boolean; waiting?: boolean; processing?: boolean } = {},
): string {
  if (status === 'queued' && options.recalling === true) return '撤回中…';
  if (status === 'sent' && options.waiting === true) {
    return options.processing === true ? '已送达，处理中' : '已送达，等待回复';
  }
  return DELIVERY_LABEL[status];
}

/** 时间线条目的 LocalStatus（reducer 里的字符串）→ 助手页的四态 */
export function deliveryStatusFromEntry(status: string | undefined): DeliveryStatus {
  switch (status) {
    case 'sending':
      return 'sending';
    case 'queued':
    case 'parked':
      return 'queued';
    case 'failed':
    case 'expired':
      return 'failed';
    default:
      // confirmed / undefined / recalled / cancelled：不当作发送失败
      return 'sent';
  }
}

/**
 * 从已加载的会话里选一个可回复的目标，优先级：
 * `?session=` 指定 > 扩展视图提示的主管会话 > 最近活动的一条。
 * 不能只按最近活动：finchip 等子会话的批处理刚跑过时会抢走目标。
 */
export function pickReplyTarget(
  sessions: Record<string, SessionMeta> | undefined,
  pinnedId: string | null,
  hinted?: SessionMeta,
): SessionMeta | undefined {
  if (sessions === undefined) return undefined;
  if (pinnedId !== null && sessions[pinnedId] !== undefined) return sessions[pinnedId];
  if (hinted !== undefined) {
    // 用本刻的会话表重新取一次，避免拿到已删除会话的旧 meta
    const fresh = sessions[hinted.sessionId];
    if (fresh !== undefined) return fresh;
  }
  return Object.values(sessions)
    .filter((s) => s.archived !== true && s.headless !== true)
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0];
}

/**
 * 扩展 view 里每个 item 的 `sessions` 现在带主管会话 id；取第一个本机认识的。
 * 新的在前，通常第一条就够了。
 */
export function supervisorTargetFromView(
  view: ExtWireView | undefined,
  sessions: Record<string, SessionMeta> | undefined,
): SessionMeta | undefined {
  if (view === undefined || sessions === undefined) return undefined;
  for (const section of view.sections) {
    for (const item of section.items) {
      for (const sessionId of item.sessions ?? []) {
        const meta = sessions[sessionId];
        if (meta !== undefined) return meta;
      }
    }
  }
  return undefined;
}

function hasSupervisor(items: readonly ExtCatalogItem[]): boolean {
  return items.some((item) => item.id === EXT_ID && item.enabled && item.status === 'ok');
}

/** supervisor-inbox 的 id 是 `m-<Date.now().toString(36)>-<随机>`；解析不出来就返回 undefined */
export function messageTimeFromId(id: string): number | undefined {
  const match = /^m-([0-9a-z]+)(?:-|$)/i.exec(id);
  if (match === null) return undefined;
  const at = Number.parseInt(match[1]!, 36);
  // 2000-01-01 ~ 2100-01-01，过滤掉格式不同、误把随机段当时间的 id
  return Number.isFinite(at) && at > 946_684_800_000 && at < 4_102_444_800_000 ? at : undefined;
}

/** 一条扩展视图里的完整文本：优先 detail，否则 title + subtitle */
export function itemFullText(item: ExtWireItem): string {
  const detail = item.detail?.trim();
  if (detail !== undefined && detail !== '') return detail;
  const title = item.title.trim();
  const subtitle = item.subtitle?.trim();
  return subtitle !== undefined && subtitle !== '' ? `${title}\n${subtitle}` : title;
}

/** 扩展视图（新→旧）转成聊天消息（旧→新）；不渲染任何 action / toolbar */
export function supervisorMessages(view: ExtWireView | undefined): AssistantMessage[] {
  const items = view?.sections.flatMap((section) => section.items) ?? [];
  return [...items].reverse().map((item) => ({
    id: item.id,
    text: itemFullText(item),
    at: messageTimeFromId(item.id),
    time: item.meta ?? '',
    side: 'supervisor',
  }));
}

/**
 * 收件箱总条数：扩展把总数写在 messages section 的标题里（`未读 X · 共 Y` / `共 Y`）。
 * 分页读取时视图只带最近若干条，用它判断还有没有更早的消息可以加载。
 */
export function supervisorTotal(view: ExtWireView | undefined): number | undefined {
  const section = view?.sections.find((item) => item.id === 'messages') ?? view?.sections[0];
  const match = /共\s*(\d+)/.exec(section?.title ?? '');
  if (match === null) return undefined;
  const total = Number.parseInt(match[1]!, 10);
  return Number.isFinite(total) ? total : undefined;
}

export function formatMessageTime(at: number | undefined, fallback = ''): string {
  if (at === undefined) return fallback;
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return fallback;
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export type NoticeKind = 'inbox' | 'report' | 'task' | 'test' | 'audit';

/**
 * 识别发给主管的内部自动化/代理通知：收件箱通知、子会话汇报、任务卡、测试消息、
 * RUN AUDIT。这些不是给 Carl 的消息，个人助手页直接过滤掉不显示。只看固定前缀，
 * 不看 `origin`：网页输入和 Claude Float 语音转写也都是 `origin: 'cli'`，必须保留。
 */
export function automatedNotice(text: string): NoticeKind | null {
  const trimmed = text.trimStart();
  if (trimmed.startsWith('收件箱通知')) return 'inbox';
  if (trimmed.startsWith('[子会话汇报]')) return 'report';
  if (trimmed.startsWith('[任务卡]')) return 'task';
  if (trimmed.startsWith('[测试]')) return 'test';
  if (/^RUN\s+AUDIT\b/i.test(trimmed)) return 'audit';
  return null;
}

export function isAutomatedNotice(text: string): boolean {
  return automatedNotice(text) !== null;
}

/**
 * 会话时间线里的用户消息 → Carl 侧消息（旧→新）。只取 `kind: 'user'`：
 * - 本机发送的 local 条目（带 sending/queued/failed/… 状态）和其他设备的回显都算；
 * - `origin: 'cli'`（`trine-agent session send` 注入）也要显示：Claude Float 的
 *   语音消息就是先本地转写、再经 session send 写进主管会话的，属于 Carl 自己人
 *   发给主管的内容；过滤掉会导致语音消息只看到主管回复、看不到自己说的话；
 * - 空文本（旧版本残留等）跳过。
 */
export function timelineUserMessages(timeline: Timeline | undefined): SentMessage[] {
  if (timeline === undefined) return [];
  const out: SentMessage[] = [];
  for (const entry of timeline.entries) {
    if (entry.kind !== 'user') continue;
    const attachments = entry.attachments;
    if (entry.text.trim() === '' && (attachments === undefined || attachments.length === 0)) continue;
    const status: DeliveryStatus = entry.local ? deliveryStatusFromEntry(entry.status) : 'sent';
    out.push({
      id: entry.id,
      text: entry.text,
      at: entry.ts > 0 ? entry.ts : 0,
      status,
      ...(entry.failReason === undefined ? {} : { failReason: entry.failReason }),
      ...(attachments === undefined || attachments.length === 0 ? {} : { attachments }),
      ...(entry.recallingAt === undefined ? {} : { recalling: true }),
      ...(entry.parkedSeq === undefined ? {} : { parkedSeq: entry.parkedSeq }),
    });
  }
  return out;
}

/** 合并时间线来源与 localStorage 兜底记录，按 id 去重；时间线条目优先 */
export function mergeSentMessages(primary: readonly SentMessage[], fallback: readonly SentMessage[]): SentMessage[] {
  const seen = new Set<string>();
  const merged: SentMessage[] = [];
  for (const message of primary) {
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    merged.push(message);
  }
  for (const message of fallback) {
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    merged.push(message);
  }
  return merged;
}

/** 主管消息与本地 Carl 消息按时间合并；同一毫秒保持「主管先、本地后」的稳定顺序 */
export function mergeConversation(supervisor: AssistantMessage[], sent: readonly SentMessage[]): AssistantMessage[] {
  const entries: { message: AssistantMessage; order: number }[] = [
    ...supervisor.map((message, index) => ({ message, order: index * 2 })),
    // 发给主管的内部通知不是给 Carl 的：个人助手页直接过滤，不渲染任何气泡
    ...sent
      .filter((message) => !isAutomatedNotice(message.text))
      .map((message, index) => ({
        message: {
          id: message.id,
          text: message.text,
          at: message.at,
          time: '',
          side: 'carl' as const,
          ...(message.status === undefined ? {} : { status: message.status }),
          ...(message.failReason === undefined ? {} : { failReason: message.failReason }),
          ...(message.attachments === undefined ? {} : { attachments: message.attachments }),
          ...(message.recalling === true ? { recalling: true } : {}),
          ...(message.parkedSeq === undefined ? {} : { parkedSeq: message.parkedSeq }),
        },
        order: index * 2 + 1,
      })),
  ];
  entries.sort((a, b) => (a.message.at ?? 0) - (b.message.at ?? 0) || a.order - b.order);
  return entries.map((entry) => entry.message);
}

export function sentStorageKey(machineId: string, sessionId: string): string {
  return `trine.assistant.sent.${machineId}.${sessionId}`;
}

export function draftStorageKey(machineId: string, sessionId: string): string {
  return `trine.assistant.draft.${machineId}.${sessionId}`;
}

export interface ReadCursor {
  /** 最后一条已读的主管消息 id */
  id: string;
  /** 该消息的时间（id 里解析不出来时用本地读取时刻） */
  at: number;
}

export function readCursorStorageKey(machineId: string, sessionId: string): string {
  return `${READ_CURSOR_PREFIX}${machineId}.${sessionId}`;
}

export function loadReadCursor(machineId: string, sessionId: string): ReadCursor | null {
  try {
    const raw = globalThis.localStorage?.getItem(readCursorStorageKey(machineId, sessionId));
    if (raw === null || raw === undefined) return null;
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record['id'] !== 'string' || !Number.isFinite(record['at'])) return null;
    return { id: record['id'], at: record['at'] as number };
  } catch {
    return null;
  }
}

export function saveReadCursor(machineId: string, sessionId: string, cursor: ReadCursor): void {
  try {
    globalThis.localStorage?.setItem(readCursorStorageKey(machineId, sessionId), JSON.stringify(cursor));
  } catch {
    // 隐私模式 / 配额满：本次靠内存里的游标
  }
}

function isSentMessage(value: unknown): value is SentMessage {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record['text'] === 'string' && typeof record['id'] === 'string' && Number.isFinite(record['at']);
}

export function loadSentMessages(machineId: string, sessionId: string): SentMessage[] {
  try {
    const raw = globalThis.localStorage?.getItem(sentStorageKey(machineId, sessionId));
    if (raw === null || raw === undefined) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isSentMessage).slice(-SENT_LIMIT);
  } catch {
    return [];
  }
}

export function saveSentMessages(machineId: string, sessionId: string, messages: readonly SentMessage[]): void {
  try {
    globalThis.localStorage?.setItem(sentStorageKey(machineId, sessionId), JSON.stringify(messages.slice(-SENT_LIMIT)));
  } catch {
    // 隐私模式 / 配额满：本次仍能显示，只是刷新后不留
  }
}

export function loadDraft(machineId: string, sessionId: string): string {
  try {
    return globalThis.localStorage?.getItem(draftStorageKey(machineId, sessionId)) ?? '';
  } catch {
    return '';
  }
}

export function saveDraft(machineId: string, sessionId: string, text: string): void {
  try {
    if (text === '') globalThis.localStorage?.removeItem(draftStorageKey(machineId, sessionId));
    else globalThis.localStorage?.setItem(draftStorageKey(machineId, sessionId), text);
  } catch {
    // 存不了就只在本次页面里保留
  }
}

export function loadPinnedSession(): string | null {
  try {
    const value = globalThis.localStorage?.getItem(PINNED_SESSION_KEY);
    return value === undefined || value === null || value === '' ? null : value;
  } catch {
    return null;
  }
}

export function savePinnedSession(sessionId: string | null): void {
  try {
    if (sessionId === null || sessionId === '') globalThis.localStorage?.removeItem(PINNED_SESSION_KEY);
    else globalThis.localStorage?.setItem(PINNED_SESSION_KEY, sessionId);
  } catch {
    // 存不了就每次按最近会话 / 扩展提示选
  }
}

function loadVoiceHintDismissed(): boolean {
  try {
    return globalThis.localStorage?.getItem(VOICE_HINT_KEY) === '1';
  } catch {
    return false;
  }
}

function saveVoiceHintDismissed(): void {
  try {
    globalThis.localStorage?.setItem(VOICE_HINT_KEY, '1');
  } catch {
    // 关不掉也不影响使用
  }
}

function sameStatusMap(a: Record<string, DeliveryStatus>, b: Record<string, DeliveryStatus>): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => a[key] === b[key]);
}

/**
 * 从 client 时间线回读本地消息状态。没有 timeline 能力（旧 client / 测试替身）时
 * 返回空表，界面退回 SentMessage.status。
 */
function useDeliveryStatuses(
  client: ReturnType<typeof useClient>,
  machineId: string | null,
  sessionId: string | undefined,
): Record<string, DeliveryStatus> {
  const [statuses, setStatuses] = useState<Record<string, DeliveryStatus>>({});

  useEffect(() => {
    if (client === null || machineId === null || sessionId === undefined) {
      setStatuses({});
      return;
    }
    const timelineOf = (client as unknown as {
      timeline?: (m: string, s: string) => { entries: readonly { kind: string; local?: boolean; id?: string; status?: string }[] };
    }).timeline;
    if (typeof timelineOf !== 'function') return;

    const read = (): void => {
      let entries: readonly { kind: string; local?: boolean; id?: string; status?: string }[] = [];
      try {
        entries = timelineOf.call(client, machineId, sessionId).entries;
      } catch {
        return;
      }
      const next: Record<string, DeliveryStatus> = {};
      for (const entry of entries) {
        if (entry.kind === 'user' && entry.local === true && typeof entry.id === 'string') {
          next[entry.id] = deliveryStatusFromEntry(entry.status);
        }
      }
      setStatuses((prev) => (sameStatusMap(prev, next) ? prev : next));
    };

    read();
    return client.on('timeline', (m, s) => {
      if (m === machineId && s === sessionId) read();
    });
  }, [client, machineId, sessionId]);

  return statuses;
}

/**
 * 订阅某个会话的 client 时间线：打开会话（触发 sync / 持久化加载）、读当前值、
 * 跟 `timeline` 事件实时更新，离开时 closeSession。旧 client / 测试替身缺这些
 * 方法时安静跳过，只读已有时间线。
 */
function useSessionTimeline(
  client: ReturnType<typeof useClient>,
  machineId: string | null,
  sessionId: string | undefined,
): Timeline | undefined {
  const key = machineId !== null && sessionId !== undefined ? timelineKey(machineId, sessionId) : null;
  // 带上 key：切换目标会话的当帧不会拿上一个会话的时间线渲染
  const [state, setState] = useState<{ key: string; timeline: Timeline | undefined } | null>(null);

  useEffect(() => {
    if (client === null || machineId === null || sessionId === undefined || key === null) {
      setState(null);
      return;
    }
    const api = client as unknown as {
      openSession?: (m: string, s: string) => boolean;
      closeSession?: (m: string, s: string) => void;
      timeline?: (m: string, s: string) => Timeline;
    };
    let opened = false;
    if (typeof api.openSession === 'function') {
      try {
        opened = api.openSession.call(client, machineId, sessionId) !== false;
      } catch {
        opened = true;
      }
    }
    const read = (): Timeline | undefined => {
      if (typeof api.timeline !== 'function') return undefined;
      try {
        return api.timeline.call(client, machineId, sessionId);
      } catch {
        return undefined;
      }
    };
    setState({ key, timeline: read() });
    const off = client.on('timeline', (m, s) => {
      if (m === machineId && s === sessionId) setState({ key, timeline: read() });
    });
    return () => {
      off();
      if (opened && typeof api.closeSession === 'function') {
        try {
          api.closeSession.call(client, machineId, sessionId);
        } catch {
          // 关闭失败不影响离开页面
        }
      }
    };
  }, [client, machineId, sessionId, key]);

  return state !== null && state.key === key ? state.timeline : undefined;
}

/**
 * 找出提供 supervisor-inbox 的在线机器。目录请求是现有接口，按机器逐个问；
 * 找到第一台就停（通常只有一台）。
 */
function useSupervisorMachine(preferred: string | null): { machineId: string | null; loading: boolean; candidates: number } {
  const client = useClient();
  const machines = useTrine((s) => s.machines);
  const [state, setState] = useState<{ machineId: string | null; loading: boolean; candidates: number }>({
    machineId: null,
    loading: true,
    candidates: 0,
  });

  // 只把「在线 + 报告有扩展」的机器 id 拼成标量 key：别的字段（标题、用量）变化不重跑。
  // 已指定 machine 时放到最前面。
  const sinceKey = useMemo(() => {
    const ids = Object.keys(machines)
      .filter((id) => {
        const m = machines[id];
        return m?.online === true && (m.info?.extensions?.count ?? 0) > 0;
      })
      .sort();
    if (preferred !== null && ids.includes(preferred)) {
      return [preferred, ...ids.filter((id) => id !== preferred)].join(',');
    }
    return ids.join(',');
  }, [machines, preferred]);

  useEffect(() => {
    if (client === null) {
      setState({ machineId: null, loading: true, candidates: 0 });
      return;
    }
    const ids = sinceKey === '' ? [] : sinceKey.split(',');
    if (ids.length === 0) {
      // 找到过就保持选中：机器临时离线时聊天和输入框不能消失（离线也要能排队发）
      setState((prev) => ({ machineId: prev.machineId, loading: false, candidates: 0 }));
      return;
    }
    let cancelled = false;
    setState((prev) => ({ machineId: prev.machineId, loading: true, candidates: ids.length }));
    void (async () => {
      for (const machineId of ids) {
        try {
          const res = await client.extRequest(machineId, { type: 'ext.catalog.request' } as never, ['ext.catalog.response']);
          if (cancelled) return;
          if (hasSupervisor(res.items as ExtCatalogItem[])) {
            setState({ machineId, loading: false, candidates: ids.length });
            return;
          }
        } catch {
          // 这台机器没答上来（离线 / 旧 agent）：试下一台
        }
      }
      if (!cancelled) setState((prev) => ({ machineId: prev.machineId, loading: false, candidates: ids.length }));
    })();
    return () => {
      cancelled = true;
    };
  }, [client, sinceKey]);

  return state;
}

function StatusLine({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <p className="text-text-3 px-1 py-2 text-[13px]">{children}</p>;
}

function MessageSkeleton(): React.JSX.Element {
  return (
    <div className="space-y-3" aria-hidden data-testid="assistant-skeleton">
      <div className="bg-surface-2 motion-safe:animate-pulse h-14 w-[72%] rounded-2xl rounded-bl-md" />
      <div className="bg-surface-2 motion-safe:animate-pulse ml-auto h-10 w-[48%] rounded-2xl rounded-br-md" />
      <div className="bg-surface-2 motion-safe:animate-pulse h-20 w-[78%] rounded-2xl rounded-bl-md" />
    </div>
  );
}

export function AssistantView(): React.JSX.Element {
  const client = useClient();
  const paired = useTrine((s) => s.paired);
  const connection = useTrine((s) => s.connection.status);
  const [params] = useSearchParams();
  const querySession = params.get('session');
  // PWA 从主屏重开时 URL 可能没有 query：记住上次深链的会话
  const [rememberedSession] = useState(() => loadPinnedSession());
  const preferred = params.get('machine');
  const discovery = useSupervisorMachine(preferred);
  const machineId = discovery.machineId;

  const catalog = useExtCatalog(machineId ?? undefined);
  const ext = useMemo(
    () => (catalog === null ? undefined : extensionsFor(catalog, 'workspacePanel').find((e) => e.id === EXT_ID)),
    [catalog],
  );
  const machine = useTrine((s) => (machineId === null ? undefined : s.machines[machineId]));
  const sessions = useTrine((s) => (machineId === null ? undefined : s.sessions[machineId]));
  // 扩展 view 给的主管会话 id 存在 state 里：先按 pinned/最近读一次 view，
  // 拿到提示后 target 变成主管会话，下一次 read 就会用主管的 cwd，避免循环。
  const [hintSessionId, setHintSessionId] = useState<string | null>(null);
  const hinted = hintSessionId === null ? undefined : sessions?.[hintSessionId];
  // 扩展视图给出的主管会话（hint）优先于本地记住的旧 pinned / URL 里的旧 ?session：
  // 换班后旧 id 不能继续压住新主管。没有 hint 时才回退 query / remembered。
  const queriedSession = querySession !== null && querySession !== '' ? querySession : null;
  const pinnedSession = hintSessionId ?? queriedSession ?? rememberedSession;
  const target = useMemo(
    () => pickReplyTarget(sessions, pinnedSession, hinted),
    [sessions, pinnedSession, hinted],
  );
  const replySessionId = target?.sessionId;
  const online = machine?.online === true;
  const canSpeak = speechSupported();
  const connectionState = assistantConnectionState({
    paired,
    connection,
    discovering: discovery.loading,
    machineId,
    machineOnline: machine?.online ?? undefined,
  });

  // 收件箱按页读取：默认只拉最近 SUPERVISOR_PAGE_SIZE 条，不再每次轮询都把整份历史
  // （最多 200 条、每条带全文）搬一遍；点「加载更早消息」再按步长扩大窗口。
  const [supervisorLimit, setSupervisorLimit] = useState(SUPERVISOR_PAGE_SIZE);
  useEffect(() => {
    setSupervisorLimit(SUPERVISOR_PAGE_SIZE);
  }, [machineId, replySessionId]);

  const read = useExtRead(
    machineId !== null && ext !== undefined && target !== undefined
      ? { machineId, ext: ext.id, op: 'view', point: 'workspacePanel', cwd: target.cwd }
      : null,
    { watch: true, query: `limit=${supervisorLimit}` },
  );
  const view = read.response?.ok === true ? read.response.view : undefined;
  const supervisor = useMemo(() => supervisorMessages(view), [view]);
  const totalSupervisor = useMemo(() => supervisorTotal(view), [view]);
  const viewHint = useMemo(() => supervisorTargetFromView(view, sessions), [view, sessions]);

  useEffect(() => {
    if (viewHint !== undefined && viewHint.sessionId !== hintSessionId) setHintSessionId(viewHint.sessionId);
  }, [viewHint, hintSessionId]);

  // 深链会话：没有 hint 时才用 query 记住默认；hint（当前主管）永远覆盖旧 pinned
  useEffect(() => {
    if (hintSessionId === null && querySession !== null && querySession !== '') savePinnedSession(querySession);
  }, [querySession, hintSessionId]);

  useEffect(() => {
    if (hintSessionId !== null && loadPinnedSession() !== hintSessionId) {
      savePinnedSession(hintSessionId);
    }
  }, [hintSessionId]);

  // Service Worker 只认 IndexedDB 里的主管 id：提示变化（轮换 / 换机器）就同步更新
  useEffect(() => {
    if (hintSessionId !== null) void setSupervisorSessionForPush(hintSessionId);
  }, [hintSessionId]);

  // 断线恢复后自动补一次读取：轮询 / 推送可能刚好在断线期间错过
  useEffect(() => {
    if (connection === 'open' && online && read.failure !== undefined) read.refresh();
  }, [connection, online, read.failure]);

  // 页面可见性：隐藏时暂停轮询，恢复可见立即补一次 force refresh
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState === 'visible');
  useEffect(() => {
    const update = (): void => {
      const visible = document.visibilityState === 'visible';
      setPageVisible(visible);
      if (visible) {
        // 同一次 visibilitychange 里立刻补读，不等状态重渲染
        if (connection === 'open' && online) read.refresh();
      }
    };
    update();
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, online, read.refresh]);

  // 页面可见且在线时每 3 秒强制刷新收件箱；隐藏 / 离线自动停止
  const canPoll =
    pageVisible &&
    connection === 'open' &&
    online &&
    machineId !== null &&
    ext !== undefined &&
    target !== undefined;
  useEffect(() => {
    if (!canPoll) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') read.refresh();
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [canPoll, read.refresh]);

  const [sent, setSent] = useState<SentMessage[]>([]);
  const replyKey = machineId !== null && replySessionId !== undefined ? timelineKey(machineId, replySessionId) : null;
  const syncing = useTrine((s) => (replyKey === null ? undefined : s.syncing[replyKey]));
  const timeline = useSessionTimeline(client, machineId, replySessionId);
  const statuses = useDeliveryStatuses(client, machineId, replySessionId);

  // 与聊天页同一判据：同步结束、机器在线且 agent 支持时自动拉一页本机历史，
  // 让 Carl 之前从电脑/手机发出的消息在刷新或换设备后也能回显。
  const autoLoadHistory =
    replySessionId !== undefined &&
    shouldAutoLoadHistory({
      timeline: timeline ?? emptyTimeline(),
      syncing,
      machine,
    });
  useEffect(() => {
    if (!autoLoadHistory || client === null || machineId === null || replySessionId === undefined) return;
    const loadHistory = (client as unknown as {
      loadHistory?: (m: string, s: string, options?: { older?: boolean }) => Promise<void>;
    }).loadHistory;
    if (typeof loadHistory !== 'function') return;
    void loadHistory.call(client, machineId, replySessionId).catch(() => {
      // 失败不自动重试；下一次机器上线 / 切换目标会再试
    });
  }, [autoLoadHistory, client, machineId, replySessionId]);
  const [draft, setDraft] = useState('');
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [voiceTier, setVoiceTier] = useState<ChineseVoiceTier>(() => chineseVoiceTier());
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>(() => getSpeechVoices());
  const [selectedVoice, setSelectedVoice] = useState<string>(() => selectedVoiceId());
  const [voiceHintDismissed, setVoiceHintDismissed] = useState(() => loadVoiceHintDismissed());
  const [notice, setNotice] = useState<string | null>(null);
  const [usageOpen, setUsageOpen] = useState(false);
  const [connOpen, setConnOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [lastRefreshAt, setLastRefreshAt] = useState<number | null>(null);
  const [readCursor, setReadCursor] = useState<ReadCursor | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, true>>({});
  const [recallingIds, setRecallingIds] = useState<Record<string, true>>({});
  const [showLatest, setShowLatest] = useState(false);
  const [newCount, setNewCount] = useState(0);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const stickToBottomRef = useRef(true);
  const previousCountRef = useRef(0);
  const restoreScrollRef = useRef<{ height: number; top: number } | null>(null);
  const readCursorRef = useRef<ReadCursor | null>(null);
  const attach = useAttachmentDrafts(replyKey ?? 'assistant:none');

  // 每次拿到主管收件箱的新应答就记为「最近同步」
  useEffect(() => {
    if (read.response !== undefined) setLastSyncedAt(Date.now());
  }, [read.response]);

  // 连接状态卡片 / 输入设置弹层支持 Esc 关闭
  useEffect(() => {
    if (!connOpen && !settingsOpen) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setConnOpen(false);
        setSettingsOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [connOpen, settingsOpen]);

  const draftKey = machineId !== null && replySessionId !== undefined ? draftStorageKey(machineId, replySessionId) : null;

  // 换机器 / 换回复目标时载入各自的本地记录、草稿与已读游标
  useEffect(() => {
    if (machineId === null || replySessionId === undefined) {
      setSent([]);
      setDraft('');
      readCursorRef.current = null;
      setReadCursor(null);
      return;
    }
    setSent(loadSentMessages(machineId, replySessionId));
    setDraft(loadDraft(machineId, replySessionId));
    const cursor = loadReadCursor(machineId, replySessionId);
    readCursorRef.current = cursor;
    setReadCursor(cursor);
    setExpandedIds({});
    setRecallingIds({});
  }, [machineId, replySessionId]);

  const timelineSent = useMemo(() => timelineUserMessages(timeline), [timeline]);
  const allSent = useMemo(() => mergeSentMessages(timelineSent, sent), [timelineSent, sent]);
  const messages = useMemo(() => mergeConversation(supervisor, allSent), [supervisor, allSent]);

  // 已读游标之后的主管消息算未读；游标指向的消息被删 / 不在当前页时按时间比较
  const unreadIds = useMemo(() => {
    const ids = new Set<string>();
    if (replySessionId === undefined || supervisor.length === 0) return ids;
    const cursor = readCursor;
    const cursorIndex = cursor === null ? -1 : supervisor.findIndex((message) => message.id === cursor.id);
    supervisor.forEach((message, index) => {
      const unread =
        cursor === null || (cursorIndex >= 0 ? index > cursorIndex : (message.at ?? 0) > cursor.at);
      if (unread) ids.add(message.id);
    });
    return ids;
  }, [supervisor, readCursor, replySessionId]);
  const unreadCount = unreadIds.size;
  const firstUnreadId = useMemo(
    () => messages.find((message) => message.side === 'supervisor' && unreadIds.has(message.id))?.id,
    [messages, unreadIds],
  );
  const lastMessage = messages[messages.length - 1];
  const waitingCarlId = lastMessage?.side === 'carl' && lastMessage.status !== 'failed' ? lastMessage.id : undefined;
  const sessionState = timeline?.state ?? target?.state;
  const processing = sessionState === 'running' || sessionState === 'waiting_permission';

  // 时间线状态回写本地记录：刷新后仍能看到上次的「已送达 / 失败」
  useEffect(() => {
    if (machineId === null || replySessionId === undefined) return;
    setSent((prev) => {
      let changed = false;
      const next = prev.map((message) => {
        const derived = statuses[message.id];
        if (derived === undefined || derived === message.status) return message;
        // 已经确认过的消息不因为时间线暂时缺条目而倒退回「发送中」
        if (message.status === 'sent' && derived !== 'sent') return message;
        changed = true;
        return { ...message, status: derived };
      });
      if (!changed) return prev;
      saveSentMessages(machineId, replySessionId, next);
      return next;
    });
  }, [statuses, machineId, replySessionId]);

  const markSupervisorRead = (): void => {
    if (machineId === null || replySessionId === undefined) return;
    const latest = [...supervisor].reverse().find((message) => message.side === 'supervisor');
    if (latest === undefined) return;
    if (readCursorRef.current?.id === latest.id) return;
    const cursor: ReadCursor = { id: latest.id, at: latest.at ?? Date.now() };
    readCursorRef.current = cursor;
    setReadCursor(cursor);
    saveReadCursor(machineId, replySessionId, cursor);
  };

  const scrollToLatest = (smooth = false): void => {
    const el = scrollRef.current;
    if (el === null) return;
    try {
      el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    } catch {
      el.scrollTop = el.scrollHeight;
    }
    stickToBottomRef.current = true;
    setShowLatest(false);
    setNewCount(0);
    markSupervisorRead();
  };

  const hasOlderSupervisor = totalSupervisor !== undefined && supervisor.length < totalSupervisor;

  const loadOlderSupervisor = (): void => {
    const el = scrollRef.current;
    if (el !== null) restoreScrollRef.current = { height: el.scrollHeight, top: el.scrollTop };
    setSupervisorLimit((limit) => Math.min(totalSupervisor ?? limit + SUPERVISOR_PAGE_SIZE, limit + SUPERVISOR_PAGE_SIZE));
  };

  // 换会话：重新贴底
  useEffect(() => {
    previousCountRef.current = 0;
    restoreScrollRef.current = null;
    stickToBottomRef.current = true;
    setShowLatest(false);
    setNewCount(0);
  }, [machineId, replySessionId]);

  // 新消息：用户在底部才跟到底；正在看历史就只提示，不抢滚动
  useEffect(() => {
    const total = messages.length;
    const previous = previousCountRef.current;
    previousCountRef.current = total;
    // 加载更早消息：保持当前阅读位置，不当成新消息滚到底 / 计数
    if (restoreScrollRef.current !== null) {
      const { height, top } = restoreScrollRef.current;
      restoreScrollRef.current = null;
      const el = scrollRef.current;
      if (el !== null) el.scrollTop = el.scrollHeight - height + top;
      return;
    }
    if (total === previous) return;
    if (stickToBottomRef.current) scrollToLatest(false);
    else if (total > previous) setNewCount((count) => count + (total - previous));
  }, [messages.length, machineId, replySessionId]);

  // 输入框随内容长高，最高 160px（约 6 行），超过后内部滚动
  useEffect(() => {
    const el = inputRef.current;
    if (el === null) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 44), 160)}px`;
  }, [draft]);

  // iOS 的 voiceschanged 可能晚于首帧；监听一次，音色列表与提示会随之更新
  useEffect(() => {
    const synthesis = (globalThis as { speechSynthesis?: SpeechSynthesis }).speechSynthesis;
    if (synthesis === undefined || typeof synthesis.addEventListener !== 'function') return;
    const update = (): void => {
      setVoiceTier(chineseVoiceTier());
      setVoices(getSpeechVoices());
    };
    update();
    synthesis.addEventListener('voiceschanged', update);
    return () => synthesis.removeEventListener('voiceschanged', update);
  }, []);

  // 离开助手页时停止朗读，避免后台继续念
  useEffect(() => () => stopSpeech(), []);
  // 卸载时清掉 inline 提示的计时器
  useEffect(
    () => () => {
      if (noticeTimer.current !== null) clearTimeout(noticeTimer.current);
    },
    [],
  );

  // client 还没建好时 paired 只是 store 的初始值（false），不能据此判断没配对。
  // 启动期先给「正在启动」，等 client 到位再看真正的配对状态。
  if (client === null) {
    return (
      <main className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 text-sm" data-testid="assistant-starting">
        <span className="text-brand font-mono text-3xl motion-safe:animate-pulse" aria-hidden>
          ◈
        </span>
        <p className="text-text-3">正在启动…</p>
      </main>
    );
  }

  if (!paired) {
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="assistant-view">
        <AppHead
          back="/"
          backOnDesktop
          backLabel="返回主界面"
          title={SUPERVISOR_TITLE}
          meta={<span data-testid="assistant-head-meta">未配对 · 无会话</span>}
          right={
            <span className="relative flex items-center">
              <button
                type="button"
                onClick={() => setConnOpen((open) => !open)}
                className="hover:bg-surface-2 text-text-3 -my-2 flex min-h-11 items-center gap-1 rounded-lg px-1.5 text-[11.5px]"
                data-testid="assistant-online"
                data-state="unpaired"
                aria-expanded={connOpen}
                aria-haspopup="dialog"
                aria-label="连接状态：未配对"
                title="连接状态"
              >
                <span className="bg-current size-1.5 shrink-0 rounded-full" aria-hidden />
                未配对
              </button>
              {connOpen && (
                <>
                  <button
                    type="button"
                    aria-label="关闭连接状态"
                    tabIndex={-1}
                    className="fixed inset-0 z-20 cursor-default"
                    onClick={() => setConnOpen(false)}
                  />
                  <div
                    role="dialog"
                    aria-label="连接状态"
                    data-testid="connection-card"
                    className="border-border bg-surface absolute top-full right-0 z-30 mt-1 w-64 max-w-[calc(100vw-2rem)] rounded-xl border p-3 text-left shadow-lg"
                  >
                    <div className="text-text-3 flex items-center gap-1.5 text-[12.5px] font-medium">
                      <span className="bg-current size-1.5 rounded-full" aria-hidden />
                      未配对
                    </div>
                    <p className="text-text-2 mt-1 text-[12px] leading-snug">还没有配对机器，先完成配对再使用助手。</p>
                    <dl className="text-text-2 mt-3 space-y-1 text-[12px]">
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-text-3">最近同步</dt>
                        <dd>—</dd>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-text-3">最近刷新</dt>
                        <dd>—</dd>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-text-3">已读至</dt>
                        <dd>—</dd>
                      </div>
                    </dl>
                  </div>
                </>
              )}
            </span>
          }
        />
        <main className="mx-auto flex min-h-0 max-w-sm flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
          <span className="text-brand font-mono text-4xl" aria-hidden>
            ◈
          </span>
          <h2 className="text-xl font-semibold">还没有配对任何机器</h2>
          <p className="text-text-2 text-sm">先完成配对，再使用助手模式。</p>
          <Button asChild>
            <NavLink to="/pair">配对机器</NavLink>
          </Button>
        </main>
      </div>
    );
  }

  /** 输入框下方的轻提示：默认 1.5 秒自动消失，不弹 toast、不带会话标题 */
  const showNotice = (text: string, duration = 1500): void => {
    setNotice(text);
    if (noticeTimer.current !== null) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => {
      setNotice(null);
      noticeTimer.current = null;
    }, duration);
  };

  const handleRefresh = (): void => {
    setLastRefreshAt(Date.now());
    read.refresh();
  };

  const attachSupported =
    agentSupportsAttachments(machine?.info?.agentVersion) &&
    capabilitiesOf(machine?.info, target)?.attachments === true;
  const attachDisabledReason = attachSupported
    ? undefined
    : machine?.info === undefined
      ? '机器信息还没到，暂时不能添加附件'
      : !agentSupportsAttachments(machine?.info?.agentVersion)
        ? '这台 agent 版本过旧，不支持图片或文件附件'
        : '当前会话的引擎不支持附件';

  const copyMessage = (message: AssistantMessage): void => {
    void copyText(message.text).then(
      () => showNotice('已复制'),
      () => showNotice('复制失败', 2600),
    );
  };

  const quoteMessage = (message: AssistantMessage): void => {
    const quoted = message.text
      .trim()
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');
    const prefix = `${quoted}\n\n`;
    const next = draft.trim() === '' ? prefix : `${prefix}${draft}`;
    setDraft(next);
    if (machineId !== null && replySessionId !== undefined) saveDraft(machineId, replySessionId, next);
    inputRef.current?.focus();
    showNotice('已引用，继续输入回复');
  };

  const toggleExpanded = (id: string): void => {
    setExpandedIds((previous) => {
      if (previous[id] === true) {
        const next = { ...previous };
        delete next[id];
        return next;
      }
      return { ...previous, [id]: true };
    });
  };

  const recallMessage = (message: AssistantMessage): void => {
    if (client === null || machineId === null || target === undefined) return;
    try {
      if (message.parkedSeq !== undefined) {
        if (typeof client.recallParked !== 'function') {
          showNotice('当前客户端不支持撤回', 2600);
          return;
        }
        const ok = client.recallParked(machineId, target.sessionId, message.id);
        if (!ok) {
          showNotice('撤回失败，消息可能已经发出', 2600);
          return;
        }
        setRecallingIds((previous) => ({ ...previous, [message.id]: true }));
        replaceSent((previous) => previous.filter((item) => item.id !== message.id));
        showNotice('已撤回');
        return;
      }
      if (typeof client.recallQueued !== 'function') {
        showNotice('当前客户端不支持撤回', 2600);
        return;
      }
      client.recallQueued(machineId, target.sessionId, message.id);
      setRecallingIds((previous) => ({ ...previous, [message.id]: true }));
      // 本地兜底记录一并去掉，避免撤回成功、时间线删掉条目后旧记录又冒出来
      replaceSent((previous) => previous.filter((item) => item.id !== message.id));
      showNotice('正在撤回…');
    } catch {
      showNotice('撤回失败，请稍后再试', 2600);
    }
  };

  const togglePlay = (message: AssistantMessage): void => {
    if (!canSpeak) {
      showNotice('此浏览器不支持语音合成，只能看文字');
      return;
    }
    if (playingId === message.id) {
      stopSpeech();
      setPlayingId(null);
      return;
    }
    // speak() 内部会先 stopSpeech()，保证切换朗读时上一条立即停
    setPlayingId(message.id);
    void speak(
      { type: 'speak', text: message.text },
      { onError: () => showNotice('语音播放失败，请检查系统音色', 2600) },
    ).finally(() => {
      setPlayingId((current) => (current === message.id ? null : current));
    });
  };

  const replaceSent = (updater: (previous: SentMessage[]) => SentMessage[]): void => {
    if (machineId === null || replySessionId === undefined) return;
    setSent((previous) => {
      const next = updater(previous).slice(-SENT_LIMIT);
      saveSentMessages(machineId, replySessionId, next);
      return next;
    });
  };

  const send = (): void => {
    const text = draft.trim();
    if (client === null || machineId === null || target === undefined) return;
    const attachmentList = attach.drafts;
    if (text === '' && attachmentList.length === 0) return;
    if (!attachSupported && attachmentList.length > 0) {
      showNotice(attachDisabledReason ?? '当前会话不支持附件', 2600);
      return;
    }
    if (!attach.ready) {
      showNotice('附件还在上传，请稍候');
      return;
    }
    const refs = draftRefs(attachmentList);
    const at = Date.now();
    let id = `c-${at.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    let status: DeliveryStatus = online ? 'sending' : 'queued';
    let failReason: string | undefined;
    try {
      const clientMsgId = client.sendInput(machineId, target.sessionId, text, refs);
      if (typeof clientMsgId === 'string' && clientMsgId !== '') id = clientMsgId;
    } catch (err) {
      status = 'failed';
      failReason = err instanceof Error ? err.message : String(err);
    }
    const message: SentMessage = {
      id,
      text,
      at,
      status,
      ...(failReason === undefined ? {} : { failReason }),
      ...(refs.length === 0 ? {} : { attachments: refs }),
    };
    replaceSent((previous) => [...previous, message]);
    if (status === 'failed') {
      showNotice('发送失败，可点重试', 2600);
    } else {
      if (attachmentList.length > 0) attach.take();
      setDraft('');
      if (draftKey !== null) saveDraft(machineId, replySessionId!, '');
      showNotice(online ? '已送达' : '机器离线，已排队');
    }
    scrollToLatest();
  };

  const clearDraftIfMatches = (text: string): void => {
    if (draft.trim() !== text.trim()) return;
    setDraft('');
    if (machineId !== null && replySessionId !== undefined) saveDraft(machineId, replySessionId, '');
  };

  const retry = (message: { id: string; text: string; attachments?: HistoryAttachment[] }): void => {
    if (client === null || machineId === null || target === undefined) return;
    let accepted = false;
    try {
      const retryInput = (client as unknown as { retryInput?: (m: string, s: string, id: string) => boolean }).retryInput;
      if (typeof retryInput === 'function') accepted = retryInput.call(client, machineId, target.sessionId, message.id);
    } catch {
      accepted = false;
    }
    if (accepted) {
      replaceSent((previous) =>
        previous.map((item) => (item.id === message.id ? { ...item, status: 'sending' } : item)),
      );
      clearDraftIfMatches(message.text);
      showNotice('正在重试');
      scrollToLatest();
      return;
    }
    // 刷新后时间线里已经没有这条（或旧 client）：按新消息重发（附件带原引用）
    const refs = message.attachments === undefined ? [] : attachmentRefs(message);
    try {
      const nextId = client.sendInput(machineId, target.sessionId, message.text, refs);
      if (refs.length > 0 && attach.drafts.length > 0) attach.take();
      replaceSent((previous) =>
        previous.map((item) =>
          item.id === message.id
            ? {
                ...item,
                id: typeof nextId === 'string' && nextId !== '' ? nextId : item.id,
                at: Date.now(),
                status: online ? 'sending' : 'queued',
                failReason: undefined,
              }
            : item,
        ),
      );
      clearDraftIfMatches(message.text);
      showNotice(online ? '正在重试' : '机器离线，已排队');
      scrollToLatest();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      replaceSent((previous) =>
        previous.map((item) =>
          item.id === message.id ? { ...item, status: 'failed', failReason: reason } : item,
        ),
      );
      showNotice('重试失败，请稍后再试', 2600);
    }
  };

  const dismissVoiceHint = (): void => {
    setVoiceHintDismissed(true);
    saveVoiceHintDismissed();
  };

  const onChatScroll = (): void => {
    const el = scrollRef.current;
    if (el === null) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance <= 64;
    stickToBottomRef.current = nearBottom;
    setShowLatest(!nearBottom);
    if (nearBottom) {
      setNewCount(0);
      markSupervisorRead();
    }
  };

  const canReply = target !== undefined;
  const machineLabel = machine?.info?.name ?? (machineId === null ? '未连接' : machineId.slice(0, 8));
  const sessionLabel = replySessionId === undefined ? '—' : replySessionId.slice(0, 8);
  const usageAvailable = machineId !== null && supportsUsageStats(machine?.info);
  const loadingMessages =
    machineId !== null && ext !== undefined && target !== undefined && read.response === undefined && read.failure === undefined;
  const showEmpty = view !== undefined && messages.length === 0;
  const availableVoices = chineseVoices(voices);
  const selectedVoiceValue = availableVoices.some((voice) => voiceId(voice) === selectedVoice)
    ? selectedVoice
    : '';
  const currentVoice = resolveChineseVoice(voices);

  const attachmentActionsFor = (entryId: string): AttachmentActions | undefined => {
    if (client === null || machineId === null || replySessionId === undefined) return undefined;
    if (typeof client.openAttachment !== 'function' || typeof client.attachmentUrl !== 'function') return undefined;
    return {
      open: (index) => client.openAttachment(machineId, replySessionId, entryId, index),
      cached: (blobId) => client.attachmentUrl(blobId),
    };
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="assistant-view">
      <AppHead
        back="/"
        backOnDesktop
        backLabel="返回主界面"
        title={SUPERVISOR_TITLE}
        meta={
          <span data-testid="assistant-head-meta">
            {machineLabel} · 会话 {sessionLabel}
          </span>
        }
        right={
          <span className="relative flex items-center gap-0.5">
            {usageAvailable && (
              <button
                type="button"
                onClick={() => setUsageOpen(true)}
                className="text-text-2 hover:text-text -my-2 flex size-11 items-center justify-center rounded-lg"
                aria-label="用量统计"
                aria-haspopup="dialog"
                title="用量统计"
                data-testid="assistant-usage-open"
              >
                <BarChart3Icon className="size-4" aria-hidden />
              </button>
            )}
            <button
              type="button"
              onClick={() => setConnOpen((open) => !open)}
              className={cn(
                'hover:bg-surface-2 -my-2 flex min-h-11 items-center gap-1 rounded-lg px-1.5 text-[11.5px]',
                CONNECTION_TONE[connectionState],
              )}
              data-testid="assistant-online"
              data-state={connectionState}
              aria-expanded={connOpen}
              aria-haspopup="dialog"
              aria-label={`连接状态：${CONNECTION_LABEL[connectionState]}`}
              title="连接状态"
            >
              <span className="bg-current size-1.5 shrink-0 rounded-full" aria-hidden />
              {CONNECTION_LABEL[connectionState]}
            </button>
            {connOpen && (
              <>
                <button
                  type="button"
                  aria-label="关闭连接状态"
                  tabIndex={-1}
                  className="fixed inset-0 z-20 cursor-default"
                  onClick={() => setConnOpen(false)}
                />
                <div
                  role="dialog"
                  aria-label="连接状态"
                  data-testid="connection-card"
                  className="border-border bg-surface absolute top-full right-0 z-30 mt-1 w-64 max-w-[calc(100vw-2rem)] rounded-xl border p-3 text-left shadow-lg"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={cn('flex items-center gap-1.5 text-[12.5px] font-medium', CONNECTION_TONE[connectionState])}
                    >
                      <span className="bg-current size-1.5 rounded-full" aria-hidden />
                      {CONNECTION_LABEL[connectionState]}
                    </span>
                    <span className="text-text-3 truncate text-[11px]">{machineLabel}</span>
                  </div>
                  <p className="text-text-2 mt-1 text-[12px] leading-snug">{CONNECTION_DETAIL[connectionState]}</p>
                  <dl className="text-text-2 mt-3 space-y-1 text-[12px]">
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-text-3">最近同步</dt>
                      <dd data-testid="connection-last-sync">
                        {lastSyncedAt === null ? '—' : `${formatRelativeTime(lastSyncedAt)} · ${formatClock(lastSyncedAt)}`}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-text-3">最近刷新</dt>
                      <dd data-testid="connection-last-refresh">
                        {lastRefreshAt === null ? '—' : formatClock(lastRefreshAt)}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-text-3">已读至</dt>
                      <dd data-testid="connection-read-cursor">
                        {readCursor === null ? '—' : formatClock(readCursor.at)}
                        {unreadCount > 0 ? ` · ${unreadCount} 条未读` : ''}
                      </dd>
                    </div>
                  </dl>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleRefresh}
                    disabled={target === undefined || read.loading}
                    className="mt-3 min-h-11 w-full"
                    aria-label="刷新主管消息"
                    data-testid="connection-refresh"
                  >
                    <RotateCcwIcon className="size-3.5" aria-hidden />
                    刷新
                  </Button>
                </div>
              </>
            )}
          </span>
        }
      />

      {(connectionState === 'offline' || connectionState === 'reconnecting') && (
        <div
          className="border-amber-border bg-amber-soft text-amber flex shrink-0 items-center gap-2 border-b px-3.5 py-2 text-[12px]"
          role="status"
          data-testid="assistant-offline-banner"
        >
          <WifiOffIcon className="size-3.5 shrink-0" aria-hidden />
          <span>
            {connectionState === 'reconnecting'
              ? '连接中断，正在重连 · 消息会先排队，恢复后自动送达'
              : machineId === null
                ? '没有找到在线的 agent · 消息会先排队，恢复后自动送达'
                : '机器离线 · 消息会先排队，恢复后自动送达'}
          </span>
        </div>
      )}

      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          onScroll={onChatScroll}
          className="absolute inset-0 overflow-y-auto overscroll-contain px-3 py-3"
          data-testid="assistant-chat"
          role="log"
          aria-label="对话消息"
        >
          {(discovery.loading || loadingMessages) && <MessageSkeleton />}
          {!discovery.loading && machineId === null && (
            <div className="text-text-2 flex flex-col items-start gap-2 px-1 py-2 text-[13px]">
              <p className="flex items-center gap-1.5">
                <InboxIcon className="size-4" aria-hidden />
                找不到提供主管收件箱的 agent。
              </p>
              <p className="text-text-3 text-[12px]">
                需要一台在线的 trine agent，并且已在它的 ~/.trine/extensions.json 里登记 supervisor-inbox。
              </p>
            </div>
          )}
          {machineId !== null && ext === undefined && (
            <StatusLine>{catalog === null ? '这台 agent 不支持扩展，或目录还没到。' : '加载扩展目录中…'}</StatusLine>
          )}
          {machineId !== null && ext !== undefined && target === undefined && sessions === undefined && (
            <StatusLine>正在加载会话…</StatusLine>
          )}
          {machineId !== null && ext !== undefined && target === undefined && sessions !== undefined && (
            <StatusLine>没有可用的会话（收件箱仍需要一台机器上的会话作为工作目录）。</StatusLine>
          )}
          {read.failure !== undefined && target !== undefined && (
            <div
              className="border-border bg-surface-2 mb-3 flex flex-col items-start gap-2 rounded-xl border px-3 py-3 text-[13px]"
              role="alert"
              data-testid="assistant-load-error"
            >
              <p className="text-red">消息加载失败：{read.failure}</p>
              <Button variant="outline" size="sm" onClick={handleRefresh} aria-label="重新加载消息" className="min-h-11">
                <RotateCcwIcon className="size-3.5" aria-hidden />
                重试
              </Button>
            </div>
          )}
          {showEmpty && (
            <div
              className="border-border bg-surface-2 mb-3 flex flex-col items-start gap-2 rounded-xl border px-3 py-3 text-[13px]"
              data-testid="assistant-empty"
            >
              <p className="text-text-2">还没有消息。</p>
              <Button variant="outline" size="sm" onClick={handleRefresh} aria-label="刷新主管消息" className="min-h-11">
                <RotateCcwIcon className="size-3.5" aria-hidden />
                刷新
              </Button>
            </div>
          )}

          {hasOlderSupervisor && (
            <div className="mb-3 flex justify-center">
              <button
                type="button"
                onClick={loadOlderSupervisor}
                className="border-border bg-surface text-text-2 hover:text-text min-h-11 rounded-full border px-3.5 text-[12px]"
                data-testid="assistant-load-older"
              >
                加载更早消息（还有 {totalSupervisor! - supervisor.length} 条）
              </button>
            </div>
          )}

          {messages.map((message, index) => {
            const previous = messages[index - 1];
            const showDate =
              message.at !== undefined && (previous?.at === undefined || !isSameDay(previous.at, message.at));
            const long = message.text.trim() !== '' && isLongMessage(message.text);
            const expanded = expandedIds[message.id] === true;
            const unread = unreadIds.has(message.id);
            return (
              <Fragment key={message.id}>
                {showDate && (
                  <div className="mb-3 flex justify-center" data-testid="assistant-date">
                    <span className="bg-surface-2 text-text-3 rounded-full px-2.5 py-0.5 text-[11px]">
                      {formatDayLabel(message.at!)}
                    </span>
                  </div>
                )}
                {message.id === firstUnreadId && (
                  <div
                    className="text-amber mb-3 flex items-center gap-2 text-[11px]"
                    role="separator"
                    aria-label="未读消息"
                    data-testid="assistant-unread-divider"
                  >
                    <span className="bg-amber-border h-px flex-1" aria-hidden />
                    <span>以下为新消息</span>
                    <span className="bg-amber-border h-px flex-1" aria-hidden />
                  </div>
                )}
                {message.side === 'supervisor' ? (
                  <div className="mb-3 flex justify-start" data-testid="bubble-supervisor" data-message-id={message.id}>
                    <div className="min-w-0 max-w-[85%]">
                      <div
                        className="bg-surface border-border text-text block w-full rounded-2xl rounded-bl-md border px-3.5 py-2.5 text-left text-[14px] leading-relaxed break-words [overflow-wrap:anywhere]"
                        data-testid="bubble-text"
                      >
                        {message.text.trim() !== '' && (
                          <div className="relative">
                            <div className={cn(!expanded && long && 'max-h-44 overflow-hidden')}>
                              <Markdown text={message.text} streaming={false} richContent />
                            </div>
                            {long && !expanded && (
                              <div
                                className="from-surface pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t to-transparent"
                                aria-hidden
                              />
                            )}
                          </div>
                        )}
                        {message.attachments !== undefined && message.attachments.length > 0 && (
                          <div className="mt-1.5">
                            <MessageAttachments
                              attachments={message.attachments}
                              actions={attachmentActionsFor(message.id)}
                            />
                          </div>
                        )}
                      </div>
                      {long && (
                        <button
                          type="button"
                          onClick={() => toggleExpanded(message.id)}
                          className="text-brand-ink min-h-11 px-1 text-[12px] font-medium"
                          aria-expanded={expanded}
                          data-testid={expanded ? 'bubble-collapse' : 'bubble-expand'}
                        >
                          {expanded ? '收起' : '展开全文'}
                        </button>
                      )}
                      <div className="text-text-3 mt-1 flex flex-wrap items-center gap-1 text-[11px]">
                        <span>{formatMessageTime(message.at, message.time)}</span>
                        {unread && (
                          <span
                            className="bg-amber-soft text-amber rounded-full px-1.5 py-px text-[10.5px] font-medium"
                            data-testid="bubble-unread"
                          >
                            未读
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => copyMessage(message)}
                          aria-label="复制消息"
                          title="复制"
                          className="hover:text-text -my-2 flex size-11 items-center justify-center rounded-lg"
                          data-testid="bubble-copy"
                        >
                          <CopyIcon className="size-3.5" aria-hidden />
                        </button>
                        <button
                          type="button"
                          onClick={() => quoteMessage(message)}
                          aria-label="引用回复"
                          title="引用回复"
                          className="hover:text-text -my-2 flex size-11 items-center justify-center rounded-lg"
                          data-testid="bubble-quote"
                        >
                          <QuoteIcon className="size-3.5" aria-hidden />
                        </button>
                        {canSpeak && (
                          <button
                            type="button"
                            onClick={() => togglePlay(message)}
                            aria-label={playingId === message.id ? '停止朗读' : '朗读'}
                            aria-pressed={playingId === message.id}
                            title={playingId === message.id ? '停止朗读' : '朗读'}
                            className="hover:text-text -my-2 flex size-11 items-center justify-center rounded-lg"
                            data-testid="bubble-speak"
                          >
                            {playingId === message.id ? (
                              <VolumeXIcon className="size-4" />
                            ) : (
                              <Volume2Icon className="size-4" />
                            )}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="mb-3 flex justify-end" data-testid="bubble-carl" data-message-id={message.id}>
                    <div className="min-w-0 max-w-[85%]">
                      <div className="bg-brand text-brand-fg block w-full rounded-2xl rounded-br-md px-3.5 py-2.5 text-left text-[14px] leading-relaxed break-words [overflow-wrap:anywhere]">
                        {message.text.trim() !== '' && (
                          <div className="relative">
                            <div className={cn(!expanded && long && 'max-h-44 overflow-hidden')}>
                              <LiteMarkdown text={message.text} inverse />
                            </div>
                            {long && !expanded && (
                              <div
                                className="from-brand pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t to-transparent"
                                aria-hidden
                              />
                            )}
                          </div>
                        )}
                        {message.attachments !== undefined && message.attachments.length > 0 && (
                          <div className={message.text.trim() === '' ? '' : 'mt-1.5'}>
                            <MessageAttachments
                              attachments={message.attachments}
                              actions={attachmentActionsFor(message.id)}
                            />
                          </div>
                        )}
                      </div>
                      {long && (
                        <button
                          type="button"
                          onClick={() => toggleExpanded(message.id)}
                          className="text-brand-ink min-h-11 px-1 text-[12px] font-medium"
                          aria-expanded={expanded}
                          data-testid={expanded ? 'bubble-collapse' : 'bubble-expand'}
                        >
                          {expanded ? '收起' : '展开全文'}
                        </button>
                      )}
                      {(() => {
                        const status = statuses[message.id] ?? message.status ?? 'sent';
                        const recalling = recallingIds[message.id] === true || message.recalling === true;
                        const waiting = message.id === waitingCarlId;
                        const label = deliveryLabel(status, { recalling, waiting, processing });
                        return (
                          <div className="text-text-3 mt-1 flex flex-wrap items-center justify-end gap-2 text-[11px]">
                            <span>{formatMessageTime(message.at)}</span>
                            <span
                              className={status === 'failed' ? 'text-red' : status === 'queued' ? 'text-amber' : ''}
                              data-testid="bubble-status"
                              data-status={status}
                              aria-live="polite"
                              title={
                                status === 'failed' && message.failReason !== undefined ? message.failReason : undefined
                              }
                            >
                              {label}
                            </span>
                            {status === 'queued' && !recalling && (
                              <button
                                type="button"
                                onClick={() => recallMessage(message)}
                                className="text-amber min-h-11 px-1 font-medium underline-offset-2 hover:underline"
                                aria-label="撤回这条消息"
                                data-testid="bubble-recall"
                              >
                                撤回
                              </button>
                            )}
                            {status === 'failed' && (
                              <button
                                type="button"
                                onClick={() => retry(message)}
                                className="text-red min-h-11 px-1 font-medium underline-offset-2 hover:underline"
                                aria-label="重试发送这条消息"
                                data-testid="bubble-retry"
                              >
                                重试
                              </button>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  </div>
                )}
              </Fragment>
            );
          })}
        </div>

        {showLatest && (
          <button
            type="button"
            onClick={() => scrollToLatest(true)}
            className="border-border bg-surface text-text-2 hover:text-text absolute bottom-3 left-1/2 flex min-h-11 -translate-x-1/2 items-center gap-1.5 rounded-full border px-3.5 text-[12px] shadow-md"
            aria-label="回到最新消息"
            data-testid="assistant-latest"
          >
            <ArrowDownIcon className="size-3.5" aria-hidden />
            回到最新{newCount > 0 ? ` (${newCount})` : ''}
          </button>
        )}
      </div>

      {usageAvailable && machineId !== null && (
        <UsageStatsSheet machineId={machineId} open={usageOpen} onClose={() => setUsageOpen(false)} />
      )}

      <div className="border-border bg-surface border-t px-3 pt-2 pb-3 safe-bottom">
        {settingsOpen && (
          <div
            className="border-border bg-surface-2 mb-2 rounded-xl border p-3"
            data-testid="assistant-composer-settings"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-text text-[12.5px] font-medium">朗读与输入</span>
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                aria-label="关闭设置"
                className="text-text-3 hover:text-text -my-2 flex size-11 items-center justify-center rounded-lg"
                data-testid="assistant-settings-close"
              >
                <XIcon className="size-3.5" aria-hidden />
              </button>
            </div>
            {canSpeak && (
              <div
                className="text-text-3 mt-1 flex flex-wrap items-center gap-2 text-[11px]"
                data-testid="voice-picker"
              >
                <label htmlFor="assistant-voice-select">音色</label>
                <select
                  id="assistant-voice-select"
                  value={selectedVoiceValue}
                  onChange={(e) => {
                    const value = e.target.value;
                    setSelectedVoice(value);
                    setSelectedVoiceId(value);
                  }}
                  className="bg-surface border-border text-text min-h-11 rounded-md border px-1.5 py-1 text-[12px]"
                  data-testid="voice-select"
                >
                  <option value="">自动（最佳）</option>
                  {availableVoices.map((voice, index) => (
                    <option key={`${voiceId(voice)}-${index}`} value={voiceId(voice)}>
                      {voice.name}
                      {voice.localService ? '（本地）' : ''}
                    </option>
                  ))}
                </select>
                <span data-testid="voice-current">当前：{currentVoice?.name ?? '系统默认'}</span>
              </div>
            )}
            {!voiceHintDismissed && canSpeak && voiceTier !== 'enhanced' && (
              <div className="mt-2 flex items-start gap-2" data-testid="voice-hint">
                <p className="text-text-3 min-w-0 flex-1 text-[11px] leading-snug">
                  当前只有默认中文音色；可在 iOS 设置 → 辅助功能 → 朗读内容 → 声音 下载增强中文语音。
                </p>
                <button
                  type="button"
                  onClick={dismissVoiceHint}
                  aria-label="关闭音色提示"
                  className="text-text-3 hover:text-text -my-2 flex size-11 shrink-0 items-center justify-center rounded-lg"
                >
                  <XIcon className="size-3.5" aria-hidden />
                </button>
              </div>
            )}
            {!voiceHintDismissed && !canSpeak && (
              <div className="mt-2 flex items-start gap-2" data-testid="voice-hint">
                <p className="text-text-3 min-w-0 flex-1 text-[11px] leading-snug">此浏览器不支持语音合成，消息只能看文字。</p>
                <button
                  type="button"
                  onClick={dismissVoiceHint}
                  aria-label="关闭音色提示"
                  className="text-text-3 hover:text-text -my-2 flex size-11 shrink-0 items-center justify-center rounded-lg"
                >
                  <XIcon className="size-3.5" aria-hidden />
                </button>
              </div>
            )}
            <p className="text-text-3 mt-2 text-[11px] leading-snug" data-testid="assistant-attach-info">
              {attachSupported ? '支持图片和文件附件。' : attachDisabledReason}
            </p>
          </div>
        )}
        {notice !== null && (
          <p className="text-text-3 mb-1.5 text-[11px]" role="status" aria-live="polite" data-testid="assistant-notice">
            {notice}
          </p>
        )}
        {attach.drafts.length > 0 && (
          <AttachmentStrip
            drafts={attach.drafts}
            onRemove={attach.remove}
            onRetry={attach.retry}
            className="bg-surface mb-2 rounded-xl border"
          />
        )}
        <div className="flex items-end gap-2">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            tabIndex={-1}
            aria-hidden
            className="hidden"
            data-testid="assistant-file-input"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = '';
              if (files.length > 0) attach.add(files);
            }}
          />
          <button
            type="button"
            onClick={() => {
              if (!canReply) return;
              if (!attachSupported) {
                showNotice(attachDisabledReason ?? '当前会话不支持附件', 2600);
                return;
              }
              fileInputRef.current?.click();
            }}
            aria-label={attachSupported ? '添加图片或文件' : '附件不可用'}
            title={attachSupported ? '添加图片或文件' : attachDisabledReason}
            aria-disabled={!attachSupported}
            disabled={!canReply}
            className={cn(
              'border-border bg-surface-2 flex size-11 shrink-0 items-center justify-center rounded-xl border',
              attachSupported ? 'text-text-2 hover:text-text' : 'text-text-3 opacity-50',
            )}
            data-testid="assistant-attach-open"
          >
            <PaperclipIcon className="size-4" aria-hidden />
          </button>
          <textarea
            ref={inputRef}
            value={draft}
            onChange={(e) => {
              const value = e.target.value;
              setDraft(value);
              if (machineId !== null && replySessionId !== undefined) saveDraft(machineId, replySessionId, value);
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onKeyDown={(e) => {
              // 中文输入法组合中的回车是在选词，不能当发送；keyCode 229 兜住部分 Android IME
              const native = e.nativeEvent as KeyboardEvent & { keyCode?: number };
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                !native.isComposing &&
                !composingRef.current &&
                native.keyCode !== 229
              ) {
                e.preventDefault();
                send();
              }
            }}
            rows={1}
            enterKeyHint="send"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder={canReply ? '回复主管…' : '没有可回复的会话'}
            disabled={!canReply}
            aria-label="回复内容"
            className="bg-surface-2 border-border text-text placeholder:text-text-3 max-h-40 min-h-11 min-w-0 flex-1 resize-none overflow-y-auto rounded-xl border px-3 py-2 text-[16px] leading-6 outline-none disabled:opacity-50"
            data-testid="assistant-input"
          />
          <button
            type="button"
            onClick={() => setSettingsOpen((open) => !open)}
            aria-label="朗读与输入设置"
            aria-expanded={settingsOpen}
            title="朗读与输入设置"
            className={cn(
              'border-border bg-surface-2 text-text-2 hover:text-text flex size-11 shrink-0 items-center justify-center rounded-xl border',
              settingsOpen && 'text-text border-brand-ink/40',
            )}
            data-testid="assistant-settings-open"
          >
            <SlidersHorizontalIcon className="size-4" aria-hidden />
          </button>
          <Button
            size="icon"
            className="size-11"
            aria-label="发送"
            title="发送"
            disabled={!canReply || !attach.ready || (draft.trim() === '' && attach.drafts.length === 0)}
            onClick={send}
            data-testid="assistant-send"
          >
            <SendIcon className="size-4" />
          </Button>
        </div>
      </div>
    </div>
  );
}
