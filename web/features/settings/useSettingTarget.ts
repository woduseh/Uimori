import { useEffect, useState, type RefObject } from 'react';
import { settingParents } from './setting-fields.js';
import type { SettingTarget } from './settings-categories.js';

export function settingDetail(target?: SettingTarget) {
  if (target === 'editShortcuts') return 'shortcuts';
  if (
    target === 'providers' ||
    target === 'newModel' ||
    target === 'modelRoles' ||
    target === 'modelPresets' ||
    target === 'providerConnections' ||
    target === 'usage' ||
    target === 'diagnostics'
  )
    return 'providers';
  return undefined;
}

const parents: Partial<Record<SettingTarget, SettingTarget>> = settingParents;

export function useSettingTarget(root: RefObject<HTMLElement | null>, initial?: SettingTarget) {
  const [request, setRequest] = useState({ target: initial });
  useEffect(() => {
    const container = root.current;
    const target = request.target;
    const page = container?.querySelector<HTMLElement>('.settings-page:not([hidden])');
    if (!container || !target || settingDetail(target) || !page) return;

    const find = (name: string) => page.querySelector<HTMLElement>(`[data-setting="${name}"]`);
    const parent = parents[target];
    const events = new AbortController();
    let sizing: ResizeObserver | undefined;
    // Tabs, data and deferred editors can arrive in separate renders.
    const changes = new MutationObserver(() => reveal());
    const reveal = () => {
      const marker = find(target) ?? (parent && find(parent));
      if (!marker || marker.closest('[hidden]')) return;
      for (
        let node: HTMLElement | null = marker;
        node && node !== page;
        node = node.parentElement
      ) {
        if (node instanceof HTMLDetailsElement) node.open = true;
      }
      const row =
        marker.closest<HTMLElement>(
          '.settings-row, .settings-field-cell, summary, .backup-fields > label'
        ) ?? marker;
      if (!row.checkVisibility()) return;
      changes.disconnect();
      if (row.tabIndex < 0) row.tabIndex = -1;
      row.focus({ preventScroll: true });
      const align = () =>
        row.scrollIntoView({
          block: row.offsetHeight > page.clientHeight / 2 ? 'start' : 'center',
        });
      align();
      // Loading content above the row can push it out of view. Stop following it on user input.
      sizing = new ResizeObserver(align);
      sizing.observe(page.querySelector('.settings-page-inner') ?? page);
      row.animate(
        [
          { backgroundColor: 'var(--accent-soft)', offset: 0 },
          { backgroundColor: 'var(--accent-soft)', offset: 0.6 },
          {},
        ],
        { duration: 1400 }
      );
    };
    const frame = requestAnimationFrame(() => {
      changes.observe(page, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['hidden'],
      });
      reveal();
    });
    const cancel = () => {
      cancelAnimationFrame(frame);
      changes.disconnect();
      sizing?.disconnect();
      events.abort();
    };
    for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart'])
      container.addEventListener(type, cancel, {
        capture: true,
        signal: events.signal,
        passive: true,
      });
    return cancel;
  }, [root, request]);
  return (target?: SettingTarget) => setRequest({ target });
}
