import { describe, expect, test } from 'bun:test';
import { encodeQuestionAnswers, parseQuestionElicitation } from './elicitation.ts';

const TWO_QUESTIONS_PARAMS = {
  sessionId: '11111111-2222-3333-4444-555555555555',
  toolCallId: 'call_synthetic_1',
  mode: 'form',
  message: 'The agent has 2 questions.',
  requestedSchema: {
    type: 'object',
    properties: {
      q2: {
        type: 'array',
        title: 'Pick fruits',
        items: {
          anyOf: [
            { const: '1', title: '(Recommended) Apple' },
            { const: '2', title: 'Banana, Yellow' },
            { const: '3', title: 'Cherry' },
          ],
        },
      },
      q2_other: {
        type: 'string',
        title: 'Other',
        description: 'Optional free-form answer to: Pick fruits',
      },
      q1: {
        type: 'string',
        title: 'Pick a color',
        oneOf: [
          { const: '1', title: '(Recommended) Red' },
          { const: '2', title: 'Blue' },
        ],
      },
      q1_other: {
        type: 'string',
        title: 'Other',
        description: 'Optional free-form answer to: Pick a color',
      },
    },
  },
};

describe('Gemini ACP elicitation ↔ AskUserQuestion', () => {
  test('按题号排序解析单选 / 多选与自由填写键', () => {
    const parsed = parseQuestionElicitation(TWO_QUESTIONS_PARAMS);
    expect(parsed).not.toBeNull();
    expect(parsed!.input).toEqual({
      questions: [
        {
          question: 'Pick a color',
          header: '',
          multiSelect: false,
          options: [
            { label: '(Recommended) Red', description: '' },
            { label: 'Blue', description: '' },
          ],
        },
        {
          question: 'Pick fruits',
          header: '',
          multiSelect: true,
          options: [
            { label: '(Recommended) Apple', description: '' },
            { label: 'Banana, Yellow', description: '' },
            { label: 'Cherry', description: '' },
          ],
        },
      ],
    });
  });

  test('编码答案：预设选项、单选自由填写、多选含逗号的选项与含逗号的自由填写', () => {
    const parsed = parseQuestionElicitation(TWO_QUESTIONS_PARAMS)!;

    // 预设选项
    expect(
      encodeQuestionAnswers(parsed, {
        ...parsed.input,
        answers: {
          'Pick a color': '(Recommended) Red',
          'Pick fruits': '(Recommended) Apple, Banana, Yellow, Cherry',
        },
      }),
    ).toEqual({
      q1: '1',
      q2: ['1', '2', '3'],
    });

    // 单选自由填写 + 多选（含逗号选项 + 含逗号自由填写）
    expect(
      encodeQuestionAnswers(parsed, {
        ...parsed.input,
        answers: {
          'Pick a color': 'Purple',
          'Pick fruits': 'Banana, Yellow, Mango, Peach',
        },
      }),
    ).toEqual({
      q1_other: 'Purple',
      q2: ['2'],
      q2_other: 'Mango, Peach',
    });

    // 多选只填自由文本
    expect(
      encodeQuestionAnswers(parsed, {
        ...parsed.input,
        answers: {
          'Pick a color': 'Blue',
          'Pick fruits': 'Only custom fruit',
        },
      }),
    ).toEqual({
      q1: '2',
      q2_other: 'Only custom fruit',
    });
  });

  test('多选选项存在前缀重叠时，优先完整匹配选项而不是拆出自由文本', () => {
    const parsed = parseQuestionElicitation({
      mode: 'form',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: {
            type: 'array',
            title: 'Overlap',
            items: {
              anyOf: [
                { const: '1', title: 'A' },
                { const: '2', title: 'A, B' },
              ],
            },
          },
          q1_other: { type: 'string', title: 'Other' },
        },
      },
    })!;
    expect(encodeQuestionAnswers(parsed, { answers: { Overlap: 'A, B' } })).toEqual({ q1: ['2'] });
  });

  test('重复题面与重复选项文案自动消歧并准确回映射 constId', () => {
    const parsed = parseQuestionElicitation({
      mode: 'form',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: {
            type: 'string',
            title: 'Confirm?',
            oneOf: [
              { const: '1', title: 'Yes' },
              { const: '2', title: 'Yes' },
            ],
          },
          q2: {
            type: 'string',
            title: 'Confirm?',
            oneOf: [{ const: '1', title: 'OK' }],
          },
        },
      },
    })!;
    expect(parsed.input.questions.map((q) => q.question)).toEqual(['Confirm?', 'Confirm? (2)']);
    expect(parsed.input.questions[0]!.options.map((o) => o.label)).toEqual(['Yes', 'Yes (2)']);
    expect(
      encodeQuestionAnswers(parsed, {
        answers: { 'Confirm?': 'Yes (2)', 'Confirm? (2)': 'OK' },
      }),
    ).toEqual({ q1: '2', q2: '1' });
  });

  test('不支持的 elicitation 形态（URL、非提问字段、无选项、孤立 _other）返回 null', () => {
    expect(parseQuestionElicitation({ mode: 'url', url: 'https://example.com' })).toBeNull();
    expect(
      parseQuestionElicitation({
        mode: 'form',
        requestedSchema: { type: 'object', properties: { apiKey: { type: 'string' } } },
      }),
    ).toBeNull();
    expect(
      parseQuestionElicitation({
        mode: 'form',
        requestedSchema: { type: 'object', properties: { q1: { type: 'string', title: 'Open ended' } } },
      }),
    ).toBeNull();
    expect(
      parseQuestionElicitation({
        mode: 'form',
        requestedSchema: {
          type: 'object',
          properties: {
            q1: { type: 'string', title: 'Q1', oneOf: [{ const: '1', title: 'A' }] },
            q2_other: { type: 'string', title: 'Other' },
          },
        },
      }),
    ).toBeNull();
  });

  test('缺失或无权限自由填写的无效答案返回 null', () => {
    const noOther = parseQuestionElicitation({
      mode: 'form',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: { type: 'string', title: 'Strict', oneOf: [{ const: '1', title: 'A' }] },
        },
      },
    })!;
    expect(encodeQuestionAnswers(noOther, null)).toBeNull();
    expect(encodeQuestionAnswers(noOther, {})).toBeNull();
    expect(encodeQuestionAnswers(noOther, { answers: { Strict: '' } })).toBeNull();
    expect(encodeQuestionAnswers(noOther, { answers: { Strict: 'Custom' } })).toBeNull();
  });
});
