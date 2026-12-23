import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  attachShadowA11y,
  isNativeInteractiveElement,
  normalizeShadowA11y,
  parseShadowTabSpec,
  SHADOW_FOCUS_VISIBLE_CSS,
} from '../web/features/reader/shadow-a11y.js';

type Listener = (event: FakeEvent) => void;

class FakeEvent {
  type: string;
  target: FakeElement | null = null;
  defaultPrevented = false;
  propagationStopped = false;
  bubbles: boolean;
  cancelable: boolean;

  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
    this.type = type;
    this.bubbles = init?.bubbles ?? true;
    this.cancelable = init?.cancelable ?? true;
  }

  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }

  stopPropagation() {
    this.propagationStopped = true;
  }
}

class FakeKeyboardEvent extends FakeEvent {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  repeat: boolean;

  constructor(
    type: string,
    init: {
      key: string;
      altKey?: boolean;
      ctrlKey?: boolean;
      metaKey?: boolean;
      repeat?: boolean;
      defaultPrevented?: boolean;
    }
  ) {
    super(type, { bubbles: true, cancelable: true });
    this.key = init.key;
    this.altKey = init.altKey ?? false;
    this.ctrlKey = init.ctrlKey ?? false;
    this.metaKey = init.metaKey ?? false;
    this.repeat = init.repeat ?? false;
    if (init.defaultPrevented) this.defaultPrevented = true;
  }
}

class FakeShadowRoot {
  activeElement: FakeElement | null = null;
}

function matchesSimpleSelector(el: FakeElement, selector: string): boolean {
  const parts = selector
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.some((part) => matchesCompound(el, part));
}

function matchesCompound(el: FakeElement, compound: string): boolean {
  let rest = compound.trim();
  const tagMatch = /^[a-z][a-z0-9-]*/iu.exec(rest);
  if (tagMatch) {
    if (el.localName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest.length > 0) {
    if (rest.startsWith(':not(')) {
      let depth = 0;
      let end = -1;
      for (let i = 4; i < rest.length; i++) {
        if (rest[i] === '(') depth++;
        else if (rest[i] === ')') {
          depth--;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      if (end < 0) return false;
      const inner = rest.slice(5, end);
      if (matchesSimpleSelector(el, inner)) return false;
      rest = rest.slice(end + 1);
      continue;
    }
    if (rest.startsWith('[')) {
      const end = rest.indexOf(']');
      if (end < 0) return false;
      const expr = rest.slice(1, end);
      const eq = expr.indexOf('=');
      if (eq < 0) {
        if (!el.hasAttribute(expr.trim())) return false;
      } else {
        const name = expr.slice(0, eq).trim();
        let val = expr.slice(eq + 1).trim();
        if (
          (val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))
        ) {
          val = val.slice(1, -1);
        }
        if (el.getAttribute(name) !== val) return false;
      }
      rest = rest.slice(end + 1);
      continue;
    }
    return false;
  }
  return true;
}

class FakeElement {
  localName: string;
  attrs = new Map<string, string>();
  parentElement: FakeElement | null = null;
  children: FakeElement[] = [];
  isConnected = true;
  shadow: FakeShadowRoot;
  listeners = new Map<string, Set<Listener>>();
  clickCount = 0;
  focusCount = 0;
  scrolled = false;

  constructor(tag: string, attrs: Record<string, string> = {}, shadow?: FakeShadowRoot) {
    this.localName = tag.toLowerCase();
    this.shadow = shadow ?? new FakeShadowRoot();
    for (const [k, v] of Object.entries(attrs)) {
      this.attrs.set(k.toLowerCase(), v);
    }
  }

  append(...nodes: FakeElement[]): this {
    for (const child of nodes) {
      child.parentElement = this;
      this.propagateShadow(child, this.shadow);
      this.children.push(child);
    }
    return this;
  }

  private propagateShadow(node: FakeElement, shadow: FakeShadowRoot) {
    node.shadow = shadow;
    for (const c of node.children) this.propagateShadow(c, shadow);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name.toLowerCase(), value);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name.toLowerCase());
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name.toLowerCase());
  }

  get id(): string {
    return this.getAttribute('id') ?? '';
  }

  contains(other: FakeElement | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (matchesSimpleSelector(cur, selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (matchesSimpleSelector(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(type: string, fn: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: Listener): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(event: FakeEvent): boolean {
    event.target = this;
    let cur: FakeElement | null = this;
    while (cur) {
      const fns = cur.listeners.get(event.type);
      if (fns) {
        for (const fn of Array.from(fns)) {
          fn(event);
        }
      }
      if (!event.bubbles || event.propagationStopped) break;
      cur = cur.parentElement;
    }
    return !event.defaultPrevented;
  }

  click(): void {
    this.clickCount++;
    this.dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
  }

  focus(): void {
    this.focusCount++;
    this.shadow.activeElement = this;
  }

  scrollIntoView(): void {
    this.scrolled = true;
  }

  getRootNode(): FakeShadowRoot {
    return this.shadow;
  }
}

const savedElement = globalThis.Element;
const savedCss = globalThis.CSS;

beforeEach(() => {
  (globalThis as unknown as { Element: unknown }).Element = FakeElement;
  (globalThis as unknown as { CSS: unknown }).CSS = {
    escape: (val: string) => val.replace(/["\\]/gu, '\\$&'),
  };
});

afterEach(() => {
  (globalThis as unknown as { Element: unknown }).Element = savedElement;
  (globalThis as unknown as { CSS: unknown }).CSS = savedCss;
});

describe('shadow-a11y', () => {
  test('SHADOW_FOCUS_VISIBLE_CSS uses zero-specificity :where(:focus-visible) with focus-ring tokens', () => {
    expect(SHADOW_FOCUS_VISIBLE_CSS).toContain(':where(:focus-visible)');
    expect(SHADOW_FOCUS_VISIBLE_CSS).toContain('var(--focus-ring-width, 2px)');
    expect(SHADOW_FOCUS_VISIBLE_CSS).toContain('var(--focus-ring, currentColor)');
  });

  test('isNativeInteractiveElement distinguishes native controls from non-native elements', () => {
    for (const tag of ['button', 'input', 'select', 'textarea', 'summary', 'form']) {
      expect(isNativeInteractiveElement(new FakeElement(tag) as unknown as Element)).toBe(true);
    }
    expect(
      isNativeInteractiveElement(new FakeElement('a', { href: '#top' }) as unknown as Element)
    ).toBe(true);
    expect(isNativeInteractiveElement(new FakeElement('a') as unknown as Element)).toBe(false);
    expect(isNativeInteractiveElement(new FakeElement('div') as unknown as Element)).toBe(false);
    expect(isNativeInteractiveElement(new FakeElement('span') as unknown as Element)).toBe(false);
  });

  test('parseShadowTabSpec supports both data-ui-tab-group and group:tab syntax', () => {
    const explicit = new FakeElement('button', {
      'data-ui-tab': 'items',
      'data-ui-tab-group': 'drawer',
    });
    expect(parseShadowTabSpec(explicit as unknown as Element, 'data-ui-tab')).toEqual({
      group: 'drawer',
      tabId: 'items',
    });

    const colonSpec = new FakeElement('button', { 'data-ui-tab': 'key:status' });
    expect(parseShadowTabSpec(colonSpec as unknown as Element, 'data-ui-tab')).toEqual({
      group: 'key',
      tabId: 'status',
    });

    const bare = new FakeElement('div', { 'data-ui-tab-panel': 'alpha' });
    expect(parseShadowTabSpec(bare as unknown as Element, 'data-ui-tab-panel')).toEqual({
      group: 'default',
      tabId: 'alpha',
    });
  });

  test('normalizeShadowA11y is idempotent, normalizes triggers/tabs/modals, and respects author attributes', () => {
    const root = new FakeElement('div');
    const triggerDiv = new FakeElement('div', { 'data-action': 'inspect' });
    const authoredTrigger = new FakeElement('div', {
      'data-action': 'custom',
      role: 'menuitem',
      tabindex: '-1',
    });
    const nativeBtn = new FakeElement('button', { 'data-action': 'native' });
    const nativeLink = new FakeElement('a', { href: '#sec', 'data-action': 'link' });
    const bareAnchor = new FakeElement('a', { 'data-action': 'bare-link' });

    const tabBar = new FakeElement('div');
    const tab1 = new FakeElement('div', { 'data-ui-tab': 'g1:alpha', 'aria-selected': 'true' });
    const tab2 = new FakeElement('button', { 'data-ui-tab': 'g1:beta' });
    tabBar.append(tab1, tab2);

    const panel1 = new FakeElement('section', {
      'data-ui-tab-group': 'g1',
      'data-ui-tab-panel': 'alpha',
    });
    const panel2 = new FakeElement('section', {
      'data-ui-tab-group': 'g1',
      'data-ui-tab-panel': 'beta',
      hidden: '',
    });

    const divModal = new FakeElement('div', { 'data-ui-modal': 'info' });
    const authoredModal = new FakeElement('div', {
      'data-ui-modal': 'alert',
      role: 'alertdialog',
    });
    const nativeDialog = new FakeElement('dialog', { 'data-ui-modal': 'native-dlg' });

    root.append(
      triggerDiv,
      authoredTrigger,
      nativeBtn,
      nativeLink,
      bareAnchor,
      tabBar,
      panel1,
      panel2,
      divModal,
      authoredModal,
      nativeDialog
    );

    const opts = {
      idPrefix: 'canvas-0',
      triggerSelector: '[data-action]:not(form),[data-ui-tab]',
    };
    normalizeShadowA11y(root as unknown as HTMLElement, opts);
    // Run twice to guarantee idempotency
    normalizeShadowA11y(root as unknown as HTMLElement, opts);

    // Non-native triggers
    expect(triggerDiv.getAttribute('role')).toBe('button');
    expect(triggerDiv.getAttribute('tabindex')).toBe('0');
    expect(authoredTrigger.getAttribute('role')).toBe('menuitem');
    expect(authoredTrigger.getAttribute('tabindex')).toBe('-1');
    expect(bareAnchor.getAttribute('role')).toBe('button');
    expect(bareAnchor.getAttribute('tabindex')).toBe('0');

    // Native elements untouched
    expect(nativeBtn.hasAttribute('role')).toBe(false);
    expect(nativeBtn.hasAttribute('tabindex')).toBe(false);
    expect(nativeLink.hasAttribute('role')).toBe(false);
    expect(nativeLink.hasAttribute('tabindex')).toBe(false);

    // Tabs and tablist
    expect(tabBar.getAttribute('role')).toBe('tablist');
    expect(tabBar.getAttribute('aria-label')).toBe('탭 목록');
    expect(tab1.getAttribute('role')).toBe('tab');
    expect(tab1.getAttribute('aria-selected')).toBe('true');
    expect(tab1.getAttribute('tabindex')).toBe('0');
    expect(tab1.getAttribute('id')).toBe('canvas-0-tab-g1-alpha');
    expect(tab1.getAttribute('aria-controls')).toBe('canvas-0-panel-g1-alpha');

    expect(tab2.getAttribute('role')).toBe('tab');
    expect(tab2.getAttribute('aria-selected')).toBe('false');
    expect(tab2.getAttribute('tabindex')).toBe('-1');
    expect(tab2.getAttribute('id')).toBe('canvas-0-tab-g1-beta');
    expect(tab2.getAttribute('aria-controls')).toBe('canvas-0-panel-g1-beta');

    expect(panel1.getAttribute('role')).toBe('tabpanel');
    expect(panel1.getAttribute('id')).toBe('canvas-0-panel-g1-alpha');
    expect(panel1.getAttribute('aria-labelledby')).toBe('canvas-0-tab-g1-alpha');
    expect(panel2.getAttribute('role')).toBe('tabpanel');
    expect(panel2.getAttribute('aria-labelledby')).toBe('canvas-0-tab-g1-beta');

    // Non-dialog modals vs native dialog
    expect(divModal.getAttribute('role')).toBe('dialog');
    expect(divModal.getAttribute('aria-modal')).toBe('true');
    expect(divModal.getAttribute('tabindex')).toBe('-1');
    expect(authoredModal.getAttribute('role')).toBe('alertdialog');
    expect(authoredModal.getAttribute('aria-modal')).toBe('true');
    expect(nativeDialog.hasAttribute('role')).toBe(false);
    expect(nativeDialog.hasAttribute('aria-modal')).toBe(false);
  });

  test('attachShadowA11y activates non-native triggers on Enter/Space without double-firing native controls', () => {
    const root = new FakeElement('div');
    const divAction = new FakeElement('div', { 'data-action': 'go' });
    const nativeBtn = new FakeElement('button', { 'data-action': 'native' });
    const nativeInput = new FakeElement('input', { 'data-action': 'field' });
    root.append(divAction, nativeBtn, nativeInput);

    const controller = attachShadowA11y(root as unknown as HTMLElement, {
      idPrefix: 'cv-test',
      triggerSelector: '[data-action]',
    });

    const enterEv = new FakeKeyboardEvent('keydown', { key: 'Enter' });
    divAction.dispatchEvent(enterEv);
    expect(enterEv.defaultPrevented).toBe(true);
    expect(divAction.clickCount).toBe(1);

    const spaceEv = new FakeKeyboardEvent('keydown', { key: ' ' });
    divAction.dispatchEvent(spaceEv);
    expect(spaceEv.defaultPrevented).toBe(true);
    expect(divAction.clickCount).toBe(2);

    // Repeat Space prevents scroll but does not re-fire click
    const repeatEv = new FakeKeyboardEvent('keydown', { key: ' ', repeat: true });
    divAction.dispatchEvent(repeatEv);
    expect(repeatEv.defaultPrevented).toBe(true);
    expect(divAction.clickCount).toBe(2);

    // Already defaultPrevented events are ignored
    const preventedEv = new FakeKeyboardEvent('keydown', {
      key: 'Enter',
      defaultPrevented: true,
    });
    divAction.dispatchEvent(preventedEv);
    expect(divAction.clickCount).toBe(2);

    // Native button and input do not get synthetic clicks
    const nativeEnter = new FakeKeyboardEvent('keydown', { key: 'Enter' });
    nativeBtn.dispatchEvent(nativeEnter);
    expect(nativeEnter.defaultPrevented).toBe(false);
    expect(nativeBtn.clickCount).toBe(0);

    const inputSpace = new FakeKeyboardEvent('keydown', { key: ' ' });
    nativeInput.dispatchEvent(inputSpace);
    expect(inputSpace.defaultPrevented).toBe(false);
    expect(nativeInput.clickCount).toBe(0);

    controller.destroy();
    divAction.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter' }));
    expect(divAction.clickCount).toBe(2);
  });

  test('attachShadowA11y handles tab ArrowLeft/ArrowRight/Home/End and leaves [data-ui-draggable] untouched', () => {
    const root = new FakeElement('div');
    const tabBar = new FakeElement('div');
    const t1 = new FakeElement('div', { 'data-ui-tab': 't1', 'aria-selected': 'true' });
    const t2 = new FakeElement('div', { 'data-ui-tab': 't2', 'aria-selected': 'false' });
    const t3 = new FakeElement('div', { 'data-ui-tab': 't3', 'aria-selected': 'false' });
    tabBar.append(t1, t2, t3);

    const draggableTab = new FakeElement('button', {
      'data-ui-draggable': 'fab',
      'data-ui-tab-group': 'drag',
      'data-ui-tab': 'd1',
    });
    root.append(tabBar, draggableTab);

    root.addEventListener('click', (ev) => {
      const target = ev.target;
      if (!target || !target.hasAttribute('data-ui-tab')) return;
      for (const tab of [t1, t2, t3]) {
        tab.setAttribute('aria-selected', tab === target ? 'true' : 'false');
      }
    });

    const controller = attachShadowA11y(root as unknown as HTMLElement, {
      idPrefix: 'cv-tabs',
      triggerSelector: '[data-ui-tab]',
    });

    t1.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'ArrowRight' }));
    expect(t2.clickCount).toBe(1);
    expect(t2.getAttribute('tabindex')).toBe('0');
    expect(t1.getAttribute('tabindex')).toBe('-1');
    expect(root.shadow.activeElement).toBe(t2);

    t2.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'End' }));
    expect(t3.clickCount).toBe(1);
    expect(t3.getAttribute('tabindex')).toBe('0');
    expect(root.shadow.activeElement).toBe(t3);

    t3.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Home' }));
    expect(t1.clickCount).toBe(1);
    expect(t1.getAttribute('tabindex')).toBe('0');
    expect(root.shadow.activeElement).toBe(t1);

    t1.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'ArrowLeft' }));
    expect(t3.clickCount).toBe(2);
    expect(t3.getAttribute('tabindex')).toBe('0');

    // Draggable control ignores ArrowRight and Home so stage-draggable.ts handles them
    const dragRight = new FakeKeyboardEvent('keydown', { key: 'ArrowRight' });
    draggableTab.dispatchEvent(dragRight);
    expect(dragRight.defaultPrevented).toBe(false);

    const dragHome = new FakeKeyboardEvent('keydown', { key: 'Home' });
    draggableTab.dispatchEvent(dragHome);
    expect(dragHome.defaultPrevented).toBe(false);

    controller.destroy();
  });

  test('attachShadowA11y focuses non-dialog modal on open, closes on Escape, and restores focus to opener', () => {
    const root = new FakeElement('div');
    const opener = new FakeElement('div', { 'data-ui-open-modal': 'sheet' });
    const modal = new FakeElement('div', { 'data-ui-modal': 'sheet', hidden: '' });
    const closeBtn = new FakeElement('button', { 'data-ui-close-modal': 'sheet' });
    modal.append(closeBtn);
    root.append(opener, modal);

    const closedIds: string[] = [];
    const controller = attachShadowA11y(root as unknown as HTMLElement, {
      idPrefix: 'cv-modal',
      triggerSelector: '[data-ui-open-modal],[data-ui-close-modal]',
      onCloseModal: (modalId, el) => {
        closedIds.push(modalId);
        el.removeAttribute('open');
        el.setAttribute('hidden', '');
        controller.restoreFocusForModal(modalId);
      },
    });

    // Open modal and move focus inside
    controller.recordModalOpener('sheet', opener as unknown as HTMLElement);
    modal.setAttribute('open', '');
    modal.removeAttribute('hidden');
    controller.focusOpenedModal(modal as unknown as HTMLElement);
    expect(root.shadow.activeElement).toBe(closeBtn);

    // Press Escape inside modal
    const esc = new FakeKeyboardEvent('keydown', { key: 'Escape' });
    closeBtn.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    expect(esc.propagationStopped).toBe(true);
    expect(closedIds).toEqual(['sheet']);
    expect(modal.hasAttribute('open')).toBe(false);
    expect(root.shadow.activeElement).toBe(opener);

    controller.destroy();
  });
});
