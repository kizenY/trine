import { describe, expect, test } from 'bun:test';
import { isLongMessage, parseMarkdown, parseInline, safeLinkHref } from './assistant-markdown.ts';

describe('助手轻量 Markdown', () => {
  test('标题、列表、引用、代码块、行内代码和粗体', () => {
    const blocks = parseMarkdown(
      ['# 标题', '', '- 第一项 **重点**', '- 第二项 `code`', '', '1. 甲', '2. 乙', '', '> 引用一行', '', '```ts', 'const a = 1;', '```', '', '结尾 [链接](https://example.com)'].join('\n'),
    );
    expect(blocks.map((b) => b.type)).toEqual(['heading', 'list', 'list', 'quote', 'code', 'paragraph']);
    const heading = blocks[0]!;
    expect(heading.type === 'heading' && heading.level).toBe(1);
    const ul = blocks[1]!;
    expect(ul.type === 'list' && ul.ordered).toBe(false);
    const ol = blocks[2]!;
    expect(ol.type === 'list' && ol.ordered).toBe(true);
    const code = blocks[4]!;
    expect(code.type === 'code' && code.lang).toBe('ts');
    expect(code.type === 'code' && code.text).toBe('const a = 1;');
  });

  test('安全链接：只允许 http/https/mailto，javascript: 和 data: 不变成链接', () => {
    expect(safeLinkHref('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(safeLinkHref(' http://example.com ')).toBe('http://example.com');
    expect(safeLinkHref('mailto:a@example.com')).toBe('mailto:a@example.com');
    expect(safeLinkHref('javascript:alert(1)')).toBeUndefined();
    expect(safeLinkHref('data:text/html,<b>x</b>')).toBeUndefined();
    expect(safeLinkHref('//evil.example')).toBeUndefined();
    expect(safeLinkHref('/relative/path')).toBeUndefined();
    expect(safeLinkHref('https://example.com/\nfoo')).toBeUndefined();

    const inline = parseInline('[点我](javascript:alert(1)) 和 https://safe.example/x');
    expect(inline.some((n) => n.type === 'link' && n.href.startsWith('javascript'))).toBe(false);
    const links = inline.filter((n): n is Extract<(typeof inline)[number], { type: 'link' }> => n.type === 'link');
    expect(links).toHaveLength(1);
    expect(links[0]!.href).toBe('https://safe.example/x');
    // 危险链接原样保留为文字
    expect(inline.some((n) => n.type === 'text' && n.text.includes('[点我](javascript:alert(1))'))).toBe(true);
  });

  test('裸链接去掉句末标点，粗体里可嵌行内代码', () => {
    const inline = parseInline('看 https://example.com/a。 和 **粗 `x` 体**');
    const link = inline.find((n) => n.type === 'link');
    expect(link?.type === 'link' && link.href).toBe('https://example.com/a');
    const bold = inline.find((n) => n.type === 'bold');
    expect(bold?.type === 'bold' && bold.children.some((n) => n.type === 'code' && n.text === 'x')).toBe(true);
  });

  test('长消息判定按字数或行数', () => {
    expect(isLongMessage('短消息')).toBe(false);
    expect(isLongMessage('字'.repeat(321))).toBe(true);
    expect(isLongMessage(Array.from({ length: 11 }, () => '行').join('\n'))).toBe(true);
    expect(isLongMessage(Array.from({ length: 10 }, () => '行').join('\n'))).toBe(false);
  });
});
