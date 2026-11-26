/** 测试用的假 `agy acp`：按方法名回放合成响应，绝不碰本机的 agy 和真账号 */
import type { AcpHandlers, SpawnAcp } from './acp.ts';

export interface FakeAcpContext {
  /** 推一条 session/update 通知 */
  update(sessionId: string, update: Record<string, unknown>): void;
  /** 向客户端发请求（审批），返回客户端的 result */
  request(method: string, params: unknown): Promise<unknown>;
}

export type FakeAcpRoute = (params: unknown, ctx: FakeAcpContext) => unknown;

export class FakeAcp {
  readonly calls: { method: string; params: unknown }[] = [];
  readonly notifications: { method: string; params: unknown }[] = [];
  spawnCount = 0;
  killed = 0;
  handlers: AcpHandlers | undefined;
  #nextRequest = 1_000;
  readonly #waiting = new Map<number, (result: unknown) => void>();

  constructor(public routes: Record<string, FakeAcpRoute> = {}) {}

  readonly ctx: FakeAcpContext = {
    update: (sessionId, update) => {
      this.handlers?.onLine(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }));
    },
    request: (method, params) => {
      const id = this.#nextRequest++;
      return new Promise((resolve) => {
        this.#waiting.set(id, resolve);
        this.handlers?.onLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      });
    },
  };

  readonly spawn: SpawnAcp = (handlers) => {
    this.spawnCount += 1;
    this.handlers = handlers;
    return {
      send: (line) => {
        const message = JSON.parse(line) as { id?: number; method?: string; params?: unknown; result?: unknown; error?: unknown };
        if (message.method === undefined) {
          // 客户端对我们请求的应答
          const resolve = message.id === undefined ? undefined : this.#waiting.get(message.id);
          if (resolve !== undefined) {
            this.#waiting.delete(message.id!);
            resolve(message.error === undefined ? message.result : { error: message.error });
          }
          return;
        }
        if (message.id === undefined) {
          this.notifications.push({ method: message.method, params: message.params });
          this.routes[message.method]?.(message.params, this.ctx);
          return;
        }
        this.calls.push({ method: message.method, params: message.params });
        const route =
          message.method === 'initialize'
            ? () => ({ protocolVersion: 1, agentInfo: { name: 'gemini-cli', title: 'Gemini CLI', version: '9.9.9' }, agentCapabilities: { loadSession: true } })
            : this.routes[message.method];
        const id = message.id;
        queueMicrotask(() => {
          if (route === undefined) {
            handlers.onLine(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'no route' } }));
            return;
          }
          Promise.resolve()
            .then(() => route(message.params, this.ctx))
            .then(
              (result) => handlers.onLine(JSON.stringify({ jsonrpc: '2.0', id, result: result ?? null })),
              (err: unknown) => {
                const error = err as { code?: number; message: string };
                handlers.onLine(JSON.stringify({ jsonrpc: '2.0', id, error: { code: error.code ?? -32603, message: error.message } }));
              },
            );
        });
      },
      kill: () => {
        this.killed += 1;
      },
    };
  };
}

export function acpError(code: number, message: string): Error & { code: number } {
  return Object.assign(new Error(message), { code });
}

/** 配置项（形状同 agy 1.5.18 的 configOptions） */
export function fakeConfigOptions(model = 'synthetic-pro', effort = 'high', mode = 'default'): Record<string, unknown>[] {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: [
        { value: 'synthetic-pro', name: 'Synthetic Pro' },
        { value: 'synthetic-flash', name: 'Synthetic Flash' },
        { value: 'synthetic-fixed', name: 'Synthetic Fixed' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: effort,
      options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
    },
    { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: [] },
  ];
}

/** session/new、session/resume、session/load 的合成应答（形状同 agy 1.5.18） */
export function fakeSessionResponse(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    modes: {
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'accept-edits', name: 'Accept edits' },
        { id: 'auto', name: 'Auto' },
        { id: 'plan', name: 'Plan' },
      ],
      currentModeId: 'default',
    },
    models: {
      availableModels: [
        { modelId: 'synthetic-pro-high', name: 'Synthetic Pro (High)' },
        { modelId: 'synthetic-pro-xhigh', name: 'Synthetic Pro (XHigh)' },
        { modelId: 'synthetic-pro-low', name: 'Synthetic Pro (Low)' },
        { modelId: 'synthetic-flash-low', name: 'Synthetic Flash (Low)' },
        { modelId: 'synthetic-flash-medium', name: 'Synthetic Flash (Medium)' },
        { modelId: 'synthetic-fixed', name: 'Synthetic Fixed' },
      ],
      currentModelId: 'synthetic-pro-high',
    },
    configOptions: fakeConfigOptions(),
    ...over,
  };
}
