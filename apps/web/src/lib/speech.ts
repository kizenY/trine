/**
 * 本地语音播报（扩展的 speak / speak.stop 效果，以及助手页的气泡朗读）。
 *
 * 用浏览器的 `window.speechSynthesis`，不联网、不上传文本；只在用户点击的手势里调用。
 * 文本先经 `toSpeech()` 去掉 Markdown / 代码 / URL 噪音，再按句切段逐段播，
 * 避免系统语音读长文中途断掉。音色优先 enhanced / premium / neural / Siri 的
 * zh-CN，其次 localService，最后普通 zh-CN；没有中文音色就用系统默认。
 *
 * 语速：效果里的 `rate` 优先；否则用 localStorage 里的 `trine.speak.rate`；再否则 1。
 * 同一段文字正在播时再次调用 = 停止（面板里的「朗读」按钮可以当开关）。
 */
import type { ExtSpeakEffect } from '@trine/core';
import { chunk, toSpeech } from './speech-text.ts';

export const DEFAULT_SPEAK_RATE = 1;
export const MIN_SPEAK_RATE = 0.5;
export const MAX_SPEAK_RATE = 2;
const RATE_KEY = 'trine.speak.rate';
export const VOICE_KEY = 'trine.speak.voice';
// iOS 会按系统语言本地化音色名（中文系统常见「增强/增强版/优质/高质」），
// voiceURI 里也会带 enhanced / premium 等标记。
const ENHANCED = /enhanced|premium|neural|siri|增强|优质|高质/i;

/** 只依赖用到的那几个成员，方便测试注入 */
export interface SpeechSynthesisLike {
  speaking: boolean;
  cancel(): void;
  speak(utterance: SpeechSynthesisUtterance): void;
  getVoices?(): SpeechSynthesisVoice[];
}

function synth(): SpeechSynthesisLike | undefined {
  const s = (globalThis as { speechSynthesis?: SpeechSynthesisLike }).speechSynthesis;
  return s !== undefined && typeof s.speak === 'function' ? s : undefined;
}

/** 浏览器有没有可用的语音合成（没有时不声明 speak 特性，agent 就不会下发这类动作） */
export function speechSupported(): boolean {
  return synth() !== undefined;
}

export function clampSpeakRate(rate: number): number {
  return Math.min(MAX_SPEAK_RATE, Math.max(MIN_SPEAK_RATE, rate));
}

/** 当前生效的语速：效果里给了就用效果里的，否则读本地设置 */
export function speakRate(effectRate?: number): number {
  if (effectRate !== undefined && Number.isFinite(effectRate)) return clampSpeakRate(effectRate);
  try {
    const stored = Number(globalThis.localStorage?.getItem(RATE_KEY));
    if (Number.isFinite(stored) && stored > 0) return clampSpeakRate(stored);
  } catch {
    // 隐私模式 / 禁用 storage：用默认值
  }
  return DEFAULT_SPEAK_RATE;
}

/** 本地设置语速（0.5–2）；面板里以后有设置入口时用 */
export function setSpeakRate(rate: number): void {
  try {
    globalThis.localStorage?.setItem(RATE_KEY, String(clampSpeakRate(rate)));
  } catch {
    // 存不了就算了
  }
}

function isChinese(lang: string | undefined): boolean {
  return /^zh([-_]|$)/i.test(lang ?? '');
}

function isChineseMainland(lang: string | undefined): boolean {
  return /^zh[-_]cn/i.test(lang ?? '');
}

export function isEnhancedVoice(voice: SpeechSynthesisVoice): boolean {
  return ENHANCED.test(`${voice.name} ${voice.voiceURI ?? ''}`);
}

/** 用 voiceURI 优先作为稳定标识，没有时退回名称 */
export function voiceId(voice: SpeechSynthesisVoice): string {
  return voice.voiceURI || voice.name;
}

export function chineseVoices(voices: readonly SpeechSynthesisVoice[]): SpeechSynthesisVoice[] {
  return voices.filter((voice) => isChinese(voice.lang));
}

/** 用户手动选择的音色 id；空字符串表示自动选最佳 */
export function selectedVoiceId(): string {
  try {
    return globalThis.localStorage?.getItem(VOICE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function setSelectedVoiceId(id: string | null): void {
  try {
    if (id === null || id === '') globalThis.localStorage?.removeItem(VOICE_KEY);
    else globalThis.localStorage?.setItem(VOICE_KEY, id);
  } catch {
    // 存不了就本次自动选
  }
}

/**
 * 选中文音色：优先 localService 的增强音色（zh-CN > 任意 zh），再云端增强，
 * 最后 zh-CN localService > zh-CN 普通 > zh-* localService > zh-* 普通。
 * 没有中文音色返回 undefined，交给系统默认。
 */
export function pickChineseVoice(voices: readonly SpeechSynthesisVoice[]): SpeechSynthesisVoice | undefined {
  const chinese = chineseVoices(voices);
  const mainland = chinese.filter((voice) => isChineseMainland(voice.lang));
  const localEnhanced = (list: readonly SpeechSynthesisVoice[]): SpeechSynthesisVoice | undefined =>
    list.find((voice) => voice.localService === true && isEnhancedVoice(voice));
  return (
    localEnhanced(mainland) ??
    localEnhanced(chinese) ??
    mainland.find(isEnhancedVoice) ??
    chinese.find(isEnhancedVoice) ??
    mainland.find((voice) => voice.localService) ??
    mainland[0] ??
    chinese.find((voice) => voice.localService) ??
    chinese[0]
  );
}

/** 播放时实际使用的音色：手动选择的中文音色优先，否则自动选最佳 */
export function resolveChineseVoice(
  voices: readonly SpeechSynthesisVoice[],
): SpeechSynthesisVoice | undefined {
  const chosen = selectedVoiceId();
  if (chosen !== '') {
    const matched = chineseVoices(voices).find((voice) => voiceId(voice) === chosen);
    if (matched !== undefined) return matched;
  }
  return pickChineseVoice(voices);
}

/** 当前浏览器报告的音色列表（iOS 可能首帧为空，等 voiceschanged） */
export function getSpeechVoices(): SpeechSynthesisVoice[] {
  try {
    return synth()?.getVoices?.() ?? [];
  } catch {
    return [];
  }
}

export type ChineseVoiceTier = 'enhanced' | 'standard' | 'none';

/**
 * 当前设备的中文音色档位。`standard` = 只有普通/默认中文音色（助手页据此提示
 * 去系统设置下载增强语音）；`none` = 连中文音色都没检测到。
 */
export function chineseVoiceTier(voices: readonly SpeechSynthesisVoice[] = synth()?.getVoices?.() ?? []): ChineseVoiceTier {
  const chinese = voices.filter((voice) => isChinese(voice.lang));
  if (chinese.length === 0) return 'none';
  return chinese.some(isEnhancedVoice) ? 'enhanced' : 'standard';
}

interface SpeechRun {
  /** 调用方传入的原始文本，用来判断「同一段再次点击」 */
  text: string;
  generation: number;
  finish: () => void;
}

let active: SpeechRun | null = null;
let generation = 0;

export interface SpeakOptions {
  /**
   * 真正播放失败时回调（系统音色缺失、引擎报错等）。
   * 手动停止 / 切换下一段不会触发——那种取消由 generation 过滤掉。
   */
  onError?: (message: string) => void;
}

/** 播报一段文字；同一段正在播时再次调用 = 停止。返回的 Promise 在播完 / 停止时结算 */
export function speak(effect: ExtSpeakEffect, options: SpeakOptions = {}): Promise<void> {
  const s = synth();
  const Utterance = (globalThis as { SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance }).SpeechSynthesisUtterance;
  const raw = effect.text.trim();
  if (s === undefined || typeof Utterance !== 'function' || raw === '') return Promise.resolve();
  if (active?.text === raw) {
    stopSpeech();
    return Promise.resolve();
  }
  stopSpeech();

  const clean = toSpeech(raw).trim();
  const parts = clean === '' ? [] : chunk(clean);
  if (parts.length === 0) return Promise.resolve();

  const gen = ++generation;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const run: SpeechRun = {
    text: raw,
    generation: gen,
    finish: () => {
      if (active?.generation === gen) active = null;
      resolveDone();
    },
  };
  active = run;

  const rate = speakRate(effect.rate);
  const voice = resolveChineseVoice(s.getVoices?.() ?? []);
  let index = 0;
  const next = (): void => {
    if (active !== run || gen !== generation) return;
    const part = parts[index++];
    if (part === undefined) {
      run.finish();
      return;
    }
    const utterance = new Utterance(part);
    utterance.lang = 'zh-CN';
    utterance.rate = rate;
    if (voice !== undefined) utterance.voice = voice;
    utterance.onend = next;
    utterance.onerror = () => {
      // 已经 stopSpeech / 切到下一段：这次 error 只是取消噪声，不提示
      if (active !== run || gen !== generation) return;
      run.finish();
      options.onError?.('语音播放失败');
    };
    s.speak(utterance);
  };
  next();
  return done;
}

/** 停止当前播报（含排队中的后续分段） */
export function stopSpeech(): void {
  generation++;
  const run = active;
  active = null;
  synth()?.cancel();
  run?.finish();
}
