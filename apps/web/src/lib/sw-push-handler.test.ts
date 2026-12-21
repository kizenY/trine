/**
 * 真实 sw.js 的 push 处理：从 IndexedDB 读分类与主管 id，按类别抑制 / 改写文案。
 * 用假的 self / indexedDB 执行 public/sw.js，不依赖浏览器。
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const { planPush } = require('../../public/sw-push-policy.js') as { planPush: unknown };
const SW = readFileSync(resolve(import.meta.dir, '../../public/sw.js'), 'utf8');
const SUPERVISOR = 'e2e94bd3-faec-4c56-8226-d16a9a9edcfb';

function fakeIndexedDB(values: Map<string, unknown>) {
  const db = {
    close() {},
    transaction() {
      return {
        objectStore() {
          return {
            get(key: string) {
              const req: Record<string, unknown> = {};
              queueMicrotask(() => {
                req['result'] = values.get(key);
                (req['onsuccess'] as (() => void) | undefined)?.();
              });
              return req;
            },
          };
        },
      };
    },
  };
  return {
    open() {
      const req: Record<string, unknown> = {};
      queueMicrotask(() => {
        req['result'] = db;
        (req['onsuccess'] as (() => void) | undefined)?.();
      });
      return req;
    },
  };
}

function fakeCaches(entries: Record<string, unknown>) {
  return {
    async open() {
      return {
        async match(key: string) {
          const path = key.replace(/^https?:\/\/[^/]+/, '');
          if (!(path in entries)) return undefined;
          return { async json() { return entries[path]; } };
        },
      };
    },
  };
}

async function runPush(
  values: Map<string, unknown>,
  payload: Record<string, unknown>,
  cacheEntries?: Record<string, unknown>,
) {
  const listeners: Record<string, ((event: unknown) => void)[]> = {};
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const self = {
    addEventListener(type: string, fn: (event: unknown) => void) {
      (listeners[type] ??= []).push(fn);
    },
    skipWaiting() {},
    clients: { claim() {} },
    registration: {
      async showNotification(title: string, options: Record<string, unknown>) {
        shown.push({ title, options });
      },
    },
    // sw.js 里的 importScripts 在浏览器加载策略文件；测试直接把同一份策略挂上
    TrinePushPolicy: { planPush },
  };
  const run = new Function('self', 'importScripts', 'indexedDB', 'caches', SW) as (
    self: unknown,
    importScripts: (url: string) => void,
    indexedDB: unknown,
    caches: unknown,
  ) => void;
  run(self, () => {}, fakeIndexedDB(values), cacheEntries === undefined ? undefined : fakeCaches(cacheEntries));
  const waits: Promise<unknown>[] = [];
  for (const fn of listeners['push'] ?? []) {
    fn({ data: { json: () => payload }, waitUntil: (p: Promise<unknown>) => waits.push(p) });
  }
  await Promise.all(waits);
  return shown;
}

describe('sw.js push 分类', () => {
  test('主管类别开着：标题「主管」、正文「有新消息」、data.url=/assistant', async () => {
    const shown = await runPush(
      new Map<string, unknown>([
        ['push:prefs', { sessions: true, supervisor: true }],
        ['push:supervisor', SUPERVISOR],
      ]),
      { machineId: 'm1', sessionId: SUPERVISOR, title: '某会话', body: '原文' },
    );
    expect(shown).toHaveLength(1);
    expect(shown[0]!.title).toBe('主管');
    expect(shown[0]!.options['body']).toBe('有新消息');
    expect(shown[0]!.options['data']).toMatchObject({ url: '/assistant', category: 'supervisor' });
  });

  test('主管类别关掉：不 showNotification，即使推送已到', async () => {
    const shown = await runPush(
      new Map<string, unknown>([
        ['push:prefs', { sessions: true, supervisor: false }],
        ['push:supervisor', SUPERVISOR],
      ]),
      { machineId: 'm1', sessionId: SUPERVISOR, title: '某会话', body: '原文' },
    );
    expect(shown).toHaveLength(0);
  });

  test('会话类别关掉：普通会话不展示；没有 prefs 时默认展示', async () => {
    const off = await runPush(
      new Map<string, unknown>([['push:prefs', { sessions: false, supervisor: true }]]),
      { machineId: 'm1', sessionId: 'other', title: '普通', body: '正文' },
    );
    expect(off).toHaveLength(0);
    const dflt = await runPush(new Map(), { machineId: 'm1', sessionId: 'other', title: '普通', body: '正文' });
    expect(dflt).toHaveLength(1);
    expect(dflt[0]!.title).toBe('普通');
  });

  test('IndexedDB 读不到时回退 Cache Storage 旁路：仍按 prefs 过滤并识别主管会话', async () => {
    const hidden = await runPush(
      new Map(),
      { machineId: 'm1', sessionId: SUPERVISOR, title: '主管', body: '原文' },
      {
        '/__trine_push_prefs': { sessions: true, supervisor: false },
        '/__trine_push_supervisor': SUPERVISOR,
      },
    );
    expect(hidden).toHaveLength(0);

    const shown = await runPush(
      new Map(),
      { machineId: 'm1', sessionId: SUPERVISOR, title: '主管', body: '原文' },
      {
        '/__trine_push_prefs': { sessions: true, supervisor: true },
        '/__trine_push_supervisor': SUPERVISOR,
      },
    );
    expect(shown).toHaveLength(1);
    expect(shown[0]!.title).toBe('主管');
    expect(shown[0]!.options['body']).toBe('有新消息');
  });
});
