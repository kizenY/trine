/**
 * 面板里的 speak：浏览器支持语音时才声明 speak 特性；会话面板、工作区面板都能点「朗读」；
 * 「停止朗读」是 speak.stop。agent 按有效特性集过滤动作，这里用 fake client 模拟。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Root } from 'react-dom/client';
import type { ExtWireView } from '@trine/core';
import '@/lib/dom-test-env.ts';

const { act, useState } = await import('react');
const { createRoot } = await import('react-dom/client');
const { MemoryRouter } = await import('react-router');
const { runtimeState, store } = await import('@/app/runtime.ts');
const { ExtPanelSheet } = await import('./ExtPanel.tsx');

const MACHINE = 'm1';
const SESSION = 's1';

class FakeUtterance {
  lang = '';
  rate = 1;
  voice: unknown = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly text: string) {}
}

class FakeSynth {
  speaking = false;
  cancelled = 0;
  utterances: FakeUtterance[] = [];
  cancel(): void {
    this.cancelled++;
    this.speaking = false;
  }
  speak(u: FakeUtterance): void {
    this.utterances.push(u);
    this.speaking = true;
  }
  getVoices(): unknown[] {
    return [];
  }
}

let synth: FakeSynth;
let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  synth = new FakeSynth();
  Object.defineProperty(globalThis, 'speechSynthesis', { value: synth, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', { value: FakeUtterance, configurable: true, writable: true });
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  act(() => runtimeState.setState({ client: null }));
  delete (globalThis as { speechSynthesis?: unknown }).speechSynthesis;
  delete (globalThis as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance;
});

const VIEW: ExtWireView = {
  sections: [
    {
      id: 's',
      items: [
        {
          id: 'm1',
          title: '主管消息',
          actions: [
            { id: 'play', label: '朗读', local: [{ type: 'speak', text: '主管：测试消息' }] },
            { id: 'stop', label: '停止朗读', local: [{ type: 'speak.stop' }] },
          ],
        },
      ],
    },
  ],
};

const PLAIN_VIEW: ExtWireView = { sections: [{ id: 's', items: [{ id: 'm1', title: '主管消息' }] }] };

interface Fake {
  requests: Record<string, unknown>[];
}

function setup(options: { agentFeatures?: string[] | undefined } = { agentFeatures: ['speak'] }): Fake {
  const fake: Fake = { requests: [] };
  const listeners: ((machineId: string, event: unknown) => void)[] = [];
  let rev = 0;
  const emit = (event: Record<string, unknown>): void => {
    for (const l of listeners) l(MACHINE, { ts: 1, seq: 1, dir: 'a2c', ...event });
  };
  const client = {
    on: (name: string, fn: (machineId: string, event: unknown) => void) => {
      if (name === 'event') listeners.push(fn);
      return () => {};
    },
    extSend: () => {},
    extRequest: async (_m: string, body: Record<string, unknown>) => {
      fake.requests.push(body);
      if (body['type'] === 'ext.catalog.request') {
        return {
          rev: 'r1',
          items: [
            {
              id: 'inbox',
              name: '主管收件箱',
              version: '0.1.0',
              apiVersion: 1,
              contributes: { sessionPanel: { title: '主管收件箱' }, workspacePanel: { title: '主管收件箱' } },
              capabilities: ['invoke'],
              enabled: true,
              policy: { trust: 'custom', capabilities: {} },
              status: 'ok',
            },
          ],
        };
      }
      if (body['type'] === 'ext.read') {
        const features = body['features'] as string[] | undefined;
        const view = features?.includes('speak') === true ? VIEW : PLAIN_VIEW;
        const res = {
          type: 'ext.read.response',
          reqId: 'x',
          ext: 'inbox',
          op: 'view',
          point: body['point'],
          ...(body['targetSessionId'] === undefined ? {} : { targetSessionId: body['targetSessionId'] }),
          ...(body['cwd'] === undefined ? {} : { cwd: body['cwd'] }),
          rev: ++rev,
          ok: true,
          view,
          ...(features === undefined ? {} : { features }),
        };
        emit(res);
        return res;
      }
      throw new Error(`unexpected ${String(body['type'])}`);
    },
  };
  act(() => {
    runtimeState.setState({ client: client as never });
    store.setState({
      machines: {
        [MACHINE]: {
          machineId: MACHINE,
          name: 'M',
          online: true,
          lastSeenAt: 1,
          parkedCount: 0,
          info: {
            name: 'M',
            extensions: { api: 1, rev: 'r1', count: 1, ...(options.agentFeatures === undefined ? {} : { features: options.agentFeatures }) },
          },
          cwd: null,
          lastError: null,
          stats: null,
          statsHistory: [],
        },
      } as never,
      sessions: {},
    });
  });
  return fake;
}

const tick = (): Promise<void> => act(() => new Promise<void>((r) => setTimeout(r, 0)));
const $ = (sel: string): HTMLElement | null => document.querySelector(sel);
const reads = (fake: Fake) => fake.requests.filter((r) => r['type'] === 'ext.read');

async function mount(props: { sessionId?: string; cwd?: string; onInsert?: (text: string) => void }): Promise<void> {
  function Harness(): React.JSX.Element {
    const [open, setOpen] = useState(true);
    return (
      <MemoryRouter>
        <ExtPanelSheet open={open} onOpenChange={setOpen} machineId={MACHINE} {...props} />
      </MemoryRouter>
    );
  }
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<Harness />));
  await tick();
  await tick();
}

describe('面板 · speak', () => {
  test('会话面板：声明 speak，点「朗读」立即播报，「停止」取消', async () => {
    const fake = setup();
    await mount({ sessionId: SESSION });
    expect(reads(fake).length).toBeGreaterThan(0);
    for (const r of reads(fake)) expect(r['features']).toEqual(['speak']);
    expect($('[data-action-id="play"]')).not.toBeNull();
    act(() => $('[data-action-id="play"]')!.click());
    await tick();
    expect(synth.utterances.map((u) => u.text)).toEqual(['主管：测试消息。']);
    expect(synth.utterances[0]!.lang).toBe('zh-CN');
    act(() => $('[data-action-id="stop"]')!.click());
    await tick();
    // 播报前 cancel 一次、停止再 cancel 一次
    expect(synth.cancelled).toBe(2);
    expect(synth.speaking).toBe(false);
  });

  test('工作区面板（没有会话）也声明 speak 并能播报', async () => {
    const fake = setup();
    await mount({ cwd: '/work/repo' });
    expect(reads(fake).length).toBeGreaterThan(0);
    expect(reads(fake)[0]!['point']).toBe('workspacePanel');
    for (const r of reads(fake)) expect(r['features']).toEqual(['speak']);
    expect($('[data-action-id="play"]')).not.toBeNull();
    act(() => $('[data-action-id="play"]')!.click());
    await tick();
    expect(synth.utterances[0]!.text).toBe('主管：测试消息。');
  });

  test('浏览器没有 speechSynthesis：不声明 speak，agent 过滤后的视图里没有朗读', async () => {
    delete (globalThis as { speechSynthesis?: unknown }).speechSynthesis;
    const fake = setup();
    await mount({ sessionId: SESSION });
    for (const r of reads(fake)) expect(r['features']).toBeUndefined();
    expect($('[data-action-id="play"]')).toBeNull();
    expect($('[data-action-id="stop"]')).toBeNull();
  });

  test('旧 agent（machine.info 没有 speak）：即使浏览器支持也不声明', async () => {
    const fake = setup({ agentFeatures: [] });
    await mount({ sessionId: SESSION });
    for (const r of reads(fake)) expect(r['features']).toBeUndefined();
    expect($('[data-action-id="play"]')).toBeNull();
  });
});
