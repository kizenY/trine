/**
 * Web Push 订阅流程（浏览器侧）。
 *
 * 协议帧（push.subscribe / push.config / push.subscribed）见 core transport.ts；
 * 这里只管浏览器 API 的编排：注册 SW → 请求通知权限 → pushManager.subscribe
 * （用服务端下发的 VAPID 公钥）→ 把订阅上报给服务端。
 *
 * ## iOS 前提
 *
 * iOS 16.4+ 且从 Safari「添加到主屏幕」安装的 Web App 才有推送权限；
 * Safari 页签里打开永远 `Notification` 未定义——`pushSupported()` 会如实
 * 返回 false，设置页据此隐藏开关而不是给一个点了必失败的按钮。
 *
 * ## 订阅再上报（boot re-sync）
 *
 * 浏览器可能轮换 subscription（系统升级、权限重授），服务端也可能换库；
 * 每次启动若本地开关是开的，就把**当前**订阅重报一遍（服务端按设备覆盖
 * 存储，幂等），漂移自动收敛。
 */
import { createStore, get, set } from 'idb-keyval';
import type { TrineClient } from './client.ts';

const SW_URL = '/sw.js';
const ENABLED_KEY = 'trine.push.enabled';
/** 会话静音名单（sessionId 数组）：本地列表即真相，改完全量重报给 relay */
const MUTES_KEY = 'trine.push.mutes';

/**
 * 推送偏好/主管 id 的 Cache Storage 旁路（与 SW 共用名 `trine-push`）。
 *
 * 页面主存储是 IndexedDB `trine/docs`；iOS Safari 偶发 IndexedDB 连接失效或
 * 写入失败时，SW 读不到 prefs 就只能按默认全开。这里再写一份到 Cache API
 * （与 IndexedDB 独立），SW 读 IDB 拿不到时回退到这里。失败不影响主流程。
 */
const PUSH_CACHE = 'trine-push';
export const PUSH_PREFS_CACHE_PATH = '/__trine_push_prefs';
export const PUSH_SUPERVISOR_CACHE_PATH = '/__trine_push_supervisor';

/** 写一份 JSON 到 Cache Storage（供 SW 回退读取）；不可用/失败时静默 */
export async function writePushCacheValue(path: string, value: unknown): Promise<void> {
  try {
    if (typeof caches === 'undefined') return;
    const origin = typeof location === 'undefined' ? '' : location.origin;
    const cache = await caches.open(PUSH_CACHE);
    await cache.put(
      `${origin}${path}`,
      new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } }),
    );
  } catch {
    // 旁路缓存：失败不打断设置流程
  }
}

// ---------------------------------------------------------------------------
// 通知分类（web-only）：Service Worker 在 showNotification 之前读这份 IndexedDB
// 决定是否展示。`push:prefs` / `push:supervisor` 和页面共用 `trine` 库的 docs
// store（SW 里是裸 IndexedDB，见 public/sw.js），不新增协议或服务端字段。
// ---------------------------------------------------------------------------
export const PUSH_PREFS_KEY = 'push:prefs';
const CATEGORIES_KEY = 'trine.push.categories';

export interface PushCategoryPrefs {
  /** 其他会话的 run_done / permission / error */
  sessions: boolean;
  /** 主管会话的推送 */
  supervisor: boolean;
}

/** 老用户没存过分类时沿用「全开」，避免升级后突然收不到通知 */
export const DEFAULT_PUSH_CATEGORIES: PushCategoryPrefs = { sessions: true, supervisor: true };

const docsStore = typeof indexedDB === 'undefined' ? null : createStore('trine', 'docs');

function normalizePushCategories(value: unknown): PushCategoryPrefs | null {
  if (value === null || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const sessions = record['sessions'];
  const supervisor = record['supervisor'];
  if (typeof sessions !== 'boolean' || typeof supervisor !== 'boolean') return null;
  return { sessions, supervisor };
}

function cachePushCategories(prefs: PushCategoryPrefs): void {
  try {
    localStorage.setItem(CATEGORIES_KEY, JSON.stringify(prefs));
  } catch {
    // 隐私模式：IDB 通常还在；真不行就按本轮内存值走
  }
}

/** 同步读本地缓存（设置页首帧、断线时用）；没有就 null */
export function cachedPushCategories(): PushCategoryPrefs | null {
  try {
    return normalizePushCategories(JSON.parse(localStorage.getItem(CATEGORIES_KEY) ?? 'null'));
  } catch {
    return null;
  }
}

export async function loadPushCategories(): Promise<PushCategoryPrefs> {
  if (docsStore !== null) {
    try {
      const stored = normalizePushCategories(await get(PUSH_PREFS_KEY, docsStore));
      if (stored !== null) {
        cachePushCategories(stored);
        return stored;
      }
    } catch {
      // IDB 不可用：退回本地缓存 / 订阅状态
    }
  }
  const cached = cachedPushCategories();
  if (cached !== null) return cached;
  return pushWanted() ? { ...DEFAULT_PUSH_CATEGORIES } : { sessions: false, supervisor: false };
}

/**
 * 写 localStorage 缓存 + 页面/Service Worker 共用的 IndexedDB + Cache 旁路。
 * 永不 reject：iOS Safari 上 IndexedDB 偶发失败/卡住时，页面状态仍以
 * localStorage 缓存为准，SW 还能读 Cache 旁路；调用方不必因为一次存储错误
 * 把开关卡在旧状态（之前 save 抛错会跳过 setCategories，表现就是按钮点不动）。
 */
export async function savePushCategories(prefs: PushCategoryPrefs): Promise<void> {
  const next: PushCategoryPrefs = { sessions: prefs.sessions === true, supervisor: prefs.supervisor === true };
  cachePushCategories(next);
  await Promise.allSettled([
    writePushCacheValue(PUSH_PREFS_CACHE_PATH, next),
    (async () => {
      if (docsStore === null) return;
      try {
        await Promise.race([
          set(PUSH_PREFS_KEY, next, docsStore),
          new Promise<void>((resolve) => {
            setTimeout(resolve, 1500);
          }),
        ]);
      } catch {
        // IndexedDB 不可用 / 被 Safari 断开：localStorage 与 Cache 旁路已写
      }
    })(),
  ]);
}

// ---------------------------------------------------------------------------
// 会话级静音（push.mute）：总开关（订阅）之上的细粒度过滤。
// 名单是**本设备**的（推送本来就是按设备订阅的），存 localStorage，
// 变更即全量重发；断线时下一次 boot/重连的 syncPushMutes 会补上。
// ---------------------------------------------------------------------------

export function getPushMutes(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(MUTES_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** 改一个会话的静音态并立即全量上报；返回新名单 */
export function setPushMute(
  client: TrineClient | null,
  sessionId: string,
  muted: boolean,
): string[] {
  const current = new Set(getPushMutes());
  if (muted) current.add(sessionId);
  else current.delete(sessionId);
  const list = [...current];
  try {
    localStorage.setItem(MUTES_KEY, JSON.stringify(list));
  } catch { /* 隐私模式：本次会话内仍生效 */ }
  client?.sendPushMutes(list);
  return list;
}

/** 启动 / 重连后的名单同步：不管订阅开关状态都报（静音独立于订阅存在） */
export function syncPushMutes(client: TrineClient): void {
  client.sendPushMutes(getPushMutes());
}

/** base64url → Uint8Array（applicationServerKey 要 BufferSource） */
function urlBase64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const base64 = (b64 + pad).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function bytesToUrlBase64(buf: ArrayBuffer | null): string | null {
  if (buf === null) return null;
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function pushSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    typeof window !== 'undefined' &&
    'PushManager' in window &&
    typeof Notification !== 'undefined'
  );
}

/** iOS / iPadOS 判定（含 iPad 桌面 UA） */
export function isIOSDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent ?? '';
  if (/iPad|iPhone|iPod/i.test(ua)) return true;
  const platform = (navigator as { platform?: string }).platform ?? '';
  return platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1;
}

/** iOS 上必须从主屏幕 Web App（standalone）打开才能推送；Safari 页签里永远不行 */
export function isIOSStandalone(): boolean {
  if (!isIOSDevice()) return false;
  return (navigator as { standalone?: boolean }).standalone === true;
}

export type PushSupportState = 'ok' | 'unsupported' | 'ios-not-installed';

/**
 * 推送可用性的细分状态：
 * - ios-not-installed：iOS 但不在主屏幕 standalone Web App 里（按钮点了必失败，
 *   要明确告诉用户先「添加到主屏幕」）；
 * - unsupported：其他不支持推送的浏览器；
 * - ok：可以尝试订阅。
 */
export function pushSupportState(): PushSupportState {
  if (isIOSDevice() && !isIOSStandalone()) return 'ios-not-installed';
  return pushSupported() ? 'ok' : 'unsupported';
}

/** 当前设备的真实推送状态（页面挂载 / 回到前台时探测，不注册 SW） */
export interface PushActualState {
  supported: boolean;
  permission: NotificationPermission | 'unsupported';
  subscribed: boolean;
}

export async function probePushState(): Promise<PushActualState> {
  const supported = pushSupported();
  const permission: NotificationPermission | 'unsupported' =
    typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
  if (!supported || permission !== 'granted') {
    return { supported, permission, subscribed: false };
  }
  try {
    // iOS PWA 冷启动后 getRegistration() 可能短暂返回空，导致已存在的订阅
    // 被误判成「未订阅」、设置页开关看起来自动关闭。拿不到时先确保注册
    // （register 不会重订，只读取已有 pushManager 订阅），再判真实状态。
    let reg = await navigator.serviceWorker.getRegistration();
    if (!reg) {
      const registered = await ensureSW();
      const ready = navigator.serviceWorker.ready;
      reg =
        ready === undefined
          ? registered
          : await Promise.race([
              ready,
              new Promise<ServiceWorkerRegistration>((resolve) => {
                setTimeout(() => resolve(registered), 1500);
              }),
            ]);
    }
    const sub = await reg.pushManager.getSubscription();
    return { supported, permission, subscribed: sub !== null };
  } catch {
    return { supported, permission, subscribed: false };
  }
}

/** 本地开关是否开着（真实状态以权限+订阅为准，这里只是「用户想要」） */
export function pushWanted(): boolean {
  try {
    return localStorage.getItem(ENABLED_KEY) === '1';
  } catch {
    return false;
  }
}

/** 微信/浏览器等 WebView 场景下 register 正常；等 SW 激活再订阅，避免首击 InvalidStateError */
async function ensureSW(): Promise<ServiceWorkerRegistration> {
  const reg = await navigator.serviceWorker.register(SW_URL);
  const ready = navigator.serviceWorker.ready;
  if (ready === undefined) return reg;
  try {
    return await Promise.race([
      ready,
      new Promise<ServiceWorkerRegistration>((resolve) => {
        setTimeout(() => resolve(reg), 3000);
      }),
    ]);
  } catch {
    return reg;
  }
}

export type PushToggleResult =
  | { ok: true }
  | { ok: false; error: string };

/**
 * 读取订阅绑定的 VAPID 公钥。标准字段是 `sub.options.applicationServerKey`；
 * 老实现直接读 `sub.applicationServerKey`（规范里没有，永远 undefined）导致
 * 每次点「开启」都误判公钥不一致 → unsubscribe + 重新 subscribe（iOS 上重订
 * 容易失败/换端点）。读不到时返回 null，调用方保留现有订阅而不是盲目重订。
 */
export function subscriptionVapidKey(sub: PushSubscription | null): string | null {
  if (sub === null) return null;
  const widened = sub as unknown as {
    options?: { applicationServerKey?: ArrayBuffer | null };
    applicationServerKey?: ArrayBuffer | null;
  };
  const key = widened.options?.applicationServerKey ?? widened.applicationServerKey ?? null;
  return bytesToUrlBase64(key);
}

/** 打开通知：权限 → 订阅 → 上报。 */
export async function enablePush(client: TrineClient | null): Promise<PushToggleResult> {
  const support = pushSupportState();
  if (support === 'ios-not-installed') {
    return { ok: false, error: 'iOS 需从 Safari「添加到主屏幕」后，从主屏幕打开再开启通知' };
  }
  if (support !== 'ok') {
    return { ok: false, error: '此浏览器或系统不支持推送（iOS 需 16.4+ 并从 Safari 添加到主屏幕）' };
  }
  if (!client) return { ok: false, error: '未连接' };

  const vapid = client.pushVapidKey;
  if (!vapid) return { ok: false, error: '还没收到服务端推送配置，连上后重试' };

  if (Notification.permission !== 'granted') {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      return { ok: false, error: '系统通知权限未授予（系统设置里可改）' };
    }
  }

  try {
    const reg = await ensureSW();
    let sub = await reg.pushManager.getSubscription();
    const want = urlBase64ToBytes(vapid);
    const have = subscriptionVapidKey(sub);
    if (sub && have !== null && have !== vapid) {
      // 确实读到了不同的公钥（服务端换库重建）：旧订阅解不开新密文，重订
      await sub.unsubscribe();
      sub = null;
    }
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: want });
    const json = sub.toJSON();
    if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
      return { ok: false, error: '订阅数据不完整' };
    }
    const sent = client.subscribePush({
      endpoint: json.endpoint,
      keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
    });
    if (!sent) return { ok: false, error: '未连接，稍后重试' };
    try {
      localStorage.setItem(ENABLED_KEY, '1');
    } catch { /* 隐私模式存不了也没关系,本次会话内仍然有效 */ }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `订阅失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

/** 关闭通知：上报退订 → 浏览器侧退订 → 清本地开关 */
export async function disablePush(client: TrineClient | null): Promise<void> {
  if (!pushSupported()) {
    try {
      localStorage.removeItem(ENABLED_KEY);
    } catch { /* 同上 */ }
    return;
  }
  try {
    const reg = await ensureSW();
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      if (client) client.unsubscribePush(sub.endpoint);
      await sub.unsubscribe();
    }
  } catch {
    // SW 注册失败等场景:开关照关,下次打开会重走完整流程
  }
  try {
    localStorage.removeItem(ENABLED_KEY);
  } catch { /* 同上 */ }
}

/**
 * 上报页面前后台状态：在线抑制只看「在线且可见」。
 * visibilitychange 时调用；offline/从未上报的老客户端沿用「在线即抑制」。
 */
export function syncPushVisibility(client: TrineClient, visible?: boolean): void {
  try {
    // 无 document（非浏览器/测试环境）时按可见算，保持原行为
    const state = visible ?? (typeof document === 'undefined' ? true : !document.hidden);
    client.sendPushVisibility(state);
  } catch {
    // 推送是旁路
  }
}

/** 启动时的再上报：静音名单与可见性总是报；开关开着再把当前订阅重报一遍（幂等,收敛两端漂移） */
export async function resyncPushOnBoot(client: TrineClient): Promise<void> {
  syncPushMutes(client);
  syncPushVisibility(client);
  if (!pushSupported() || !pushWanted() || Notification.permission !== 'granted') return;
  try {
    const reg = await ensureSW();
    const sub = await reg.pushManager.getSubscription();
    if (!sub) return; // 订阅丢了:等用户下次手动开,别替他弹权限框
    const json = sub.toJSON();
    if (json.endpoint && json.keys?.p256dh && json.keys?.auth) {
      client.subscribePush({
        endpoint: json.endpoint,
        keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
      });
    }
  } catch {
    // 推送是旁路,启动重报失败不值得打扰任何人
  }
}
