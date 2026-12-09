import { describe, expect, test } from 'vitest';
import {
  isEnterKey,
  isImeCompositionEvent,
  resolveSubmitKeyIntent,
  toKeyboardSubmitEvent,
  type KeyboardSubmitEvent,
} from '../web/lib/keyboard-submit.js';

function keyEvent(overrides: Partial<KeyboardSubmitEvent> = {}): KeyboardSubmitEvent {
  return {
    key: 'Enter',
    code: 'Enter',
    keyCode: 13,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    ...overrides,
  };
}

describe('keyboard-submit', () => {
  test('matches standard Enter, NumpadEnter, newline key, and IME Process Enter by code', () => {
    expect(isEnterKey(keyEvent())).toBe(true);
    expect(isEnterKey(keyEvent({ code: 'NumpadEnter' }))).toBe(true);
    expect(isEnterKey(keyEvent({ key: '\n', code: '', keyCode: 10 }))).toBe(true);
    expect(isEnterKey(keyEvent({ key: 'Process', code: 'Enter', keyCode: 229 }))).toBe(true);
    expect(isEnterKey(keyEvent({ key: 'Process', code: 'NumpadEnter', keyCode: 229 }))).toBe(true);
    expect(isEnterKey(keyEvent({ key: 'a', code: 'KeyA', keyCode: 65 }))).toBe(false);
  });

  test('allows Ctrl/Cmd+Enter submission even during Korean IME composition or stuck composing state', () => {
    expect(
      resolveSubmitKeyIntent(
        keyEvent({
          key: 'Process',
          code: 'Enter',
          keyCode: 229,
          ctrlKey: true,
          isComposing: true,
        }),
        { enterSend: false, composing: true }
      )
    ).toBe('modifier');

    expect(
      resolveSubmitKeyIntent(
        keyEvent({
          key: 'Enter',
          code: 'NumpadEnter',
          keyCode: 229,
          metaKey: true,
          isComposing: true,
        }),
        { enterSend: false, composing: true }
      )
    ).toBe('modifier');

    expect(
      resolveSubmitKeyIntent(
        keyEvent({
          key: '\n',
          code: 'Enter',
          keyCode: 10,
          ctrlKey: true,
        }),
        { enterSend: false, composing: true }
      )
    ).toBe('modifier');
  });

  test('suppresses bare Enter during IME composition and Safari keyCode 229 fallback', () => {
    expect(
      resolveSubmitKeyIntent(
        keyEvent({
          key: 'Process',
          code: 'Enter',
          keyCode: 229,
          isComposing: true,
        }),
        { enterSend: true, composing: true }
      )
    ).toBe('none');

    // Safari WebKit 165004: compositionend fires before confirming Enter keydown, leaving keyCode === 229
    expect(
      resolveSubmitKeyIntent(
        keyEvent({
          key: 'Enter',
          code: 'Enter',
          keyCode: 229,
          isComposing: false,
        }),
        { enterSend: true, composing: false }
      )
    ).toBe('none');

    expect(resolveSubmitKeyIntent(keyEvent(), { enterSend: true, composing: true })).toBe('none');
  });

  test('respects enterSend, Shift+Enter newline, and Alt modifier exclusion', () => {
    expect(resolveSubmitKeyIntent(keyEvent(), { enterSend: true })).toBe('enter');
    expect(resolveSubmitKeyIntent(keyEvent({ shiftKey: true }), { enterSend: true })).toBe('none');
    expect(resolveSubmitKeyIntent(keyEvent(), { enterSend: false })).toBe('none');
    expect(resolveSubmitKeyIntent(keyEvent({ altKey: true }), { enterSend: true })).toBe('none');
    expect(
      resolveSubmitKeyIntent(keyEvent({ ctrlKey: true, altKey: true }), { enterSend: false })
    ).toBe('none');
  });

  test('reads nativeEvent.isComposing from React-like synthetic events', () => {
    const synthetic = toKeyboardSubmitEvent({
      key: 'Process',
      code: 'Enter',
      keyCode: 229,
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      nativeEvent: { isComposing: true },
    });
    expect(synthetic.isComposing).toBe(true);
    expect(isImeCompositionEvent(synthetic)).toBe(true);
  });
});
