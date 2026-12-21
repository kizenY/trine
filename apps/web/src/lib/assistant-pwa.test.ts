/**
 * PWA 外壳：主屏 standalone 直达助手页的 manifest 配置，以及 SW 升级时清理旧缓存。
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const MANIFEST = JSON.parse(readFileSync(resolve(import.meta.dir, '../../public/manifest.webmanifest'), 'utf8')) as {
  id?: string;
  start_url?: string;
  display?: string;
  shortcuts?: { url?: string; name?: string }[];
  icons?: { sizes?: string }[];
};
const SW = readFileSync(resolve(import.meta.dir, '../../public/sw.js'), 'utf8');

describe('PWA manifest 与 SW 版本', () => {
  test('主屏启动直达 /assistant，保持原应用 id 与 standalone', () => {
    expect(MANIFEST.id).toBe('/');
    expect(MANIFEST.start_url).toBe('/assistant');
    expect(MANIFEST.display).toBe('standalone');
    expect(MANIFEST.shortcuts?.some((s) => s.url === '/assistant')).toBe(true);
    expect(MANIFEST.shortcuts?.some((s) => s.url === '/')).toBe(true);
  });

  test('SW install 立即接管，activate 清掉旧版 trine-* 缓存并保留当前版本', async () => {
    const listeners: Record<string, ((event: unknown) => void)[]> = {};
    let skipped = 0;
    let claimed = 0;
    const deleted: string[] = [];
    const self = {
      addEventListener(type: string, fn: (event: unknown) => void) {
        (listeners[type] ??= []).push(fn);
      },
      skipWaiting() {
        skipped++;
      },
      clients: {
        claim() {
          claimed++;
        },
      },
      registration: { showNotification: async () => {} },
    };
    const caches = {
      async keys() {
        return ['trine-old', 'trine-2026-12-14.1', 'other-app'];
      },
      async delete(key: string) {
        deleted.push(key);
        return true;
      },
    };
    const run = new Function('self', 'importScripts', 'indexedDB', 'caches', SW) as (
      self: unknown,
      importScripts: (url: string) => void,
      indexedDB: unknown,
      caches: unknown,
    ) => void;
    run(self, () => {}, undefined, caches);

    for (const fn of listeners['install'] ?? []) fn({});
    expect(skipped).toBe(1);

    const waits: Promise<unknown>[] = [];
    for (const fn of listeners['activate'] ?? []) fn({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
    expect(deleted).toEqual(['trine-old']);
    expect(claimed).toBe(1);
  });
});
