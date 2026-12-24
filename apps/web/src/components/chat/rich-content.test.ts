import { describe, expect, test } from 'bun:test';
import {
  JSON_STRUCTURED_MAX_CHARS,
  describeAttachmentFile,
  isEip712,
  isLongAssistantMessage,
  parseHttpUrl,
  splitRichBlocks,
} from './rich-content.ts';

describe('splitRichBlocks：富内容块识别', () => {
  test('普通 markdown 原样返回单段', () => {
    const text = '# 标题\n\n- 一\n- 二\n\n**粗体**';
    expect(splitRichBlocks(text)).toEqual([{ type: 'markdown', text }]);
    expect(splitRichBlocks('')).toEqual([{ type: 'markdown', text: '' }]);
  });

  test('围栏 json 代码块变成结构化块，前后 markdown 保留顺序', () => {
    const text = '看下面的数据：\n\n```json\n{"a": 1, "b": [true, null]}\n```\n\n结束。';
    const blocks = splitRichBlocks(text);
    expect(blocks.map((b) => b.type)).toEqual(['markdown', 'json', 'markdown']);
    const json = blocks[1]!;
    expect(json.type === 'json' && json.value).toEqual({ a: 1, b: [true, null] });
    expect(blocks[0]!.type === 'markdown' && blocks[0]!.text).toBe('看下面的数据：');
    expect(blocks[2]!.type === 'markdown' && blocks[2]!.text).toBe('结束。');
  });

  test('info 字符串带附加信息、波浪线围栏、大小写语言名都认', () => {
    expect(splitRichBlocks('~~~JSON title=demo\n[1, 2]\n~~~')[0]).toMatchObject({ type: 'json', value: [1, 2] });
    expect(splitRichBlocks('```json\n{"x": "中文"}\n```')[0]).toMatchObject({ type: 'json', value: { x: '中文' } });
  });

  test('json 解析失败、超长、非对象/数组：退回普通 markdown，不丢内容', () => {
    const bad = '```json\n{broken\n```';
    expect(splitRichBlocks(bad)).toEqual([{ type: 'markdown', text: bad }]);
    const primitive = '```json\n"just a string"\n```';
    expect(splitRichBlocks(primitive)).toEqual([{ type: 'markdown', text: primitive }]);
    const huge = '```json\n' + JSON.stringify({ s: 'x'.repeat(JSON_STRUCTURED_MAX_CHARS) }) + '\n```';
    expect(splitRichBlocks(huge)).toEqual([{ type: 'markdown', text: huge }]);
  });

  test('未闭合围栏不解析（流式半截），消息保持原样', () => {
    const half = '```json\n{"a": 1}';
    expect(splitRichBlocks(half)).toEqual([{ type: 'markdown', text: half }]);
  });

  test('非 json 围栏里的 URL / 花括号不受影响', () => {
    const text = '```ts\nconst u = "https://example.com/a";\n```\n\n正文';
    expect(splitRichBlocks(text)).toEqual([{ type: 'markdown', text }]);
  });

  test('整条消息是 JSON 对象时变成结构化块；带散文时仍是 markdown', () => {
    const blocks = splitRichBlocks('  {"domain":{"name":"Demo"},"value":1}  ');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ type: 'json', value: { domain: { name: 'Demo' }, value: 1 }, source: '{"domain":{"name":"Demo"},"value":1}' });
    // 单行方括号（可能是 markdown 链接/引用）不算裸 JSON
    expect(splitRichBlocks('[1, 2]')[0]!.type).toBe('markdown');
    // 多行数组算
    expect(splitRichBlocks('[\n  1,\n  2\n]')[0]).toMatchObject({ type: 'json', value: [1, 2] });
    // 空对象不转卡片
    expect(splitRichBlocks('{}')[0]!.type).toBe('markdown');
    // 散文 + JSON 不切
    expect(splitRichBlocks('结果如下：\n{"a":1}')[0]!.type).toBe('markdown');
  });

  test('独立成段的 http(s) 裸链接变成链接卡片', () => {
    const text = '看这个：\n\nhttps://example.com/docs/a?x=1#top\n\n以上。';
    const blocks = splitRichBlocks(text);
    expect(blocks.map((b) => b.type)).toEqual(['markdown', 'link-card', 'markdown']);
    expect(blocks[1]).toEqual({ type: 'link-card', url: 'https://example.com/docs/a?x=1#top' });
  });

  test('句子里的链接、markdown 链接、代码块里的链接、非 http(s) 都不变卡片', () => {
    expect(splitRichBlocks('访问 https://example.com 看文档')[0]!.type).toBe('markdown');
    expect(splitRichBlocks('[站点](https://example.com)')[0]!.type).toBe('markdown');
    expect(splitRichBlocks('```\nhttps://example.com\n```')[0]!.type).toBe('markdown');
    expect(splitRichBlocks('javascript:alert(1)')[0]!.type).toBe('markdown');
    expect(splitRichBlocks('  https://example.com/indented')[0]!.type).toBe('markdown');
    expect(splitRichBlocks('https://example.com/end.')[0]!.type).toBe('markdown');
    expect(splitRichBlocks('- https://example.com/list')[0]!.type).toBe('markdown');
  });

  test('URL 规范化为绝对 href', () => {
    const blocks = splitRichBlocks('HTTPS://EXAMPLE.COM/Path');
    expect(blocks[0]).toEqual({ type: 'link-card', url: 'https://example.com/Path' });
  });
});

describe('parseHttpUrl', () => {
  test('放行 http/https，拒绝其他协议、相对路径、空主机', () => {
    expect(parseHttpUrl('https://example.com/a')?.href).toBe('https://example.com/a');
    expect(parseHttpUrl('http://example.com:8080/')?.port).toBe('8080');
    expect(parseHttpUrl('javascript:alert(1)')).toBeUndefined();
    expect(parseHttpUrl('data:text/html,<script>')).toBeUndefined();
    expect(parseHttpUrl('file:///etc/passwd')).toBeUndefined();
    expect(parseHttpUrl('//example.com/a')).toBeUndefined();
    expect(parseHttpUrl('/relative/path')).toBeUndefined();
    expect(parseHttpUrl('')).toBeUndefined();
  });
});

describe('isEip712', () => {
  const base = {
    domain: { name: 'Demo', chainId: 1 },
    types: { Person: [{ name: 'name', type: 'string' }] },
    primaryType: 'Person',
    message: { name: 'Alice' },
  };
  test('识别标准 eth_signTypedData_v4 载荷', () => {
    expect(isEip712(base)).toBe(true);
    const { domain: _domain, ...withoutDomain } = base;
    expect(isEip712(withoutDomain)).toBe(true);
  });

  test('缺字段或字段类型不对时拒绝', () => {
    expect(isEip712({ ...base, primaryType: 'x'.length })).toBe(false);
    expect(isEip712({ ...base, types: [] })).toBe(false);
    expect(isEip712({ ...base, message: null })).toBe(false);
    expect(isEip712({ ...base, domain: 'x' })).toBe(false);
    expect(isEip712([])).toBe(false);
    expect(isEip712('x')).toBe(false);
  });
});

describe('isLongAssistantMessage', () => {
  test('按字数与行数阈值判断，空白不算长', () => {
    expect(isLongAssistantMessage('短消息')).toBe(false);
    expect(isLongAssistantMessage('   \n\n  ')).toBe(false);
    expect(isLongAssistantMessage('字'.repeat(1200))).toBe(false);
    expect(isLongAssistantMessage('字'.repeat(1201))).toBe(true);
    expect(isLongAssistantMessage(Array.from({ length: 24 }, () => '行').join('\n'))).toBe(false);
    expect(isLongAssistantMessage(Array.from({ length: 25 }, () => '行').join('\n'))).toBe(true);
  });
});

describe('describeAttachmentFile', () => {
  test('按扩展名与 mime 给出图标类型与标签', () => {
    expect(describeAttachmentFile({ name: 'report.PDF', mime: 'application/octet-stream' })).toEqual({ kind: 'pdf', label: 'PDF' });
    expect(describeAttachmentFile({ name: 'a.ts', mime: '' })).toEqual({ kind: 'code', label: '代码' });
    expect(describeAttachmentFile({ name: 'b.xlsx', mime: '' })).toEqual({ kind: 'sheet', label: '表格' });
    expect(describeAttachmentFile({ name: 'c.json', mime: '' })).toEqual({ kind: 'json', label: 'JSON' });
    expect(describeAttachmentFile({ name: 'd.zip', mime: '' })).toEqual({ kind: 'archive', label: '压缩包' });
    expect(describeAttachmentFile({ name: 'e.mp3', mime: '' })).toEqual({ kind: 'audio', label: '音频' });
    expect(describeAttachmentFile({ name: 'f.mp4', mime: '' })).toEqual({ kind: 'video', label: '视频' });
    expect(describeAttachmentFile({ name: 'g.png', mime: '' })).toEqual({ kind: 'image', label: '图片' });
    expect(describeAttachmentFile({ name: 'README', mime: 'text/markdown' })).toEqual({ kind: 'text', label: '文本' });
    expect(describeAttachmentFile({ name: 'blob', mime: 'application/octet-stream' })).toEqual({ kind: 'file', label: '文件' });
  });
});
