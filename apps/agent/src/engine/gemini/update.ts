/**
 * Gemini（Antigravity CLI，`agy`）的版本检查：查官方发布清单上的最新版本（不安装），
 * 实际更新由 `agy update` 做（复用 ClaudeUpdater）。
 *
 * 发布清单地址来自官方安装脚本 `https://antigravity.google/cli/install.sh`：
 * `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/<platform>.json`
 * 返回 `{ version, url, sha512 }`。
 * 由 Homebrew / apt 安装时改问包管理器（见 package-install.ts）。
 * 自动检查节奏同 claude-latest.ts / codex update.ts（启动后约 30 秒、之后每 6 小时）。
 */
import { existsSync } from 'node:fs';
import { CLAUDE_LATEST_FIRST_DELAY_MS, CLAUDE_LATEST_INTERVAL_MS } from '../../app/claude-latest.ts';
import { installSummary, latestFromManager, type ManagerLatest, type PackageInstall } from '../../app/package-install.ts';
import type { EngineCheckOutcome } from '../codex/update.ts';

export const AGY_MANIFEST_BASE = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const FETCH_TIMEOUT_MS = 15_000;
const VERSION_RE = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

export interface GeminiLatest {
  version?: string;
  checkedAt?: number;
  error?: string;
  install?: { manager: string; command: string };
}

/** `1.5.18` / `agy 1.5.18` → `1.5.18`；认不出原样返回 */
export function geminiVersionNumber(line: string): string {
  return /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(line)?.[1] ?? line;
}

function detectLinuxMusl(): boolean {
  return existsSync('/lib/libc.musl-x86_64.so.1') || existsSync('/lib/libc.musl-aarch64.so.1');
}

/** 按官方 install.sh 规则映射发布清单平台名；不支持的平台返回 undefined */
export function agyManifestPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  isMusl: boolean = platform === 'linux' && detectLinuxMusl(),
): string | undefined {
  const mappedArch = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : undefined;
  if (mappedArch === undefined) return undefined;
  if (platform === 'darwin') return `darwin_${mappedArch}`;
  if (platform === 'linux') return isMusl ? `linux_${mappedArch}_musl` : `linux_${mappedArch}`;
  if (platform === 'win32') return `windows_${mappedArch}`;
  return undefined;
}

/** @throws 平台不支持 / 网络错误 / 超时 / 非 2xx / version 字段认不出 */
export async function fetchLatestGeminiVersion(
  options: { fetchImpl?: typeof fetch; manifestPlatform?: string; timeoutMs?: number } = {},
): Promise<string> {
  const manifestPlatform = options.manifestPlatform ?? agyManifestPlatform();
  if (manifestPlatform === undefined) throw new Error(`当前平台（${process.platform}/${process.arch}）没有 agy 发布清单`);
  const fetchImpl = options.fetchImpl ?? fetch;
  const res = await fetchImpl(`${AGY_MANIFEST_BASE}/${manifestPlatform}.json`, {
    headers: { accept: 'application/json', 'user-agent': 'trine-agent' },
    signal: AbortSignal.timeout(options.timeoutMs ?? FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`发布源返回 HTTP ${res.status}`);
  const body = (await res.json()) as { version?: unknown };
  const raw = typeof body.version === 'string' ? body.version.trim() : '';
  const match = VERSION_RE.exec(raw);
  if (match === null) throw new Error('发布源返回的版本号认不出');
  return match[1]!;
}

export class GeminiLatestChecker {
  readonly #fetch: typeof fetch | undefined;
  readonly #manifestPlatform: string | undefined;
  readonly #onChange: () => void;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  #state: GeminiLatest = {};
  #inflight: Promise<EngineCheckOutcome> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #disposed = false;
  readonly #detectInstall: (() => Promise<PackageInstall | undefined>) | undefined;
  readonly #managerLatest: (install: PackageInstall) => Promise<ManagerLatest>;
  readonly #onChecked: ((version: string) => void) | undefined;

  constructor(
    options: {
      fetchImpl?: typeof fetch;
      manifestPlatform?: string;
      onChange?: () => void;
      now?: () => number;
      log?: (line: string) => void;
      detectInstall?: () => Promise<PackageInstall | undefined>;
      managerLatest?: (install: PackageInstall) => Promise<ManagerLatest>;
      /** 查成功后（广播之后）调：自动更新据此判断要不要更新 */
      onChecked?: (version: string) => void;
    } = {},
  ) {
    this.#onChecked = options.onChecked;
    this.#detectInstall = options.detectInstall;
    this.#managerLatest = options.managerLatest ?? latestFromManager;
    this.#fetch = options.fetchImpl;
    this.#manifestPlatform = options.manifestPlatform;
    this.#onChange = options.onChange ?? (() => {});
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? (() => {});
  }

  get current(): GeminiLatest {
    return this.#state;
  }

  /** 启动时调一次：不等第一次检查，界面就能显示实际的更新命令 */
  async loadInstall(): Promise<void> {
    const install = installSummary(await this.#detectInstall?.().catch(() => undefined));
    if (install === undefined || this.#disposed) return;
    this.#state = { ...this.#state, install };
    this.#onChange();
  }

  /** 查一次；进行中则共用。不抛 */
  check(): Promise<EngineCheckOutcome> {
    this.#inflight ??= this.#run().finally(() => {
      this.#inflight = undefined;
    });
    return this.#inflight;
  }

  startAuto(firstDelayMs = CLAUDE_LATEST_FIRST_DELAY_MS, intervalMs = CLAUDE_LATEST_INTERVAL_MS): void {
    if (this.#disposed || this.#timer !== undefined) return;
    const tick = (delay: number): void => {
      this.#timer = setTimeout(() => {
        void this.check().finally(() => {
          if (!this.#disposed) tick(intervalMs);
        });
      }, delay);
      (this.#timer as { unref?: () => void }).unref?.();
    };
    tick(firstDelayMs);
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  async #run(): Promise<EngineCheckOutcome> {
    let outcome: EngineCheckOutcome;
    const packageInstall = await this.#detectInstall?.().catch(() => undefined);
    const install = installSummary(packageInstall);
    const withInstall = install === undefined ? {} : { install };
    try {
      const version =
        packageInstall === undefined
          ? await fetchLatestGeminiVersion({
              ...(this.#fetch === undefined ? {} : { fetchImpl: this.#fetch }),
              ...(this.#manifestPlatform === undefined ? {} : { manifestPlatform: this.#manifestPlatform }),
            })
          : (await this.#managerLatest(packageInstall)).version;
      outcome = { ok: true, version };
      this.#state = { version, checkedAt: this.#now(), ...withInstall };
    } catch (err) {
      const message = `检查 Gemini 最新版本失败：${err instanceof Error ? err.message : String(err)}`.slice(0, 300);
      outcome = { ok: false, message };
      this.#state = { ...this.#state, error: message, ...withInstall };
      this.#log(`[gemini] ${message}`);
    }
    if (!this.#disposed) this.#onChange();
    if (outcome.ok && !this.#disposed) this.#onChecked?.(outcome.version);
    return outcome;
  }
}
