export type KeyboardSubmitEvent = {
  key: string;
  code: string;
  keyCode: number;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing: boolean;
};

export type ReactOrNativeKeyboardEvent = {
  key: string;
  code: string;
  keyCode: number;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean };
};

export function toKeyboardSubmitEvent(event: ReactOrNativeKeyboardEvent): KeyboardSubmitEvent {
  return {
    key: event.key,
    code: event.code,
    keyCode: event.keyCode,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    altKey: event.altKey,
    shiftKey: event.shiftKey,
    isComposing: Boolean(event.nativeEvent ? event.nativeEvent.isComposing : event.isComposing),
  };
}

export function isEnterCode(code: string) {
  return code === 'Enter' || code === 'NumpadEnter';
}

export function isEnterKey(event: Pick<KeyboardSubmitEvent, 'key' | 'code' | 'keyCode'>): boolean {
  return (
    event.key === 'Enter' || event.key === '\n' || isEnterCode(event.code) || event.keyCode === 13
  );
}

export type ImeKeyboardEvent = {
  key: string;
  keyCode: number;
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean };
};

export function isImeCompositionEvent(event: ImeKeyboardEvent, composing = false): boolean {
  const isComposing = Boolean(
    event.nativeEvent ? event.nativeEvent.isComposing : event.isComposing
  );
  return composing || isComposing || event.keyCode === 229 || event.key === 'Process';
}

export type SubmitKeyIntent = 'none' | 'modifier' | 'enter';

export function resolveSubmitKeyIntent(
  event: KeyboardSubmitEvent,
  options: { enterSend: boolean; composing?: boolean }
): SubmitKeyIntent {
  if (!isEnterKey(event) || event.altKey || event.shiftKey) return 'none';
  if (event.ctrlKey || event.metaKey) return 'modifier';
  if (isImeCompositionEvent(event, options.composing)) return 'none';
  if (options.enterSend) return 'enter';
  return 'none';
}
