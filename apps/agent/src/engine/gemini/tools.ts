/**
 * agy 的工具 → trine 的工具卡词汇（Read / Write / Edit / Shell / Grep / WebFetch …），
 * web 的图标与文件预览因此不用另接。
 *
 * agy 的 tool_call 带原始工具名和参数（`name` / `rawInput`，如 run_command 的 CommandLine、
 * read_file / edit_file 的 Path，1.5.18 实测），历史重放也一样；没有工具名时退回 ACP 的 kind、
 * title 和 locations。参数名按几种常见写法依次取，agy 改了名也不至于全空。
 */
import { capArgDetail, toSingleLine } from '../../bridge/summarize.ts';

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export interface ToolView {
  toolName: string;
  argSummary: string;
  filePath?: string;
  argDetail?: string;
}

const PATH_KEYS = ['Path', 'AbsolutePath', 'TargetFile', 'FilePath', 'file_path', 'path'];

/** 工具名 → 卡片名 + 主参数（按顺序取第一个有值的） */
const BY_NAME: Record<string, { toolName: string; keys: string[]; file?: boolean; detail?: boolean }> = {
  read_file: { toolName: 'Read', keys: PATH_KEYS, file: true },
  view_file: { toolName: 'Read', keys: PATH_KEYS, file: true },
  view_file_outline: { toolName: 'Read', keys: PATH_KEYS, file: true },
  write_file: { toolName: 'Write', keys: PATH_KEYS, file: true },
  write_to_file: { toolName: 'Write', keys: PATH_KEYS, file: true },
  edit_file: { toolName: 'Edit', keys: PATH_KEYS, file: true },
  replace_file_content: { toolName: 'Edit', keys: PATH_KEYS, file: true },
  multi_replace_file_content: { toolName: 'Edit', keys: PATH_KEYS, file: true },
  run_command: { toolName: 'Shell', keys: ['CommandLine', 'Command', 'command'] },
  grep_search: { toolName: 'Grep', keys: ['Query', 'Pattern', 'pattern'], detail: true },
  find_by_name: { toolName: 'Glob', keys: ['Pattern', 'SearchDirectory', 'pattern'], detail: true },
  list_dir: { toolName: 'Glob', keys: ['DirectoryPath', 'Path', 'path'] },
  read_url_content: { toolName: 'WebFetch', keys: ['Url', 'url'] },
  search_web: { toolName: 'WebSearch', keys: ['Query', 'query'] },
};

/** ACP 的 tool kind → 卡片名（没有工具名时用） */
const BY_KIND: Record<string, string> = {
  read: 'Read',
  edit: 'Edit',
  delete: 'Edit',
  move: 'Edit',
  execute: 'Shell',
  search: 'Grep',
  fetch: 'WebFetch',
  think: 'Agent',
};

function argText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.filter((v) => typeof v === 'string').join(' ');
  return undefined;
}

function first(input: Rec, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = argText(input[key]);
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

function jsonDetail(args: Rec): string | undefined {
  if (Object.keys(args).length === 0) return undefined;
  try {
    return capArgDetail(JSON.stringify(args, null, 2));
  } catch {
    return undefined;
  }
}

function askQuestionToolView(input: Rec, title?: string): ToolView {
  const rawList = Array.isArray(input['questions']) ? input['questions'] : [];
  const questions: { question: string; multi: boolean; options: string[] }[] = [];
  for (const raw of rawList) {
    if (!isRecord(raw)) continue;
    const question = str(raw['question'])?.trim();
    if (question === undefined) continue;
    const options = Array.isArray(raw['options'])
      ? raw['options'].filter((o): o is string => typeof o === 'string' && o.trim() !== '')
      : [];
    questions.push({ question, multi: raw['is_multi_select'] === true, options });
  }
  if (questions.length === 0) {
    const detail = jsonDetail(input);
    return {
      toolName: 'AskUserQuestion',
      argSummary: toSingleLine(title ?? ''),
      ...(detail === undefined ? {} : { argDetail: detail }),
    };
  }
  const firstQuestion = questions[0]!.question;
  const argSummary = toSingleLine(questions.length === 1 ? firstQuestion : `${firstQuestion} 等 ${questions.length} 个问题`);
  const lines = questions.map((q, i) => {
    const head = `${questions.length > 1 ? `${i + 1}. ` : ''}${q.question}${q.multi ? '（多选）' : ''}`;
    if (q.options.length === 0) return head;
    return `${head}\n${q.options.map((o) => `  - ${o}`).join('\n')}`;
  });
  const detail = capArgDetail(lines.join('\n'));
  return {
    toolName: 'AskUserQuestion',
    argSummary,
    ...(detail === argSummary ? {} : { argDetail: detail }),
  };
}

/** 有原始工具名与参数的一次调用 */
export function toolFromCall(name: string, args: unknown, title?: string): ToolView {
  const input = isRecord(args) ? args : {};
  if (name === 'ask_question') return askQuestionToolView(input, title);
  const known = BY_NAME[name];
  if (known === undefined) {
    const toolName = name.includes('__') && !name.startsWith('mcp__') ? `mcp__${name}` : name;
    const detail = jsonDetail(input);
    return {
      toolName: toolName.slice(0, 128) || 'Tool',
      argSummary: toSingleLine(title ?? str(input['toolSummary']) ?? argText(Object.values(input)[0]) ?? ''),
      ...(detail === undefined ? {} : { argDetail: detail }),
    };
  }
  const main = first(input, known.keys);
  const filePath = known.file === true ? main : undefined;
  const detail =
    known.toolName === 'Shell' && main !== undefined && main.length > 120 ? capArgDetail(main) : known.detail === true ? jsonDetail(input) : undefined;
  return {
    toolName: known.toolName,
    argSummary: toSingleLine(main ?? title ?? ''),
    ...(filePath === undefined || filePath.length > 4096 ? {} : { filePath }),
    ...(detail === undefined ? {} : { argDetail: detail }),
  };
}

/** ACP 的 tool_call / tool_call_update（有 name / rawInput 就按工具名，否则按 kind） */
export function toolFromAcp(update: Rec): ToolView {
  const name = str(update['name']);
  const title = str(update['title']);
  if (name !== undefined) return toolFromCall(name, update['rawInput'] ?? update['args'], title);
  const kind = str(update['kind']) ?? 'other';
  const locations = Array.isArray(update['locations']) ? update['locations'] : [];
  const loc: unknown = locations[0];
  const path = isRecord(loc) ? str(loc['path']) : undefined;
  const toolName = BY_KIND[kind] ?? 'Tool';
  const fileCard = (toolName === 'Read' || toolName === 'Edit') && path !== undefined && locations.length === 1;
  const summary = fileCard ? path : (title ?? '');
  const detail = fileCard && title !== undefined && !title.includes(path) ? capArgDetail(title) : undefined;
  return {
    toolName,
    argSummary: toSingleLine(summary),
    ...(fileCard && path.length <= 4096 ? { filePath: path } : {}),
    ...(detail === undefined ? {} : { argDetail: detail }),
  };
}

/** tool_call 的 content → 结果文字（diff 只给路径，正文在文件预览里） */
export function acpContentText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block['type'] === 'content') {
      const inner = block['content'];
      if (isRecord(inner) && inner['type'] === 'text' && typeof inner['text'] === 'string') parts.push(inner['text']);
    } else if (block['type'] === 'diff') {
      const path = str(block['path']);
      if (path !== undefined) parts.push(`改动 ${path}`);
    } else if (block['type'] === 'terminal') {
      parts.push('[终端输出]');
    }
  }
  return parts.join('\n');
}

/** run_command 的输出：agy 在前面加了起止时间和退出码，摘要取退出码，预览取输出正文 */
export function commandResult(text: string): { summary: string; output: string; failed: boolean } | undefined {
  const match = /Command exited with code (-?\d+)\.\s*(?:Command output:\n)?([\s\S]*)$/.exec(text);
  if (match === null) return undefined;
  const code = Number(match[1]);
  const output = (match[2] ?? '').replace(/\r\n/g, '\n').replace(/\s+$/, '');
  return { summary: code === 0 ? '退出码 0' : `退出码 ${code}`, output, failed: code !== 0 };
}

/** tool_call 的 diff 块（审批卡、Edit 卡用） */
export function acpDiffs(content: unknown): { path: string; oldText: string; newText: string }[] {
  if (!Array.isArray(content)) return [];
  const out: { path: string; oldText: string; newText: string }[] = [];
  for (const block of content) {
    if (!isRecord(block) || block['type'] !== 'diff') continue;
    const path = str(block['path']);
    if (path === undefined) continue;
    out.push({
      path,
      oldText: typeof block['oldText'] === 'string' ? block['oldText'] : '',
      newText: typeof block['newText'] === 'string' ? block['newText'] : '',
    });
  }
  return out;
}
