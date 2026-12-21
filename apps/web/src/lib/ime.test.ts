import { describe, expect, test } from 'bun:test';
import { isImeConfirming } from './ime.ts';

describe('isImeConfirming', () => {
  test('组合中（isComposing）或 WebKit keyCode 229 都算选词确认', () => {
    expect(isImeConfirming({ nativeEvent: { isComposing: true, keyCode: 13 } })).toBe(true);
    expect(isImeConfirming({ nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
    expect(isImeConfirming({ nativeEvent: { isComposing: true, keyCode: 229 } })).toBe(true);
    expect(isImeConfirming({ nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
    expect(isImeConfirming({ nativeEvent: {} })).toBe(false);
    // 也接受直接传入的原生事件形状
    expect(isImeConfirming({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeConfirming({ isComposing: false, keyCode: 13 })).toBe(false);
  });
});
