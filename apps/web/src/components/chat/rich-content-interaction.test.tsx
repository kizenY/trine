/**
 * 富内容交互测试（happy-dom 真挂载）：长消息展开/收起、图片灯箱开关与 Esc、JSON 折叠与原文切换、复制。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { Root } from 'react-dom/client';
import '@/lib/dom-test-env.ts';

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { Markdown } = await import('./Markdown.tsx');
const { AssistantMessage } = await import('./Messages.tsx');
const { MessageAttachments } = await import('./Attachments.tsx');

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function render(node: React.ReactNode): HTMLDivElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
  return host;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function byTestId<T extends Element = HTMLElement>(id: string, scope: ParentNode = document): T {
  const el = scope.querySelector(`[data-testid="${id}"]`);
  if (el === null) throw new Error(`missing data-testid=${id}`);
  return el as T;
}

describe('长消息折叠交互', () => {
  const entry = (text: string, done: boolean) => ({
    kind: 'assistant' as const,
    id: 'a1',
    text,
    done,
    thinking: false,
    seq: 1,
    ts: 1_700_000_000_000,
  });

  test('展开全文 / 收起 按钮来回切换', () => {
    const longText = '这是一条很长很长的回复。'.repeat(200);
    const el = render(<AssistantMessage entry={entry(longText, true)} />);
    expect(byTestId('assistant-collapsed', el)).not.toBeNull();
    const expand = byTestId<HTMLButtonElement>('assistant-expand', el);
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    expect(expand.textContent).toContain('展开全文');

    act(() => expand.click());
    expect(el.querySelector('[data-testid="assistant-collapsed"]') === null).toBe(true);
    const collapse = byTestId<HTMLButtonElement>('assistant-collapse', el);
    expect(collapse.getAttribute('aria-expanded')).toBe('true');
    expect(collapse.textContent).toBe('收起');

    act(() => collapse.click());
    expect(byTestId('assistant-collapsed', el) !== null).toBe(true);
  });

  test('流式中即使内容很长也不折叠', () => {
    const longText = '流式内容。'.repeat(500);
    const el = render(<AssistantMessage entry={entry(longText, false)} />);
    expect(el.querySelector('[data-testid="assistant-collapsed"]') === null).toBe(true);
    expect(el.querySelector('[data-testid="assistant-expand"]') === null).toBe(true);
  });
});

describe('图片灯箱', () => {
  test('点击 markdown 图片打开灯箱，缩放切换，Esc 关闭', () => {
    const el = render(<Markdown text="![架构图](/img/arch.png)" streaming={false} richContent />);
    act(() => byTestId<HTMLButtonElement>('chat-image-button', el).click());
    const box = byTestId('image-lightbox', document.body);
    expect(box.textContent).toContain('架构图');
    expect(byTestId<HTMLImageElement>('image-lightbox-img', document.body).getAttribute('src')).toBe('/img/arch.png');

    const zoom = byTestId<HTMLButtonElement>('image-lightbox-zoom', document.body);
    expect(zoom.getAttribute('aria-label')).toBe('放大');
    act(() => zoom.click());
    expect(zoom.getAttribute('aria-label')).toBe('适应屏幕');
    act(() => zoom.click());
    expect(zoom.getAttribute('aria-label')).toBe('放大');

    act(() => {
      document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('[data-testid="image-lightbox"]') === null).toBe(true);
  });

  test('关闭按钮与点遮罩都能关闭灯箱', () => {
    const el = render(<Markdown text="![图](/a.png)" streaming={false} richContent />);
    act(() => byTestId<HTMLButtonElement>('chat-image-button', el).click());
    act(() => byTestId<HTMLButtonElement>('image-lightbox-close', document.body).click());
    expect(document.querySelector('[data-testid="image-lightbox"]') === null).toBe(true);

    act(() => byTestId<HTMLButtonElement>('chat-image-button', el).click());
    const box = byTestId('image-lightbox', document.body);
    act(() => box.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(document.querySelector('[data-testid="image-lightbox"]') === null).toBe(true);
  });

  test('已缓存的附件图片点击打开同一灯箱', () => {
    const el = render(
      <MessageAttachments
        attachments={[{ kind: 'image', name: 'shot.png', mime: 'image/png', size: 100, blobId: 'blobabc123456789' }]}
        actions={{ open: async () => 'blob:x', cached: () => 'blob:x' }}
      />,
    );
    act(() => byTestId<HTMLButtonElement>('attachment-image', el).click());
    expect(byTestId<HTMLImageElement>('image-lightbox-img', document.body).getAttribute('src')).toBe('blob:x');
    expect(byTestId('image-lightbox-alt', document.body).textContent).toBe('shot.png');
  });
});

describe('JSON 卡片交互', () => {
  const SOURCE = JSON.stringify({ a: 1, nested: { b: { c: 2 } }, list: [1, 2, 3] }, null, 2);

  test('原文 / 结构化切换与节点折叠', () => {
    const el = render(<Markdown text={'```json\n' + SOURCE + '\n```'} streaming={false} richContent />);
    expect(byTestId('json-card', el).getAttribute('data-kind')).toBe('json');
    expect(el.querySelector('[data-testid="json-raw"]') === null).toBe(true);

    act(() => byTestId<HTMLButtonElement>('json-toggle-raw', el).click());
    expect(byTestId('json-raw', el).textContent).toBe(SOURCE);
    expect(byTestId<HTMLButtonElement>('json-toggle-raw', el).textContent).toBe('结构化');
    act(() => byTestId<HTMLButtonElement>('json-toggle-raw', el).click());
    expect(el.querySelector('[data-testid="json-raw"]') === null).toBe(true);

    // 最外层默认展开，点一下收起
    const toggles = Array.from(el.querySelectorAll<HTMLButtonElement>('[data-testid="json-toggle"]'));
    expect(toggles.length).toBeGreaterThan(0);
    expect(toggles[0]!.getAttribute('aria-expanded')).toBe('true');
    act(() => toggles[0]!.click());
    expect(toggles[0]!.getAttribute('aria-expanded')).toBe('false');
    expect(el.querySelectorAll('[data-testid="json-row"]').length).toBe(0);
  });

  test('复制按钮写入剪贴板并短暂显示「已复制」', async () => {
    const prev = document.execCommand;
    document.execCommand = (() => true) as typeof document.execCommand;
    try {
      const el = render(<Markdown text={'```json\n' + SOURCE + '\n```'} streaming={false} richContent />);
      const button = byTestId<HTMLButtonElement>('json-copy', el);
      await act(async () => {
        button.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(button.textContent).toContain('已复制');
    } finally {
      document.execCommand = prev;
    }
  });
});
