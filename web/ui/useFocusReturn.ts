import { type RefObject, useMemo, useRef } from 'react';

export type FocusTarget =
  | HTMLElement
  | null
  | undefined
  | RefObject<HTMLElement | null>
  | (() => HTMLElement | null | undefined);

export type FocusReturnCaptureOptions = {
  container?: HTMLElement | null;
  opener?: Element | null;
  preserve?: boolean;
};

export type FocusReturnRestoreOptions = {
  container?: HTMLElement | null;
  fallback?: FocusTarget;
  force?: boolean;
};

export type FocusReturnHandle = {
  capture: (options?: FocusReturnCaptureOptions) => void;
  restore: (options?: FocusReturnRestoreOptions) => boolean;
  clear: () => void;
};

export function isFocusableTarget(node: Element | null | undefined): boolean {
  if (!(node instanceof HTMLElement)) return false;
  if (!node.isConnected) return false;
  if (node.matches(':disabled')) return false;
  if (node.closest('[inert]')) return false;
  return typeof node.checkVisibility === 'function' ? node.checkVisibility() : true;
}

export function resolveFocusTarget(target: FocusTarget): HTMLElement | null {
  if (!target) return null;
  if (typeof target === 'function') return target() ?? null;
  if (target instanceof HTMLElement) return target;
  return target.current ?? null;
}

export function resolveOpenerElement(
  element: Element | null | undefined,
  container?: HTMLElement | null
): HTMLElement | null {
  if (!(element instanceof HTMLElement)) return null;
  if (element === document.body || element === document.documentElement) return null;
  if (container?.contains(element)) return null;
  const menuSummary = element.closest('.action-menu')?.querySelector<HTMLElement>('summary');
  if (menuSummary && !container?.contains(menuSummary)) return menuSummary;
  return element;
}

export function resolveRestorableTarget(
  candidate: HTMLElement | null | undefined,
  fallback?: FocusTarget
): HTMLElement | null {
  if (candidate) {
    if (isFocusableTarget(candidate)) return candidate;
    const menuSummary = candidate.closest('.action-menu')?.querySelector<HTMLElement>('summary');
    if (menuSummary && isFocusableTarget(menuSummary)) return menuSummary;
  }
  const fallbackNode = resolveFocusTarget(fallback);
  if (fallbackNode && isFocusableTarget(fallbackNode)) return fallbackNode;
  return null;
}

export function shouldRestoreFocus(container?: HTMLElement | null): boolean {
  const active = document.activeElement;
  if (active === null || active === document.body || active === document.documentElement) {
    return true;
  }
  return Boolean(container?.contains(active));
}

export function useFocusReturn(defaultFallback?: FocusTarget): FocusReturnHandle {
  const openerRef = useRef<HTMLElement | null>(null);
  const fallbackRef = useRef<FocusTarget>(defaultFallback);
  fallbackRef.current = defaultFallback;

  return useMemo(
    () => ({
      capture(options) {
        if (options?.preserve && openerRef.current) return;
        const source = options?.opener !== undefined ? options.opener : document.activeElement;
        openerRef.current = resolveOpenerElement(source, options?.container);
      },
      restore(options) {
        const saved = openerRef.current;
        openerRef.current = null;
        if (!options?.force && !shouldRestoreFocus(options?.container)) return false;
        const target = resolveRestorableTarget(
          saved,
          options?.fallback !== undefined ? options.fallback : fallbackRef.current
        );
        if (!target) return false;
        target.focus({ preventScroll: true });
        return true;
      },
      clear() {
        openerRef.current = null;
      },
    }),
    []
  );
}
