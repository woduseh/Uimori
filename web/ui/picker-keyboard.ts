import type { KeyboardEvent } from 'react';
import { isImeCompositionEvent } from '../lib/keyboard-submit.js';

function isInputElement(target: EventTarget | null): boolean {
  if (typeof HTMLInputElement !== 'undefined' && target instanceof HTMLInputElement) return true;
  return (
    typeof target === 'object' &&
    target !== null &&
    'tagName' in target &&
    String((target as { tagName?: unknown }).tagName).toUpperCase() === 'INPUT'
  );
}

export function movePickerChoiceFocus(
  event: KeyboardEvent<HTMLElement>,
  container: ParentNode | null,
  choiceSelector: string
): boolean {
  if (isImeCompositionEvent(event)) return false;
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return false;
  if (isInputElement(event.target) && (event.key === 'Home' || event.key === 'End')) return false;
  const selector = choiceSelector.includes(':disabled')
    ? choiceSelector
    : `${choiceSelector}:not(:disabled)`;
  const buttons = [...(container?.querySelectorAll<HTMLButtonElement>(selector) ?? [])];
  if (!buttons.length) return false;
  event.preventDefault();
  event.stopPropagation();
  const activeElement = typeof document !== 'undefined' ? document.activeElement : null;
  const index = buttons.indexOf(activeElement as HTMLButtonElement);
  const next =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? buttons.length - 1
        : event.key === 'ArrowDown'
          ? (index + 1) % buttons.length
          : index <= 0
            ? buttons.length - 1
            : index - 1;
  buttons[next]?.focus();
  return true;
}
