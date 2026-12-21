/**
 * Markdown → 朗读文本：去掉代码 / URL / Markdown / 表格噪音，再按句切段。
 * 规则来自 claude-float 的 speech-text.js，这里锁住关键行为。
 */
import { describe, expect, test } from 'bun:test';
import { chunk, toSpeech } from './speech-text.ts';

describe('toSpeech', () => {
  test('代码块、图片、HTML 标签去掉，链接保留可读文字，URL 读成「链接」', () => {
    const md = [
      '# 标题',
      '',
      '```ts',
      'const x = 1;',
      '```',
      '看这个 [文档](https://example.com/a/b) 和 https://example.com/raw 。',
      '![截图](https://example.com/x.png) <b>加粗标签</b> `src/app.ts`',
    ].join('\n');
    const text = toSpeech(md);
    expect(text).toContain('标题。');
    expect(text).toContain('（代码略）');
    expect(text).not.toContain('const x');
    expect(text).toContain('文档');
    expect(text).toContain('链接');
    expect(text).not.toContain('https://');
    expect(text).not.toContain('<b>');
    expect(text).toContain('app.ts');
  });

  test('表格行变成逗号分隔，分隔行丢弃；强调符号去掉', () => {
    const text = toSpeech(['| 项目 | 状态 |', '| --- | --- |', '| A | **完成** |', '- [x] ~~旧任务~~'].join('\n'));
    expect(text).not.toContain('---');
    expect(text).not.toContain('**');
    expect(text).not.toContain('~~');
    expect(text).toContain('项目，状态。');
    expect(text).toContain('A，完成。');
  });

  test('空输入返回空串', () => {
    expect(toSpeech('')).toBe('');
    expect(toSpeech(undefined)).toBe('');
  });
});

describe('chunk', () => {
  test('按句末标点切段，并保留标点', () => {
    const parts = chunk('第一句。第二句！第三句？', 5, 5);
    expect(parts).toEqual(['第一句。', '第二句！', '第三句？']);
  });

  test('第一段可以更短；超长单句按 max 硬切', () => {
    const parts = chunk('短句。这是一个非常长的句子没有标点'.repeat(1), 8, 4);
    expect(parts[0]!.length).toBeLessThanOrEqual(8);
    expect(parts.join('')).toContain('短句。');
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(8);
  });
});
