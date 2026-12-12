import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTranscriptSettings, readTranscriptSettings } from './transcript-settings.ts';

const user = (mode: string | undefined, sidechain = false) =>
  JSON.stringify({
    type: 'user',
    isSidechain: sidechain,
    ...(mode === undefined ? {} : { permissionMode: mode }),
    message: { role: 'user', content: 'hi' },
  });

const assistant = (effort: string | undefined, sidechain = false) =>
  JSON.stringify({
    type: 'assistant',
    isSidechain: sidechain,
    ...(effort === undefined ? {} : { effort }),
    message: { role: 'assistant', content: [] },
  });

describe('parseTranscriptSettings', () => {
  test('取最后一组 permissionMode / effort；tool-result 行不带模式不影响', () => {
    const text = [
      user('bypassPermissions'),
      assistant('high'),
      user(undefined), // tool result
      assistant('high'),
      user('plan'),
      assistant('low'),
    ].join('\n');
    expect(parseTranscriptSettings(text)).toEqual({ permissionMode: 'plan', effort: 'low' });
  });

  test('子 agent 行一律不看', () => {
    const text = [user('bypassPermissions'), assistant(undefined, true), user('default', true), assistant('max', true)].join('\n');
    expect(parseTranscriptSettings(text)).toEqual({ permissionMode: 'bypassPermissions' });
  });

  test('坏行、未知模式、空 effort、坏 JSON 行跳过', () => {
    const text = [
      '{ not json',
      user('auto'), // 协议外
      assistant(''),
      user('acceptEdits'),
      assistant(undefined),
    ].join('\n');
    expect(parseTranscriptSettings(text)).toEqual({ permissionMode: 'acceptEdits' });
    expect(parseTranscriptSettings('{ not json')).toEqual({});
  });
});

describe('readTranscriptSettings', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'trine-transcript-settings-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test('定位到转录并流式读出设置；文件变了缓存失效', async () => {
    const sessionId = 'abc-123';
    const project = join(dir, 'some-project');
    await mkdir(project, { recursive: true });
    const path = join(project, `${sessionId}.jsonl`);
    await writeFile(path, [user('bypassPermissions'), assistant('high')].join('\n'));

    expect(await readTranscriptSettings(sessionId, { projectsDir: dir })).toEqual({
      permissionMode: 'bypassPermissions',
      effort: 'high',
    });

    await Bun.sleep(5);
    await writeFile(path, [user('bypassPermissions'), assistant('high'), user('default')].join('\n'));
    expect(await readTranscriptSettings(sessionId, { projectsDir: dir })).toEqual({
      permissionMode: 'default',
      effort: 'high',
    });
  });

  test('找不到转录返回 undefined', async () => {
    expect(await readTranscriptSettings('missing', { projectsDir: dir })).toBeUndefined();
  });
});
