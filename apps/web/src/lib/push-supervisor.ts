/**
 * 把主管会话 id 写到 Service Worker 能读的 IndexedDB（`trine` / `docs`）。
 *
 * 单独成模块：AssistantView 只需要这一个写入能力，设置页的分类逻辑与它无关；
 * SW 里是裸 IndexedDB 读 `push:supervisor`（见 public/sw.js）。同时写一份
 * Cache Storage 旁路（`trine-push`）：iOS Safari 上 IndexedDB 偶发写入失败时
 * SW 还能从 Cache 认出主管会话。两路都失败不影响助手页。
 */
import { createStore, set } from 'idb-keyval';

export const PUSH_SUPERVISOR_KEY = 'push:supervisor';
const PUSH_SUPERVISOR_CACHE_PATH = '/__trine_push_supervisor';
const PUSH_CACHE = 'trine-push';

const docsStore = typeof indexedDB === 'undefined' ? null : createStore('trine', 'docs');

/** 换主管（扩展轮换 / 换机器）时更新；写不进去不影响助手页 */
export async function setSupervisorSessionForPush(sessionId: string): Promise<void> {
  const id = sessionId.trim();
  if (id === '') return;
  if (docsStore !== null) {
    try {
      await set(PUSH_SUPERVISOR_KEY, id, docsStore);
    } catch {
      // 推送旁路
    }
  }
  try {
    if (typeof caches !== 'undefined') {
      const origin = typeof location === 'undefined' ? '' : location.origin;
      const cache = await caches.open(PUSH_CACHE);
      await cache.put(
        `${origin}${PUSH_SUPERVISOR_CACHE_PATH}`,
        new Response(JSON.stringify(id), { headers: { 'content-type': 'application/json' } }),
      );
    }
  } catch {
    // 推送旁路
  }
}
