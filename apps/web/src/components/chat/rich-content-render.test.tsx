/**
 * 富内容气泡的真渲染测试：结构化 JSON / EIP-712 卡片、链接卡片、图片灯箱入口，
 * 以及「不可信内容不执行/不外连」的边界。
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from './Markdown.tsx';
import { AssistantMessage } from './Messages.tsx';
import { MessageAttachments } from './Attachments.tsx';

function render(text: string, streaming = false): string {
  return renderToStaticMarkup(<Markdown text={text} streaming={streaming} richContent />);
}

describe('Markdown 富内容：JSON 卡片', () => {
  const JSON_TEXT = '说明：\n\n```json\n{"name":"Alice","tags":["a","b"],"meta":{"ok":true,"count":3}}\n```\n\n完了。';

  test('围栏 json 渲染成结构化卡片，前后 markdown 照常渲染', () => {
    const html = render(JSON_TEXT);
    expect(html).toContain('data-testid="json-card"');
    expect(html).toContain('data-kind="json"');
    expect(html).toContain('说明：');
    expect(html).toContain('完了。');
    // 结构化的键与值以文本节点显示
    expect(html).toContain('name:');
    expect(html).toContain('Alice');
    expect(html).toContain('tags:');
    // 原文默认不显示
    expect(html).not.toContain('data-testid="json-raw"');
  });

  test('EIP-712 载荷显示专用头部与 primaryType、分段', () => {
    const payload = {
      domain: { name: 'Demo', chainId: 1 },
      types: { Person: [{ name: 'name', type: 'string' }] },
      primaryType: 'Person',
      message: { name: 'Alice' },
    };
    const html = render('```json\n' + JSON.stringify(payload) + '\n```');
    expect(html).toContain('data-kind="eip712"');
    expect(html).toContain('EIP-712 结构化数据');
    expect(html).toContain('data-testid="eip712-primary-type"');
    expect(html).toContain('Person');
    expect(html).toContain('域（domain）');
    expect(html).toContain('类型（types）');
    expect(html).toContain('消息（message）');
  });

  test('流式中不切块：json 源码仍按代码块显示', () => {
    const html = render(JSON_TEXT, true);
    expect(html).not.toContain('data-testid="json-card"');
    expect(html).toContain('data-streamdown="code-block"');
  });

  test('JSON 里的 HTML / 脚本按纯文本转义，不生成标签或事件属性', () => {
    const evil = JSON.stringify({
      '<script>alert(1)</script>': '<img src=x onerror=alert(2)>',
      __proto__: { polluted: true },
    });
    const html = render('```json\n' + evil + '\n```', false);
    expect(html).toContain('data-testid="json-card"');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
  });

  test('超大 JSON 回退代码块（不渲染结构化卡片）', () => {
    const huge = '```json\n' + JSON.stringify({ s: 'x'.repeat(130_000) }) + '\n```';
    const html = render(huge);
    expect(html).not.toContain('data-testid="json-card"');
    expect(html).toContain('data-streamdown="code-block"');
  });
});

describe('Markdown 富内容：链接卡片', () => {
  test('独立成段的 URL 渲染成卡片，外链带安全属性', () => {
    const html = render('看看这个：\n\nhttps://example.com/docs?q=1#top\n\n以上');
    expect(html).toContain('data-testid="link-card"');
    expect(html).toContain('data-host="example.com"');
    expect(html).toContain('href="https://example.com/docs?q=1#top"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
    expect(html).toContain('/docs?q=1#top');
  });

  test('普通 markdown 链接、句子里的 URL 不走卡片', () => {
    expect(render('访问 https://example.com 就好')).not.toContain('data-testid="link-card"');
    expect(render('[x](https://example.com)')).not.toContain('data-testid="link-card"');
  });

  test('javascript: 等非 http(s) 链接不会被做成卡片', () => {
    const html = render('javascript:alert(1)');
    expect(html).not.toContain('data-testid="link-card"');
    expect(html).not.toContain('href="javascript:');
  });
});

describe('Markdown 富内容：图片灯箱入口与安全边界', () => {
  test('同源图片渲染成可点击放大的按钮（有灯箱 Provider），不直接外连', () => {
    const html = render('![架构图](/img/arch.png)');
    expect(html).toContain('data-testid="chat-image-button"');
    expect(html).toContain('aria-label="放大图片：架构图"');
    expect(html).toContain('src="/img/arch.png"');
  });

  test('外域图片仍被拦（不渲染 src、无按钮）', () => {
    const html = render('![x](https://evil.example/a.png)');
    expect(html).not.toContain('evil.example');
    expect(html).not.toContain('chat-image-button');
  });

  test('restricted 模式不出现图片与灯箱按钮', () => {
    const html = renderToStaticMarkup(<Markdown text="![x](/img/a.png)" streaming={false} restricted richContent />);
    expect(html).not.toContain('chat-image-button');
    expect(html).not.toContain('<img');
  });

  test('richContent 未开启时不切块（其他调用方行为不变）', () => {
    const html = renderToStaticMarkup(<Markdown text="https://example.com" streaming={false} />);
    expect(html).not.toContain('data-testid="link-card"');
    const json = renderToStaticMarkup(<Markdown text={'```json\n{"a":1}\n```'} streaming={false} />);
    expect(json).not.toContain('data-testid="json-card"');
  });
});

describe('助手长消息折叠（SSR 结构）', () => {
  const longText = '长内容 '.repeat(500);
  const entry = (text: string, done: boolean) => ({
    kind: 'assistant' as const,
    id: 'a1',
    text,
    done,
    thinking: false,
    seq: 1,
    ts: 1_700_000_000_000,
  });

  test('已完成的长消息默认折叠并显示展开按钮', () => {
    const html = renderToStaticMarkup(<AssistantMessage entry={entry(longText, true)} />);
    expect(html).toContain('data-testid="assistant-collapsed"');
    expect(html).toContain('data-testid="assistant-expand"');
    expect(html).toContain('展开全文');
  });

  test('流式中的长消息不折叠；短消息不出现按钮', () => {
    const streamingHtml = renderToStaticMarkup(<AssistantMessage entry={entry(longText, false)} />);
    expect(streamingHtml).not.toContain('data-testid="assistant-collapsed"');
    expect(streamingHtml).not.toContain('assistant-expand');
    const shortHtml = renderToStaticMarkup(<AssistantMessage entry={entry('短消息', true)} />);
    expect(shortHtml).not.toContain('assistant-expand');
    expect(shortHtml).not.toContain('assistant-collapsed');
  });
});

describe('附件：图片灯箱入口与文件类型', () => {
  test('已缓存图片显示为可点击放大的按钮（不再是新窗口链接）', () => {
    const html = renderToStaticMarkup(
      <MessageAttachments
        attachments={[{ kind: 'image', name: 'shot.png', mime: 'image/png', size: 1234, blobId: 'blobabc123456789' }]}
        actions={{ open: async () => 'blob:x', cached: () => 'blob:x' }}
      />,
    );
    expect(html).toContain('data-testid="attachment-image"');
    expect(html).toContain('src="blob:x"');
    expect(html).toContain('点击放大');
    expect(html).not.toContain('target="_blank"');
  });

  test('文件卡片显示类型标签与大小', () => {
    const html = renderToStaticMarkup(
      <MessageAttachments
        attachments={[{ kind: 'file', name: 'spec.pdf', mime: 'application/pdf', size: 2048, blobId: 'blobabc123456789' }]}
        actions={undefined}
      />,
    );
    expect(html).toContain('data-testid="attachment-file"');
    expect(html).toContain('spec.pdf');
    expect(html).toContain('PDF');
    expect(html).toContain('2.0 KB');
  });
});
