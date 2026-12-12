import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from '../bridge/emitter.ts';
import { SeqCursors } from '../net/envelope.ts';
import { AgentState, RESTART_GAP } from './state.ts';

let dir: string;
let path: string;
let logs: string[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'trine-state-'));
  path = join(dir, 'state.json');
  logs = [];
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const load = (machineId = 'mbp', debounceMs = 20) =>
  AgentState.load({ path, machineId, log: (l) => logs.push(l), debounceMs });

async function readJson(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
}

describe('AgentState · 落盘', () => {
  test('debounce 合并：窗口内多次改动只落一次，内容是最后的值', async () => {
    const state = await load();
    state.noteOutSeq('s1', 1);
    state.noteOutSeq('s1', 2);
    state.noteOutSeq(null, 7);
    expect(state.dirty).toBe(true);
    // 窗口未到，文件还不存在
    await expect(stat(path)).rejects.toThrow();
    await Bun.sleep(60);
    expect(state.dirty).toBe(false);
    expect((await readJson())['outSeq']).toEqual({ s1: 2, '': 7 });
  });

  test('flush 立即写；无改动时不写', async () => {
    const state = await load();
    await state.flush();
    await expect(stat(path)).rejects.toThrow();
    state.rememberSession('s1', { cwd: '/p', model: 'm', permissionMode: 'default' });
    await state.flush();
    expect(state.dirty).toBe(false);
    expect((await readJson())['sessions']).toEqual({
      s1: { cwd: '/p', model: 'm', permissionMode: 'default' },
    });
  });

  test('文件权限 0600', async () => {
    const state = await load();
    state.noteOutSeq('s1', 1);
    await state.flush();
    const mode = (await stat(path)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test('outSeq 只进不退', async () => {
    const state = await load();
    state.noteOutSeq('s1', 5);
    state.noteOutSeq('s1', 3);
    await state.flush();
    expect((await readJson())['outSeq']).toEqual({ s1: 5 });
  });
});

describe('AgentState · 恢复', () => {
  test('往返：outSeq 恢复到 last+1+GAP 并能喂给 emitter；inCursors 原样', async () => {
    const first = await load();
    first.noteOutSeq('s1', 40);
    first.noteOutSeq(null, 3);
    const cursors = new SeqCursors();
    cursors.accept('phone', 's1', 9);
    first.setInCursors(cursors.snapshot());
    await first.flush();

    const second = await load();
    expect(second.outSeqForRestore()).toEqual({
      s1: 40 + 1 + RESTART_GAP,
      '': 3 + 1 + RESTART_GAP,
    });
    const emitter = new EventEmitter({ sink: () => {} });
    emitter.restore(second.outSeqForRestore());
    expect(emitter.emit({ type: 'run.state', state: 'idle' }, 's1').event.seq).toBe(141);

    const restored = new SeqCursors();
    restored.restore(second.inCursorsForRestore());
    expect(restored.lastSeen('phone', 's1')).toBe(9);
  });

  test('machineId 不匹配 → 当作空 + warn', async () => {
    const first = await load('mbp');
    first.noteOutSeq('s1', 40);
    await first.flush();
    const other = await load('another');
    expect(other.outSeqForRestore()).toEqual({});
    expect(logs.some((l) => l.includes('另一台机器'))).toBe(true);
  });

  test('文件损坏 → 当作空 + warn，且不阻止后续落盘；坏文件另存现场', async () => {
    await writeFile(path, '{ not json');
    const state = await load();
    expect(state.outSeqForRestore()).toEqual({});
    expect(logs.some((l) => l.includes('损坏'))).toBe(true);
    state.noteOutSeq('s1', 1);
    await state.flush();
    expect((await readJson())['v']).toBe(1);
    const files = await readdir(dir);
    expect(files.some((f) => f.startsWith('state.json.corrupt-'))).toBe(true);
  });

  test('主文件被删除 = 主动重置：备份一并清掉，不被旧状态复活', async () => {
    const first = await load();
    first.rememberSession('s1', { cwd: '/p', model: 'm', permissionMode: 'bypassPermissions' });
    await first.flush();
    expect((await stat(`${path}.bak`)).isFile()).toBe(true);
    await rm(path);
    const reset = await load();
    expect(reset.sessionParams('s1')).toBeUndefined();
    expect(reset.outSeqForRestore()).toEqual({});
    expect(reset.recoveredFromCorruption).toBe(false);
    await expect(stat(`${path}.bak`)).rejects.toThrow();
  });

  test('主文件损坏 → 从 .bak 恢复会话设置并写回主文件', async () => {
    const first = await load();
    first.rememberSession('s1', { cwd: '/p', model: 'm', permissionMode: 'bypassPermissions', effort: 'high' });
    first.noteOutSeq('s1', 9);
    await first.flush();
    expect((await readJson())['sessions']).toEqual({
      s1: { cwd: '/p', model: 'm', permissionMode: 'bypassPermissions', effort: 'high' },
    });
    // 模拟崩溃/外部写坏主文件；备份是上一次参数变化时的完整快照
    await writeFile(path, '{"v":1,  "machineId": ');
    const recovered = await load();
    expect(logs.some((l) => l.includes('已从备份'))).toBe(true);
    expect(recovered.recoveredFromCorruption).toBe(true);
    expect(recovered.sessionParams('s1')).toMatchObject({
      cwd: '/p',
      permissionMode: 'bypassPermissions',
      effort: 'high',
    });
    // 恢复后主文件立刻可读（不必等下一次 flush）
    expect((await readJson())['sessions']).toMatchObject({ s1: { permissionMode: 'bypassPermissions' } });
  });

  test('.bak 只在会话参数变化时刷新，outSeq 的密集写入不牵动它', async () => {
    const first = await load();
    first.rememberSession('s1', { cwd: '/p', model: 'm', permissionMode: 'default' });
    await first.flush();
    const backupPath = `${path}.bak`;
    expect(JSON.parse(await readFile(backupPath, 'utf8'))['sessions']).toMatchObject({
      s1: { permissionMode: 'default' },
    });
    first.noteOutSeq('s1', 123);
    await first.flush();
    // 备份保持上一次参数快照；主文件已带上新 seq
    expect(JSON.parse(await readFile(backupPath, 'utf8'))['outSeq']).toEqual({});
    expect((await readJson())['outSeq']).toEqual({ s1: 123 });
    first.updateSession('s1', { permissionMode: 'plan' });
    await first.flush();
    expect(JSON.parse(await readFile(backupPath, 'utf8'))['sessions']).toMatchObject({
      s1: { permissionMode: 'plan' },
    });
  });

  test('schema 不符（负数 seq）→ 当作空', async () => {
    await writeFile(
      path,
      JSON.stringify({ v: 1, machineId: 'mbp', outSeq: { s1: -1 }, inCursors: {}, sessions: {} }),
    );
    const state = await load();
    expect(state.outSeqForRestore()).toEqual({});
  });

  test('sessions：remember 去重、updateSession 只改给定字段', async () => {
    const state = await load();
    state.rememberSession('s1', { cwd: '/a', model: 'm1', permissionMode: 'default' });
    await state.flush();
    state.rememberSession('s1', { cwd: '/a', model: 'm1', permissionMode: 'default' });
    expect(state.dirty).toBe(false);
    state.updateSession('s1', { model: 'm2' });
    expect(state.sessionParams('s1')).toEqual({ cwd: '/a', model: 'm2', permissionMode: 'default' });
    // 不存在的会话 update 是空操作
    state.updateSession('nope', { model: 'x' });
    expect(state.sessionParams('nope')).toBeUndefined();
  });
});

describe('AgentState · forgetSession', () => {
  test('删除会话参数并落盘；outSeq 保留；不存在的 sid 不置脏', async () => {
    const state = await load();
    state.rememberSession('s1', { cwd: '/r', model: 'm', permissionMode: 'default', started: false });
    state.noteOutSeq('s1', 9);
    await state.flush();
    state.forgetSession('nope');
    expect(state.dirty).toBe(false);
    state.forgetSession('s1');
    expect(state.sessionParams('s1')).toBeUndefined();
    await state.flush();
    const file = await readJson();
    expect(file.sessions).toEqual({});
    expect((file.outSeq as Record<string, number>).s1).toBe(9);
  });
});

describe('AgentState · 待生效的对话截断点', () => {
  test('记下 / 覆盖 / 清掉都落盘；重启后读得回；forgetSession 一并清掉', async () => {
    const state = await load();
    expect(state.pendingRewind('s1')).toBeUndefined();
    state.setPendingRewind('s1', { resumeAt: 'a0', dropFrom: 'u1' });
    state.setPendingRewind('s2', { resumeAt: 'a5', dropFrom: 'u6' });
    await state.flush();
    expect((await readJson())['rewinds']).toEqual({ s1: { resumeAt: 'a0', dropFrom: 'u1' }, s2: { resumeAt: 'a5', dropFrom: 'u6' } });

    const reloaded = await load();
    expect(reloaded.pendingRewind('s1')).toEqual({ resumeAt: 'a0', dropFrom: 'u1' });
    // 相同值不置脏
    reloaded.setPendingRewind('s1', { resumeAt: 'a0', dropFrom: 'u1' });
    expect(reloaded.dirty).toBe(false);

    reloaded.setPendingRewind('s1', undefined);
    reloaded.forgetSession('s2');
    await reloaded.flush();
    expect(reloaded.pendingRewind('s1')).toBeUndefined();
    expect(reloaded.pendingRewind('s2')).toBeUndefined();
    expect('rewinds' in (await readJson())).toBe(false);
  });

  test('旧版状态文件没有 rewinds 字段：照常读入', async () => {
    await writeFile(path, JSON.stringify({ v: 1, machineId: 'mbp', outSeq: {}, inCursors: {}, sessions: {} }));
    const state = await load();
    expect(state.pendingRewind('s1')).toBeUndefined();
    expect(logs).toEqual([]);
  });
});

describe('AgentState · 引擎字段', () => {
  test('只有 engineMode 变了也要写：先写 permissionMode、后写 engineMode 时不能被当成没变化', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'trine-state-engine-'));
    try {
      const path = join(dir, 'state.json');
      const state = await AgentState.load({ path, machineId: 'm' });
      state.rememberSession('t', { cwd: '/p', model: 'x', permissionMode: 'default', engine: 'codex', engineMode: 'workspace' });
      state.updateSession('t', { permissionMode: 'plan' });
      state.updateSession('t', { permissionMode: 'plan', engineMode: 'read-only' });
      expect(state.sessionParams('t')?.engineMode).toBe('read-only');
      await state.flush();
      const reloaded = await AgentState.load({ path, machineId: 'm' });
      expect(reloaded.sessionParams('t')).toMatchObject({ engine: 'codex', engineMode: 'read-only', permissionMode: 'plan' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
