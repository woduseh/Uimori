import { useEffect, useEffectEvent } from 'react';
import { resolveShortcut, shortcutActions } from '../lib/shortcut-bindings.js';
import {
  areShortcutsEnabled,
  findShortcutRegistration,
  getCurrentShortcutBindings,
  isShortcutCapturing,
  type ShortcutRegistrationEntry,
} from '../lib/shortcuts.js';
import { useTransientNotice } from './TransientNotice.js';

const repeatWindowMs = 2000;

const keyboardOverlayOpen = () =>
  !!document.querySelector(
    'dialog:modal, details.action-menu[open], [aria-modal="true"]:not([hidden]), [data-keyboard-overlay]'
  );

export function ShortcutKeys() {
  const notify = useTransientNotice();
  const showNotice = useEffectEvent(notify);
  useEffect(() => {
    let overlayClosedAt = Number.NEGATIVE_INFINITY;
    let armed: { entry: ShortcutRegistrationEntry; at: number; dismiss?: () => void } | null = null;
    const disarm = () => {
      if (!armed) return;
      armed.dismiss?.();
      delete armed.entry.clearConfirmation;
      armed = null;
    };
    const own = new WeakSet<Event>();
    const overlayClosed = () => {
      overlayClosedAt = performance.now();
      disarm();
    };
    const closed = (event: Event) => {
      if (event.target instanceof HTMLDialogElement) overlayClosed();
    };
    const toggled = (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLDetailsElement && target.matches('.action-menu') && !target.open)
        overlayClosed();
    };
    const watch = (event: Event) => {
      if (keyboardOverlayOpen()) overlayClosed();
      else if (event instanceof KeyboardEvent && event.key === 'Escape')
        setTimeout(() => {
          if (event.defaultPrevented && !own.has(event)) overlayClosed();
        });
    };
    const keydown = (event: KeyboardEvent) => {
      if (isShortcutCapturing()) return;
      const now = performance.now();
      const action = resolveShortcut(getCurrentShortcutBindings(), event, {
        enabled: areShortcutsEnabled(),
        overlayOpen: keyboardOverlayOpen(),
        sinceOverlayClosedMs: now - overlayClosedAt,
      });
      if (!action) return;
      const target = event.target instanceof Element ? event.target : null;
      const entry = findShortcutRegistration(action, target);
      if (!entry) return;
      const registration = entry.registration.current;
      if (shortcutActions[action].when.confirmByRepeat) {
        if (registration.ready && !registration.ready()) {
          disarm();
          return;
        }
        own.add(event);
        event.preventDefault();
        if (event.repeat) return;
        const confirmed = armed?.entry === entry && now - armed.at <= repeatWindowMs;
        disarm();
        if (confirmed) registration.run();
        else {
          const dismiss = registration.confirmNotice
            ? showNotice(registration.confirmNotice, repeatWindowMs)
            : undefined;
          armed = { entry, at: now, dismiss };
          entry.clearConfirmation = disarm;
        }
        return;
      }
      if (registration.run() === false) return;
      event.preventDefault();
    };
    window.addEventListener('keydown', watch, true);
    window.addEventListener('pointerdown', watch, true);
    window.addEventListener('keydown', keydown);
    document.addEventListener('close', closed, true);
    document.addEventListener('toggle', toggled, true);
    return () => {
      disarm();
      window.removeEventListener('keydown', watch, true);
      window.removeEventListener('pointerdown', watch, true);
      window.removeEventListener('keydown', keydown);
      document.removeEventListener('close', closed, true);
      document.removeEventListener('toggle', toggled, true);
    };
  }, []);
  return null;
}
