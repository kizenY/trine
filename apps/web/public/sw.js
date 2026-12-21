/**
 * trine Web Push service worker（PWA 通知）。
 *
 * 刻意不缓存任何应用资源——中转架构下离线页面也没数据可显示
 * （DECISIONS：没有离线聊天承诺），SW 存在的理由是接收 Web Push 和
 * 消费启动链接。
 *
 * - push：payload 是服务端用 RFC 8291 加密、只有本设备解得开的 JSON
 *   { title, body, tag, machineId?, sessionId? }。relay 是零知识的，给的
 *   只有「机器标识 + 事件类型」；**会话标题在这里补**——从本机 IndexedDB
 *   （trine 库 docs store，key `machine:<id>`，与页面同一份数据）查
 *   sessionId 的标题，查到就以标题为主文案，查不到退回机器标识。
 * - 分类：页面把「会话通知 / 主管通知」开关写到 docs store 的 `push:prefs`，
 *   把主管会话 id 写到 `push:supervisor`。showNotification 之前先过
 *   sw-push-policy.js：关掉的类别直接吞掉；主管类别标题「主管」、正文
 *   「有新消息」、点击打开 /assistant。
 * - notificationclick：优先用 payload 里预计算好的站内 url；老通知没有 url
 *   时沿用 /s/:m/:s 深链。没有窗口就新开（iOS 主屏 Web App 从通知唤起走的就是这条路）。
 */

// 不缓存任何资源，skipWaiting/claim 是安全的：新 SW 即刻接管，
// 改动（如通知标题逻辑）不用等用户关掉所有窗口
importScripts('/sw-push-policy.js');

/**
 * 版本号只用于清旧缓存：SW 本身不缓存应用资源（中转架构离线没有数据可看），
 * 这里清掉历史版本可能留下的 trine-* 缓存，避免升级后旧图标 / 旧策略残留。
 * 改 sw.js 字节即触发浏览器安装新 SW，配合 skipWaiting 立即接管。
 */
const SW_VERSION = '2026-12-14.1';
const CACHE_PREFIX = 'trine-';

async function clearOldCaches() {
  if (typeof caches === 'undefined') return;
  try {
    const keep = CACHE_PREFIX + SW_VERSION;
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== keep).map((key) => caches.delete(key)));
  } catch {
    // 缓存 API 不可用：不影响推送与页面加载
  }
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) =>
  event.waitUntil(
    (async () => {
      await clearOldCaches();
      await self.clients.claim();
    })(),
  ),
);

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('trine');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onupgradeneeded = () => req.transaction.abort(); // 没建过库=没有数据
  });
}

function getValue(store, key) {
  return new Promise((resolve, reject) => {
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** 读 docs store 里的一个值；没有库 / 没数据都返回 undefined */
async function readDoc(key) {
  try {
    const db = await openDB();
    try {
      const tx = db.transaction('docs', 'readonly');
      return await getValue(tx.objectStore('docs'), key);
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

/** 读 `machine:<machineId>` 文档里某个会话的标题（idb-keyval 的裸 IndexedDB 版） */
async function sessionTitle(machineId, sessionId) {
  if (!machineId || !sessionId) return null;
  try {
    const doc = await readDoc('machine:' + machineId);
    return doc?.sessions?.[sessionId]?.title ?? null;
  } catch {
    return null; // 没数据 / 结构变了：退回机器标识，别让通知发不出来
  }
}

/** 分类开关与主管会话 id：页面写在同一个 docs store，读不到就按默认全开 */
async function readPushCache(path) {
  try {
    if (typeof caches === 'undefined') return undefined;
    const cache = await caches.open('trine-push');
    const origin = typeof self.location !== 'undefined' && self.location && self.location.origin ? self.location.origin : '';
    const res = await cache.match(origin + path);
    if (!res) return undefined;
    return await res.json();
  } catch {
    return undefined;
  }
}

async function readPushState() {
  let prefs;
  let supervisor;
  try {
    const db = await openDB();
    try {
      const tx = db.transaction('docs', 'readonly');
      const store = tx.objectStore('docs');
      const values = await Promise.all([
        getValue(store, 'push:prefs'),
        getValue(store, 'push:supervisor'),
      ]);
      prefs = values[0];
      supervisor = values[1];
    } finally {
      db.close();
    }
  } catch {
    // IndexedDB 不可用（iOS Safari 偶发连接失效）：退回 Cache Storage 旁路
  }
  if (prefs === undefined) prefs = await readPushCache('/__trine_push_prefs');
  if (supervisor === undefined) supervisor = await readPushCache('/__trine_push_supervisor');
  return {
    prefs,
    supervisorSessionId:
      typeof supervisor === 'string' ? supervisor : (supervisor && supervisor.sessionId) || undefined,
  };
}

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const d = data && typeof data === 'object' ? data : {};
  event.waitUntil((async () => {
    const policy = self.TrinePushPolicy;
    if (!policy || typeof policy.planPush !== 'function') return; // 策略没加载：不发，避免误报
    const state = await readPushState();
    const title = await sessionTitle(d.machineId, d.sessionId);
    const plan = policy.planPush(state.prefs, state.supervisorSessionId, d, title);
    if (!plan.show) return;
    await self.registration.showNotification(plan.title, {
      body: plan.body,
      // tag 让同一类提醒合并成一条,不在通知中心堆楼
      tag: plan.tag || 'trine',
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: plan.data,
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const d = event.notification.data || {};
  const planned = typeof d.url === 'string' && d.url.startsWith('/') ? d.url : null;
  const url =
    planned ??
    (d.machineId && d.sessionId
      ? `/s/${d.machineId}/${d.sessionId}`
      : d.machineId
        ? `/m/${d.machineId}`
        : '/');
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const win of wins) {
        try {
          await win.focus();
          if ('navigate' in win) await win.navigate(url);
          return;
        } catch {
          // 跨源/未受控的窗口导航不了:换下一个,实在不行新开
        }
      }
      await self.clients.openWindow(url);
    })(),
  );
});
