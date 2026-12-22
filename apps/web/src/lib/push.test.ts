/**
 * push.ts 的浏览器能力探测与订阅编排（移动端常见坑）：
 * - iOS 非主屏幕 Web App 直接判不可用，不给一个点了必失败的按钮；
 * - VAPID 公钥从 `sub.options.applicationServerKey` 读取（旧代码读错字段，
 *   每次开启都会误退订重订）；
 * - probePushState 区分「权限已授予但订阅丢了」。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  enablePush,
  probePushState,
  pushSupportState,
  subscriptionVapidKey,
  type PushSupportState,
} from './push.ts';

const globals = globalThis as Record<string, unknown>;
const saved = new Map<string, PropertyDescriptor | undefined>();

function setGlobal(name: string, value: unknown): void {
  if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

afterEach(() => {
  for (const [name, desc] of saved) {
    if (desc === undefined) delete globals[name];
    else Object.defineProperty(globalThis, name, desc);
  }
  saved.clear();
});

function b64url(bytes: number[]): string {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fakeSub(serverKey: Uint8Array | null) {
  let unsubscribed = false;
  const sub = {
    endpoint: 'https://web.push.apple.com/fakeendpoint123456',
    options: serverKey === null ? {} : { applicationServerKey: serverKey.buffer },
    toJSON: () => ({
      endpoint: 'https://web.push.apple.com/fakeendpoint123456',
      keys: { p256dh: 'p256dh', auth: 'auth' },
    }),
    unsubscribe: async () => {
      unsubscribed = true;
      return true;
    },
  };
  return { sub, wasUnsubscribed: () => unsubscribed };
}

function stubSupportedPlatform(opts: { ua?: string; standalone?: boolean } = {}): void {
  setGlobal('window', { PushManager: function PushManager() {} });
  setGlobal('Notification', { permission: 'granted', requestPermission: async () => 'granted' });
  const nav = {
    userAgent: opts.ua ?? 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
    platform: 'iPhone',
    maxTouchPoints: 5,
    standalone: opts.standalone,
    serviceWorker: {},
  };
  setGlobal('navigator', nav);
}

describe('pushSupportState', () => {
  test('iOS 非主屏幕 Web App → ios-not-installed；主屏幕 App → ok', () => {
    stubSupportedPlatform({ standalone: undefined });
    expect(pushSupportState()).toBe<PushSupportState>('ios-not-installed');
    stubSupportedPlatform({ standalone: true });
    expect(pushSupportState()).toBe<PushSupportState>('ok');
  });

  test('非 iOS 且缺 API → unsupported', () => {
    setGlobal('window', {});
    setGlobal('Notification', undefined);
    setGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 14)', platform: 'Linux' });
    expect(pushSupportState()).toBe<PushSupportState>('unsupported');
  });
});

describe('subscriptionVapidKey', () => {
  test('从标准字段 options.applicationServerKey 读取并转 base64url', () => {
    const key = new Uint8Array([1, 2, 3, 250, 251, 252]);
    const { sub } = fakeSub(key);
    expect(subscriptionVapidKey(sub as unknown as PushSubscription)).toBe(b64url([1, 2, 3, 250, 251, 252]));
  });

  test('读不到公钥返回 null（调用方据此保留现有订阅，不误退订）', () => {
    const { sub } = fakeSub(null);
    expect(subscriptionVapidKey(sub as unknown as PushSubscription)).toBeNull();
    expect(subscriptionVapidKey(null)).toBeNull();
  });
});

describe('probePushState', () => {
  test('权限已授予但没有 subscription → subscribed=false', async () => {
    stubSupportedPlatform({ standalone: true });
    (globals['navigator'] as { serviceWorker: unknown }).serviceWorker = {
      getRegistration: async () => ({ pushManager: { getSubscription: async () => null } }),
    };
    expect(await probePushState()).toEqual({ supported: true, permission: 'granted', subscribed: false });
  });

  test('权限已授予且有 subscription → subscribed=true', async () => {
    stubSupportedPlatform({ standalone: true });
    const { sub } = fakeSub(new Uint8Array([9]));
    (globals['navigator'] as { serviceWorker: unknown }).serviceWorker = {
      getRegistration: async () => ({ pushManager: { getSubscription: async () => sub } }),
    };
    expect(await probePushState()).toEqual({ supported: true, permission: 'granted', subscribed: true });
  });

  test('iOS PWA 冷启动 getRegistration 暂时为空时，注册并读取已有订阅 → subscribed=true', async () => {
    stubSupportedPlatform({ standalone: true });
    const { sub } = fakeSub(new Uint8Array([9]));
    const reg = {
      pushManager: {
        getSubscription: async () => sub,
        subscribe: async () => sub,
      },
    };
    (globals['navigator'] as { serviceWorker: unknown }).serviceWorker = {
      getRegistration: async () => undefined,
      register: async () => reg,
      ready: Promise.resolve(reg),
    };
    expect(await probePushState()).toEqual({ supported: true, permission: 'granted', subscribed: true });
  });
});

describe('enablePush', () => {
  const vapidBytes = [4, 5, 6, 7];
  const client = {
    pushVapidKey: b64url(vapidBytes),
    subscribePush: () => true,
  };

  function stubSw(sub: unknown) {
    const reg = {
      pushManager: {
        getSubscription: async () => sub,
        subscribe: async () => sub,
      },
    };
    const sw = {
      register: async () => reg,
      ready: Promise.resolve(reg),
    };
    stubSupportedPlatform({ standalone: true });
    (globals['navigator'] as { serviceWorker: unknown }).serviceWorker = sw;
    return sw;
  }

  test('现有订阅公钥匹配时复用，不退订重订', async () => {
    const { sub, wasUnsubscribed } = fakeSub(new Uint8Array(vapidBytes));
    stubSw(sub);
    const res = await enablePush(client as never);
    expect(res).toEqual({ ok: true });
    expect(wasUnsubscribed()).toBe(false);
  });

  test('公钥确实不同时才退订并重新订阅', async () => {
    const { sub, wasUnsubscribed } = fakeSub(new Uint8Array([1, 2, 3]));
    let subscribed = false;
    stubSw(sub);
    const reg = await (globals['navigator'] as { serviceWorker: { ready: Promise<unknown> } }).serviceWorker.ready;
    (reg as { pushManager: { subscribe: () => Promise<unknown> } }).pushManager.subscribe = async () => {
      subscribed = true;
      return fakeSub(new Uint8Array(vapidBytes)).sub;
    };
    const res = await enablePush(client as never);
    expect(res).toEqual({ ok: true });
    expect(wasUnsubscribed()).toBe(true);
    expect(subscribed).toBe(true);
  });

  test('iOS 非主屏幕 App：不碰推送订阅，直接返回说明', async () => {
    stubSupportedPlatform({ standalone: undefined });
    let touched = false;
    (globals['navigator'] as { serviceWorker: unknown }).serviceWorker = {
      register: async () => {
        touched = true;
        return {};
      },
    };
    const res = await enablePush(client as never);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('添加到主屏幕');
    expect(touched).toBe(false);
  });
});
