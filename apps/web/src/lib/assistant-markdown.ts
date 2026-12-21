/**
 * 助手页的轻量 Markdown 解析器：只覆盖聊天里最常见的几种语法，零依赖、零 DOM。
 *
 * 支持：标题（# ~ ###）、有序 / 无序列表、引用、围栏代码块、行内代码、**粗体**、
 * [文字](链接) 和裸 http(s) 链接。链接只放行 http/https/mailto，渲染层用 React
 * 节点输出（绝不拼 HTML），所以模型回复里的 HTML / javascript: 链接都不会生效。
 */

export type InlineNode =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'bold'; children: InlineNode[] }
  | { type: 'link'; href: string; children: InlineNode[] };

export type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3; inline: InlineNode[] }
  | { type: 'paragraph'; inline: InlineNode[] }
  | { type: 'code'; lang: string; text: string }
  | { type: 'list'; ordered: boolean; items: InlineNode[][] }
  | { type: 'quote'; inline: InlineNode[] };

const SAFE_LINK = /^(https?:\/\/|mailto:)/i;

/** 只放行 http / https / mailto；其余（javascript:、data:、相对路径、含控制字符）一律拒绝 */
export function safeLinkHref(raw: string): string | undefined {
  const href = raw.trim();
  if (href === '' || /[\u0000-\u001f\u007f\s]/.test(href)) return undefined;
  if (!SAFE_LINK.test(href)) return undefined;
  if (href.startsWith('//')) return undefined;
  return href;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

export function parseInline(input: string, depth = 0): InlineNode[] {
  const out: InlineNode[] = [];
  let text = '';
  const flush = (): void => {
    if (text !== '') {
      out.push({ type: 'text', text });
      text = '';
    }
  };
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    // 反斜杠转义常见标点
    if (ch === '\\' && i + 1 < input.length && /[\\`*[\]()_#>]/.test(input[i + 1]!)) {
      text += input[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === '`') {
      const end = input.indexOf('`', i + 1);
      if (end > i + 1 && !input.slice(i + 1, end).includes('\n')) {
        flush();
        out.push({ type: 'code', text: input.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    if (ch === '*' && input[i + 1] === '*' && depth < 4) {
      const end = input.indexOf('**', i + 2);
      if (end > i + 2) {
        flush();
        out.push({ type: 'bold', children: parseInline(input.slice(i + 2, end), depth + 1) });
        i = end + 2;
        continue;
      }
    }
    if (ch === '[') {
      const close = input.indexOf('](', i + 1);
      if (close > i + 1) {
        const end = input.indexOf(')', close + 2);
        if (end > close + 2) {
          const label = input.slice(i + 1, close);
          const href = safeLinkHref(input.slice(close + 2, end));
          if (href !== undefined && label.trim() !== '') {
            flush();
            out.push({ type: 'link', href, children: parseInline(label, depth + 1) });
            i = end + 1;
            continue;
          }
        }
      }
    }
    if (
      (input.startsWith('http://', i) || input.startsWith('https://', i)) &&
      !isWordChar(input[i - 1]) &&
      depth < 4
    ) {
      let end = i;
      while (end < input.length && !/[\s<>]/.test(input[end]!)) end += 1;
      let url = input.slice(i, end);
      while (/[.,;:!?，。；：！？、)）\]】]$/.test(url)) url = url.slice(0, -1);
      const href = safeLinkHref(url);
      if (href !== undefined) {
        flush();
        out.push({ type: 'link', href, children: [{ type: 'text', text: url }] });
        i += url.length;
        continue;
      }
    }
    text += ch;
    i += 1;
  }
  flush();
  return out;
}

const FENCE = /^\s*```\s*([\w-]*)\s*$/;
const FENCE_CLOSE = /^\s*```\s*$/;
const HEADING = /^\s{0,3}(#{1,3})\s+(.+?)\s*#*\s*$/;
const QUOTE = /^\s{0,3}>\s?/;
const UL = /^\s{0,3}[-*+]\s+(.+)$/;
const OL = /^\s{0,3}\d+[.)]\s+(.+)$/;

export function parseMarkdown(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let paragraph: string[] = [];
  const flushParagraph = (): void => {
    if (paragraph.length === 0) return;
    const text = paragraph.join('\n').trim();
    paragraph = [];
    if (text !== '') blocks.push({ type: 'paragraph', inline: parseInline(text) });
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = FENCE.exec(line);
    if (fence !== null) {
      flushParagraph();
      const lang = fence[1] ?? '';
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !FENCE_CLOSE.test(lines[i]!)) {
        code.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', lang, text: code.join('\n') });
      continue;
    }
    if (line.trim() === '') {
      flushParagraph();
      i += 1;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      flushParagraph();
      blocks.push({
        type: 'heading',
        level: heading[1]!.length as 1 | 2 | 3,
        inline: parseInline(heading[2]!),
      });
      i += 1;
      continue;
    }
    if (QUOTE.test(line)) {
      flushParagraph();
      const quoteLines: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(QUOTE, ''));
        i += 1;
      }
      const text = quoteLines.join('\n').trim();
      if (text !== '') blocks.push({ type: 'quote', inline: parseInline(text) });
      continue;
    }
    const unordered = UL.exec(line);
    const ordered = unordered === null ? OL.exec(line) : null;
    if (unordered !== null || ordered !== null) {
      flushParagraph();
      const isOrdered = ordered !== null;
      const matcher = isOrdered ? OL : UL;
      const items: InlineNode[][] = [];
      while (i < lines.length) {
        const match = matcher.exec(lines[i]!);
        if (match === null) break;
        items.push(parseInline(match[1]!.trim()));
        i += 1;
      }
      blocks.push({ type: 'list', ordered: isOrdered, items });
      continue;
    }
    paragraph.push(line);
    i += 1;
  }
  flushParagraph();
  return blocks;
}

/** 长消息折叠阈值：超过 320 字或 10 行就收起，避免一条回复占满整屏 */
export const LONG_MESSAGE_CHARS = 320;
export const LONG_MESSAGE_LINES = 10;

export function isLongMessage(text: string): boolean {
  if (text.length > LONG_MESSAGE_CHARS) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') {
      lines += 1;
      if (lines > LONG_MESSAGE_LINES) return true;
    }
  }
  return false;
}
