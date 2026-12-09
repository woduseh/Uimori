import {
  type CompositionEvent,
  type FocusEvent,
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useRef,
} from 'react';
import {
  isImeCompositionEvent,
  resolveSubmitKeyIntent,
  toKeyboardSubmitEvent,
} from '../lib/keyboard-submit.js';

export function useTextareaSubmit({
  ref,
  enterSend = false,
  disabled = false,
  readOnly = false,
  resetKey,
  onSubmit,
  onKeyDown,
  onCompositionStart,
  onCompositionEnd,
  onBlur,
}: {
  ref: RefObject<HTMLTextAreaElement | null>;
  enterSend?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  resetKey?: string;
  onSubmit: (value: string) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onCompositionStart?: (event: CompositionEvent<HTMLTextAreaElement>) => void;
  onCompositionEnd?: (event: CompositionEvent<HTMLTextAreaElement>) => void;
  onBlur?: (event: FocusEvent<HTMLTextAreaElement>) => void;
}) {
  const composingRef = useRef(false);
  const pendingTimerRef = useRef<number | null>(null);
  const latestRef = useRef({ onSubmit, disabled, readOnly });
  latestRef.current = { onSubmit, disabled, readOnly };

  const clearPending = () => {
    if (pendingTimerRef.current !== null) {
      window.clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = null;
    }
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: Reset composition state and pending IME submit when switching chats or scopes.
  useEffect(() => {
    composingRef.current = false;
    clearPending();
    return clearPending;
  }, [resetKey]);

  return {
    onCompositionStart(event: CompositionEvent<HTMLTextAreaElement>) {
      composingRef.current = true;
      onCompositionStart?.(event);
    },
    onCompositionEnd(event: CompositionEvent<HTMLTextAreaElement>) {
      composingRef.current = false;
      onCompositionEnd?.(event);
    },
    onBlur(event: FocusEvent<HTMLTextAreaElement>) {
      composingRef.current = false;
      onBlur?.(event);
    },
    onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
      onKeyDown?.(event);
      if (event.defaultPrevented || disabled || readOnly) return;
      const keyEvent = toKeyboardSubmitEvent(event);
      const intent = resolveSubmitKeyIntent(keyEvent, {
        enterSend,
        composing: composingRef.current,
      });
      if (intent === 'none') return;
      event.preventDefault();
      // Defer one tick during IME composition so the textarea holds the finalized text before submit.
      if (intent === 'modifier' && isImeCompositionEvent(keyEvent, composingRef.current)) {
        if (pendingTimerRef.current !== null) return;
        const fallbackValue = event.currentTarget.value;
        pendingTimerRef.current = window.setTimeout(() => {
          pendingTimerRef.current = null;
          const {
            onSubmit: submit,
            disabled: isDisabled,
            readOnly: isReadOnly,
          } = latestRef.current;
          if (isDisabled || isReadOnly) return;
          const node = ref.current;
          if (node && (node.disabled || node.readOnly)) return;
          submit(node ? node.value : fallbackValue);
        }, 0);
        return;
      }
      onSubmit(event.currentTarget.value);
    },
  };
}
