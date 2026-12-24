/**
 * 富内容识别（纯函数，零 DOM）：在把 assistant 文本交给 Markdown 之前，把少数**整块**内容
 * 认出来交给专用组件渲染：
 * - 围栏 ```json 代码块（能解析成对象/数组）→ 结构化 JSON / EIP-712 折叠卡片；
 * - 整条消息就是一段 JSON → 同上；
 * - 独立成段的 http(s) 裸链接 → 链接卡片（不抓取任何远端元数据）。
 *
 * 认不出来的一律原样返回 markdown 段，渲染结果与之前完全一致——所以旧消息向后兼容，
 * 不涉及协议改动。代码围栏里的行不会被当成链接；不完整的围栏（流式中）也不解析。
 * 所有解析只做字符串/JSON.parse，不执行任何内容；链接只放行 http/https。
 */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** 结构化卡片只处理不超过这个长度的 JSON，避免超大响应把树渲染拖卡（超出仍走普通代码块） */
export const JSON_STRUCTURED_MAX_CHARS = 120_000;

/** 长消息折叠阈值：超过任一值就让用户选择展开（流式中不折叠） */
export const LONG_MESSAGE_CHARS = 1200;
export const LONG_MESSAGE_LINES = 24;

export type RichBlock =
  | { type: 'markdown'; text: string }
  | { type: 'link-card'; url: string }
  | { type: 'json'; value: JsonValue; source: string };

export type Eip712Data = {
  primaryType: string;
  types: { [key: string]: JsonValue };
  message: { [key: string]: JsonValue };
  domain?: { [key: string]: JsonValue };
};

function isRecord(value: unknown): value is { [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 只认 http/https 的绝对 URL；其余协议（javascript:、data:、file: 等）返回 undefined */
export function parseHttpUrl(raw: string): URL | undefined {
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    if (url.hostname === '') return undefined;
    return url;
  } catch {
    return undefined;
  }
}

/** JSON 值是否可以进入结构化卡片：只收对象与数组 */
function asStructuredValue(text: string): JsonValue | undefined {
  if (text.length > JSON_STRUCTURED_MAX_CHARS) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  return parsed as JsonValue;
}

/** EIP-712 签名数据（eth_signTypedData_v4 的载荷形状） */
export function isEip712(value: JsonValue): boolean {
  if (!isRecord(value)) return false;
  if (typeof value['primaryType'] !== 'string') return false;
  const types = value['types'];
  const message = value['message'];
  const domain = value['domain'];
  if (!isRecord(types) || !isRecord(message)) return false;
  if (domain !== undefined && !isRecord(domain)) return false;
  return true;
}

/** 独立成段的裸 URL：行首无缩进（避免代码块）、无空白、无句末标点、合法 http(s) */
function bareUrlLine(line: string): string | undefined {
  if (!/^https?:\/\//i.test(line)) return undefined;
  if (/\s/.test(line)) return undefined;
  if (/[<>"'`]/.test(line)) return undefined;
  if (/[.,;!?，。；！？、）】]$/.test(line)) return undefined;
  const url = parseHttpUrl(line);
  return url?.href;
}

interface Fence {
  char: string;
  len: number;
  lang: string;
  rawLines: string[];
  bodyLines: string[];
}

function openFence(line: string): Fence | undefined {
  const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (m === null) return undefined;
  const marker = m[1]!;
  const info = (m[2] ?? '').trim();
  // 反引号围栏的 info 里不能再出现反引号（CommonMark：那是行内代码，不是围栏）
  if (marker[0] === '`' && info.includes('`')) return undefined;
  const lang = info.split(/\s+/)[0]?.toLowerCase() ?? '';
  return { char: marker[0]!, len: marker.length, lang, rawLines: [line], bodyLines: [] };
}

function closesFence(line: string, fence: Fence): boolean {
  const m = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
  if (m === null) return false;
  const marker = m[1]!;
  return marker[0] === fence.char && marker.length >= fence.len;
}

function flushMarkdown(out: RichBlock[], lines: string[]): void {
  const text = lines.join('\n').replace(/^\n+|\n+$/g, '');
  if (text.trim() !== '') out.push({ type: 'markdown', text });
}

/**
 * 把消息切成 markdown 段与富内容块。没有可识别内容时返回单个 markdown 段（文本保持原样）。
 */
export function splitRichBlocks(text: string): RichBlock[] {
  if (text.trim() === '') return [{ type: 'markdown', text }];

  // 整条消息就是 JSON（没有围栏的常见形态：API/工具直接吐出的对象）
  const trimmed = text.trim();
  if (trimmed.length <= JSON_STRUCTURED_MAX_CHARS && (trimmed.startsWith('{') || (trimmed.startsWith('[') && trimmed.includes('\n')))) {
    const value = asStructuredValue(trimmed);
    if (
      value !== undefined &&
      (Array.isArray(value) ? value.length > 0 : isRecord(value) && Object.keys(value).length > 0)
    ) {
      return [{ type: 'json', value, source: trimmed }];
    }
  }

  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: RichBlock[] = [];
  let mdLines: string[] = [];
  let fence: Fence | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (fence !== null) {
      fence.rawLines.push(line);
      if (closesFence(line, fence)) {
        if (fence.lang === 'json') {
          const source = fence.bodyLines.join('\n').trim();
          const value = asStructuredValue(source);
          if (value !== undefined && (Array.isArray(value) || isRecord(value))) {
            flushMarkdown(out, mdLines);
            mdLines = [];
            out.push({ type: 'json', value, source });
            fence = null;
            continue;
          }
        }
        mdLines.push(...fence.rawLines);
        fence = null;
      } else {
        fence.bodyLines.push(line);
      }
      continue;
    }

    const opened = openFence(line);
    if (opened !== undefined) {
      fence = opened;
      continue;
    }

    // 独立成段的裸 URL：前一行是空行/开头，后一行是空行/结尾
    const prevBlank = i === 0 || lines[i - 1]!.trim() === '';
    const nextBlank = i === lines.length - 1 || lines[i + 1]!.trim() === '';
    if (prevBlank && nextBlank) {
      const url = bareUrlLine(line);
      if (url !== undefined) {
        flushMarkdown(out, mdLines);
        mdLines = [];
        out.push({ type: 'link-card', url });
        continue;
      }
    }

    mdLines.push(line);
  }

  if (fence !== null) mdLines.push(...fence.rawLines);
  flushMarkdown(out, mdLines);
  return out.length === 0 ? [{ type: 'markdown', text }] : out;
}

/**
 * 长消息是否默认折叠。按字符数与行数任一超阈值；空白不算。
 * 流式中由调用方强制不折叠（内容还在长，折叠会打断阅读）。
 */
export function isLongAssistantMessage(text: string): boolean {
  if (text.trim() === '') return false;
  if (text.length > LONG_MESSAGE_CHARS) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lines += 1;
      if (lines > LONG_MESSAGE_LINES) return true;
    }
  }
  return false;
}

export type AttachmentFileKind =
  | 'image'
  | 'pdf'
  | 'doc'
  | 'sheet'
  | 'code'
  | 'archive'
  | 'audio'
  | 'video'
  | 'json'
  | 'text'
  | 'file';

/** 附件的类型图标与类型标签（按扩展名优先，其次 mime） */
export function describeAttachmentFile(att: { name: string; mime: string }): { kind: AttachmentFileKind; label: string } {
  const dot = att.name.lastIndexOf('.');
  const ext = dot > 0 ? att.name.slice(dot + 1).toLowerCase() : '';
  const mime = att.mime.toLowerCase();

  const byExt: Record<string, AttachmentFileKind> = {
    pdf: 'pdf',
    doc: 'doc',
    docx: 'doc',
    odt: 'doc',
    rtf: 'doc',
    xls: 'sheet',
    xlsx: 'sheet',
    csv: 'sheet',
    tsv: 'sheet',
    ods: 'sheet',
    json: 'json',
    jsonl: 'json',
    ts: 'code',
    tsx: 'code',
    js: 'code',
    jsx: 'code',
    mjs: 'code',
    cjs: 'code',
    py: 'code',
    rs: 'code',
    go: 'code',
    java: 'code',
    kt: 'code',
    c: 'code',
    h: 'code',
    cc: 'code',
    cpp: 'code',
    hpp: 'code',
    cs: 'code',
    rb: 'code',
    php: 'code',
    swift: 'code',
    css: 'code',
    scss: 'code',
    html: 'code',
    htm: 'code',
    vue: 'code',
    sh: 'code',
    bash: 'code',
    zsh: 'code',
    ps1: 'code',
    sql: 'code',
    yaml: 'code',
    yml: 'code',
    toml: 'code',
    xml: 'code',
    zip: 'archive',
    rar: 'archive',
    '7z': 'archive',
    tar: 'archive',
    gz: 'archive',
    tgz: 'archive',
    bz2: 'archive',
    xz: 'archive',
    mp3: 'audio',
    wav: 'audio',
    m4a: 'audio',
    ogg: 'audio',
    flac: 'audio',
    aac: 'audio',
    mp4: 'video',
    mov: 'video',
    webm: 'video',
    mkv: 'video',
    avi: 'video',
    png: 'image',
    jpg: 'image',
    jpeg: 'image',
    gif: 'image',
    webp: 'image',
    svg: 'image',
    bmp: 'image',
    avif: 'image',
    txt: 'text',
    md: 'text',
    log: 'text',
  };

  let kind: AttachmentFileKind = byExt[ext] ?? 'file';
  if (kind === 'file') {
    if (mime === 'application/pdf') kind = 'pdf';
    else if (mime.startsWith('image/')) kind = 'image';
    else if (mime.startsWith('audio/')) kind = 'audio';
    else if (mime.startsWith('video/')) kind = 'video';
    else if (mime.startsWith('text/')) kind = 'text';
    else if (mime.includes('json')) kind = 'json';
    else if (mime.includes('zip') || mime.includes('compressed')) kind = 'archive';
  }

  const labels: Record<AttachmentFileKind, string> = {
    image: '图片',
    pdf: 'PDF',
    doc: '文档',
    sheet: '表格',
    code: '代码',
    archive: '压缩包',
    audio: '音频',
    video: '视频',
    json: 'JSON',
    text: '文本',
    file: '文件',
  };
  return { kind, label: labels[kind] };
}
