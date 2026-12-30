/**
 * 视图结构：新的在前、未读高亮、speak 只在 feature 协商通过时输出、空态、语速配置。
 * 期望值直接按 docs/EXTENSIONS.md 的视图词汇（View / Section / Item / Action / Effect）核对。
 */
import { describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildView, clampLimit } = require('../lib/view.js') as {
  buildView: (
    messages: InboxMessage[],
    options?: { features?: string[]; rate?: number; limit?: number; targetSessionId?: string },
  ) => View;
  clampLimit: (limit: unknown) => number | undefined;
};

interface InboxMessage {
  id: string;
  at: number;
  text: string;
  read: boolean;
  playedAt?: number;
}

interface Action {
  id: string;
  label: string;
  primary?: boolean;
  effects?: { type: string; text?: string; rate?: number }[];
  invoke?: { params?: Record<string, unknown> };
}

interface View {
  title?: string;
  empty?: string;
  toolbar?: Action[];
  sections: {
    id: string;
    title?: string;
    empty?: string;
    items: {
      id: string;
      title: string;
      subtitle?: string;
      meta?: string;
      detail?: string;
      badges?: { text: string; tone: string }[];
      sessions?: string[];
      actions?: Action[];
    }[];
  }[];
}

const at = Date.UTC(2026, 11, 14, 2, 3);
const messages: InboxMessage[] = [
  { id: 'old', at, text: '三小时前的主管消息', read: true },
  { id: 'new', at: at + 60_000, text: '刚推的消息', read: false },
];

const speakFeatures = ['speak'];

describe('buildView', () => {
  test('新的在前；未读有 badge；标题与空态清楚', () => {
    const view = buildView(messages, { features: speakFeatures });
    expect(view.title).toBe('主管收件箱');
    expect(view.empty).toBe('还没有主管消息。');
    expect(view.sections).toHaveLength(1);
    expect(view.sections[0]!.items.map((i) => i.id)).toEqual(['new', 'old']);
    expect(view.sections[0]!.title).toBe('未读 1 · 共 2');
    expect(view.sections[0]!.items[0]!.badges).toEqual([{ text: '未读', tone: 'info' }]);
    expect(view.sections[0]!.items[1]!.badges).toBeUndefined();
  });

  test('支持 speak 时：每条有朗读，未读另有已读；工具栏停止朗读 + 全部已读', () => {
    const view = buildView(messages, { features: speakFeatures });
    const [newItem, oldItem] = view.sections[0]!.items;
    expect(newItem!.actions).toEqual([
      { id: 'play', label: '朗读', primary: true, effects: [{ type: 'speak', text: '刚推的消息' }] },
      { id: 'read', label: '已读', invoke: { params: { id: 'new' } } },
    ]);
    expect(oldItem!.actions).toEqual([{ id: 'play', label: '朗读', primary: true, effects: [{ type: 'speak', text: '三小时前的主管消息' }] }]);
    expect(view.toolbar).toEqual([
      { id: 'stop', label: '停止朗读', effects: [{ type: 'speak.stop' }] },
      { id: 'read-all', label: '全部已读（1）', invoke: { params: { scope: 'all' } } },
    ]);
  });

  test('不支持 speak（旧 web / 旧 agent）：一个字都不提 speak，已读动作照常可用', () => {
    const view = buildView(messages);
    expect(JSON.stringify(view)).not.toContain('speak');
    expect(view.sections[0]!.items[0]!.actions).toEqual([{ id: 'read', label: '已读', invoke: { params: { id: 'new' } } }]);
    expect(view.sections[0]!.items[1]!.actions).toBeUndefined();
    expect(view.toolbar).toEqual([{ id: 'read-all', label: '全部已读（1）', invoke: { params: { scope: 'all' } } }]);
  });

  test('空收件箱：没有工具栏 / 条目，empty 清楚', () => {
    const view = buildView([]);
    expect(view.sections[0]!.items).toEqual([]);
    expect(view.sections[0]!.title).toBe('共 0');
    expect(view.toolbar).toBeUndefined();
  });

  test('空白消息跳过：不会产生非法的空标题 / 空 speak', () => {
    const view = buildView([{ id: 'blank', at, text: '  \n ', read: false }, ...messages], { features: speakFeatures });
    expect(view.sections[0]!.items.map((i) => i.id)).toEqual(['new', 'old']);
    expect(JSON.stringify(view)).not.toContain('blank');
  });

  test('语速：来自配置，限制在 0.5–2；非数字忽略', () => {
    const rateOf = (rate?: number): number | undefined =>
      buildView([{ id: 'a', at, text: 'x', read: true }], { features: speakFeatures, ...(rate === undefined ? {} : { rate }) })
        .sections[0]!.items[0]!.actions![0]!.effects![0]!.rate;
    expect(rateOf(1.2)).toBe(1.2);
    expect(rateOf(0.1)).toBe(0.5);
    expect(rateOf(9)).toBe(2);
    expect(rateOf(Number.NaN)).toBeUndefined();
    expect(rateOf()).toBeUndefined();
  });

  test('多行 / 截断的消息：标题取第一行，subtitle 放剩余，detail 给全文', () => {
    const long = '第一行标题\n第二行内容\n第三行';
    const view = buildView([{ id: 'a', at, text: long, read: true }], { features: speakFeatures });
    const item = view.sections[0]!.items[0]!;
    expect(item.title).toBe('第一行标题');
    expect(item.subtitle).toBe('第二行内容\n第三行');
    expect(item.detail).toBe(long);
    // 朗读仍然读全文
    expect(item.actions![0]!.effects![0]!.text).toBe(long);
  });

  test('targetSessionId：每条 item 都带 sessions 引用，助手据此锁定回复目标', () => {
    const view = buildView(messages, { targetSessionId: ' e2e94bd3-faec-4c56-8226-d16a9a9edcfb ' });
    for (const item of view.sections[0]!.items) {
      expect(item.sessions).toEqual(['e2e94bd3-faec-4c56-8226-d16a9a9edcfb']);
    }
    // 空串 / 非字符串不产生非法 sessions
    for (const value of ['', '   ', 42, null, undefined]) {
      const none = buildView(messages, { targetSessionId: value as never });
      for (const item of none.sections[0]!.items) expect(item.sessions).toBeUndefined();
    }
  });

  test('limit：只下发最近 N 条，未读 / 总数仍按全部消息算', () => {
    const many: InboxMessage[] = Array.from({ length: 30 }, (_, i) => ({
      id: `m${i}`,
      at: at + i * 1000,
      text: `第 ${i} 条`,
      read: i < 25,
    }));
    const view = buildView(many, { limit: 5, features: speakFeatures });
    const items = view.sections[0]!.items;
    expect(items.map((i) => i.id)).toEqual(['m29', 'm28', 'm27', 'm26', 'm25']);
    expect(view.sections[0]!.title).toBe('未读 5 · 共 30');
    expect(view.toolbar).toContainEqual({ id: 'read-all', label: '全部已读（5）', invoke: { params: { scope: 'all' } } });
    // 省略 limit = 保持旧行为（全部条目）
    expect(buildView(many, {}).sections[0]!.items).toHaveLength(30);
    // 非法 limit 忽略
    expect(buildView(many, { limit: 0 }).sections[0]!.items).toHaveLength(30);
    expect(buildView(many, { limit: Number.NaN }).sections[0]!.items).toHaveLength(30);
  });

  test('clampLimit：取整并限制在 1–200', () => {
    expect(clampLimit(5)).toBe(5);
    expect(clampLimit('12')).toBe(12);
    expect(clampLimit(999)).toBe(200);
    expect(clampLimit(0)).toBeUndefined();
    expect(clampLimit(-3)).toBeUndefined();
    expect(clampLimit('abc')).toBeUndefined();
    expect(clampLimit(undefined)).toBeUndefined();
  });
});
