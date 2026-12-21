/**
 * 输入法组合态判断（Safari/WebKit 必需）。
 *
 * 组合确认那一下 Safari 可能先给出 `isComposing: false`，但 keyCode 仍是 229
 * （WebKit bug 165004）；只查 isComposing 会把选词的 Enter 当成提交。
 */
export interface ImeKeyEventLike {
  nativeEvent?: { isComposing?: boolean; keyCode?: number } | undefined;
  isComposing?: boolean | undefined;
  keyCode?: number | undefined;
}

export function isImeConfirming(event: ImeKeyEventLike): boolean {
  const native = event.nativeEvent ?? event;
  return native.isComposing === true || native.keyCode === 229;
}
