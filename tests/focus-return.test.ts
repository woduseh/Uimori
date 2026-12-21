import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isFocusableTarget,
  resolveFocusTarget,
  resolveOpenerElement,
  resolveRestorableTarget,
  shouldRestoreFocus,
} from '../web/ui/useFocusReturn.js';

class FakeHTMLElement {
  isConnected: boolean;
  disabled: boolean;
  inertAncestor: boolean;
  visible: boolean | null;
  actionMenuSummary: FakeHTMLElement | null;
  children: Set<FakeHTMLElement>;

  constructor(options?: {
    isConnected?: boolean;
    disabled?: boolean;
    inertAncestor?: boolean;
    visible?: boolean | null;
    actionMenuSummary?: FakeHTMLElement | null;
  }) {
    this.isConnected = options?.isConnected ?? true;
    this.disabled = options?.disabled ?? false;
    this.inertAncestor = options?.inertAncestor ?? false;
    this.visible = options?.visible === undefined ? true : options.visible;
    this.actionMenuSummary = options?.actionMenuSummary ?? null;
    this.children = new Set();
    if (this.visible !== null) {
      this.checkVisibility = () => this.visible === true;
    }
  }

  checkVisibility?: () => boolean;

  matches(selector: string) {
    if (selector === ':disabled') return this.disabled;
    return false;
  }

  closest(selector: string) {
    if (selector === '[inert]') return this.inertAncestor ? this : null;
    if (selector === '.action-menu' && this.actionMenuSummary) {
      return {
        querySelector: (childSelector: string) =>
          childSelector === 'summary' ? this.actionMenuSummary : null,
      };
    }
    return null;
  }

  contains(other: unknown) {
    return other === this || this.children.has(other as FakeHTMLElement);
  }
}

describe('useFocusReturn helpers', () => {
  const originalHTMLElement = globalThis.HTMLElement;
  const originalDocument = globalThis.document;
  let body: FakeHTMLElement;
  let documentElement: FakeHTMLElement;
  let activeElement: FakeHTMLElement | null;

  beforeEach(() => {
    body = new FakeHTMLElement();
    documentElement = new FakeHTMLElement();
    activeElement = body;
    Object.defineProperty(globalThis, 'HTMLElement', {
      value: FakeHTMLElement,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: {
        body,
        documentElement,
        get activeElement() {
          return activeElement;
        },
      },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'HTMLElement', {
      value: originalHTMLElement,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: originalDocument,
      configurable: true,
      writable: true,
    });
  });

  it('validates connected, enabled, non-inert, visible targets and tolerates missing checkVisibility', () => {
    const valid = new FakeHTMLElement();
    const disconnected = new FakeHTMLElement({ isConnected: false });
    const disabled = new FakeHTMLElement({ disabled: true });
    const inert = new FakeHTMLElement({ inertAncestor: true });
    const hidden = new FakeHTMLElement({ visible: false });
    const withoutCheckVisibility = new FakeHTMLElement({ visible: null });

    expect(isFocusableTarget(valid as unknown as Element)).toBe(true);
    expect(isFocusableTarget(disconnected as unknown as Element)).toBe(false);
    expect(isFocusableTarget(disabled as unknown as Element)).toBe(false);
    expect(isFocusableTarget(inert as unknown as Element)).toBe(false);
    expect(isFocusableTarget(hidden as unknown as Element)).toBe(false);
    expect(isFocusableTarget(withoutCheckVisibility as unknown as Element)).toBe(true);
    expect(isFocusableTarget(null)).toBe(false);
  });

  it('resolves opener elements while ignoring body, documentElement, and container descendants', () => {
    const container = new FakeHTMLElement();
    const inside = new FakeHTMLElement();
    container.children.add(inside);
    const outside = new FakeHTMLElement();
    const menuSummary = new FakeHTMLElement();
    const menuItem = new FakeHTMLElement({ actionMenuSummary: menuSummary });

    expect(
      resolveOpenerElement(body as unknown as Element, container as unknown as HTMLElement)
    ).toBeNull();
    expect(
      resolveOpenerElement(
        documentElement as unknown as Element,
        container as unknown as HTMLElement
      )
    ).toBeNull();
    expect(
      resolveOpenerElement(inside as unknown as Element, container as unknown as HTMLElement)
    ).toBeNull();
    expect(
      resolveOpenerElement(outside as unknown as Element, container as unknown as HTMLElement)
    ).toBe(outside);
    expect(
      resolveOpenerElement(menuItem as unknown as Element, container as unknown as HTMLElement)
    ).toBe(menuSummary);
  });

  it('falls back to .action-menu summary or explicit fallback when candidate is not focusable', () => {
    const summary = new FakeHTMLElement();
    const hiddenMenuItem = new FakeHTMLElement({ visible: false, actionMenuSummary: summary });
    const disconnected = new FakeHTMLElement({ isConnected: false });
    const fallback = new FakeHTMLElement();

    expect(resolveRestorableTarget(hiddenMenuItem as unknown as HTMLElement)).toBe(summary);
    expect(
      resolveRestorableTarget(
        disconnected as unknown as HTMLElement,
        () => fallback as unknown as HTMLElement
      )
    ).toBe(fallback);
    expect(
      resolveRestorableTarget(disconnected as unknown as HTMLElement, {
        current: fallback as unknown as HTMLElement,
      })
    ).toBe(fallback);
    expect(resolveFocusTarget(fallback as unknown as HTMLElement)).toBe(fallback);
  });

  it('restores focus only when focus is lost or still inside the closing container', () => {
    const container = new FakeHTMLElement();
    const inside = new FakeHTMLElement();
    const outside = new FakeHTMLElement();
    container.children.add(inside);

    activeElement = body;
    expect(shouldRestoreFocus(container as unknown as HTMLElement)).toBe(true);

    activeElement = null;
    expect(shouldRestoreFocus(container as unknown as HTMLElement)).toBe(true);

    activeElement = inside;
    expect(shouldRestoreFocus(container as unknown as HTMLElement)).toBe(true);

    activeElement = outside;
    expect(shouldRestoreFocus(container as unknown as HTMLElement)).toBe(false);
  });
});
