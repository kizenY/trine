/**
 * 收件箱读写：格式与 claude-float 一致、标已读只改 read/playedAt、锁与原子写、200 条上限。
 * 文件都用临时目录，不碰真正的 ~/.claude-float/inbox.json。
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const inbox = require('../lib/inbox.js') as {
  MAX_MESSAGES: number;
  load: (file?: string) => InboxMessage[];
  markRead: (id: string, file?: string) => InboxMessage | null;
  markAllRead: (file?: string) => number;
  save: (list: InboxMessage[], file?: string) => InboxMessage[];
};

interface InboxMessage {
  id: string;
  at: number;
  text: string;
  read: boolean;
  playedAt?: number;
}

function tmpInbox(): string {
  return join(mkdtempSync(join(tmpdir(), 'supervisor-inbox-')), 'inbox.json');
}

function write(file: string, list: unknown[]): void {
  writeFileSync(file, JSON.stringify(list, null, 2));
}

function read(file: string): InboxMessage[] {
  return JSON.parse(readFileSync(file, 'utf8')) as InboxMessage[];
}

const msg = (id: string, text: string, read = false, at = 1000): InboxMessage => ({ id, at, text, read });

describe('读取', () => {
  test('没有文件 / 坏 JSON / 不是数组 → 空收件箱', () => {
    const file = tmpInbox();
    expect(inbox.load(file)).toEqual([]);
    writeFileSync(file, '{oops');
    expect(inbox.load(file)).toEqual([]);
    writeFileSync(file, '{"a":1}');
    expect(inbox.load(file)).toEqual([]);
  });

  test('与 claude-float 一样的规范化：缺 id/at 补上、read 只认 true、保留 playedAt', () => {
    const file = tmpInbox();
    writeFileSync(
      file,
      JSON.stringify([
        { text: 'a' },
        { id: 'm1', at: 5, text: 'b', read: 'yes' },
        { id: 'm2', at: 6, text: 'c', read: true, playedAt: 9 },
        { nope: true },
      ]),
    );
    const list = inbox.load(file);
    expect(list).toHaveLength(3);
    expect(list[0]!.id).toStartWith('m-');
    expect(Number.isFinite(list[0]!.at)).toBe(true);
    expect(list[1]!.read).toBe(false);
    expect(list[2]).toEqual({ id: 'm2', at: 6, text: 'c', read: true, playedAt: 9 });
  });
});

describe('标已读', () => {
  test('只改目标消息：read=true、写 playedAt，其他消息和字段不动', () => {
    const file = tmpInbox();
    write(file, [msg('a', 'A', true, 1), msg('b', 'B'), msg('c', 'C')]);
    const out = inbox.markRead('b', file);
    expect(out?.read).toBe(true);
    expect(typeof out?.playedAt).toBe('number');
    const list = read(file);
    expect(list.map((m) => [m.id, m.text, m.read])).toEqual([
      ['a', 'A', true],
      ['b', 'B', true],
      ['c', 'C', false],
    ]);
    // 已经读过的保持原 playedAt（不重复写）
    const played = list[0]!.playedAt;
    expect(inbox.markRead('a', file)!.playedAt).toBe(played);
    // 锁用完就释放
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  test('找不到 / 已读过的消息幂等；不存在的 id 返回 null', () => {
    const file = tmpInbox();
    write(file, [msg('a', 'A')]);
    expect(inbox.markRead('a', file)!.read).toBe(true);
    const first = read(file)[0]!.playedAt;
    expect(inbox.markRead('a', file)!.playedAt).toBe(first);
    expect(inbox.markRead('missing', file)).toBeNull();
  });

  test('全部已读返回真正改动的条数，并保留原顺序', () => {
    const file = tmpInbox();
    write(file, [msg('a', 'A'), msg('b', 'B', true), msg('c', 'C')]);
    expect(inbox.markAllRead(file)).toBe(2);
    expect(read(file).map((m) => [m.id, m.read])).toEqual([
      ['a', true],
      ['b', true],
      ['c', true],
    ]);
    expect(inbox.markAllRead(file)).toBe(0);
  });

  test('写回时仍只保留最近 200 条（与 claude-float 一致）', () => {
    const file = tmpInbox();
    const many = Array.from({ length: 205 }, (_, i) => msg(`m${i}`, `第 ${i} 条`));
    write(file, many);
    inbox.markAllRead(file);
    const list = read(file);
    expect(list).toHaveLength(inbox.MAX_MESSAGES);
    expect(list[0]!.id).toBe('m5');
    expect(list.at(-1)!.id).toBe('m204');
  });

  test('崩溃遗留的过期锁会被清理，不会卡住 5 秒', () => {
    const file = tmpInbox();
    write(file, [msg('a', 'A')]);
    const lock = `${file}.lock`;
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    expect(inbox.markRead('a', file)!.read).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  test('写盘是「临时文件 + rename」：没有残留 .tmp', () => {
    const file = tmpInbox();
    write(file, [msg('a', 'A')]);
    inbox.markRead('a', file);
    expect(existsSync(`${file}.${process.pid}.tmp`)).toBe(false);
  });
});
