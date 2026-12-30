/**
 * 扩展进程端到端：stdin JSON → stdout JSON；view 只读，「已读 / 全部已读」通过 invoke 原子更新文件。
 * 用 CLAUDE_FLOAT_INBOX 指到临时文件（扩展进程平时拿不到这个变量，只用于测试）。
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BIN = join(import.meta.dir, '..', 'bin', 'ext.js');

function tmpInbox(): string {
  return join(mkdtempSync(join(tmpdir(), 'supervisor-inbox-cli-')), 'inbox.json');
}

function call(file: string, input: unknown, configFile?: string): Record<string, unknown> {
  const res = spawnSync(process.execPath, [BIN, (input as { op?: string }).op ?? 'view'], {
    input: JSON.stringify(input),
    env: {
      ...process.env,
      CLAUDE_FLOAT_INBOX: file,
      ...(configFile === undefined ? {} : { SUPERVISOR_INBOX_CONFIG: configFile }),
    },
    encoding: 'utf8',
  });
  expect(res.status).toBe(0);
  expect(res.stderr).toBe('');
  return JSON.parse(res.stdout) as Record<string, unknown>;
}

const messages = [
  { id: 'a', at: 1, text: '旧消息', read: true },
  { id: 'b', at: 2, text: '新消息', read: false },
];

describe('扩展进程', () => {
  test('view：新的在前、朗读带全文；不修改收件箱', () => {
    const file = tmpInbox();
    writeFileSync(file, JSON.stringify(messages));
    const res = call(file, {
      op: 'view',
      context: { features: ['speak'] },
      args: {},
    });
    const view = res['view'] as { sections: { items: { id: string; actions: { id: string; effects?: { type: string; text?: string }[] }[] }[] }[] };
    const items = view.sections[0]!.items;
    expect(items.map((i) => i.id)).toEqual(['b', 'a']);
    expect(items[0]!.actions[0]).toMatchObject({ id: 'play', effects: [{ type: 'speak', text: '新消息' }] });
    // 读取永远没有副作用
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(messages);
  });

  test('配置 supervisorSessionId：view 的每条消息都带主管会话引用', () => {
    const file = tmpInbox();
    writeFileSync(file, JSON.stringify(messages));
    const dir = mkdtempSync(join(tmpdir(), 'supervisor-inbox-cfg-'));
    const config = join(dir, 'supervisor-inbox.json');
    writeFileSync(config, JSON.stringify({ supervisorSessionId: 'e2e94bd3-faec-4c56-8226-d16a9a9edcfb' }));
    const res = call(file, { op: 'view', context: { features: ['speak'] }, args: {} }, config);
    const view = res['view'] as { sections: { items: { sessions?: string[] }[] }[] };
    for (const item of view.sections[0]!.items) {
      expect(item.sessions).toEqual(['e2e94bd3-faec-4c56-8226-d16a9a9edcfb']);
    }
    expect(JSON.stringify(res)).toContain('e2e94bd3-faec-4c56-8226-d16a9a9edcfb');
  });

  test('旧 web（context.features 为空 / 缺失）：视图里没有 speak', () => {
    const file = tmpInbox();
    writeFileSync(file, JSON.stringify(messages));
    expect(JSON.stringify(call(file, { op: 'view', context: {}, args: {} }))).not.toContain('speak');
    expect(JSON.stringify(call(file, { op: 'view', args: {} }))).not.toContain('speak');
  });

  test('view 分页：args.query 里的 limit=N 只返回最近 N 条；标题仍显示总数', () => {
    const file = tmpInbox();
    const many = Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, at: i + 1, text: `消息 ${i}`, read: false }));
    writeFileSync(file, JSON.stringify(many));
    const res = call(file, { op: 'view', context: { features: ['speak'] }, args: { query: 'limit=2' } });
    const view = res['view'] as { sections: { title?: string; items: { id: string }[] }[] };
    expect(view.sections[0]!.items.map((i) => i.id)).toEqual(['m5', 'm4']);
    expect(view.sections[0]!.title).toBe('未读 6 · 共 6');
    // 不带 limit 保持旧行为
    const all = call(file, { op: 'view', context: {}, args: {} });
    expect((all['view'] as { sections: { items: unknown[] }[] }).sections[0]!.items).toHaveLength(6);
    // 非法 query 忽略
    const bad = call(file, { op: 'view', context: {}, args: { query: 'limit=abc' } });
    expect((bad['view'] as { sections: { items: unknown[] }[] }).sections[0]!.items).toHaveLength(6);
  });

  test('action read：按 id 标记已读并写 playedAt', () => {
    const file = tmpInbox();
    writeFileSync(file, JSON.stringify(messages));
    const res = call(file, {
      op: 'action',
      context: { features: ['speak'] },
      args: { actionId: 'read', itemId: 'b', params: { id: 'b' }, invocationId: 'i1' },
    });
    expect(res).toEqual({ ok: true, message: '已标为已读' });
    const list = JSON.parse(readFileSync(file, 'utf8')) as { id: string; read: boolean; playedAt?: number }[];
    expect(list.find((m) => m.id === 'b')!.read).toBe(true);
    expect(typeof list.find((m) => m.id === 'b')!.playedAt).toBe('number');
  });

  test('action read-all：全部标已读，返回改动条数', () => {
    const file = tmpInbox();
    writeFileSync(file, JSON.stringify(messages));
    const res = call(file, { op: 'action', args: { actionId: 'read-all', params: { scope: 'all' } } });
    expect(res).toEqual({ ok: true, message: '已把 1 条标为已读' });
    expect((JSON.parse(readFileSync(file, 'utf8')) as { read: boolean }[]).every((m) => m.read)).toBe(true);
  });

  test('找不到的消息 / 不支持的 op：返回 error，不写文件', () => {
    const file = tmpInbox();
    writeFileSync(file, JSON.stringify(messages));
    const missing = call(file, { op: 'action', args: { actionId: 'read', params: { id: 'nope' } } });
    expect(missing).toMatchObject({ error: { code: 'not_found' } });
    expect(call(file, { op: 'bad' })).toMatchObject({ error: { code: 'unsupported' } });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(messages);
  });

  test('收件箱不存在：空视图，不创建文件', () => {
    const file = tmpInbox();
    const res = call(file, { op: 'view', context: { features: ['speak'] }, args: {} });
    expect((res['view'] as { sections: { items: unknown[] }[] }).sections[0]!.items).toEqual([]);
  });
});
