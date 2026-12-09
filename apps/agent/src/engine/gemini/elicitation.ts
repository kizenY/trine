/**
 * `agy acp` 的交互提问（`elicitation/create`，mode = form）↔ trine 的 `AskUserQuestion` 协议。
 *
 * agy 1.5.20 实测：客户端在 initialize 声明 `clientCapabilities.elicitation = { form: {} }` 后，
 * 模型调 `ask_question` 时 agy 发 `elicitation/create` 请求（含 `--dangerously-skip-permissions`
 * 进程），`requestedSchema.properties` 里每题一对键：
 * - `q<n>`：单选为 `{ type: 'string', title, oneOf: [{ const, title }] }`，
 *   多选为 `{ type: 'array', title, items: { anyOf: [{ const, title }] } }`；
 * - `q<n>_other`：可选 `{ type: 'string', title: 'Other', description }`（自由填写）。
 *
 * 应答：`{ action: 'accept', content }`（单选 `q<n>: constId` 或 `q<n>_other: text`；
 * 多选 `q<n>: constId[]` 且可同时带 `q<n>_other: text`）；跳过回 `{ action: 'decline' }`；
 * 取消 / 停止回 `{ action: 'cancel' }`。
 *
 * 其余形态的 elicitation（如 URL 模式、MCP 自定义表单）这里返回 null，由会话层拒掉（-32601），
 * 不误当成提问卡。
 */
type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export interface ElicitationOption {
  constId: string;
  label: string;
}

export interface ParsedElicitationQuestion {
  /** 发给 web AskQuestionCard 的唯一题面（answers 的键） */
  question: string;
  selectKey: string;
  writeInKey: string | undefined;
  multiSelect: boolean;
  options: ElicitationOption[];
}

export interface ParsedQuestionElicitation {
  /** 直接放进 permission.request（toolName = 'AskUserQuestion'）的 input */
  input: {
    questions: {
      question: string;
      header: string;
      multiSelect: boolean;
      options: { label: string; description: string }[];
    }[];
  };
  questions: ParsedElicitationQuestion[];
}

const SELECT_KEY = /^q(\d+)$/;
const WRITE_IN_KEY = /^q(\d+)_other$/;

function parseChoiceList(raw: unknown): ElicitationOption[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: ElicitationOption[] = [];
  for (const item of raw) {
    if (!isRecord(item)) return null;
    const constId = str(item['const']);
    if (constId === undefined) return null;
    const label = str(item['title'])?.trim() || constId;
    out.push({ constId, label });
  }
  return out;
}

function parseEnumList(raw: unknown, names?: unknown): ElicitationOption[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const labelList = Array.isArray(names) ? names : undefined;
  const out: ElicitationOption[] = [];
  for (let i = 0; i < raw.length; i++) {
    const constId = str(raw[i]);
    if (constId === undefined) return null;
    const named = labelList !== undefined ? str(labelList[i])?.trim() : undefined;
    out.push({ constId, label: named || constId });
  }
  return out;
}

function uniqueLabel(base: string, seen: Set<string>): string {
  if (!seen.has(base)) {
    seen.add(base);
    return base;
  }
  for (let i = 2; ; i++) {
    const candidate = `${base} (${i})`;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      return candidate;
    }
  }
}

/**
 * 解析 `elicitation/create` 的 params；不是 agy `ask_question` 的表单形态返回 null。
 */
export function parseQuestionElicitation(params: Rec): ParsedQuestionElicitation | null {
  const mode = params['mode'];
  if (mode !== undefined && mode !== 'form') return null;
  const schema = params['requestedSchema'];
  if (!isRecord(schema)) return null;
  const props = schema['properties'];
  if (!isRecord(props)) return null;

  const selectEntries: { index: number; key: string; prop: Rec }[] = [];
  const writeInKeys = new Map<number, string>();

  for (const [key, value] of Object.entries(props)) {
    if (!isRecord(value)) return null;
    const sel = SELECT_KEY.exec(key);
    if (sel !== null) {
      selectEntries.push({ index: Number(sel[1]), key, prop: value });
      continue;
    }
    const other = WRITE_IN_KEY.exec(key);
    if (other !== null) {
      if (value['type'] !== 'string') return null;
      writeInKeys.set(Number(other[1]), key);
      continue;
    }
    // 含有非 q<n> / q<n>_other 的字段：不是 ask_question 表单（例如 MCP 自定义 elicitation）
    return null;
  }

  if (selectEntries.length === 0) return null;
  const selectIndices = new Set(selectEntries.map((e) => e.index));
  for (const idx of writeInKeys.keys()) {
    if (!selectIndices.has(idx)) return null;
  }
  selectEntries.sort((a, b) => a.index - b.index);

  const messageFallback = selectEntries.length === 1 ? str(params['message'])?.trim() : undefined;
  const seenQuestions = new Set<string>();
  const questions: ParsedElicitationQuestion[] = [];

  for (const entry of selectEntries) {
    const { index, key, prop } = entry;
    const type = prop['type'];
    let multiSelect: boolean;
    let rawOptions: ElicitationOption[] | null;

    if (type === 'string') {
      multiSelect = false;
      rawOptions =
        parseChoiceList(prop['oneOf']) ??
        parseChoiceList(prop['anyOf']) ??
        parseEnumList(prop['enum'], prop['enumNames']);
    } else if (type === 'array') {
      multiSelect = true;
      const items = prop['items'];
      if (!isRecord(items)) return null;
      rawOptions =
        parseChoiceList(items['anyOf']) ??
        parseChoiceList(items['oneOf']) ??
        parseEnumList(items['enum'], items['enumNames']);
    } else {
      return null;
    }

    if (rawOptions === null || rawOptions.length === 0) return null;

    const seenLabels = new Set<string>();
    const options = rawOptions.map((opt) => ({
      constId: opt.constId,
      label: uniqueLabel(opt.label, seenLabels),
    }));

    const baseQuestion =
      str(prop['title'])?.trim() ||
      str(prop['description'])?.trim() ||
      messageFallback ||
      `问题 ${index}`;
    const question = uniqueLabel(baseQuestion, seenQuestions);

    questions.push({
      question,
      selectKey: key,
      writeInKey: writeInKeys.get(index),
      multiSelect,
      options,
    });
  }

  return {
    input: {
      questions: questions.map((q) => ({
        question: q.question,
        header: '',
        multiSelect: q.multiSelect,
        options: q.options.map((o) => ({ label: o.label, description: '' })),
      })),
    },
    questions,
  };
}

/**
 * 把多选题按 `", "` 拼好的答案拆回「按选项顺序选中的 constId 列表 + 可选的自由填写文本」。
 *
 * 优先全量匹配已有选项（不留余项），其次取能匹配最多选项 + 末尾自由填写的拆法，
 * 以便选项文案或「其他」里本身带逗号时也能准确还原。
 */
function splitMultiAnswer(
  answer: string,
  options: readonly ElicitationOption[],
  allowOther: boolean,
): { selected: string[]; other?: string } | null {
  function search(remaining: string, start: number): { selected: string[]; other?: string } | null {
    if (remaining === '') return { selected: [] };
    let bestWithOther: { selected: string[]; other?: string } | null = null;
    for (let i = start; i < options.length; i++) {
      const opt = options[i]!;
      if (remaining === opt.label) {
        return { selected: [opt.constId] };
      }
      if (remaining.startsWith(`${opt.label}, `)) {
        const rest = search(remaining.slice(opt.label.length + 2), i + 1);
        if (rest !== null) {
          const candidate: { selected: string[]; other?: string } = {
            selected: [opt.constId, ...rest.selected],
            ...(rest.other === undefined ? {} : { other: rest.other }),
          };
          if (candidate.other === undefined) return candidate;
          if (bestWithOther === null || candidate.selected.length > bestWithOther.selected.length) {
            bestWithOther = candidate;
          }
        }
      }
    }
    if (bestWithOther !== null) return bestWithOther;
    const trimmed = remaining.trim();
    if (allowOther && trimmed !== '') return { selected: [], other: trimmed };
    return null;
  }

  return search(answer, 0);
}

/**
 * 把 web AskQuestionCard 提交的 `updatedInput`（含 `answers: Record<string, string>`）
 * 编码成 ACP `elicitation/create` 应答的 `content`；缺失或无效返回 null。
 */
export function encodeQuestionAnswers(
  parsed: ParsedQuestionElicitation,
  updatedInput: unknown,
): Record<string, unknown> | null {
  if (!isRecord(updatedInput)) return null;
  const answers = updatedInput['answers'];
  if (!isRecord(answers)) return null;

  const content: Record<string, unknown> = {};
  for (const q of parsed.questions) {
    const raw = answers[q.question];
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (trimmed === '') return null;

    if (!q.multiSelect) {
      const matched = q.options.find((o) => o.label === trimmed);
      if (matched !== undefined) {
        content[q.selectKey] = matched.constId;
      } else if (q.writeInKey !== undefined) {
        content[q.writeInKey] = trimmed;
      } else {
        return null;
      }
      continue;
    }

    const split = splitMultiAnswer(trimmed, q.options, q.writeInKey !== undefined);
    if (split === null) return null;
    if (split.selected.length > 0) content[q.selectKey] = split.selected;
    if (split.other !== undefined && q.writeInKey !== undefined) content[q.writeInKey] = split.other;
    if (content[q.selectKey] === undefined && (q.writeInKey === undefined || content[q.writeInKey] === undefined)) {
      return null;
    }
  }
  return content;
}
