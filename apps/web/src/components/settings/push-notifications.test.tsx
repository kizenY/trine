/**
 * 通知设置：会话 / 主管两个类别开关；只关一个保留订阅，两个都关才退订。
 * 另外守住移动端「点不动」回归：实际未订阅时点开启必须重跑 enablePush、
 * 界面要先于存储更新、保存失败不吞掉状态切换、iOS 非主屏幕 App 给出明确提示。
 * push.ts 用 mock 取代，只验证 UI 决策与文案。
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { Root } from 'react-dom/client';
import '@/lib/dom-test-env.ts';

type Prefs = { sessions: boolean; supervisor: boolean };
type Actual = { supported: boolean; permission: 'granted' | 'denied' | 'default' | 'unsupported'; subscribed: boolean };

const calls = {
  enabled: 0,
  disabled: 0,
  saved: [] as Prefs[],
  initial: { sessions: true, supervisor: true } as Prefs,
  actual: { supported: true, permission: 'granted', subscribed: true } as Actual,
  support: 'ok' as 'ok' | 'unsupported' | 'ios-not-installed',
  enableResult: { ok: true } as { ok: true } | { ok: false; error: string },
  saveError: null as Error | null,
};

mock.module('@/lib/push.ts', () => ({
  PUSH_PREFS_KEY: 'push:prefs',
  PUSH_PREFS_CACHE_PATH: '/__trine_push_prefs',
  PUSH_SUPERVISOR_CACHE_PATH: '/__trine_push_supervisor',
  DEFAULT_PUSH_CATEGORIES: { sessions: true, supervisor: true },
  writePushCacheValue: async () => {},
  cachedPushCategories: () => null,
  pushSupported: () => calls.support === 'ok',
  isIOSDevice: () => calls.support === 'ios-not-installed',
  isIOSStandalone: () => calls.support !== 'ios-not-installed',
  pushSupportState: () => calls.support,
  probePushState: async () => ({ ...calls.actual }),
  pushWanted: () => true,
  subscriptionVapidKey: () => null,
  enablePush: async () => {
    calls.enabled++;
    if (!calls.enableResult.ok) return calls.enableResult;
    calls.actual = { supported: true, permission: 'granted', subscribed: true };
    return { ok: true };
  },
  disablePush: async () => {
    calls.disabled++;
    calls.actual = { ...calls.actual, subscribed: false };
  },
  loadPushCategories: async () => ({ ...calls.initial }),
  savePushCategories: async (prefs: Prefs) => {
    calls.saved.push({ ...prefs });
    if (calls.saveError !== null) throw calls.saveError;
  },
  setSupervisorSessionForPush: async () => {},
  getPushMutes: () => [],
  setPushMute: () => [],
  syncPushMutes: () => {},
  syncPushVisibility: () => {},
  resyncPushOnBoot: async () => {},
  syncPushState: () => {},
}));

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { runtimeState } = await import('@/app/runtime.ts');
const { PushNotificationsSetting } = await import('./PushNotificationsSetting.tsx');

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  calls.enabled = 0;
  calls.disabled = 0;
  calls.saved = [];
  calls.initial = { sessions: true, supervisor: true };
  calls.actual = { supported: true, permission: 'granted', subscribed: true };
  calls.support = 'ok';
  calls.enableResult = { ok: true };
  calls.saveError = null;
  act(() => runtimeState.setState({ client: { pushVapidKey: 'vapid', on: () => () => {} } as never }));
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  act(() => runtimeState.setState({ client: null }));
});

const tick = (): Promise<void> => act(() => new Promise<void>((r) => setTimeout(r, 0)));
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await tick();
}

async function mount(): Promise<void> {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<PushNotificationsSetting />));
  await settle();
}

const $ = (id: string): HTMLButtonElement => document.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement;
const selected = (id: string): string | null => $(id).getAttribute('data-selected');

describe('通知设置', () => {
  test('两个类别默认按服务端/本地状态展示，并写明系统权限是总闸', async () => {
    await mount();
    expect(selected('push-category-sessions-on')).toBe('true');
    expect(selected('push-category-supervisor-on')).toBe('true');
    expect(document.body.textContent).toContain('系统通知权限是总闸');
    expect(document.body.textContent).toContain('两个类别都关才会退订');
    expect($('push-supervisor-note').textContent).toContain('主管收件箱消息本身还没有独立触发');
  });

  test('只关会话：保留订阅，只保存分类；再关主管才退订', async () => {
    await mount();
    act(() => $('push-category-sessions-off').click());
    await settle();
    expect(calls.saved.at(-1)).toEqual({ sessions: false, supervisor: true });
    expect(calls.disabled).toBe(0);
    expect(calls.enabled).toBe(0);

    act(() => $('push-category-supervisor-off').click());
    await settle();
    expect(calls.saved.at(-1)).toEqual({ sessions: false, supervisor: false });
    expect(calls.disabled).toBe(1);
  });

  test('两个都关后再开一个：重新订阅并保存该类别', async () => {
    calls.initial = { sessions: false, supervisor: false };
    calls.actual = { supported: true, permission: 'granted', subscribed: false };
    await mount();
    act(() => $('push-category-sessions-on').click());
    await settle();
    expect(calls.enabled).toBe(1);
    expect(calls.disabled).toBe(0);
    expect(calls.saved.at(-1)).toEqual({ sessions: true, supervisor: false });
    expect(selected('push-category-sessions-on')).toBe('true');
  });

  test('回归：本地 prefs 已是开启但订阅已丢失时，显示为关闭且点开启会重跑 enablePush', async () => {
    calls.initial = { sessions: true, supervisor: true };
    calls.actual = { supported: true, permission: 'granted', subscribed: false };
    await mount();
    // 没订阅就不该显示「已开启」
    expect(selected('push-category-supervisor-on')).toBe('false');
    expect($('push-status').textContent).toContain('尚未订阅');
    act(() => $('push-category-supervisor-on').click());
    await settle();
    expect(calls.enabled).toBe(1);
    expect(selected('push-category-supervisor-on')).toBe('true');
    expect($('push-status').textContent).not.toContain('尚未订阅');
  });

  test('订阅与偏好都已是开启时再点开启：给出反馈、不重复订阅', async () => {
    await mount();
    act(() => $('push-category-supervisor-on').click());
    await settle();
    expect(calls.enabled).toBe(0);
    expect(selected('push-category-supervisor-on')).toBe('true');
  });

  test('权限被拒 / 订阅失败：界面保持关闭，点开启不生效', async () => {
    calls.initial = { sessions: false, supervisor: false };
    calls.actual = { supported: true, permission: 'denied', subscribed: false };
    calls.enableResult = { ok: false, error: '系统通知权限未授予（系统设置里可改）' };
    await mount();
    expect($('push-status').textContent).toContain('已拒绝');
    act(() => $('push-category-supervisor-on').click());
    await settle();
    expect(calls.enabled).toBe(1);
    expect(calls.saved).toEqual([]);
    expect(selected('push-category-supervisor-on')).toBe('false');
  });

  test('保存失败也先把界面切到开启（不再看起来点不动）', async () => {
    calls.initial = { sessions: false, supervisor: false };
    calls.actual = { supported: true, permission: 'granted', subscribed: false };
    calls.saveError = new Error('QuotaExceededError');
    await mount();
    act(() => $('push-category-supervisor-on').click());
    await settle();
    expect(calls.saved.at(-1)).toEqual({ sessions: false, supervisor: true });
    expect(selected('push-category-supervisor-on')).toBe('true');
  });

  test('iOS 非主屏幕 App：提示先添加到主屏幕，不显示点了必失败的开关', async () => {
    calls.support = 'ios-not-installed';
    await mount();
    expect($('push-unsupported').textContent).toContain('添加到主屏幕');
    expect(document.querySelector('[data-testid="push-category-supervisor-on"]')).toBeNull();
  });
});
