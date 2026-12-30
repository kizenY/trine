/**
 * 助手模式：聊天气泡（主管左 / Carl 右）、本地乐观消息持久化、朗读按钮播放/停止、收件箱分页。
 * 用 fake client 走一遍发现机器、读 workspacePanel、发送与刷新后的恢复。
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { Root } from 'react-dom/client';
import type { ExtWireView, MachineUsageStats, SessionMeta } from '@trine/core';
import '@/lib/dom-test-env.ts';

// 发送成功不应弹 toast；这里用 spy 守住（AssistantView 甚至不该再 import sonner）
const toastCalls = { success: 0, error: 0, info: 0, warning: 0 };
mock.module('sonner', () => ({
  Toaster: () => null,
  toast: {
    success: () => void toastCalls.success++,
    error: () => void toastCalls.error++,
    info: () => void toastCalls.info++,
    warning: () => void toastCalls.warning++,
  },
}));

// 助手页拿到主管提示后要写进 IndexedDB（SW 读）；这里用 spy 守住调用
const supervisorWrites: string[] = [];
mock.module('@/lib/push-supervisor.ts', () => ({
  setSupervisorSessionForPush: async (sessionId: string) => {
    supervisorWrites.push(sessionId);
  },
}));

const { act, useState } = await import('react');
const { createRoot } = await import('react-dom/client');
const { MemoryRouter } = await import('react-router');
const { runtimeState, store } = await import('@/app/runtime.ts');
const { getCostCurrency, setCostCurrency } = await import('@/lib/currency.ts');
const {
  AssistantView,
  PINNED_SESSION_KEY,
  automatedNotice,
  POLL_INTERVAL_MS,
  SENT_LIMIT,
  SUPERVISOR_PAGE_SIZE,
  SUPERVISOR_TITLE,
  VOICE_HINT_KEY,
  assistantConnectionState,
  deliveryLabel,
  deliveryStatusFromEntry,
  draftStorageKey,
  formatMessageTime,
  isAutomatedNotice,
  itemFullText,
  loadDraft,
  loadPinnedSession,
  loadReadCursor,
  loadSentMessages,
  mergeConversation,
  mergeSentMessages,
  messageTimeFromId,
  pickReplyTarget,
  readCursorStorageKey,
  saveDraft,
  saveReadCursor,
  saveSentMessages,
  savePinnedSession,
  sentStorageKey,
  supervisorMessages,
  supervisorTargetFromView,
  supervisorTotal,
  timelineUserMessages,
} = await import('./AssistantView.tsx');

const MACHINE = 'm1';
const AT = new Date(2026, 11, 14, 3, 0).getTime();
const SUPERVISOR_ID = `m-${AT.toString(36)}-abc123`;

class FakeUtterance {
  lang = '';
  rate = 1;
  voice: unknown = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly text: string) {}
}

class FakeSynth {
  speaking = false;
  cancelled = 0;
  utterances: FakeUtterance[] = [];
  voices: unknown[] = [];
  cancel(): void {
    this.cancelled++;
    this.speaking = false;
  }
  speak(u: FakeUtterance): void {
    this.utterances.push(u);
    this.speaking = true;
  }
  getVoices(): unknown[] {
    return this.voices;
  }
}

const VIEW: ExtWireView = {
  sections: [
    {
      id: 'messages',
      title: '共 1',
      items: [
        {
          id: SUPERVISOR_ID,
          title: '主管消息',
          detail: '**主管**：收到，下午一起看 [文档](https://example.com/doc)',
          meta: '12-14 03:00',
          // 扩展用 sessions 指向主管会话；助手必须优先它，而不是最近活动的 finchip
          sessions: ['s1'],
          // 扩展卡片 / toolbar / 已读动作都不应被渲染
          actions: [{ id: 'play', label: '朗读', local: [{ type: 'speak', text: '不应使用' }] }],
        },
      ],
    },
  ],
  toolbar: [{ id: 'read-all', label: '全部已读', token: 'tok' }],
};

const PLAIN_VIEW: ExtWireView = {
  sections: [{ id: 'messages', items: [{ id: `m-${(AT - 60_000).toString(36)}-old`, title: '旧 agent 也能读的消息' }] }],
};

const CATALOG_ITEM = {
  id: 'supervisor-inbox',
  name: '主管收件箱',
  version: '0.1.0',
  apiVersion: 1,
  contributes: { sessionPanel: { title: '主管收件箱' }, workspacePanel: { title: '主管收件箱' } },
  capabilities: ['invoke'],
  enabled: true,
  policy: { trust: 'custom', capabilities: {} },
  status: 'ok',
};

const USAGE_ZERO = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };

function emptyUsageStats(): MachineUsageStats {
  const days = Array.from({ length: 30 }, (_, i) => ({
    date: `2026-11-${String(i + 1).padStart(2, '0')}`,
    ...USAGE_ZERO,
  }));
  return {
    generatedAt: 1,
    today: USAGE_ZERO,
    last7: USAGE_ZERO,
    last30: USAGE_ZERO,
    days,
    byModel: [],
    scanning: false,
    pendingFiles: 0,
  };
}

const USAGE_STATS: MachineUsageStats = {
  generatedAt: 1000,
  today: { requests: 7, input: 12345, output: 678, cacheRead: 1000, cacheWrite: 500, costUsd: 0.42 },
  last7: { requests: 70, input: 100000, output: 5000, cacheRead: 20000, cacheWrite: 1000, costUsd: 3.2 },
  last30: { requests: 300, input: 500000, output: 20000, cacheRead: 90000, cacheWrite: 2000, costUsd: 12.5 },
  days: Array.from({ length: 30 }, (_, i) => ({
    date: `2026-12-${String(i + 1).padStart(2, '0')}`,
    requests: i + 1,
    input: 100,
    output: 50,
    cacheRead: 10,
    cacheWrite: 0,
    costUsd: 0.1,
  })),
  byModel: [
    { model: 'deepseek-flash', requests: 290, input: 490000, output: 19000, cacheRead: 88000, cacheWrite: 2000, costUsd: 12.1 },
    { model: 'gemini-3.8-flash', requests: 10, input: 10000, output: 1000, cacheRead: 2000, cacheWrite: 0, costUsd: 0.4 },
  ],
  scanning: false,
  pendingFiles: 0,
  balance: { currency: 'CNY', total: '12.34', available: true, at: Date.now() - 60_000 },
};

const TARGET: SessionMeta = {
  sessionId: 's1',
  title: '主管会话',
  state: 'idle',
  lastActivityAt: 200,
  cwd: '/work/repo',
  model: 'claude-sonnet-5-5',
  permissionMode: 'default',
  costUsd: 0,
};

/** 比主管活跃得多的子会话：旧逻辑会误选它 */
const FINCHIP: SessionMeta = {
  ...TARGET,
  sessionId: 'finchip',
  title: 'finchip 收件箱批处理',
  lastActivityAt: 999,
  cwd: '/work/finchip',
};

/** 换班后的新主管会话 */
const STEWARD2: SessionMeta = {
  ...TARGET,
  sessionId: 'steward2',
  title: '新主管会话',
  lastActivityAt: 100,
  cwd: '/work/steward2',
};

const ROTATED_VIEW: ExtWireView = {
  sections: [
    {
      id: 'messages',
      title: '共 1',
      items: [
        {
          id: `m-${(AT + 120_000).toString(36)}-new`,
          title: '新主管消息',
          detail: '换班后的新主管消息',
          sessions: ['steward2'],
        },
      ],
    },
  ],
};

let synth: FakeSynth;
let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  localStorage.clear();
  store.setState({ attachmentDrafts: {} });
  toastCalls.success = 0;
  toastCalls.error = 0;
  toastCalls.info = 0;
  toastCalls.warning = 0;
  supervisorWrites.length = 0;
  synth = new FakeSynth();
  Object.defineProperty(globalThis, 'speechSynthesis', { value: synth, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', { value: FakeUtterance, configurable: true, writable: true });
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  act(() => runtimeState.setState({ client: null }));
  delete (globalThis as { speechSynthesis?: unknown }).speechSynthesis;
  delete (globalThis as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance;
});

interface FakeUserEntry {
  id: string;
  text: string;
  ts: number;
  local: boolean;
  status?: string;
  origin?: 'cli';
  failReason?: string;
  attachments?: {
    name: string;
    mime: string;
    size: number;
    kind: 'image' | 'file';
    blobId?: string;
    key?: string;
  }[];
  recallingAt?: number;
  parkedSeq?: number;
}

interface Fake {
  sent: {
    machineId: string;
    sessionId: string;
    text: string;
    attachments?: { name: string; mime: string; size: number; kind: 'image' | 'file'; blobId: string; key: string }[];
  }[];
  catalogs: number;
  reads: Record<string, unknown>[];
  timelineStatuses: Record<string, string>;
  userEntries: FakeUserEntry[];
  openCalls: string[];
  closeCalls: string[];
  loadHistoryCalls: { machineId: string; sessionId: string }[];
  loadHistoryEntries: FakeUserEntry[];
  usageStatsCalls: string[];
  uploads: string[];
  recallCalls: { kind: 'queued' | 'parked'; id: string }[];
  failReads: boolean;
  failNextSend: boolean;
  setStatus: (id: string, status: string) => void;
  pushUser: (entry: FakeUserEntry) => void;
  pushView: (view: ExtWireView) => void;
}

function setup(
  options: {
    view?: ExtWireView;
    online?: boolean;
    failReads?: boolean;
    connection?: string;
    sessions?: Record<string, SessionMeta>;
    agentVersion?: string;
    usageStats?: MachineUsageStats;
    usageStatsError?: string;
    usageStatsDelay?: Promise<void>;
  } = {},
): Fake {
  const fake: Fake = {
    sent: [],
    catalogs: 0,
    reads: [],
    timelineStatuses: {},
    userEntries: [],
    openCalls: [],
    closeCalls: [],
    loadHistoryCalls: [],
    loadHistoryEntries: [],
    usageStatsCalls: [],
    uploads: [],
    recallCalls: [],
    failReads: options.failReads ?? false,
    failNextSend: false,
    setStatus: () => {},
    pushUser: () => {},
    pushView: () => {},
  };
  const listeners: ((machineId: string, event: unknown) => void)[] = [];
  const timelineListeners: ((machineId: string, sessionId: string) => void)[] = [];
  let rev = 0;
  const emit = (event: Record<string, unknown>): void => {
    for (const l of listeners) l(MACHINE, { ts: 1, seq: 1, dir: 'a2c', ...event });
  };
  const notifyTimeline = (): void => {
    for (const l of timelineListeners) l(MACHINE, 's1');
  };
  fake.setStatus = (id, status) => {
    fake.timelineStatuses[id] = status;
    const existing = fake.userEntries.find((entry) => entry.id === id);
    if (existing !== undefined) existing.status = status;
    else fake.userEntries.push({ id, text: '', ts: Date.now(), local: true, status });
    notifyTimeline();
  };
  fake.pushUser = (entry) => {
    if (entry.status !== undefined) fake.timelineStatuses[entry.id] = entry.status;
    fake.userEntries.push(entry);
    notifyTimeline();
  };
  fake.pushView = (view) => {
    emit({
      type: 'ext.read.response',
      reqId: 'push',
      ext: 'supervisor-inbox',
      op: 'view',
      point: 'workspacePanel',
      cwd: '/work/repo',
      rev: ++rev,
      ok: true,
      view,
    });
  };
  const client = {
    on: (name: string, fn: (machineId: string, ...rest: unknown[]) => void) => {
      if (name === 'event') listeners.push(fn as (machineId: string, event: unknown) => void);
      if (name === 'timeline') timelineListeners.push(fn as (machineId: string, sessionId: string) => void);
      return () => {};
    },
    extSend: () => {},
    openSession: (_machineId: string, sessionId: string) => {
      fake.openCalls.push(sessionId);
      return true;
    },
    closeSession: (_machineId: string, sessionId: string) => {
      fake.closeCalls.push(sessionId);
    },
    loadHistory: async (machineId: string, sessionId: string) => {
      fake.loadHistoryCalls.push({ machineId, sessionId });
      const incoming = fake.loadHistoryEntries.splice(0);
      if (incoming.length > 0) {
        for (const entry of incoming) {
          if (entry.status !== undefined) fake.timelineStatuses[entry.id] = entry.status;
          fake.userEntries.push(entry);
        }
        notifyTimeline();
      }
    },
    timeline: () => ({
      entries: fake.userEntries.map((entry) => ({
        kind: 'user' as const,
        id: entry.id,
        text: entry.text,
        ts: entry.ts,
        local: entry.local,
        ...(entry.status === undefined ? {} : { status: entry.status }),
        ...(entry.origin === undefined ? {} : { origin: entry.origin }),
        ...(entry.failReason === undefined ? {} : { failReason: entry.failReason }),
        ...(entry.attachments === undefined ? {} : { attachments: entry.attachments }),
        ...(entry.recallingAt === undefined ? {} : { recallingAt: entry.recallingAt }),
        ...(entry.parkedSeq === undefined ? {} : { parkedSeq: entry.parkedSeq }),
      })),
      lastAppliedSeq: 0,
      heartbeat: null,
      state: null,
    }),
    retryInput: (_machineId: string, _sessionId: string, id: string) => {
      const status = fake.timelineStatuses[id];
      if (status !== 'failed' && status !== 'expired') return false;
      fake.setStatus(id, 'sending');
      return true;
    },
    sendInput: (machineId: string, sessionId: string, text: string, attachments: Fake['sent'][number]['attachments'] = []) => {
      if (fake.failNextSend) {
        fake.failNextSend = false;
        throw new Error('网络断开');
      }
      fake.sent.push({ machineId, sessionId, text, ...(attachments.length === 0 ? {} : { attachments }) });
      const id = `c${fake.sent.length}`;
      fake.timelineStatuses[id] = 'sending';
      fake.userEntries.push({
        id,
        text,
        ts: Date.now(),
        local: true,
        status: 'sending',
        ...(attachments.length === 0 ? {} : { attachments }),
      });
      notifyTimeline();
      return id;
    },
    recallQueued: (_machineId: string, _sessionId: string, id: string) => {
      fake.recallCalls.push({ kind: 'queued', id });
      const entry = fake.userEntries.find((item) => item.id === id);
      if (entry !== undefined) entry.recallingAt = Date.now();
      notifyTimeline();
    },
    recallParked: (_machineId: string, _sessionId: string, id: string) => {
      fake.recallCalls.push({ kind: 'parked', id });
      const index = fake.userEntries.findIndex((item) => item.id === id && item.parkedSeq !== undefined);
      if (index < 0) return false;
      fake.userEntries.splice(index, 1);
      notifyTimeline();
      return true;
    },
    blobConfig: async () => ({ maxBytes: 50 * 1024 * 1024 }),
    uploadAttachment: async (file: File, opts?: { onProgress?: (fraction: number) => void }) => {
      fake.uploads.push(file.name);
      opts?.onProgress?.(1);
      const mime = file.type === '' ? 'application/octet-stream' : file.type;
      return {
        name: file.name === '' ? 'file' : file.name,
        mime,
        size: file.size,
        kind: mime === 'image/png' ? ('image' as const) : ('file' as const),
        blobId: 'b'.repeat(16),
        key: 'k'.repeat(43),
      };
    },
    attachmentUrl: () => undefined,
    openAttachment: async () => 'blob:fake',

    usageStats: async (machineId: string) => {
      fake.usageStatsCalls.push(machineId);
      if (options.usageStatsDelay !== undefined) await options.usageStatsDelay;
      if (options.usageStatsError !== undefined) throw new Error(options.usageStatsError);
      return {
        type: 'machine.usage.stats.response',
        reqId: 'u',
        ok: true,
        stats: options.usageStats ?? emptyUsageStats(),
      };
    },
    extRequest: async (_m: string, body: Record<string, unknown>) => {
      if (body['type'] === 'ext.catalog.request') {
        fake.catalogs++;
        return { rev: 'r1', items: [CATALOG_ITEM] };
      }
      if (body['type'] === 'ext.read') {
        fake.reads.push(body);
        if (fake.failReads) throw new Error('网络中断');
        // 模拟扩展的视图分页：args.query 里的 limit=N 只返回最新 N 条（视图约定新的在前）
        const query = (body['args'] as { query?: unknown } | undefined)?.query;
        const match = typeof query === 'string' ? /(?:^|[\s&])limit=(\d+)(?:$|[\s&])/.exec(query) : null;
        const rawView = options.view ?? VIEW;
        const view =
          match === null
            ? rawView
            : {
                ...rawView,
                sections: rawView.sections.map((section) => ({
                  ...section,
                  items: section.items.slice(0, Math.min(200, Number.parseInt(match[1]!, 10))),
                })),
              };
        const res = {
          type: 'ext.read.response',
          reqId: 'x',
          ext: 'supervisor-inbox',
          op: 'view',
          point: body['point'],
          cwd: body['cwd'],
          rev: ++rev,
          ok: true,
          view,
        };
        emit(res);
        return res;
      }
      throw new Error(`unexpected ${String(body['type'])}`);
    },
  };
  act(() => {
    runtimeState.setState({ client: client as never });
    store.setState({
      paired: true,
      connection: {
        status: (options.connection ?? 'open') as never,
        attempt: 0,
        nextRetryAt: null,
        lastCloseCode: null,
        lastError: null,
      },
      machines: {
        [MACHINE]: {
          machineId: MACHINE,
          name: 'M',
          online: options.online ?? true,
          lastSeenAt: 1,
          parkedCount: 0,
          info: {
            name: 'M',
            agentVersion: options.agentVersion ?? '0.33.0',
            extensions: { api: 1, rev: 'r1', count: 1, features: [] },
          },
          cwd: null,
          lastError: null,
          stats: null,
          statsHistory: [],
        },
      } as never,
      sessions: { [MACHINE]: options.sessions ?? { s1: TARGET, finchip: FINCHIP } },
    });
  });
  return fake;
}

const tick = (): Promise<void> => act(() => new Promise<void>((r) => setTimeout(r, 0)));

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await tick();
}

function mount(entry = '/assistant'): void {
  function Harness(): React.JSX.Element {
    const [] = useState(0);
    return (
      <MemoryRouter initialEntries={[entry]}>
        <AssistantView />
      </MemoryRouter>
    );
  }
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<Harness />));
}

function unmount(): void {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
}

const $ = (sel: string): HTMLElement | null => document.querySelector(sel);

function typeInto(input: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('助手模式', () => {
  test('client 尚未初始化：显示「正在启动…」，不能误报「还没有配对任何机器」', () => {
    act(() => {
      runtimeState.setState({ client: null });
      store.setState({ paired: false });
    });
    mount();
    expect($('[data-testid="assistant-starting"]')).not.toBeNull();
    expect(document.body.textContent).toContain('正在启动…');
    expect(document.body.textContent).not.toContain('还没有配对任何机器');
  });

  test('顶栏有返回主界面的入口（已配对与未配对都显示）', async () => {
    setup();
    mount();
    await settle();
    const head = $('[data-testid="app-head"]')!;
    const back = head.querySelector('a[href="/"]');
    expect(back).not.toBeNull();
    expect(back!.getAttribute('aria-label')).toBe('返回主界面');

    unmount();
    setup();
    act(() => store.setState({ paired: false }));
    mount();
    await settle();
    const unpairedBack = $('[data-testid="app-head"]')!.querySelector('a[href="/"]');
    expect(unpairedBack).not.toBeNull();
    expect(unpairedBack!.getAttribute('aria-label')).toBe('返回主界面');
  });

  test('PC 宽度（≥900px）下助手页仍显示返回入口', async () => {
    const realMatchMedia = globalThis.matchMedia;
    globalThis.matchMedia = ((q: string) => ({
      matches: q === '(min-width: 900px)',
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof matchMedia;
    try {
      setup();
      mount();
      await settle();
      const back = $('[data-testid="app-head"]')!.querySelector('a[href="/"]');
      expect(back).not.toBeNull();
      expect(back!.getAttribute('aria-label')).toBe('返回主界面');
    } finally {
      globalThis.matchMedia = realMatchMedia;
    }
  });

  test('纯函数：时间解析、全文取法、合并顺序、最近会话与本地存储上限', () => {
    expect(messageTimeFromId(SUPERVISOR_ID)).toBe(AT);
    expect(messageTimeFromId('not-a-message')).toBeUndefined();
    expect(formatMessageTime(AT)).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);

    expect(itemFullText({ id: 'a', title: '标题', subtitle: '补充' })).toBe('标题\n补充');
    expect(itemFullText({ id: 'a', title: '标题', detail: '  全文  ' })).toBe('全文');

    const supervisor = supervisorMessages(VIEW);
    expect(supervisor).toHaveLength(1);
    expect(supervisor[0]!.at).toBe(AT);
    expect(supervisor[0]!.text).toContain('收到');
    expect(supervisorTotal(VIEW)).toBe(1);
    expect(supervisorTotal({ sections: [{ id: 'messages', title: '未读 3 · 共 45', items: [] }] })).toBe(45);
    expect(supervisorTotal({ sections: [{ id: 'messages', items: [] }] })).toBeUndefined();
    expect(supervisorTotal(undefined)).toBeUndefined();
    expect(mergeConversation(supervisor, [{ id: 'c1', text: '好', at: AT + 1 }]).map((m) => m.side)).toEqual([
      'supervisor',
      'carl',
    ]);

    const sessions: Record<string, SessionMeta> = {
      old: { ...TARGET, sessionId: 'old', lastActivityAt: 10 },
      latest: { ...TARGET, sessionId: 'latest', lastActivityAt: 300 },
      archived: { ...TARGET, sessionId: 'archived', lastActivityAt: 400, archived: true },
      headless: { ...TARGET, sessionId: 'headless', lastActivityAt: 500, headless: true },
    };
    expect(pickReplyTarget(sessions, null)!.sessionId).toBe('latest');
    expect(pickReplyTarget(sessions, 'old')!.sessionId).toBe('old');

    // 扩展提示优先于「最近活动」；pinned 又优先于提示
    const known = { s1: TARGET, finchip: FINCHIP };
    expect(supervisorTargetFromView(VIEW, known)!.sessionId).toBe('s1');
    expect(supervisorTargetFromView(undefined, known)).toBeUndefined();
    expect(pickReplyTarget(known, null)!.sessionId).toBe('finchip');
    expect(pickReplyTarget(known, null, TARGET)!.sessionId).toBe('s1');
    expect(pickReplyTarget(known, 'finchip', TARGET)!.sessionId).toBe('finchip');

    const many = Array.from({ length: SENT_LIMIT + 5 }, (_, i) => ({ id: `c${i}`, text: `m${i}`, at: i }));
    saveSentMessages(MACHINE, 's1', many);
    const loaded = loadSentMessages(MACHINE, 's1');
    expect(loaded).toHaveLength(SENT_LIMIT);
    expect(loaded[0]!.text).toBe('m5');
    expect(localStorage.getItem(sentStorageKey(MACHINE, 's1'))).not.toBeNull();
  });

  test('聊天气泡：主管在左、Carl 在右；点气泡不朗读，点朗读按钮清洗后播报，再点停止；发送后追加并刷新保留', async () => {
    const fake = setup();
    mount();
    await settle();

    expect(fake.catalogs).toBeGreaterThan(0);
    expect($('[data-testid="assistant-view"]')).not.toBeNull();
    // 第一轮先按最近会话（finchip）读；拿到 view 提示后必须用主管 cwd 重读
    expect(fake.reads.some((r) => r['cwd'] === '/work/finchip')).toBe(true);
    expect(fake.reads.at(-1)!['cwd']).toBe('/work/repo');
    // 主管 id 已写给 Service Worker（IndexedDB）
    expect(supervisorWrites).toContain('s1');

    // 左侧主管气泡，不渲染扩展卡片 / toolbar / 已读
    expect($('[data-testid="bubble-supervisor"]')).not.toBeNull();
    expect($('[data-testid="bubble-carl"]')).toBeNull();
    expect($('[data-testid="ext-item"]')).toBeNull();
    expect($('[data-action-id="read-all"]')).toBeNull();
    // 不拼「回复到：」或会话标题
    expect(document.body.textContent).not.toContain('回复到');
    expect(document.body.textContent).not.toContain('主管会话');

    // 点气泡本身不触发朗读
    expect($('[data-testid="bubble-speak"]')).not.toBeNull();
    act(() => $('[data-testid="bubble-text"]')!.click());
    await settle();
    expect(synth.utterances).toHaveLength(0);

    // 点朗读按钮：先 Markdown 清洗再播；链接文字保留，URL 不念
    act(() => $('[data-testid="bubble-speak"]')!.click());
    await settle();
    const spoken = synth.utterances.at(-1)!.text;
    expect(spoken).toContain('主管');
    expect(spoken).not.toContain('**');
    expect(spoken).not.toContain('https://');
    expect(spoken).toContain('文档');

    // 再点 = 停止
    const cancelledBefore = synth.cancelled;
    act(() => $('[data-testid="bubble-speak"]')!.click());
    expect(synth.cancelled).toBeGreaterThan(cancelledBefore);

    // 发送：本地乐观追加到右侧
    const input = $('[data-testid="assistant-input"]') as HTMLTextAreaElement;
    typeInto(input, '收到，马上处理');
    act(() => $('[data-testid="assistant-send"]')!.click());
    await settle();
    expect(fake.sent).toEqual([{ machineId: MACHINE, sessionId: 's1', text: '收到，马上处理' }]);
    expect(input.value).toBe('');
    const carl = $('[data-testid="bubble-carl"]');
    expect(carl).not.toBeNull();
    expect(carl!.textContent).toContain('收到，马上处理');

    // 发送成功不弹 toast，只在输入框下闪一句「已发送」，1.5 秒后消失
    expect(toastCalls).toEqual({ success: 0, error: 0, info: 0, warning: 0 });
    expect($('[data-testid="assistant-notice"]')!.textContent).toBe('已送达');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1600));
    });
    expect($('[data-testid="assistant-notice"]')).toBeNull();

    // 刷新（卸载后重挂）：本地消息还在，且不会重复发送
    unmount();
    mount();
    await settle();
    expect($('[data-testid="bubble-carl"]')!.textContent).toContain('收到，马上处理');
    expect(fake.sent).toHaveLength(1);
  });

  test('机器离线：聊天与输入保持，inline 提示「已排队」，同样不弹 toast', async () => {
    setup();
    mount();
    await settle();
    // 先在线发现机器，再掉线：不能把聊天和输入框清掉
    act(() => {
      const state = store.getState();
      const machine = state.machines[MACHINE]!;
      store.setState({ machines: { ...state.machines, [MACHINE]: { ...machine, online: false } } });
    });
    await settle();
    expect($('[data-testid="bubble-supervisor"]')).not.toBeNull();
    const input = $('[data-testid="assistant-input"]') as HTMLTextAreaElement;
    expect(input.disabled).toBe(false);
    typeInto(input, '离线时发一条');
    act(() => $('[data-testid="assistant-send"]')!.click());
    await settle();
    expect($('[data-testid="bubble-carl"]')!.textContent).toContain('离线时发一条');
    expect($('[data-testid="assistant-notice"]')!.textContent).toContain('已排队');
    expect(toastCalls).toEqual({ success: 0, error: 0, info: 0, warning: 0 });
    expect(document.body.textContent).not.toContain('回复到');
    expect(document.body.textContent).not.toContain('主管会话');
  });

  test('旧 agent（无 speak 特性）也能用朗读按钮播报完整文本；点气泡不朗读', async () => {
    setup({ view: PLAIN_VIEW });
    mount();
    await settle();
    act(() => $('[data-testid="bubble-text"]')!.click());
    await settle();
    expect(synth.utterances).toHaveLength(0);
    act(() => $('[data-testid="bubble-speak"]')!.click());
    await settle();
    expect(synth.utterances.at(-1)!.text).toBe('旧 agent 也能读的消息。');
  });

  test('纯函数：连接四态、投递状态映射、草稿与深链记忆', () => {
    const base = { paired: true, connection: 'open', discovering: false, machineId: MACHINE, machineOnline: true };
    expect(assistantConnectionState({ ...base, paired: false })).toBe('unpaired');
    expect(assistantConnectionState({ ...base, machineId: null, discovering: true })).toBe('discovering');
    expect(assistantConnectionState({ ...base, connection: 'backoff' })).toBe('reconnecting');
    expect(assistantConnectionState({ ...base, machineOnline: false })).toBe('offline');
    expect(assistantConnectionState(base)).toBe('online');

    expect(deliveryStatusFromEntry('sending')).toBe('sending');
    expect(deliveryStatusFromEntry('queued')).toBe('queued');
    expect(deliveryStatusFromEntry('parked')).toBe('queued');
    expect(deliveryStatusFromEntry('failed')).toBe('failed');
    expect(deliveryStatusFromEntry('expired')).toBe('failed');
    expect(deliveryStatusFromEntry('confirmed')).toBe('sent');
    expect(deliveryStatusFromEntry(undefined)).toBe('sent');

    saveDraft(MACHINE, 's1', '还没发完');
    expect(loadDraft(MACHINE, 's1')).toBe('还没发完');
    expect(draftStorageKey(MACHINE, 's1')).toContain(MACHINE);
    saveDraft(MACHINE, 's1', '');
    expect(loadDraft(MACHINE, 's1')).toBe('');

    savePinnedSession('s1');
    expect(loadPinnedSession()).toBe('s1');
    savePinnedSession(null);
    expect(loadPinnedSession()).toBeNull();
  });

  test('连接状态：加载骨架 → 在线 → 重连中 → 机器离线', async () => {
    setup();
    mount();
    // 首帧还没拿到目录 / 消息：显示骨架而不是白屏
    expect($('[data-testid="assistant-skeleton"]')).not.toBeNull();
    await settle();
    expect($('[data-testid="assistant-skeleton"]')).toBeNull();
    expect($('[data-testid="assistant-online"]')!.getAttribute('data-state')).toBe('online');
    expect($('[data-testid="assistant-online"]')!.textContent).toBe('在线');

    act(() => {
      store.setState((s) => ({ connection: { ...s.connection, status: 'backoff' } }));
    });
    await settle();
    expect($('[data-testid="assistant-online"]')!.getAttribute('data-state')).toBe('reconnecting');
    expect($('[data-testid="assistant-online"]')!.textContent).toContain('重连中');

    act(() => {
      const state = store.getState();
      store.setState({
        connection: { ...state.connection, status: 'open' },
        machines: { ...state.machines, [MACHINE]: { ...state.machines[MACHINE]!, online: false } },
      });
    });
    await settle();
    expect($('[data-testid="assistant-online"]')!.getAttribute('data-state')).toBe('offline');
    // 离线也不白屏，历史消息仍在
    expect($('[data-testid="bubble-supervisor"]')).not.toBeNull();
  });

  test('发送状态：发送中 → 已发送；失败保留草稿，可重试', async () => {
    const fake = setup();
    mount();
    await settle();

    const input = $('[data-testid="assistant-input"]') as HTMLTextAreaElement;
    typeInto(input, '第一条');
    act(() => $('[data-testid="assistant-send"]')!.click());
    await settle();
    expect(fake.sent).toHaveLength(1);
    expect($('[data-testid="bubble-status"]')!.getAttribute('data-status')).toBe('sending');
    expect($('[data-testid="bubble-status"]')!.textContent).toBe('发送中…');

    act(() => fake.setStatus('c1', 'confirmed'));
    await settle();
    expect($('[data-testid="bubble-status"]')!.getAttribute('data-status')).toBe('sent');
    expect($('[data-testid="bubble-status"]')!.textContent).toBe('已送达，等待回复');

    // 主管会话进入运行中：轻状态切到「处理中」
    act(() => {
      const state = store.getState();
      store.setState({
        sessions: { [MACHINE]: { ...state.sessions[MACHINE], s1: { ...TARGET, state: 'running' } } },
      });
    });
    await settle();
    expect($('[data-testid="bubble-status"]')!.textContent).toBe('已送达，处理中');
    act(() => {
      const state = store.getState();
      store.setState({
        sessions: { [MACHINE]: { ...state.sessions[MACHINE], s1: { ...TARGET, state: 'idle' } } },
      });
    });
    await settle();

    // 第二次发送同步抛错：气泡标失败、草稿不丢、出现重试
    fake.failNextSend = true;
    typeInto(input, '第二条');
    act(() => $('[data-testid="assistant-send"]')!.click());
    await settle();
    const statuses = document.querySelectorAll('[data-testid="bubble-status"]');
    expect(Array.from(statuses).at(-1)!.getAttribute('data-status')).toBe('failed');
    expect(input.value).toBe('第二条');
    expect($('[data-testid="bubble-retry"]')).not.toBeNull();

    act(() => $('[data-testid="bubble-retry"]')!.click());
    await settle();
    expect(fake.sent).toHaveLength(2);
    expect(fake.sent[1]!.text).toBe('第二条');
    expect($('[data-testid="bubble-retry"]')).toBeNull();
    expect(input.value).toBe('');
    expect(Array.from(document.querySelectorAll('[data-testid="bubble-status"]')).at(-1)!.getAttribute('data-status')).toBe('sending');

    act(() => fake.setStatus('c2', 'confirmed'));
    await settle();
    expect(Array.from(document.querySelectorAll('[data-testid="bubble-status"]')).at(-1)!.getAttribute('data-status')).toBe('sent');
  });

  test('草稿刷新保留；?session= 深链记住目标，重开无 query 仍发到同一会话', async () => {
    let fake = setup();
    mount();
    await settle();
    typeInto($('[data-testid="assistant-input"]') as HTMLTextAreaElement, '写了一半的回复');
    unmount();

    mount();
    await settle();
    expect(($('[data-testid="assistant-input"]') as HTMLTextAreaElement).value).toBe('写了一半的回复');
    unmount();

    localStorage.clear();
    // view 不带主管 hint 时，?session= 深链才会生效（有 hint 时 hint 优先，见换班测试）
    fake = setup({ view: PLAIN_VIEW });
    mount('/assistant?session=finchip');
    await settle();
    expect(fake.reads.at(-1)!['cwd']).toBe('/work/finchip');
    expect(localStorage.getItem(PINNED_SESSION_KEY)).toBe('finchip');
    unmount();

    // 模拟 PWA 从主屏重开：没有 query，仍用记住的深链会话
    mount('/assistant');
    await settle();
    expect(fake.reads.at(-1)!['cwd']).toBe('/work/finchip');
    typeInto($('[data-testid="assistant-input"]') as HTMLTextAreaElement, '发到深链会话');
    act(() => $('[data-testid="assistant-send"]')!.click());
    await settle();
    expect(fake.sent.at(-1)).toEqual({ machineId: MACHINE, sessionId: 'finchip', text: '发到深链会话' });
  });

  test('换班：旧 pinned / 旧 ?session 打开时，view 返回新主管 hint 后目标切到新会话并更新 pinned', async () => {
    const sessions = { s1: TARGET, finchip: FINCHIP, steward2: STEWARD2 };

    // 场景 1：localStorage 里是旧 pinned（s1），URL 无 query
    savePinnedSession('s1');
    let fake = setup({ view: ROTATED_VIEW, sessions });
    mount('/assistant');
    await settle();
    expect(fake.reads.at(-1)!['cwd']).toBe('/work/steward2');
    expect(localStorage.getItem(PINNED_SESSION_KEY)).toBe('steward2');
    expect(supervisorWrites).toContain('steward2');
    typeInto($('[data-testid="assistant-input"]') as HTMLTextAreaElement, '发给新主管');
    act(() => $('[data-testid="assistant-send"]')!.click());
    await settle();
    expect(fake.sent.at(-1)).toEqual({ machineId: MACHINE, sessionId: 'steward2', text: '发给新主管' });
    unmount();

    // 场景 2：URL 带旧 ?session=finchip，hint 仍应压过 query 并改写 pinned
    localStorage.clear();
    supervisorWrites.length = 0;
    fake = setup({ view: ROTATED_VIEW, sessions });
    mount('/assistant?session=finchip');
    await settle();
    expect(fake.reads.at(-1)!['cwd']).toBe('/work/steward2');
    expect(localStorage.getItem(PINNED_SESSION_KEY)).toBe('steward2');
    expect(supervisorWrites).toContain('steward2');
    typeInto($('[data-testid="assistant-input"]') as HTMLTextAreaElement, '也发给新主管');
    act(() => $('[data-testid="assistant-send"]')!.click());
    await settle();
    expect(fake.sent.at(-1)).toEqual({ machineId: MACHINE, sessionId: 'steward2', text: '也发给新主管' });
  });

  test('音色选择：显示当前音色名，手动选择持久化并在朗读时使用', async () => {
    setup();
    const voices = [
      { name: '普通普通话', lang: 'zh-CN', localService: true, voiceURI: 'zh-std' },
      { name: '中文（增强）', lang: 'zh-CN', localService: true, voiceURI: 'zh-enhanced' },
      { name: 'English', lang: 'en-US', localService: true, voiceURI: 'en' },
    ];
    synth.voices = voices;
    mount();
    await settle();
    // 音色收进设置弹层：不常驻输入区
    expect($('[data-testid="voice-select"]')).toBeNull();
    act(() => $('[data-testid="assistant-settings-open"]')!.click());
    await settle();

    const select = $('[data-testid="voice-select"]') as HTMLSelectElement;
    expect(select).not.toBeNull();
    expect(select.options.length).toBe(3);
    expect($('[data-testid="voice-current"]')!.textContent).toContain('中文（增强）');

    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(select, 'zh-std');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();
    expect(localStorage.getItem('trine.speak.voice')).toBe('zh-std');
    expect($('[data-testid="voice-current"]')!.textContent).toContain('普通普通话');

    act(() => $('[data-testid="bubble-speak"]')!.click());
    await settle();
    expect(synth.utterances.at(-1)!.voice).toEqual(voices[0]);

    // 刷新后仍保留所选音色
    unmount();
    mount();
    await settle();
    act(() => $('[data-testid="assistant-settings-open"]')!.click());
    await settle();
    expect(($('[data-testid="voice-select"]') as HTMLSelectElement).value).toBe('zh-std');
    expect($('[data-testid="voice-current"]')!.textContent).toContain('普通普通话');
  });

  test('轮询刷新：可见在线时定时 force refresh，隐藏暂停，恢复可见立即刷新且不重复渲染/朗读', async () => {
    const fake = setup();
    let visibility: DocumentVisibilityState = 'visible';
    const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });
    const setVisibility = (next: DocumentVisibilityState): void => {
      visibility = next;
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
    };
    try {
      mount();
      await settle();

      const bubblesBefore = document.querySelectorAll('[data-testid="bubble-supervisor"]').length;
      const start = fake.reads.length;
      expect(start).toBeGreaterThan(0);

      // 等一个轮询周期：必须发出 force: true 的读取
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS + 250));
      });
      await settle();
      expect(fake.reads.length).toBeGreaterThan(start);
      expect(fake.reads.at(-1)!['force']).toBe(true);
      // 相同内容反复刷新不产生重复气泡，也不自动朗读
      expect(document.querySelectorAll('[data-testid="bubble-supervisor"]').length).toBe(bubblesBefore);
      expect(synth.utterances).toHaveLength(0);

      // 隐藏后暂停轮询
      setVisibility('hidden');
      await settle();
      const hiddenStart = fake.reads.length;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS + 250));
      });
      await settle();
      expect(fake.reads.length).toBe(hiddenStart);

      // 恢复可见立即补一次 force refresh，不等下个周期
      setVisibility('visible');
      await settle();
      expect(fake.reads.length).toBeGreaterThan(hiddenStart);
      expect(fake.reads.slice(hiddenStart).some((r) => r['force'] === true)).toBe(true);
    } finally {
      if (originalVisibility === undefined) delete (document as unknown as Record<string, unknown>)['visibilityState'];
      else Object.defineProperty(document, 'visibilityState', originalVisibility);
    }
  }, 15000);

  test('中文输入法组合中的回车不发送，组合结束后回车才发送', async () => {
    const fake = setup();
    mount();
    await settle();
    const input = $('[data-testid="assistant-input"]') as HTMLTextAreaElement;
    typeInto(input, '正在选词');
    act(() => {
      input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    });
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await settle();
    expect(fake.sent).toHaveLength(0);
    expect(input.value).toBe('正在选词');

    act(() => {
      input.dispatchEvent(new Event('compositionend', { bubbles: true }));
    });
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await settle();
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.text).toBe('正在选词');
  });

  test('上滑看历史时新消息不抢滚动，出现「回到最新」，点击后贴底', async () => {
    const fake = setup();
    mount();
    await settle();
    const chat = $('[data-testid="assistant-chat"]')!;
    Object.defineProperty(chat, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(chat, 'clientHeight', { value: 400, configurable: true });
    chat.scrollTop = 0;
    act(() => {
      chat.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await settle();
    expect($('[data-testid="assistant-latest"]')).not.toBeNull();

    const newerId = `m-${(AT + 60_000).toString(36)}-new`;
    act(() => {
      fake.pushView({
        sections: [
          {
            id: 'messages',
            items: [{ id: newerId, title: '新消息', detail: '主管又发来一条' }, ...VIEW.sections[0]!.items],
          },
        ],
      });
    });
    await settle();
    expect(chat.scrollTop).toBe(0);
    expect($('[data-testid="assistant-latest"]')!.textContent).toContain('(1)');
    expect(document.querySelectorAll('[data-testid="bubble-supervisor"]')).toHaveLength(2);

    act(() => $('[data-testid="assistant-latest"]')!.click());
    await settle();
    expect(chat.scrollTop).toBe(1000);
    expect($('[data-testid="assistant-latest"]')).toBeNull();
  });

  test('语音：切换先停上一条；首次播放失败有提示；增强音色提示可关闭', async () => {
    const newerId = `m-${(AT + 60_000).toString(36)}-new`;
    setup({
      view: {
        sections: [
          {
            id: 'messages',
            items: [
              { id: newerId, title: '第二条', detail: '第二段话', sessions: ['s1'] },
              ...VIEW.sections[0]!.items,
            ],
          },
        ],
      },
    });
    mount();
    await settle();
    const bubbles = document.querySelectorAll('[data-testid="bubble-text"]');
    expect(bubbles).toHaveLength(2);
    // 点气泡不朗读，只有朗读按钮会播报
    act(() => (bubbles[0] as HTMLButtonElement).click());
    await settle();
    expect(synth.utterances).toHaveLength(0);
    const speakButtons = document.querySelectorAll('[data-testid="bubble-speak"]');
    expect(speakButtons).toHaveLength(2);
    act(() => (speakButtons[0] as HTMLButtonElement).click());
    await settle();
    const cancelledAfterFirst = synth.cancelled;
    act(() => (speakButtons[1] as HTMLButtonElement).click());
    await settle();
    // 切到第二条时先 cancel 上一条，再投递新的一段
    expect(synth.cancelled).toBeGreaterThan(cancelledAfterFirst);
    expect(synth.utterances).toHaveLength(2);

    // 系统语音引擎报错：内联提示失败，不弹 toast
    act(() => synth.utterances.at(-1)!.onerror?.());
    await settle();
    expect($('[data-testid="assistant-notice"]')!.textContent).toContain('语音播放失败');
    expect(toastCalls).toEqual({ success: 0, error: 0, info: 0, warning: 0 });

    // 增强音色提示收在设置里，可关闭并记住
    act(() => $('[data-testid="assistant-settings-open"]')!.click());
    await settle();
    expect($('[data-testid="voice-hint"]')).not.toBeNull();
    const close = document.querySelector('button[aria-label="关闭音色提示"]') as HTMLButtonElement;
    act(() => close.click());
    expect($('[data-testid="voice-hint"]')).toBeNull();
    expect(localStorage.getItem(VOICE_HINT_KEY)).toBe('1');
  });

  test('不支持语音合成时降级：没有朗读按钮，点气泡也不播报/不提示，设置里说明不支持', async () => {
    delete (globalThis as { speechSynthesis?: unknown }).speechSynthesis;
    setup();
    mount();
    await settle();
    act(() => $('[data-testid="assistant-settings-open"]')!.click());
    await settle();
    expect($('[data-testid="voice-hint"]')!.textContent).toContain('不支持语音合成');
    expect($('[data-testid="bubble-speak"]')).toBeNull();
    act(() => $('[data-testid="bubble-text"]')!.click());
    await settle();
    expect($('[data-testid="assistant-notice"]')).toBeNull();
  });

  test('空态与错误态都有可操作按钮；重连恢复后自动重读', async () => {
    const fake = setup({ view: { sections: [] } });
    mount();
    await settle();
    expect($('[data-testid="assistant-empty"]')).not.toBeNull();
    const before = fake.reads.length;
    act(() => ($('button[aria-label="刷新主管消息"]') as HTMLButtonElement).click());
    await settle();
    expect(fake.reads.length).toBeGreaterThan(before);
    unmount();
  });

  test('加载失败显示错误与重试；连接恢复后自动补读', async () => {
    const fake = setup({ failReads: true });
    mount();
    await settle();
    expect($('[data-testid="assistant-load-error"]')).not.toBeNull();
    expect($('[data-testid="assistant-load-error"]')!.textContent).toContain('网络中断');
    expect($('[data-testid="bubble-supervisor"]')).toBeNull();

    // 断线重连：不点按钮也应自动重读并恢复消息
    fake.failReads = false;
    act(() => {
      store.setState((s) => ({ connection: { ...s.connection, status: 'backoff' } }));
    });
    await settle();
    expect($('[data-testid="assistant-load-error"]')).not.toBeNull();
    act(() => {
      store.setState((s) => ({ connection: { ...s.connection, status: 'open' } }));
    });
    await settle();
    expect($('[data-testid="bubble-supervisor"]')).not.toBeNull();
    expect($('[data-testid="assistant-load-error"]')).toBeNull();
  });

  test('双向显示：自己发到会话里的消息从时间线读出，实时追加，语音（CLI 注入）也显示并持久化', async () => {
    const fake = setup();
    mount();
    await settle();

    // 打开主管会话（由 client 负责同步与持久化加载）
    expect(fake.openCalls).toContain('s1');
    expect($('[data-testid="bubble-carl"]')).toBeNull();

    // 别的设备/历史回显：localStorage 为空也能在右侧显示
    act(() => {
      fake.pushUser({ id: 'u1', text: '我下午三点到', ts: AT + 5_000, local: false });
    });
    await settle();
    const carl = $('[data-testid="bubble-carl"]');
    expect(carl).not.toBeNull();
    expect(carl!.textContent).toContain('我下午三点到');

    // 语音消息：Claude Float 转写后经 trine-agent session send 注入，时间线标 origin: 'cli'
    act(() => {
      fake.pushUser({ id: 'u2', text: '语音转写：明天上午十点开会', ts: AT + 6_000, local: false, origin: 'cli' });
    });
    await settle();
    expect(document.querySelectorAll('[data-testid="bubble-carl"]')).toHaveLength(2);
    expect(document.querySelectorAll('[data-testid="bubble-carl"]')[1]!.textContent).toContain('明天上午十点开会');

    // 再实时追加一条文字：双向聊天记录都保留
    act(() => {
      fake.pushUser({ id: 'u3', text: '到了说一声', ts: AT + 7_000, local: false });
    });
    await settle();
    expect(document.querySelectorAll('[data-testid="bubble-carl"]')).toHaveLength(3);
    expect(document.querySelectorAll('[data-testid="bubble-supervisor"]')).toHaveLength(1);

    // 刷新且清掉 localStorage：语音转写消息仍从会话时间线恢复
    unmount();
    expect(fake.closeCalls).toContain('s1');
    localStorage.clear();
    mount();
    await settle();
    expect(document.querySelectorAll('[data-testid="bubble-carl"]')).toHaveLength(3);
    expect(document.body.textContent).toContain('明天上午十点开会');
  });

  test('自动化/代理通知（CLI 注入）直接过滤不渲染；Carl 网页与 Float 语音仍在右侧', async () => {
    const fake = setup();
    mount();
    await settle();

    // Carl 网页发消息 + Claude Float 语音（同为 origin: 'cli'）：都留在右侧
    typeInto($('[data-testid="assistant-input"]') as HTMLTextAreaElement, '网页里打的字');
    act(() => $('[data-testid="assistant-send"]')!.click());
    await settle();
    const later = Date.now() + 60_000;
    act(() => {
      fake.pushUser({ id: 'voice1', text: '语音转写：晚上好', ts: later, local: false, origin: 'cli' });
    });
    await settle();
    expect(document.querySelectorAll('[data-testid="bubble-carl"]')).toHaveLength(2);

    // 发给主管的内部通知：全部不出现在个人助手消息列表里
    const noticeText = '收件箱通知（请筛选后决定是否报 Carl）：\nFinChip 收到 3 条新消息，请筛选';
    act(() => {
      fake.pushUser({ id: 'n1', text: noticeText, ts: later + 1000, local: false, origin: 'cli' });
      fake.pushUser({ id: 'n2', text: '[子会话汇报] 状态：完成\n产出：已部署', ts: later + 2000, local: false, origin: 'cli' });
      fake.pushUser({ id: 'n3', text: '[任务卡] 类型：修复', ts: later + 3000, local: false, origin: 'cli' });
      fake.pushUser({ id: 'n4', text: '[测试] 冒烟消息', ts: later + 4000, local: false, origin: 'cli' });
      fake.pushUser({ id: 'n5', text: 'RUN AUDIT 2026-12-21\n检查项', ts: later + 5000, local: false, origin: 'cli' });
    });
    await settle();
    expect(document.querySelectorAll('[data-testid="bubble-carl"]')).toHaveLength(2);
    expect(document.querySelectorAll('[data-testid="bubble-inbox-notice"]')).toHaveLength(0);
    expect(document.querySelectorAll('[data-testid="bubble-supervisor"]')).toHaveLength(1);
    const bodyText = document.body.textContent ?? '';
    expect(bodyText).not.toContain('FinChip 收到 3 条新消息');
    expect(bodyText).not.toContain('[子会话汇报]');
    expect(bodyText).not.toContain('[任务卡]');
    expect(bodyText).not.toContain('[测试]');
    expect(bodyText).not.toContain('RUN AUDIT');

    // 刷新后依然过滤，Carl 消息仍从时间线恢复
    unmount();
    localStorage.clear();
    mount();
    await settle();
    expect(document.querySelectorAll('[data-testid="bubble-carl"]')).toHaveLength(2);
    expect(document.querySelectorAll('[data-testid="bubble-inbox-notice"]')).toHaveLength(0);
    expect(document.body.textContent).not.toContain('FinChip 收到 3 条新消息');
  });

  test('纯函数：自动化/代理通知识别与过滤，不误伤普通消息与 CLI 语音', () => {
    const notice = '收件箱通知（请筛选后决定是否报 Carl）：\nFinChip 收到 3 条新消息';
    expect(automatedNotice(notice)).toBe('inbox');
    expect(automatedNotice('  收件箱通知：测试')).toBe('inbox');
    expect(automatedNotice('[子会话汇报] 状态：完成\n产出：已部署')).toBe('report');
    expect(automatedNotice('  [子会话汇报]：带缩进')).toBe('report');
    expect(automatedNotice('[任务卡] 类型：修复')).toBe('task');
    expect(automatedNotice('[测试] 冒烟消息')).toBe('test');
    expect(automatedNotice('RUN AUDIT 2026-12-21\n检查项')).toBe('audit');
    expect(isAutomatedNotice('[子会话汇报] hi')).toBe(true);
    expect(isAutomatedNotice('RUN AUDIT')).toBe(true);
    expect(automatedNotice('语音转写：明天上午十点开会')).toBeNull();
    expect(automatedNotice('普通网页消息')).toBeNull();
    expect(automatedNotice('请看看收件箱通知')).toBeNull();
    expect(automatedNotice('RUNNING AUDIT')).toBeNull();

    // 合并后：各类通知全部过滤掉；CLI 语音仍归 carl 侧
    const merged = mergeConversation([], [
      { id: 'v', text: '语音转写：你好', at: 1, status: 'sent' },
      { id: 'n', text: notice, at: 2, status: 'sent' },
      { id: 'r', text: '[子会话汇报] 完成', at: 3, status: 'sent' },
      { id: 't', text: '[任务卡] 类型：修复', at: 4, status: 'sent' },
      { id: 'x', text: '[测试] 冒烟', at: 5, status: 'sent' },
      { id: 'a', text: 'RUN AUDIT start', at: 6, status: 'sent' },
      { id: 'w', text: '网页消息', at: 7, status: 'sent' },
    ]);
    expect(merged.map((m) => [m.id, m.side, m.text])).toEqual([
      ['v', 'carl', '语音转写：你好'],
      ['w', 'carl', '网页消息'],
    ]);
  });

  test('刷新后保留：清掉 localStorage 仍从会话时间线显示；与本地记录按 id 去重', async () => {
    const fake = setup();
    mount();
    await settle();
    typeInto($('[data-testid="assistant-input"]') as HTMLTextAreaElement, '从手环发的');
    act(() => $('[data-testid="assistant-send"]')!.click());
    await settle();
    expect(document.querySelectorAll('[data-testid="bubble-carl"]')).toHaveLength(1);

    // localStorage 仍在：时间线与本地记录同 id，只渲染一个气泡
    unmount();
    mount();
    await settle();
    expect(document.querySelectorAll('[data-testid="bubble-carl"]')).toHaveLength(1);
    expect($('[data-testid="bubble-carl"]')!.textContent).toContain('从手环发的');

    // 清掉浏览器本地记录（重装 PWA / 换设备）：时间线里仍有这条消息
    unmount();
    localStorage.clear();
    mount();
    await settle();
    expect(document.querySelectorAll('[data-testid="bubble-carl"]')).toHaveLength(1);
    expect($('[data-testid="bubble-carl"]')!.textContent).toContain('从手环发的');
    expect(fake.sent).toHaveLength(1);
  });

  test('历史回显：同步结束后自动拉一页本机历史，旧的用户消息（含语音 CLI 注入）也显示在右侧', async () => {
    const fake = setup();
    fake.loadHistoryEntries.push(
      { id: 'h1', text: '昨晚发的那条', ts: AT - 60_000, local: false },
      { id: 'h2', text: '昨晚的语音转写', ts: AT - 30_000, local: false, origin: 'cli' },
    );
    mount();
    await settle();
    expect(fake.loadHistoryCalls).toContainEqual({ machineId: MACHINE, sessionId: 's1' });
    expect(document.querySelectorAll('[data-testid="bubble-carl"]')).toHaveLength(2);
    expect($('[data-testid="bubble-carl"]')!.textContent).toContain('昨晚发的那条');
    expect(document.body.textContent).toContain('昨晚的语音转写');
  });

  test('纯函数：时间线用户消息映射与本地记录去重', () => {
    const timeline = {
      entries: [
        { kind: 'user', id: 'a', text: '本地发送', local: true, status: 'confirmed', seq: 1, ts: 100 },
        { kind: 'user', id: 'b', text: '别的设备', local: false, seq: 2, ts: 200 },
        { kind: 'user', id: 'c', text: 'CLI 注入', local: false, origin: 'cli', seq: 3, ts: 300 },
        { kind: 'user', id: 'd', text: '   ', local: false, seq: 4, ts: 400 },
        { kind: 'assistant', id: 'e', text: '主管回复', done: true, thinking: false, seq: 5, ts: 500 },
      ],
      lastAppliedSeq: 5,
      heartbeat: null,
      state: null,
    } as never;
    expect(timelineUserMessages(timeline).map((m) => [m.id, m.status])).toEqual([
      ['a', 'sent'],
      ['b', 'sent'],
      ['c', 'sent'],
    ]);
    expect(
      mergeSentMessages(
        [{ id: 'a', text: '时间线', at: 1, status: 'sent' }],
        [
          { id: 'a', text: '本地旧记录', at: 1, status: 'sent' },
          { id: 'z', text: '仅本地', at: 2, status: 'failed' },
        ],
      ).map((m) => [m.id, m.text]),
    ).toEqual([
      ['a', '时间线'],
      ['z', '仅本地'],
    ]);
  });

  test('用量入口：旧 agent 不显示；新 agent 打开底部弹层才请求，展示今日/趋势/模型/余额并可关闭', async () => {
    setup({ agentVersion: '0.33.0' });
    mount();
    await settle();
    expect($('[data-testid="assistant-usage-open"]')).toBeNull();
    unmount();

    // 全局币种开关为 USD 时，助手页用量弹层仍统一显示人民币
    setCostCurrency('USD');
    const fake = setup({ agentVersion: '0.34.0', usageStats: USAGE_STATS });
    mount();
    await settle();
    const open = $('[data-testid="assistant-usage-open"]');
    expect(open).not.toBeNull();
    // 不打开不请求，不抢聊天区域
    expect(fake.usageStatsCalls).toHaveLength(0);
    expect($('[data-testid="usage-sheet"]')).toBeNull();

    act(() => open!.click());
    await settle();
    expect(fake.usageStatsCalls).toEqual([MACHINE]);
    expect($('[data-testid="usage-sheet"]')).not.toBeNull();
    expect($('[data-testid="usage-today"]')!.textContent).toContain('7');
    expect($('[data-testid="usage-today"]')!.textContent).toContain('1.2 万');
    expect($('[data-testid="usage-today"]')!.textContent).toContain('678');
    expect($('[data-testid="usage-today"]')!.textContent).toContain('1,500');
    // 助手页费用统一按人民币显示，即使全局币种开关是 USD
    const today = $('[data-testid="usage-today"]')!;
    expect(today.textContent).toContain('¥2.98');
    expect(today.textContent).not.toContain('$0.42');
    expect(today.textContent).not.toContain('$');
    const ranges = [...document.querySelectorAll('[data-testid="usage-range"]')];
    expect(ranges).toHaveLength(2);
    expect(ranges[0]!.parentElement!.textContent).toContain('近 7 天');
    expect(ranges[1]!.parentElement!.textContent).toContain('近 30 天');
    expect(ranges[0]!.textContent).toContain('¥22.72');
    expect(ranges[0]!.textContent).not.toContain('$');
    expect(ranges[1]!.textContent).toContain('¥88.75');
    expect(ranges[1]!.textContent).not.toContain('$');
    expect(document.querySelectorAll('[data-testid="usage-trend-bar"]')).toHaveLength(7);
    expect($('[data-testid="usage-trend-bar"]')!.getAttribute('title')).toContain('¥0.71');
    expect($('[data-testid="usage-trend-bar"]')!.getAttribute('title')).not.toContain('$');
    act(() => $('[data-testid="usage-range-30"]')!.click());
    expect(document.querySelectorAll('[data-testid="usage-trend-bar"]')).toHaveLength(30);
    const rows = document.querySelectorAll('[data-testid="usage-model-row"]');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('deepseek-flash');
    expect(rows[0]!.textContent).toContain('¥85.91');
    expect(rows[1]!.textContent).toContain('¥2.84');
    expect(rows[0]!.textContent).not.toContain('$');
    expect(rows[1]!.textContent).not.toContain('$');
    // 余额保持原币种显示
    expect($('[data-testid="usage-balance"]')!.textContent).toContain('¥12.34');
    // 弹层整体不出现美元符号（余额本身就是 CNY）
    expect($('[data-testid="usage-sheet"]')!.textContent).not.toContain('$');

    act(() => $('[data-testid="usage-close"]')!.click());
    expect($('[data-testid="usage-sheet"]')).toBeNull();
    // 关掉弹层后聊天仍在、发送逻辑不受影响
    expect($('[data-testid="assistant-input"]')).not.toBeNull();
    // 全局币种开关本身仍可正常切换（其他页面行为不变）
    setCostCurrency('CNY');
    expect(getCostCurrency()).toBe('CNY');
    setCostCurrency('USD');
    expect(getCostCurrency()).toBe('USD');
  });

  test('用量弹层：加载骨架 → 数据；空态与错误态可重试', async () => {
    let release!: () => void;
    const fake = setup({
      agentVersion: '0.34.0',
      usageStats: USAGE_STATS,
      usageStatsDelay: new Promise<void>((r) => (release = r)),
    });
    mount();
    await settle();
    act(() => $('[data-testid="assistant-usage-open"]')!.click());
    await settle();
    expect($('[data-testid="usage-skeleton"]')).not.toBeNull();
    act(() => release());
    await settle();
    expect(fake.usageStatsCalls).toHaveLength(1);
    expect($('[data-testid="usage-skeleton"]')).toBeNull();
    expect($('[data-testid="usage-today"]')).not.toBeNull();
    unmount();

    setup({ agentVersion: '0.34.0', usageStats: emptyUsageStats() });
    mount();
    await settle();
    act(() => $('[data-testid="assistant-usage-open"]')!.click());
    await settle();
    expect($('[data-testid="usage-empty"]')!.textContent).toContain('近 30 天还没有用量记录');
    unmount();

    const failed = setup({ agentVersion: '0.34.0', usageStatsError: '读取转录失败' });
    mount();
    await settle();
    act(() => $('[data-testid="assistant-usage-open"]')!.click());
    await settle();
    expect($('[data-testid="usage-error"]')!.textContent).toContain('读取转录失败');
    expect($('[data-testid="usage-today"]')).toBeNull();
    act(() => $('[data-testid="usage-error"]')!.querySelector('button')!.click());
    await settle();
    expect(failed.usageStatsCalls).toHaveLength(2);
  });

  test('头部身份与连接状态卡：阿书 · 主管 + 机器/会话短 id；卡片显示同步/刷新/已读并可刷新', async () => {
    const fake = setup();
    mount();
    await settle();

    expect($('[data-testid="app-head"] h1')!.textContent).toBe(SUPERVISOR_TITLE);
    expect(SUPERVISOR_TITLE).toBe('阿书 · 主管');
    expect($('[data-testid="assistant-head-meta"]')!.textContent).toContain('M');
    expect($('[data-testid="assistant-head-meta"]')!.textContent).toContain('s1');
    expect($('[data-testid="connection-card"]')).toBeNull();
    expect($('[data-testid="assistant-offline-banner"]')).toBeNull();

    act(() => $('[data-testid="assistant-online"]')!.click());
    await settle();
    const card = $('[data-testid="connection-card"]');
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain('已连接');
    expect($('[data-testid="connection-last-sync"]')!.textContent).toContain('刚刚');
    expect($('[data-testid="connection-last-refresh"]')!.textContent).toBe('—');
    expect($('[data-testid="connection-read-cursor"]')!.textContent).not.toBe('—');

    const readsBefore = fake.reads.length;
    act(() => $('[data-testid="connection-refresh"]')!.click());
    await settle();
    expect(fake.reads.length).toBeGreaterThan(readsBefore);
    expect($('[data-testid="connection-last-refresh"]')!.textContent).not.toBe('—');

    act(() => ($('button[aria-label="关闭连接状态"]') as HTMLButtonElement).click());
    await settle();
    expect($('[data-testid="connection-card"]')).toBeNull();

    // 离线 / 重连：持久提示条出现，历史消息仍在
    act(() => {
      const state = store.getState();
      store.setState({ machines: { ...state.machines, [MACHINE]: { ...state.machines[MACHINE]!, online: false } } });
    });
    await settle();
    expect($('[data-testid="assistant-online"]')!.getAttribute('data-state')).toBe('offline');
    expect($('[data-testid="assistant-offline-banner"]')!.textContent).toContain('机器离线');
    expect($('[data-testid="bubble-supervisor"]')).not.toBeNull();

    act(() => {
      store.setState((s) => ({ connection: { ...s.connection, status: 'backoff' } }));
    });
    await settle();
    expect($('[data-testid="assistant-offline-banner"]')!.textContent).toContain('正在重连');
  });

  test('日期分隔、已读游标与未读标记：上滑时新消息标未读，回到最新后清掉并持久化游标', async () => {
    const fake = setup();
    mount();
    await settle();
    expect(document.querySelectorAll('[data-testid="assistant-date"]')).toHaveLength(1);
    expect($('[data-testid="assistant-unread-divider"]')).toBeNull();
    expect(loadReadCursor(MACHINE, 's1')).toEqual({ id: SUPERVISOR_ID, at: AT });

    const chat = $('[data-testid="assistant-chat"]')!;
    Object.defineProperty(chat, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(chat, 'clientHeight', { value: 400, configurable: true });
    chat.scrollTop = 0;
    act(() => {
      chat.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await settle();

    const sameDayAt = AT + 60_000;
    const nextDayAt = new Date(2026, 11, 15, 9, 30).getTime();
    const sameDayId = `m-${sameDayAt.toString(36)}-same`;
    const nextDayId = `m-${nextDayAt.toString(36)}-next`;
    act(() => {
      fake.pushView({
        sections: [
          {
            id: 'messages',
            items: [
              { id: nextDayId, title: '第二天', detail: '隔了一天的新消息', sessions: ['s1'] },
              { id: sameDayId, title: '同一天', detail: '同一天的新消息', sessions: ['s1'] },
              ...VIEW.sections[0]!.items,
            ],
          },
        ],
      });
    });
    await settle();

    // 跨天多一个日期分隔；未读分隔条在第一条未读之前
    expect(document.querySelectorAll('[data-testid="assistant-date"]')).toHaveLength(2);
    expect($('[data-testid="assistant-unread-divider"]')).not.toBeNull();
    expect(document.querySelectorAll('[data-testid="bubble-unread"]')).toHaveLength(2);
    expect($('[data-testid="assistant-latest"]')!.textContent).toContain('(2)');
    // 看历史时不推进已读游标
    expect(loadReadCursor(MACHINE, 's1')!.id).toBe(SUPERVISOR_ID);

    act(() => $('[data-testid="assistant-latest"]')!.click());
    await settle();
    expect($('[data-testid="assistant-unread-divider"]')).toBeNull();
    expect(document.querySelectorAll('[data-testid="bubble-unread"]')).toHaveLength(0);
    expect(loadReadCursor(MACHINE, 's1')).toEqual({ id: nextDayId, at: nextDayAt });
    expect(readCursorStorageKey(MACHINE, 's1')).toContain(MACHINE);
    expect(localStorage.getItem(readCursorStorageKey(MACHINE, 's1'))).not.toBeNull();

    // 纯函数：已读游标读写的容错
    saveReadCursor(MACHINE, 's1', { id: 'x', at: 1 });
    expect(loadReadCursor(MACHINE, 's1')).toEqual({ id: 'x', at: 1 });
    localStorage.setItem(readCursorStorageKey(MACHINE, 's1'), '{bad');
    expect(loadReadCursor(MACHINE, 's1')).toBeNull();
  });

  test('主管收件箱分页：默认只请求最近 20 条，点「加载更早消息」逐步扩大窗口', async () => {
    const total = 45;
    const items = Array.from({ length: total }, (_, i) => {
      const at = AT + 60_000 - i * 1000;
      return {
        id: `m-${at.toString(36)}-${String(i).padStart(2, '0')}`,
        title: `消息 ${total - i}`,
        detail: `第 ${total - i} 条主管消息`,
        meta: '12-14 03:00',
        sessions: ['s1'],
      };
    });
    const fake = setup({ view: { sections: [{ id: 'messages', title: `共 ${total}`, items }] } });
    mount();
    await settle();

    // 首次读取带 limit=20（不是全量 45 条）
    expect(fake.reads.at(-1)!['args']).toEqual({ query: `limit=${SUPERVISOR_PAGE_SIZE}` });
    expect(document.querySelectorAll('[data-testid="bubble-supervisor"]')).toHaveLength(SUPERVISOR_PAGE_SIZE);
    const older = $('[data-testid="assistant-load-older"]')!;
    expect(older.textContent).toContain(`还有 ${total - SUPERVISOR_PAGE_SIZE} 条`);

    // 点「加载更早」：窗口翻倍到 40，界面显示 40 条，按钮还在
    act(() => older.click());
    await settle();
    expect(fake.reads.at(-1)!['args']).toEqual({ query: `limit=${SUPERVISOR_PAGE_SIZE * 2}` });
    expect(document.querySelectorAll('[data-testid="bubble-supervisor"]')).toHaveLength(SUPERVISOR_PAGE_SIZE * 2);
    expect($('[data-testid="assistant-load-older"]')!.textContent).toContain(`还有 ${total - SUPERVISOR_PAGE_SIZE * 2} 条`);

    // 再点一次拿到全部 45 条，按钮消失
    act(() => $('[data-testid="assistant-load-older"]')!.click());
    await settle();
    expect(fake.reads.at(-1)!['args']).toEqual({ query: `limit=${total}` });
    expect(document.querySelectorAll('[data-testid="bubble-supervisor"]')).toHaveLength(total);
    expect($('[data-testid="assistant-load-older"]')).toBeNull();
  });

  test('主管气泡用完整 Markdown：标题/列表/表格/粗体/代码安全渲染，JSON 卡片，危险链接不可点，长消息折叠', async () => {
    const longText = Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 行：**重点** 和 \`code\`，还有 https://example.com/${i}。`).join('\n');
    const detail = [
      '# 标题',
      '',
      '- 条目一 **粗体**',
      '- 条目二 [安全链接](https://example.com/a) 和 [危险](javascript:alert(1))',
      '',
      '| 列 | 值 |',
      '| --- | --- |',
      '| A | 1 |',
      '',
      '```json',
      '{"ok":true,"items":[1,2]}',
      '```',
      '',
      longText,
    ].join('\n');
    setup({
      view: {
        sections: [
          {
            id: 'messages',
            items: [{ id: SUPERVISOR_ID, title: 'md', detail, sessions: ['s1'] }],
          },
        ],
      },
    });
    mount();
    await settle();

    const bubble = $('[data-testid="bubble-text"]')!;
    expect(bubble.querySelector('h1, h2')!.textContent).toBe('标题');
    expect(bubble.querySelector('ul')).not.toBeNull();
    expect(bubble.querySelector('[data-streamdown="strong"]')!.textContent).toBe('粗体');
    expect(bubble.querySelector('code')!.textContent).toBe('code');
    expect(bubble.querySelector('table')).not.toBeNull();
    expect(bubble.querySelector('[data-testid="json-card"]')).not.toBeNull();
    const links = Array.from(bubble.querySelectorAll('a'));
    expect(links.length).toBeGreaterThan(0);
    expect(links[0]!.getAttribute('href')).toBe('https://example.com/a');
    expect(links[0]!.getAttribute('target')).toBe('_blank');
    expect(links[0]!.getAttribute('rel')).toContain('noopener');
    expect(links.every((link) => link.getAttribute('href')!.startsWith('https://'))).toBe(true);
    expect(bubble.innerHTML).not.toContain('javascript:alert');

    // 长消息默认折叠，点「展开全文」后放开
    expect($('[data-testid="bubble-expand"]')).not.toBeNull();
    expect(bubble.innerHTML).toContain('max-h-44');
    act(() => $('[data-testid="bubble-expand"]')!.click());
    await settle();
    expect($('[data-testid="bubble-collapse"]')).not.toBeNull();
    expect($('[data-testid="bubble-text"]')!.innerHTML).not.toContain('max-h-44');
    act(() => $('[data-testid="bubble-collapse"]')!.click());
    await settle();
    expect($('[data-testid="bubble-expand"]')).not.toBeNull();
  });

  test('消息操作：复制到剪贴板、引用回复写入草稿并聚焦', async () => {
    const writeText = mock(async (_: string) => {});
    const nav = globalThis.navigator as unknown as Record<string, unknown>;
    const prevClipboard = Object.getOwnPropertyDescriptor(nav, 'clipboard');
    const prevSecure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    Object.defineProperty(nav, 'clipboard', { value: { writeText }, configurable: true });
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    try {
      setup();
      mount();
      await settle();
      act(() => $('[data-testid="bubble-copy"]')!.click());
      await settle();
      expect(writeText).toHaveBeenCalledTimes(1);
      expect((writeText as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![0]).toContain('**主管**');
      expect($('[data-testid="assistant-notice"]')!.textContent).toBe('已复制');

      act(() => $('[data-testid="bubble-quote"]')!.click());
      await settle();
      const input = $('[data-testid="assistant-input"]') as HTMLTextAreaElement;
      expect(input.value).toContain('> **主管**：收到');
      expect(input.value.endsWith('\n\n')).toBe(true);
      expect(localStorage.getItem(draftStorageKey(MACHINE, 's1'))).toContain('> **主管**');
      expect(document.activeElement).toBe(input);

      // 已有草稿时引用插在最前面，不清掉原草稿
      typeInto(input, '我的草稿');
      act(() => $('[data-testid="bubble-quote"]')!.click());
      await settle();
      expect(input.value).toContain('> **主管**');
      expect(input.value.endsWith('我的草稿')).toBe(true);
    } finally {
      if (prevClipboard === undefined) delete nav.clipboard;
      else Object.defineProperty(nav, 'clipboard', prevClipboard);
      if (prevSecure === undefined) delete (window as unknown as Record<string, unknown>).isSecureContext;
      else Object.defineProperty(window, 'isSecureContext', prevSecure);
    }
  });

  test('排队中消息可撤回：input.recall 后显示撤回中，park.recall 成功后气泡消失', async () => {
    const fake = setup();
    mount();
    await settle();
    act(() => {
      fake.pushUser({ id: 'q1', text: '还在排队', ts: AT + 1_000, local: true, status: 'queued' });
      fake.pushUser({ id: 'p1', text: '离线暂存', ts: AT + 2_000, local: true, status: 'parked', parkedSeq: 7 });
    });
    await settle();

    const q1 = document.querySelector('[data-testid="bubble-carl"][data-message-id="q1"]')!;
    const p1 = document.querySelector('[data-testid="bubble-carl"][data-message-id="p1"]')!;
    expect(q1.querySelector('[data-testid="bubble-status"]')!.textContent).toBe('已排队');
    expect(p1.querySelector('[data-testid="bubble-status"]')!.textContent).toBe('已排队');
    expect(q1.querySelector('[data-testid="bubble-recall"]')).not.toBeNull();
    expect(p1.querySelector('[data-testid="bubble-recall"]')).not.toBeNull();

    act(() => (q1.querySelector('[data-testid="bubble-recall"]') as HTMLButtonElement).click());
    await settle();
    expect(fake.recallCalls).toEqual([{ kind: 'queued', id: 'q1' }]);
    expect(q1.querySelector('[data-testid="bubble-status"]')!.textContent).toBe('撤回中…');
    expect(q1.querySelector('[data-testid="bubble-recall"]')).toBeNull();
    expect($('[data-testid="assistant-notice"]')!.textContent).toBe('正在撤回…');

    act(() => (p1.querySelector('[data-testid="bubble-recall"]') as HTMLButtonElement).click());
    await settle();
    expect(fake.recallCalls).toEqual([
      { kind: 'queued', id: 'q1' },
      { kind: 'parked', id: 'p1' },
    ]);
    expect(document.querySelector('[data-testid="bubble-carl"][data-message-id="p1"]')).toBeNull();
    expect($('[data-testid="assistant-notice"]')!.textContent).toBe('已撤回');
  });

  test('附件：老 agent 标注不可用；新 agent 可上传发送并显示时间线里的附件', async () => {
    setup({ agentVersion: '0.10.0' });
    mount();
    await settle();
    const oldButton = $('[data-testid="assistant-attach-open"]')!;
    expect(oldButton.getAttribute('aria-disabled')).toBe('true');
    act(() => oldButton.click());
    await settle();
    expect($('[data-testid="assistant-notice"]')!.textContent).toContain('版本过旧');
    act(() => $('[data-testid="assistant-settings-open"]')!.click());
    await settle();
    expect($('[data-testid="assistant-attach-info"]')!.textContent).toContain('版本过旧');
    unmount();

    const fake = setup({ agentVersion: '0.34.0' });
    mount();
    await settle();
    expect($('[data-testid="assistant-attach-open"]')!.getAttribute('aria-disabled')).toBe('false');

    // 时间线里的附件（只带附件、没有文字的消息也要显示）
    act(() => {
      fake.pushUser({
        id: 'a1',
        text: '',
        ts: AT + 1_000,
        local: false,
        attachments: [
          { name: '隐藏.txt', mime: 'text/plain', size: 12, kind: 'file', blobId: 'b'.repeat(16), key: 'k'.repeat(43) },
        ],
      });
    });
    await settle();
    const timelineBubble = document.querySelector('[data-testid="bubble-carl"][data-message-id="a1"]')!;
    expect(timelineBubble.querySelector('[data-testid="message-attachments"]')).not.toBeNull();
    expect(timelineBubble.textContent).toContain('隐藏.txt');

    // 选文件 → 上传完成 → 只带附件发送
    const fileInput = $('[data-testid="assistant-file-input"]') as HTMLInputElement;
    const file = new File(['hello'], 'note.txt', { type: 'text/plain' });
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    act(() => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();
    expect(fake.uploads).toEqual(['note.txt']);
    expect($('[data-testid="attachment-strip"]')).not.toBeNull();
    expect($('[data-testid="attachment-draft"]')!.getAttribute('data-status')).toBe('done');
    expect(($('[data-testid="assistant-send"]') as HTMLButtonElement).disabled).toBe(false);

    act(() => $('[data-testid="assistant-send"]')!.click());
    await settle();
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.text).toBe('');
    expect(fake.sent[0]!.attachments).toHaveLength(1);
    expect(fake.sent[0]!.attachments![0]!.name).toBe('note.txt');
    expect($('[data-testid="attachment-strip"]')).toBeNull();
    const bubbles = document.querySelectorAll('[data-testid="bubble-carl"]');
    expect(bubbles[bubbles.length - 1]!.textContent).toContain('note.txt');
  });

  test('纯函数：送达文案与时间线附件/撤回字段映射', () => {
    expect(deliveryLabel('sent')).toBe('已送达');
    expect(deliveryLabel('sent', { waiting: true })).toBe('已送达，等待回复');
    expect(deliveryLabel('sent', { waiting: true, processing: true })).toBe('已送达，处理中');
    expect(deliveryLabel('queued')).toBe('已排队');
    expect(deliveryLabel('queued', { recalling: true })).toBe('撤回中…');
    expect(deliveryLabel('sending')).toBe('发送中…');
    expect(deliveryLabel('failed')).toBe('发送失败');

    const timeline = {
      entries: [
        {
          kind: 'user',
          id: 'att',
          text: '',
          local: false,
          ts: 10,
          attachments: [{ name: 'a.png', mime: 'image/png', size: 3, kind: 'image', blobId: 'b'.repeat(16), key: 'k'.repeat(43) }],
        },
        { kind: 'user', id: 'queued', text: 'q', local: true, status: 'queued', ts: 20, parkedSeq: 3, recallingAt: 21 },
      ],
      lastAppliedSeq: 2,
      heartbeat: null,
      state: null,
    } as never;
    const mapped = timelineUserMessages(timeline);
    expect(mapped).toHaveLength(2);
    expect(mapped[0]!.attachments).toHaveLength(1);
    expect(mapped[1]).toMatchObject({ status: 'queued', parkedSeq: 3, recalling: true });
  });


  test('未配对：头部仍显示身份与未配对状态，卡片可查看同步/刷新占位', async () => {
    setup();
    act(() => store.setState({ paired: false }));
    mount();
    await settle();
    expect($('[data-testid="app-head"] h1')!.textContent).toBe(SUPERVISOR_TITLE);
    expect($('[data-testid="assistant-head-meta"]')!.textContent).toContain('未配对');
    expect($('[data-testid="assistant-online"]')!.getAttribute('data-state')).toBe('unpaired');
    expect($('[data-testid="assistant-online"]')!.textContent).toBe('未配对');
    act(() => $('[data-testid="assistant-online"]')!.click());
    await settle();
    const card = $('[data-testid="connection-card"]')!;
    expect(card.textContent).toContain('还没有配对机器');
    expect(card.textContent).toContain('最近同步');
    expect(card.textContent).toContain('最近刷新');
    expect(document.body.textContent).toContain('还没有配对任何机器');
  });

});
