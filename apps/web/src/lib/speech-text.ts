/**
 * Markdown → 适合 TTS 朗读的纯文本，并切成小段。
 *
 * 移植自 claude-float 的 `speech-text.js`（同一套规则）：去掉代码块 / HTML /
 * 图片 / 链接地址 / 行内代码反引号 / 强调符号 / 表格分隔行，表格行改成逗号分隔；
 * 每行补句号，再按句末标点切段。系统语音读长句容易中途断掉，默认每段 ~160 字，
 * 第一段可以更短（更快出声）。
 */

function basenameIfPath(value: string): string {
  if (/[\\/]/.test(value) && !/\s/.test(value)) {
    const parts = value.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || value;
  }
  return value;
}

/** 把 Markdown 转成纯文本；空输入返回空串 */
export function toSpeech(input: string | null | undefined): string {
  let text = String(input ?? '').replace(/\r\n?/g, '\n');
  text = text.replace(/```[\s\S]*?(```|$)/g, '\n（代码略）\n');
  text = text.replace(/<[^>\n]+>/g, '');
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, (_, label: string) => basenameIfPath(label));
  text = text.replace(/https?:\/\/\S+/g, '链接');
  text = text.replace(/`([^`\n]+)`/g, (_, code: string) => basenameIfPath(code));

  const lines: string[] = [];
  for (let line of text.split('\n')) {
    line = line.trim();
    if (!line) continue;
    // 表格分隔行（|---|---|）和分隔线
    if (/^\|?[\s:|-]+\|?$/.test(line) && line.includes('-')) continue;
    if (/^[-*_]{3,}$/.test(line)) continue;
    if (line.startsWith('|')) {
      line = line
        .replace(/^\||\|$/g, '')
        .split('|')
        .map((cell) => cell.trim())
        .filter(Boolean)
        .join('，');
    }
    line = line
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>\s?/, '')
      .replace(/^[-*+]\s+(\[[ xX]\]\s+)?/, '')
      .replace(/(\*\*|__|~~)/g, '')
      .replace(/(^|[^\w*])\*([^*\n]+)\*/g, '$1$2');
    if (!line) continue;
    if (!/[。！？!?；;：:，,.…）)」"']$/.test(line)) line += '。';
    lines.push(line);
  }
  return lines.join('\n');
}

/**
 * 按句子切段。`max` 是常规段长，`firstMax` 只限制第一段（更快出声）。
 * 单句超过 `max` 时按定长硬切，保证每段都不会太大。
 */
export function chunk(text: string, max = 160, firstMax = max): string[] {
  const pieces = String(text).split(/(?<=[。！？!?；;\n])/);
  const out: string[] = [];
  let buffer = '';
  for (const piece of pieces) {
    const limit = out.length === 0 ? firstMax : max;
    if ((buffer + piece).length > limit && buffer !== '') {
      out.push(buffer.trim());
      buffer = '';
    }
    if (piece.length > max) {
      for (let i = 0; i < piece.length; i += max) out.push(piece.slice(i, i + max).trim());
    } else {
      buffer += piece;
    }
  }
  if (buffer.trim() !== '') out.push(buffer.trim());
  return out.filter(Boolean);
}
