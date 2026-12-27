import { parseDeclarativeElementActions } from '../../../core/work-state-actions.js';
import type { createCustomViewActions, CustomViewInteraction } from './custom-view-actions.js';
import { dispatchWorkAudioCommand } from './work-audio-events.js';

const ACTION_ATTR_SELECTOR = [
  '[data-ui-script]',
  '[data-ui-sfx]',
  '[data-ui-open-modal]',
  '[data-ui-close-modal]',
  '[data-ui-tab]',
  '[data-ui-open-dock]',
  '[data-ui-close-dock]',
  '[data-ui-toggle-dock]',
  '[data-ui-reset-drag]',
].join(',');

const HOVER_SFX_COOLDOWN_MS = 60;
const FORBIDDEN_FORM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function readElementDatasetMap(el: Element): Record<string, string> {
  const map: Record<string, string> = {};
  for (const attr of Array.from(el.attributes)) {
    if (!attr.name.toLowerCase().startsWith('data-')) continue;
    const key = attr.name
      .slice(5)
      .toLowerCase()
      .replace(/-([a-z0-9])/gu, (_, ch: string) => ch.toUpperCase());
    if (!FORBIDDEN_FORM_KEYS.has(key)) {
      map[key] = attr.value;
    }
  }
  return map;
}

function runsOnChange(
  target: Element
): target is HTMLSelectElement | HTMLTextAreaElement | HTMLInputElement {
  return (
    target instanceof HTMLSelectElement ||
    target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLInputElement &&
      target.type !== 'button' &&
      target.type !== 'submit' &&
      target.type !== 'checkbox' &&
      target.type !== 'radio')
  );
}

function readFormValues(form: HTMLFormElement) {
  const formData = new FormData(form);
  const patch: Record<string, string | number | boolean> = {};
  for (const [key, rawVal] of formData.entries()) {
    if (
      typeof rawVal !== 'string' ||
      !/^[A-Za-z0-9_.-]{1,100}$/u.test(key) ||
      FORBIDDEN_FORM_KEYS.has(key)
    ) {
      continue;
    }
    const trimmed = rawVal.trim();
    if (trimmed === 'true') patch[key] = true;
    else if (trimmed === 'false') patch[key] = false;
    else if (trimmed !== '' && Number.isFinite(Number(trimmed))) patch[key] = Number(trimmed);
    else patch[key] = rawVal;
  }
  return patch;
}

export function attachCustomViewEvents(
  root: HTMLElement,
  actions: ReturnType<typeof createCustomViewActions>,
  chatId: string | undefined,
  current: () => CustomViewInteraction,
  resetDrag: () => void
) {
  const controller = new AbortController();
  const { signal } = controller;
  let pointerDownDialog: HTMLDialogElement | null = null;
  let lastHoverSfxEl: Element | null = null;
  let lastMicroSfxAt = 0;

  function dispatch(target: Element, value?: string, form?: Record<string, unknown>) {
    const dataset = readElementDatasetMap(target);
    const payload = dataset.uiPayload;
    const parsed = parseDeclarativeElementActions(
      value !== undefined && payload?.includes('$value')
        ? { ...dataset, uiPayload: payload.replaceAll('$value', () => value) }
        : dataset
    );
    if (!parsed.length) return false;
    void actions.run(parsed, { dataset, ...(form ? { form } : {}) });
    return true;
  }

  function triggerMicroSfx(track: string | null) {
    const trimmed = track?.trim();
    if (!trimmed) return;
    const now = performance.now();
    if (now - lastMicroSfxAt < HOVER_SFX_COOLDOWN_MS) return;
    lastMicroSfxAt = now;
    dispatchWorkAudioCommand({ type: 'playSfx', chatId, track: trimmed });
  }

  root.addEventListener(
    'pointerover',
    (event) => {
      if (current().disableBotAssets) return;
      const target =
        event.target instanceof Element ? event.target.closest('[data-ui-hover-sfx]') : null;
      if (target === lastHoverSfxEl) return;
      lastHoverSfxEl = target;
      if (target) triggerMicroSfx(target.getAttribute('data-ui-hover-sfx'));
    },
    { signal }
  );

  root.addEventListener(
    'pointerleave',
    () => {
      lastHoverSfxEl = null;
    },
    { signal }
  );

  root.addEventListener(
    'focusin',
    (event) => {
      if (current().disableBotAssets) return;
      const target =
        event.target instanceof Element ? event.target.closest('[data-ui-focus-sfx]') : null;
      if (target) triggerMicroSfx(target.getAttribute('data-ui-focus-sfx'));
    },
    { signal }
  );

  root.addEventListener(
    'pointerdown',
    (event) => {
      pointerDownDialog = event.target instanceof HTMLDialogElement ? event.target : null;
    },
    { signal }
  );

  root.addEventListener(
    'close',
    (event) => {
      if (event.target instanceof HTMLDialogElement) {
        const id = event.target.getAttribute('data-ui-modal');
        if (id) actions.dialogClosed(id);
      }
    },
    { capture: true, signal }
  );

  root.addEventListener(
    'click',
    (event) => {
      for (const target of event.composedPath()) {
        if (target === root) break;
        if (!(target instanceof Element)) continue;
        if (target.localName.toLowerCase() === 'a') {
          const href = target.getAttribute('href') ?? target.getAttribute('xlink:href') ?? '';
          if (!href.startsWith('#')) {
            event.preventDefault();
          }
        }
        if (
          target instanceof HTMLDialogElement &&
          event.target === target &&
          pointerDownDialog === target
        ) {
          const closedBy = target.getAttribute('closedby')?.trim().toLowerCase();
          const rect = target.getBoundingClientRect();
          const inside =
            event.clientX >= rect.left &&
            event.clientX <= rect.right &&
            event.clientY >= rect.top &&
            event.clientY <= rect.bottom;
          if (!inside) {
            if (closedBy !== 'none' && closedBy !== 'closerequest') {
              const modalId = target.getAttribute('data-ui-modal');
              void actions.run([{ type: 'closeModal', ...(modalId ? { modalId } : {}) }]);
            }
            return;
          }
        }
        if (!target.matches(ACTION_ATTR_SELECTOR)) continue;
        // Form declarative actions run exclusively on submit with FormData, never on inner clicks.
        if (target instanceof HTMLFormElement) continue;
        if (target.hasAttribute('data-ui-reset-drag')) {
          event.preventDefault();
          resetDrag();
          return;
        }
        if (
          (target instanceof HTMLButtonElement || target instanceof HTMLInputElement) &&
          target.disabled
        ) {
          return;
        }
        if (runsOnChange(target)) continue;
        const toggle =
          target instanceof HTMLInputElement &&
          (target.type === 'checkbox' || target.type === 'radio');
        const value = toggle
          ? target.type === 'checkbox'
            ? String(target.checked)
            : target.value
          : undefined;
        if (dispatch(target, value)) {
          if (!toggle) event.preventDefault();
          return;
        }
      }
    },
    { signal }
  );

  root.addEventListener(
    'change',
    (event) => {
      const target = event.target;
      if (
        target instanceof Element &&
        runsOnChange(target) &&
        target.matches(ACTION_ATTR_SELECTOR)
      ) {
        dispatch(target, target.value);
      }
    },
    { signal }
  );

  root.addEventListener(
    'submit',
    (event) => {
      const form = event.target;
      if (
        !(form instanceof HTMLFormElement) ||
        form.getAttribute('method')?.toLowerCase() === 'dialog'
      )
        return;
      event.preventDefault();
      dispatch(form, undefined, readFormValues(form));
    },
    { signal }
  );

  return () => controller.abort();
}
