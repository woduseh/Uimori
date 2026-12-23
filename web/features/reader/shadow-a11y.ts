/**
 * Shared Shadow DOM accessibility helper for `StoryUiCanvas` and `CustomViewSurface`.
 *
 * Centralizes:
 * - Zero-specificity `:where(:focus-visible)` ring inheriting `--focus-ring` / `--focus-ring-width`
 * - Idempotent ARIA & roving-tabindex normalization for declarative triggers, tabs, and modals
 * - Bubble-phase keyboard delegation (`Enter`/`Space`, tab `ArrowLeft`/`ArrowRight`/`Home`/`End`,
 *   non-`<dialog>` modal `Escape` dismissal + focus entry/restoration)
 */

export const SHADOW_FOCUS_VISIBLE_CSS = `
:where(:focus-visible) {
  outline: var(--focus-ring-width, 2px) solid var(--focus-ring, currentColor);
  outline-offset: 2px;
}
`;

const NATIVE_INTERACTIVE_TAGS = new Set([
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  'form',
]);

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  'a[href]',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

const DRAGGABLE_RESERVED_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
]);

export type ShadowA11yNormalizeOptions = {
  /** Deterministic prefix for generated tab/panel IDs (e.g. `canvas-0` or `cv-hud`). */
  idPrefix: string;
  /** Selector matching declarative interactive triggers in this Shadow DOM host. */
  triggerSelector: string;
};

export type ShadowA11yOptions = ShadowA11yNormalizeOptions & {
  /** Called when `Escape` dismisses an open non-`<dialog>` `[data-ui-modal]`. */
  onCloseModal?: (modalId: string, modal: HTMLElement) => void;
};

export type ShadowA11yController = {
  refresh(): void;
  recordModalOpener(modalId: string, opener: HTMLElement | null): void;
  focusOpenedModal(modal: HTMLElement): void;
  restoreFocusForModal(modalId: string): void;
  destroy(): void;
};

export function isNativeInteractiveElement(el: Element): boolean {
  const tag = el.localName.toLowerCase();
  if (NATIVE_INTERACTIVE_TAGS.has(tag)) return true;
  if (tag === 'a' && el.hasAttribute('href')) return true;
  return false;
}

export function parseShadowTabSpec(
  el: Element,
  attrName: 'data-ui-tab' | 'data-ui-tab-panel'
): { group: string; tabId: string } {
  const rawSpec = el.getAttribute(attrName)?.trim() ?? '';
  const explicitGroup = el.getAttribute('data-ui-tab-group')?.trim();
  const colon = rawSpec.indexOf(':');
  const group = explicitGroup || (colon > 0 ? rawSpec.slice(0, colon).trim() : 'default');
  const tabId = !explicitGroup && colon > 0 ? rawSpec.slice(colon + 1).trim() : rawSpec;
  return { group, tabId };
}

function slugifyIdPart(value: string, fallback: string): string {
  const cleaned = value
    .trim()
    .replace(/[^A-Za-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  return cleaned || fallback;
}

function isElementDisabled(el: Element): boolean {
  if (el.hasAttribute('disabled')) return true;
  if (el.getAttribute('aria-disabled') === 'true') return true;
  return false;
}

function isElementHiddenOrInert(el: Element): boolean {
  return el.closest('[hidden], [aria-hidden="true"], [inert]') !== null;
}

function isNonDialogModal(el: Element): el is HTMLElement {
  return el.localName.toLowerCase() !== 'dialog';
}

function allocateDeterministicId(baseId: string, usedIds: Set<string>): string {
  if (!usedIds.has(baseId)) {
    usedIds.add(baseId);
    return baseId;
  }
  let suffix = 2;
  while (usedIds.has(`${baseId}-${suffix}`)) {
    suffix++;
  }
  const unique = `${baseId}-${suffix}`;
  usedIds.add(unique);
  return unique;
}

function collectScopedTabGroups(root: HTMLElement): Array<{
  scope: Element;
  group: string;
  tabs: Element[];
  panels: Element[];
}> {
  const groups: Array<{
    scope: Element;
    group: string;
    tabs: Element[];
    panels: Element[];
  }> = [];
  const scopeMaps = new Map<Element, Map<string, (typeof groups)[number]>>();

  const getOrCreate = (scope: Element, group: string) => {
    let byGroup = scopeMaps.get(scope);
    if (!byGroup) {
      byGroup = new Map();
      scopeMaps.set(scope, byGroup);
    }
    let entry = byGroup.get(group);
    if (!entry) {
      entry = { scope, group, tabs: [], panels: [] };
      byGroup.set(group, entry);
      groups.push(entry);
    }
    return entry;
  };

  for (const tab of Array.from(root.querySelectorAll('[data-ui-tab]'))) {
    const scope = tab.closest('[data-ui-tabs]') ?? root;
    const { group } = parseShadowTabSpec(tab, 'data-ui-tab');
    getOrCreate(scope, group).tabs.push(tab);
  }

  for (const panel of Array.from(root.querySelectorAll('[data-ui-tab-panel]'))) {
    const scope = panel.closest('[data-ui-tabs]') ?? root;
    const { group } = parseShadowTabSpec(panel, 'data-ui-tab-panel');
    getOrCreate(scope, group).panels.push(panel);
  }

  return groups;
}

function resolveActiveTabIndex(tabs: readonly Element[], panels: readonly Element[]): number {
  const byAriaSelected = tabs.findIndex((tab) => tab.getAttribute('aria-selected') === 'true');
  if (byAriaSelected >= 0) return byAriaSelected;

  const byDataActive = tabs.findIndex((tab) => {
    if (!tab.hasAttribute('data-active')) return false;
    return tab.getAttribute('data-active') !== 'false';
  });
  if (byDataActive >= 0) return byDataActive;

  const visiblePanelIds = new Set(
    panels
      .filter((panel) => !panel.hasAttribute('hidden'))
      .map((panel) => parseShadowTabSpec(panel, 'data-ui-tab-panel').tabId)
  );
  if (visiblePanelIds.size > 0) {
    const byVisiblePanel = tabs.findIndex((tab) =>
      visiblePanelIds.has(parseShadowTabSpec(tab, 'data-ui-tab').tabId)
    );
    if (byVisiblePanel >= 0) return byVisiblePanel;
  }

  return 0;
}

/**
 * Idempotently normalizes ARIA roles, deterministic IDs, tab relationships, roving `tabindex`,
 * and non-`<dialog>` modal semantics inside a Shadow DOM content root.
 */
export function normalizeShadowA11y(root: HTMLElement, options: ShadowA11yNormalizeOptions): void {
  const prefix = slugifyIdPart(options.idPrefix, 'shadow');
  const usedIds = new Set<string>();
  for (const el of Array.from(root.querySelectorAll('[id]'))) {
    const existing = el.getAttribute('id')?.trim();
    if (existing) usedIds.add(existing);
  }

  // 1. Normalize tablists, tabs, and tabpanels (WCAG 2.2 SC 4.1.2)
  const tabGroups = collectScopedTabGroups(root);
  for (const [groupIndex, entry] of tabGroups.entries()) {
    const { tabs, panels, group } = entry;
    if (tabs.length === 0) continue;

    const groupSlug = slugifyIdPart(group, `group-${groupIndex}`);
    const activeIndex = resolveActiveTabIndex(tabs, panels);

    // Assign role="tablist" to a common parent that contains tabs (and not panels)
    const firstParent = tabs[0]?.parentElement ?? null;
    if (
      firstParent &&
      firstParent !== root &&
      tabs.every((tab) => tab.parentElement === firstParent) &&
      !firstParent.querySelector('[data-ui-tab-panel]')
    ) {
      if (!firstParent.hasAttribute('role')) {
        firstParent.setAttribute('role', 'tablist');
      }
      if (
        firstParent.getAttribute('role') === 'tablist' &&
        !firstParent.hasAttribute('aria-label') &&
        !firstParent.hasAttribute('aria-labelledby')
      ) {
        firstParent.setAttribute('aria-label', '탭 목록');
      }
    }

    const tabById = new Map<string, Element>();
    for (const [index, tab] of tabs.entries()) {
      const { tabId } = parseShadowTabSpec(tab, 'data-ui-tab');
      const tabSlug = slugifyIdPart(tabId, `tab-${index}`);
      const active = index === activeIndex;

      if (!tab.hasAttribute('role')) {
        tab.setAttribute('role', 'tab');
      }
      if (!tab.getAttribute('id')?.trim()) {
        const generatedId = allocateDeterministicId(
          `${prefix}-tab-${groupSlug}-${tabSlug}`,
          usedIds
        );
        tab.setAttribute('id', generatedId);
      }
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.setAttribute('tabindex', active ? '0' : '-1');

      if (tabId && !tabById.has(tabId)) {
        tabById.set(tabId, tab);
      }
    }

    for (const [index, panel] of panels.entries()) {
      const { tabId } = parseShadowTabSpec(panel, 'data-ui-tab-panel');
      const panelSlug = slugifyIdPart(tabId, `panel-${index}`);

      if (!panel.hasAttribute('role')) {
        panel.setAttribute('role', 'tabpanel');
      }
      let panelElId = panel.getAttribute('id')?.trim() ?? '';
      if (!panelElId) {
        panelElId = allocateDeterministicId(`${prefix}-panel-${groupSlug}-${panelSlug}`, usedIds);
        panel.setAttribute('id', panelElId);
      }

      const matchingTab = tabById.get(tabId);
      if (matchingTab) {
        const tabElId = matchingTab.getAttribute('id')?.trim();
        if (tabElId && !panel.hasAttribute('aria-labelledby')) {
          panel.setAttribute('aria-labelledby', tabElId);
        }
        if (!matchingTab.hasAttribute('aria-controls')) {
          matchingTab.setAttribute('aria-controls', panelElId);
        }
      }
    }
  }

  // 2. Normalize non-native declarative triggers (WCAG 2.2 SC 4.1.2, avoiding F59)
  if (options.triggerSelector.trim()) {
    for (const el of Array.from(root.querySelectorAll(options.triggerSelector))) {
      if (el.hasAttribute('data-ui-tab')) continue;
      if (isNativeInteractiveElement(el)) continue;
      if (!el.hasAttribute('role')) {
        el.setAttribute('role', 'button');
      }
      if (!el.hasAttribute('tabindex')) {
        el.setAttribute('tabindex', '0');
      }
    }
  }

  // 3. Normalize non-<dialog> [data-ui-modal] containers (WCAG 2.2 SC 4.1.2)
  for (const modal of Array.from(root.querySelectorAll('[data-ui-modal]'))) {
    if (!isNonDialogModal(modal)) continue;
    if (!modal.hasAttribute('role')) {
      modal.setAttribute('role', 'dialog');
    }
    if (!modal.hasAttribute('aria-modal')) {
      modal.setAttribute('aria-modal', 'true');
    }
    if (!modal.hasAttribute('tabindex')) {
      modal.setAttribute('tabindex', '-1');
    }
  }
}

function activateElement(el: Element): void {
  if (typeof (el as HTMLElement).click === 'function') {
    (el as HTMLElement).click();
    return;
  }
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
}

function findFirstFocusable(container: HTMLElement): HTMLElement | null {
  for (const candidate of Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR))) {
    if (isElementDisabled(candidate) || isElementHiddenOrInert(candidate)) continue;
    if (typeof (candidate as HTMLElement).focus === 'function') {
      return candidate as HTMLElement;
    }
  }
  return null;
}

function readShadowActiveElement(root: HTMLElement): HTMLElement | null {
  const rootNode = typeof root.getRootNode === 'function' ? root.getRootNode() : null;
  const active =
    rootNode && 'activeElement' in rootNode
      ? (rootNode as ShadowRoot | Document).activeElement
      : null;
  if (active && typeof (active as HTMLElement).focus === 'function') {
    return active as HTMLElement;
  }
  return null;
}

/**
 * Attaches shared keyboard delegation and focus management to a Shadow DOM content root.
 * Matches `attachStageDraggables` lifecycle (`refresh()` / `destroy()`).
 */
export function attachShadowA11y(
  root: HTMLElement,
  options: ShadowA11yOptions
): ShadowA11yController {
  const modalOpeners = new Map<string, HTMLElement>();

  const refresh = () => {
    normalizeShadowA11y(root, options);
  };

  const recordModalOpener = (modalId: string, opener: HTMLElement | null) => {
    if (!modalId || !opener) return;
    modalOpeners.set(modalId, opener);
  };

  const focusOpenedModal = (modal: HTMLElement) => {
    if (!isNonDialogModal(modal)) return;
    const modalId = modal.getAttribute('data-ui-modal')?.trim() ?? '';
    if (modalId && !modalOpeners.has(modalId)) {
      const currentActive = readShadowActiveElement(root);
      if (currentActive && root.contains(currentActive) && !modal.contains(currentActive)) {
        modalOpeners.set(modalId, currentActive);
      }
    }
    const target = findFirstFocusable(modal) ?? modal;
    if (typeof target.focus === 'function') {
      target.focus();
    }
  };

  const restoreFocusForModal = (modalId: string) => {
    if (!modalId) return;
    const recorded = modalOpeners.get(modalId) ?? null;
    modalOpeners.delete(modalId);
    if (recorded?.isConnected && typeof recorded.focus === 'function') {
      recorded.focus();
      return;
    }
    const fallback = root.querySelector(`[data-ui-open-modal="${CSS.escape(modalId)}"]`);
    if (fallback && typeof (fallback as HTMLElement).focus === 'function') {
      (fallback as HTMLElement).focus();
    }
  };

  const findOpenNonDialogModal = (target: Element): HTMLElement | null => {
    // Let native <dialog open> handle its own Escape behavior (including closedby="none").
    if (target.closest('dialog[open]')) return null;

    const closest = target.closest('[data-ui-modal][open]');
    if (closest && isNonDialogModal(closest) && !closest.hasAttribute('hidden')) {
      return closest;
    }

    const openModals = Array.from(root.querySelectorAll('[data-ui-modal][open]')).filter(
      (el): el is HTMLElement => isNonDialogModal(el) && !el.hasAttribute('hidden')
    );
    return openModals.at(-1) ?? null;
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;

    const target = event.target instanceof Element ? event.target : null;
    if (!target || !root.contains(target)) return;

    // 1. Escape closes open non-<dialog> [data-ui-modal]
    if (event.key === 'Escape') {
      const modal = findOpenNonDialogModal(target);
      if (!modal) return;
      event.preventDefault();
      event.stopPropagation();
      const modalId = modal.getAttribute('data-ui-modal')?.trim() ?? '';
      if (options.onCloseModal) {
        options.onCloseModal(modalId, modal);
      } else {
        modal.removeAttribute('open');
        modal.setAttribute('hidden', '');
        restoreFocusForModal(modalId);
      }
      return;
    }

    // 2. Leave Arrow / Home keys on [data-ui-draggable] to stage-draggable.ts
    if (DRAGGABLE_RESERVED_KEYS.has(event.key) && target.closest('[data-ui-draggable]')) {
      return;
    }

    // 3. Tablist ArrowLeft / ArrowRight / Home / End navigation (matches StoryUiTabs)
    const tabEl = target.closest('[data-ui-tab]');
    if (
      tabEl &&
      root.contains(tabEl) &&
      (event.key === 'ArrowLeft' ||
        event.key === 'ArrowRight' ||
        event.key === 'Home' ||
        event.key === 'End')
    ) {
      const scope = tabEl.closest('[data-ui-tabs]') ?? root;
      const { group } = parseShadowTabSpec(tabEl, 'data-ui-tab');
      const siblings = Array.from(scope.querySelectorAll('[data-ui-tab]')).filter(
        (candidate) =>
          parseShadowTabSpec(candidate, 'data-ui-tab').group === group &&
          !isElementDisabled(candidate)
      );
      const currentIndex = siblings.indexOf(tabEl);
      if (currentIndex >= 0 && siblings.length > 0) {
        const nextIndex =
          event.key === 'ArrowRight'
            ? (currentIndex + 1) % siblings.length
            : event.key === 'ArrowLeft'
              ? (currentIndex + siblings.length - 1) % siblings.length
              : event.key === 'Home'
                ? 0
                : siblings.length - 1;
        const nextTab = siblings[nextIndex];
        if (nextTab) {
          event.preventDefault();
          activateElement(nextTab);
          refresh();
          if (typeof (nextTab as HTMLElement).focus === 'function') {
            (nextTab as HTMLElement).focus();
          }
          if (typeof nextTab.scrollIntoView === 'function') {
            nextTab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          }
        }
      }
      return;
    }

    // 4. Enter / Space activation for non-native declarative triggers (WCAG 2.2 SC 2.1.1)
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
      if (!options.triggerSelector.trim()) return;
      if (isNativeInteractiveElement(target)) return;
      const trigger = target.closest(options.triggerSelector);
      if (!trigger || !root.contains(trigger)) return;
      if (isNativeInteractiveElement(trigger)) return;
      if (isElementDisabled(trigger)) return;

      event.preventDefault();
      if (event.repeat) return;
      activateElement(trigger);
    }
  };

  refresh();
  root.addEventListener('keydown', handleKeyDown);

  return {
    refresh,
    recordModalOpener,
    focusOpenedModal,
    restoreFocusForModal,
    destroy() {
      root.removeEventListener('keydown', handleKeyDown);
      modalOpeners.clear();
    },
  };
}
