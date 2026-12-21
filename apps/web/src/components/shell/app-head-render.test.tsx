import { afterEach, describe, expect, test } from 'bun:test';
import type { Root } from 'react-dom/client';
import '@/lib/dom-test-env.ts';

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { AppHead } = await import('./AppHead.tsx');

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe('AppHead', () => {
  test('页面标题渲染为 h1（视觉样式不变）', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<AppHead title="会话" meta="2 个在线" />));
    const h1 = host.querySelector('h1');
    expect(h1?.textContent).toBe('会话');
    expect(h1?.className).toContain('text-[15px]');
    expect(host.querySelector('header div h1')).not.toBeNull();
  });
});
