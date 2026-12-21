/**
 * 本地语音播报：中文 voice、语速设置、同一段再次点击 = 停止。
 * 注入一个假的 speechSynthesis / SpeechSynthesisUtterance，不依赖真实浏览器。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chineseVoiceTier,
  clampSpeakRate,
  DEFAULT_SPEAK_RATE,
  isEnhancedVoice,
  pickChineseVoice,
  resolveChineseVoice,
  selectedVoiceId,
  setSelectedVoiceId,
  setSpeakRate,
  speak,
  speakRate,
  speechSupported,
  stopSpeech,
  VOICE_KEY,
  voiceId,
} from './speech.ts';

interface Utterance {
  text: string;
  lang: string;
  rate: number;
  voice: { lang: string; name: string } | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
}

class FakeUtterance implements Utterance {
  lang = '';
  rate = 1;
  voice: { lang: string; name: string } | null = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly text: string) {}
}

class FakeSynth {
  speaking = false;
  cancelled = 0;
  utterances: FakeUtterance[] = [];
  voices: { lang: string; name: string }[] = [];
  cancel(): void {
    this.cancelled++;
    this.speaking = false;
  }
  speak(u: FakeUtterance): void {
    this.utterances.push(u);
    this.speaking = true;
  }
  getVoices(): { lang: string; name: string }[] {
    return this.voices;
  }
}

const descriptors = new Map<string, PropertyDescriptor | undefined>();

function install(name: string, value: unknown): void {
  if (!descriptors.has(name)) descriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

function restore(): void {
  for (const [name, desc] of descriptors) {
    if (desc === undefined) delete (globalThis as Record<string, unknown>)[name];
    else Object.defineProperty(globalThis, name, desc);
  }
  descriptors.clear();
}

function fakeStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => void data.delete(k),
    setItem: (k, v) => void data.set(k, v),
  } as Storage;
}

let synth: FakeSynth;

beforeEach(() => {
  stopSpeech();
  synth = new FakeSynth();
  install('speechSynthesis', synth);
  install('SpeechSynthesisUtterance', FakeUtterance);
  install('localStorage', fakeStorage());
});

afterEach(() => {
  stopSpeech();
  restore();
});

describe('speech', () => {
  test('检测浏览器支持', () => {
    expect(speechSupported()).toBe(true);
    delete (globalThis as { speechSynthesis?: unknown }).speechSynthesis;
    expect(speechSupported()).toBe(false);
  });

  test('播报：中文 voice、中文 lang、默认语速', () => {
    synth.voices = [{ lang: 'en-US', name: 'English' }, { lang: 'zh-CN', name: '中文' }];
    speak({ type: 'speak', text: '你好' });
    expect(synth.utterances).toHaveLength(1);
    const u = synth.utterances[0]!;
    expect(u.text).toBe('你好。');
    expect(u.lang).toBe('zh-CN');
    expect(u.rate).toBe(DEFAULT_SPEAK_RATE);
    expect(u.voice).toEqual({ lang: 'zh-CN', name: '中文' });
    expect(synth.speaking).toBe(true);
  });

  test('没有 zh-CN 时退到任意 zh-*；没有中文 voice 就不指定', () => {
    synth.voices = [{ lang: 'zh-TW', name: '繁體' }];
    speak({ type: 'speak', text: 'a' });
    expect(synth.utterances[0]!.voice).toEqual({ lang: 'zh-TW', name: '繁體' });
    synth.voices = [{ lang: 'en-US', name: 'English' }];
    speak({ type: 'speak', text: 'b' });
    expect(synth.utterances[1]!.voice).toBeNull();
  });

  test('同一段正在播：再次点击 = 停止，不再新起一段', () => {
    speak({ type: 'speak', text: '同一段' });
    speak({ type: 'speak', text: '同一段' });
    expect(synth.utterances).toHaveLength(1);
    // 第一次播之前先 cancel 一次；再次点击又 cancel 一次
    expect(synth.cancelled).toBe(2);
    expect(synth.speaking).toBe(false);
  });

  test('换一段：先 cancel 再播新的；stopSpeech 也 cancel', () => {
    speak({ type: 'speak', text: '第一段' });
    speak({ type: 'speak', text: '第二段' });
    // 每次 speak 前都 cancel 上一段
    expect(synth.cancelled).toBe(2);
    expect(synth.utterances.map((u) => u.text)).toEqual(['第一段。', '第二段。']);
    stopSpeech();
    expect(synth.cancelled).toBe(3);
    expect(synth.speaking).toBe(false);
  });

  test('语速：效果里的优先；否则读 localStorage；都可限制在 0.5–2', () => {
    speak({ type: 'speak', text: 'a', rate: 1.4 });
    expect(synth.utterances[0]!.rate).toBe(1.4);
    setSpeakRate(0.8);
    expect(speakRate()).toBe(0.8);
    speak({ type: 'speak', text: 'b' });
    expect(synth.utterances[1]!.rate).toBe(0.8);
    expect(clampSpeakRate(0.1)).toBe(0.5);
    expect(clampSpeakRate(9)).toBe(2);
  });

  test('空格 / 空文本不播；utterance 结束回调后可以重播同一段', () => {
    speak({ type: 'speak', text: '   ' });
    expect(synth.utterances).toHaveLength(0);
    speak({ type: 'speak', text: 'x' });
    synth.speaking = false;
    synth.utterances[0]!.onend?.();
    speak({ type: 'speak', text: 'x' });
    expect(synth.utterances).toHaveLength(2);
  });

  test('先清洗 Markdown，再分段播：长文按句拆成多段，onend 推进', () => {
    speak({ type: 'speak', text: '**你好**' });
    expect(synth.utterances[0]!.text).toBe('你好。');

    const long = `${'甲'.repeat(90)}。${'乙'.repeat(90)}。`;
    speak({ type: 'speak', text: long });
    // 上一段没结束前只投递第一段
    const first = synth.utterances.at(-1)!;
    expect(first.text.length).toBeLessThanOrEqual(160);
    first.onend?.();
    const second = synth.utterances.at(-1)!;
    expect(second).not.toBe(first);
    expect(second.text).toContain('乙');
  });

  test('音色优先 enhanced/premium/neural/Siri，其次 localService；能给出档位', () => {
    const voices = [
      { lang: 'zh-CN', name: '默认中文', localService: true },
      { lang: 'zh-CN', name: 'Ting-Ting (Enhanced)', localService: false },
      { lang: 'en-US', name: 'English', localService: true },
    ] as unknown as SpeechSynthesisVoice[];
    expect(pickChineseVoice(voices)?.name).toBe('Ting-Ting (Enhanced)');
    expect(chineseVoiceTier(voices)).toBe('enhanced');

    const local = [
      { lang: 'zh-CN', name: '云端音色', localService: false },
      { lang: 'zh-CN', name: '本地音色', localService: true },
    ] as unknown as SpeechSynthesisVoice[];
    expect(pickChineseVoice(local)?.name).toBe('本地音色');
    expect(chineseVoiceTier(local)).toBe('standard');
    expect(chineseVoiceTier([])).toBe('none');
  });

  test('iOS 本地化增强音色名与 voiceURI 标记；localService 的增强音色优先', () => {
    const localized = [
      { lang: 'zh-CN', name: '中文（增强）', localService: true, voiceURI: 'a' },
      { lang: 'zh-CN', name: '普通话（增强版）', localService: true, voiceURI: 'b' },
      { lang: 'zh-CN', name: '优质普通话', localService: true, voiceURI: 'c' },
      { lang: 'zh-CN', name: '高质普通话', localService: true, voiceURI: 'd' },
      { lang: 'zh-CN', name: 'Siri 语音', localService: true, voiceURI: 'e' },
    ] as unknown as SpeechSynthesisVoice[];
    for (const voice of localized) expect(isEnhancedVoice(voice)).toBe(true);
    expect(chineseVoiceTier(localized)).toBe('enhanced');

    // 名称没有关键词，但 voiceURI 带标记
    const byUri = {
      lang: 'zh-CN',
      name: 'Ting-Ting',
      localService: true,
      voiceURI: 'com.apple.voice.enhanced.zh-CN.Ting-Ting',
    } as unknown as SpeechSynthesisVoice;
    expect(isEnhancedVoice(byUri)).toBe(true);

    // 云端增强排在本机增强之后
    const mixed = [
      { lang: 'zh-CN', name: '中文（增强）', localService: false, voiceURI: 'cloud' },
      { lang: 'zh-CN', name: '普通普通话', localService: true, voiceURI: 'std' },
      { lang: 'zh-CN', name: '高质量', localService: true, voiceURI: 'local-premium' },
    ] as unknown as SpeechSynthesisVoice[];
    expect(pickChineseVoice(mixed)?.name).toBe('高质量');
  });

  test('音色选择：默认自动最佳，手动选择持久化并在播放时使用', () => {
    const voices = [
      { lang: 'zh-CN', name: '普通普通话', localService: true, voiceURI: 'zh-std' },
      { lang: 'zh-CN', name: '中文（增强）', localService: true, voiceURI: 'zh-enhanced' },
    ] as unknown as SpeechSynthesisVoice[];
    synth.voices = voices as unknown as { lang: string; name: string }[];
    expect(resolveChineseVoice(voices)?.name).toBe('中文（增强）');

    const pick = voices[0]!;
    setSelectedVoiceId(voiceId(pick));
    expect(selectedVoiceId()).toBe('zh-std');
    expect(localStorage.getItem(VOICE_KEY)).toBe('zh-std');
    expect(resolveChineseVoice(voices)?.name).toBe('普通普通话');

    speak({ type: 'speak', text: '用选中的音色' });
    expect(synth.utterances.at(-1)!.voice).toEqual(pick);

    // 存了不存在的音色时回退自动最佳
    setSelectedVoiceId('missing');
    expect(resolveChineseVoice(voices)?.name).toBe('中文（增强）');
    setSelectedVoiceId(null);
    expect(selectedVoiceId()).toBe('');
  });
});
