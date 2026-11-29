import { describe, expect, test } from 'bun:test';
import { agyManifestPlatform, fetchLatestGeminiVersion, GeminiLatestChecker, geminiVersionNumber } from './update.ts';

const fetchOf = (body: unknown, status = 200) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe('Gemini（agy）最新版本', () => {
  test('平台名映射', () => {
    expect(agyManifestPlatform('linux', 'x64', false)).toBe('linux_amd64');
    expect(agyManifestPlatform('linux', 'x64', true)).toBe('linux_amd64_musl');
    expect(agyManifestPlatform('linux', 'arm64', false)).toBe('linux_arm64');
    expect(agyManifestPlatform('darwin', 'arm64', false)).toBe('darwin_arm64');
    expect(agyManifestPlatform('darwin', 'x64', false)).toBe('darwin_amd64');
    expect(agyManifestPlatform('win32', 'x64', false)).toBe('windows_amd64');
    expect(agyManifestPlatform('freebsd', 'x64', false)).toBeUndefined();
  });

  test('manifest 解析', async () => {
    expect(await fetchLatestGeminiVersion({ fetchImpl: fetchOf({ version: '1.5.18' }), manifestPlatform: 'linux_amd64' })).toBe('1.5.18');
    expect(await fetchLatestGeminiVersion({ fetchImpl: fetchOf({ version: '1.6.0-rc.1' }), manifestPlatform: 'linux_amd64' })).toBe('1.6.0-rc.1');
    await expect(fetchLatestGeminiVersion({ fetchImpl: fetchOf({ version: 'bad' }), manifestPlatform: 'linux_amd64' })).rejects.toThrow('认不出');
    await expect(fetchLatestGeminiVersion({ fetchImpl: fetchOf({}, 503), manifestPlatform: 'linux_amd64' })).rejects.toThrow('503');
  });

  test('版本行', () => {
    expect(geminiVersionNumber('1.5.18')).toBe('1.5.18');
    expect(geminiVersionNumber('agy 1.5.18')).toBe('1.5.18');
    expect(geminiVersionNumber('unknown')).toBe('unknown');
  });

  test('失败保留上次版本并记下原因；成功清掉原因；都通知并触发 onChecked', async () => {
    let body: unknown = { version: '1.5.18' };
    let status = 200;
    let changes = 0;
    const checked: string[] = [];
    const checker = new GeminiLatestChecker({
      fetchImpl: (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch,
      manifestPlatform: 'linux_amd64',
      onChange: () => (changes += 1),
      onChecked: (v) => checked.push(v),
      now: () => 42,
    });
    expect(await checker.check()).toEqual({ ok: true, version: '1.5.18' });
    expect(checker.current).toEqual({ version: '1.5.18', checkedAt: 42 });
    status = 500;
    expect(await checker.check()).toMatchObject({ ok: false });
    expect(checker.current).toMatchObject({ version: '1.5.18', checkedAt: 42, error: expect.stringContaining('500') });
    status = 200;
    body = { version: '1.5.19' };
    await checker.check();
    expect(checker.current).toEqual({ version: '1.5.19', checkedAt: 42 });
    expect(changes).toBe(3);
    expect(checked).toEqual(['1.5.18', '1.5.19']);
  });

  test('包管理器安装：问包管理器，不查官方发布清单', async () => {
    let fetched = 0;
    const checker = new GeminiLatestChecker({
      fetchImpl: (async () => {
        fetched += 1;
        return new Response('{}');
      }) as unknown as typeof fetch,
      manifestPlatform: 'linux_amd64',
      detectInstall: async () => ({ manager: 'brew', brew: '/opt/homebrew/bin/brew', token: 'agy', kind: 'formula' }),
      managerLatest: async () => ({ version: '1.5.20' }),
      now: () => 42,
    });
    expect(await checker.check()).toEqual({ ok: true, version: '1.5.20' });
    expect(fetched).toBe(0);
    expect(checker.current).toEqual({ version: '1.5.20', checkedAt: 42, install: { manager: 'brew', command: 'brew upgrade agy' } });
  });
});
