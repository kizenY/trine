/**
 * SW 推送分类 / 抑制的纯逻辑：主管会话优先识别；关掉的类别 show=false；
 * 主管文案固定「主管 / 有新消息」，点击去 /assistant。
 */
import { describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { planPush } = require('../../public/sw-push-policy.js') as {
  planPush: (
    prefs: { sessions?: boolean; supervisor?: boolean } | undefined,
    supervisorSessionId: string | undefined,
    data: Record<string, unknown>,
    resolvedTitle: string | null | undefined,
  ) => {
    show: boolean;
    category: 'sessions' | 'supervisor';
    title?: string;
    body?: string;
    tag?: string;
    data?: Record<string, unknown>;
  };
};

const SUPERVISOR = 'e2e94bd3-faec-4c56-8226-d16a9a9edcfb';
const DATA = { machineId: 'm1', sessionId: SUPERVISOR, title: '会话标题', body: '事件正文', tag: 'evt-1' };

describe('SW 推送分类', () => {
  test('主管会话：标题「主管」、正文「有新消息」、点击 /assistant', () => {
    const plan = planPush({ sessions: true, supervisor: true }, SUPERVISOR, DATA, '主管会话标题');
    expect(plan.show).toBe(true);
    expect(plan.category).toBe('supervisor');
    expect(plan.title).toBe('主管');
    expect(plan.body).toBe('有新消息');
    expect(plan.tag).toBe('supervisor');
    expect(plan.data).toMatchObject({ machineId: 'm1', sessionId: SUPERVISOR, url: '/assistant' });
  });

  test('关掉主管类别：主管推送不展示，普通会话照常', () => {
    expect(planPush({ sessions: true, supervisor: false }, SUPERVISOR, DATA, null).show).toBe(false);
    const normal = planPush(
      { sessions: true, supervisor: false },
      SUPERVISOR,
      { ...DATA, sessionId: 'other' },
      '普通会话',
    );
    expect(normal.show).toBe(true);
    expect(normal.category).toBe('sessions');
  });

  test('关掉会话类别：普通推送不展示，主管照常', () => {
    expect(
      planPush({ sessions: false, supervisor: true }, SUPERVISOR, { ...DATA, sessionId: 'other' }, null).show,
    ).toBe(false);
    expect(planPush({ sessions: false, supervisor: true }, SUPERVISOR, DATA, null).show).toBe(true);
  });

  test('普通会话：沿用标题补全与深链；没有 sessionId 也归到会话类别', () => {
    const plan = planPush({ sessions: true, supervisor: true }, SUPERVISOR, { ...DATA, sessionId: 's2' }, '部署会话');
    expect(plan.title).toBe('部署会话');
    expect(plan.body).toBe('会话标题 · 事件正文');
    expect(plan.data).toMatchObject({ url: '/s/m1/s2' });

    const fallback = planPush({ sessions: true, supervisor: true }, SUPERVISOR, { ...DATA, sessionId: undefined }, null);
    expect(fallback.category).toBe('sessions');
    expect(fallback.title).toBe('会话标题');
    expect(fallback.body).toBe('事件正文');
  });

  test('没有 prefs（老设备 / 读取失败）默认全开；两个都关则都抑制', () => {
    expect(planPush(undefined, SUPERVISOR, DATA, null).show).toBe(true);
    expect(planPush(undefined, undefined, { ...DATA, sessionId: 's2' }, null).show).toBe(true);
    expect(planPush({ sessions: false, supervisor: false }, SUPERVISOR, DATA, null).show).toBe(false);
    expect(planPush({ sessions: false, supervisor: false }, undefined, { ...DATA, sessionId: 's2' }, null).show).toBe(false);
  });
});
