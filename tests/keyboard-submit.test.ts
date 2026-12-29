import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  isEnterKey,
  isImeCompositionEvent,
  resolveSubmitKeyIntent,
  toKeyboardSubmitEvent,
  type KeyboardSubmitEvent,
} from '../web/lib/keyboard-submit.js';
import {
  defaultShortcutBindings,
  parseShortcutOverrides,
  validateShortcutBinding,
} from '../web/lib/shortcut-bindings.js';
import { movePickerChoiceFocus } from '../web/ui/picker-keyboard.js';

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

  test.each(['Enter', 'NumpadEnter'])('keeps modified %s commands distinct from submit', (code) => {
    const bindings = defaultShortcutBindings();
    const submit = { code, mod: true };
    const command = { ...submit, shift: true };
    expect(validateShortcutBinding('palette.open', submit, bindings)).toEqual({
      ok: false,
      reason: 'submit-reserved',
    });
    expect(validateShortcutBinding('palette.open', command, bindings)).toEqual({ ok: true });
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      for (const enterSend of [true, false]) {
        const event = keyEvent({ ...modifier, code, shiftKey: true });
        expect(resolveSubmitKeyIntent(event, { enterSend })).toBe('none');
        expect(resolveSubmitKeyIntent(event, { enterSend, composing: true })).toBe('none');
      }
    }
    const restored = parseShortcutOverrides(
      JSON.stringify({
        'palette.open': bindings['navigation.toggle'],
        'navigation.toggle': bindings['settings.open'],
        'settings.open': submit,
        'editor.save': command,
      })
    );
    expect(restored).toEqual({ ...bindings, 'editor.save': command });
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

  test('detects IME composition directly on React synthetic, native, and KeyboardSubmitEvent inputs', () => {
    expect(
      isImeCompositionEvent({
        key: 'ArrowDown',
        keyCode: 40,
        nativeEvent: { isComposing: true },
      })
    ).toBe(true);

    expect(
      isImeCompositionEvent({
        key: 'ArrowDown',
        keyCode: 40,
        nativeEvent: { isComposing: false },
      })
    ).toBe(false);

    // Safari WebKit 165004: nativeEvent.isComposing is false on confirming Enter, keyCode is 229
    expect(
      isImeCompositionEvent({
        key: 'Enter',
        keyCode: 229,
        nativeEvent: { isComposing: false },
      })
    ).toBe(true);

    expect(
      isImeCompositionEvent({
        key: 'Process',
        keyCode: 0,
        isComposing: false,
      })
    ).toBe(true);

    expect(
      isImeCompositionEvent({
        key: 'Escape',
        keyCode: 27,
        isComposing: true,
      })
    ).toBe(true);

    expect(
      isImeCompositionEvent(
        {
          key: 'Escape',
          keyCode: 27,
          nativeEvent: { isComposing: false },
        },
        true
      )
    ).toBe(true);

    expect(isImeCompositionEvent(keyEvent())).toBe(false);
  });
});

describe('movePickerChoiceFocus', () => {
  const originalDocument = globalThis.document;

  afterEach(() => {
    Object.defineProperty(globalThis, 'document', {
      value: originalDocument,
      configurable: true,
      writable: true,
    });
  });

  function createPickerFixture() {
    let activeElement: unknown = null;
    const buttons = [0, 1, 2].map((index) => {
      const button = {
        index,
        focus: vi.fn(() => {
          activeElement = button;
        }),
      };
      return button;
    });

    Object.defineProperty(globalThis, 'document', {
      value: {
        get activeElement() {
          return activeElement;
        },
      },
      configurable: true,
      writable: true,
    });

    const querySelectorAll = vi.fn(() => buttons);
    const container = { querySelectorAll } as unknown as ParentNode;

    return {
      buttons,
      container,
      querySelectorAll,
      setActive(node: unknown) {
        activeElement = node;
      },
    };
  }

  function createReactKeyEvent(overrides: {
    key: string;
    keyCode?: number;
    isComposing?: boolean;
    target?: unknown;
  }) {
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    const event = {
      key: overrides.key,
      keyCode: overrides.keyCode ?? 0,
      target: overrides.target ?? { tagName: 'BUTTON' },
      nativeEvent: { isComposing: overrides.isComposing ?? false },
      preventDefault,
      stopPropagation,
    } as unknown as ReactKeyboardEvent<HTMLElement>;
    return { event, preventDefault, stopPropagation };
  }

  test('ignores navigation keys during active IME composition (isComposing, keyCode 229, Process)', () => {
    const { buttons, container, querySelectorAll } = createPickerFixture();

    for (const overrides of [
      { key: 'ArrowDown', keyCode: 40, isComposing: true },
      { key: 'ArrowUp', keyCode: 229, isComposing: false },
      { key: 'Process', keyCode: 0, isComposing: false },
    ]) {
      const { event, preventDefault, stopPropagation } = createReactKeyEvent({
        ...overrides,
        target: { tagName: 'INPUT' },
      });
      expect(movePickerChoiceFocus(event, container, '[data-model-choice]')).toBe(false);
      expect(preventDefault).not.toHaveBeenCalled();
      expect(stopPropagation).not.toHaveBeenCalled();
    }

    expect(querySelectorAll).not.toHaveBeenCalled();
    for (const button of buttons) {
      expect(button.focus).not.toHaveBeenCalled();
    }
  });

  test('preserves Home and End cursor movement inside input elements', () => {
    const { buttons, container } = createPickerFixture();

    for (const key of ['Home', 'End']) {
      const { event, preventDefault, stopPropagation } = createReactKeyEvent({
        key,
        target: { tagName: 'INPUT' },
      });
      expect(movePickerChoiceFocus(event, container, '[data-model-choice]')).toBe(false);
      expect(preventDefault).not.toHaveBeenCalled();
      expect(stopPropagation).not.toHaveBeenCalled();
    }

    for (const button of buttons) {
      expect(button.focus).not.toHaveBeenCalled();
    }
  });

  test('cycles focus across enabled picker choices with ArrowDown, ArrowUp, Home, and End', () => {
    const { buttons, container, querySelectorAll, setActive } = createPickerFixture();
    const input = { tagName: 'INPUT' };
    setActive(input);

    // ArrowDown from search input focuses first button
    const down1 = createReactKeyEvent({ key: 'ArrowDown', keyCode: 40, target: input });
    expect(movePickerChoiceFocus(down1.event, container, '[data-model-choice]')).toBe(true);
    expect(querySelectorAll).toHaveBeenCalledWith('[data-model-choice]:not(:disabled)');
    expect(down1.preventDefault).toHaveBeenCalledTimes(1);
    expect(down1.stopPropagation).toHaveBeenCalledTimes(1);
    expect(buttons[0]?.focus).toHaveBeenCalledTimes(1);

    // ArrowDown moves to second button
    const down2 = createReactKeyEvent({ key: 'ArrowDown', keyCode: 40 });
    expect(movePickerChoiceFocus(down2.event, container, '[data-model-choice]')).toBe(true);
    expect(buttons[1]?.focus).toHaveBeenCalledTimes(1);

    // End moves to last button
    const endKey = createReactKeyEvent({ key: 'End', keyCode: 35 });
    expect(movePickerChoiceFocus(endKey.event, container, '[data-model-choice]')).toBe(true);
    expect(buttons[2]?.focus).toHaveBeenCalledTimes(1);

    // ArrowDown wraps to first button
    const downWrap = createReactKeyEvent({ key: 'ArrowDown', keyCode: 40 });
    expect(movePickerChoiceFocus(downWrap.event, container, '[data-model-choice]')).toBe(true);
    expect(buttons[0]?.focus).toHaveBeenCalledTimes(2);

    // ArrowUp wraps to last button
    const upWrap = createReactKeyEvent({ key: 'ArrowUp', keyCode: 38 });
    expect(movePickerChoiceFocus(upWrap.event, container, '[data-model-choice]')).toBe(true);
    expect(buttons[2]?.focus).toHaveBeenCalledTimes(2);

    // Home moves to first button
    const homeKey = createReactKeyEvent({ key: 'Home', keyCode: 36 });
    expect(movePickerChoiceFocus(homeKey.event, container, '[data-model-choice]')).toBe(true);
    expect(buttons[0]?.focus).toHaveBeenCalledTimes(3);
  });

  test('ignores unrelated keys and empty containers', () => {
    const { container } = createPickerFixture();
    const enterKey = createReactKeyEvent({ key: 'Enter', keyCode: 13 });
    expect(movePickerChoiceFocus(enterKey.event, container, '[data-model-choice]')).toBe(false);
    expect(enterKey.preventDefault).not.toHaveBeenCalled();

    const downKey = createReactKeyEvent({ key: 'ArrowDown', keyCode: 40 });
    expect(movePickerChoiceFocus(downKey.event, null, '[data-model-choice]')).toBe(false);
    expect(downKey.preventDefault).not.toHaveBeenCalled();
  });
});
