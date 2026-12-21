import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Dialog } from '../web/ui/Dialog.js';
import { DismissibleError } from '../web/ui/DismissibleError.js';
import { LiveAnnouncerProvider, useLiveAnnouncer } from '../web/ui/LiveAnnouncer.js';
import { LoadingState } from '../web/ui/LoadingState.js';
import { NoticeBanner } from '../web/ui/NoticeBanner.js';
import {
  TransientNotice,
  TransientNoticeProvider,
  useTransientNotice,
} from '../web/ui/TransientNotice.js';

type MiniNode = {
  nodeType: number;
  nodeName: string;
  tagName?: string;
  namespaceURI?: string;
  ownerDocument: MiniDocument;
  parentNode: MiniNode | null;
  childNodes: MiniNode[];
  firstChild: MiniNode | null;
  lastChild: MiniNode | null;
  nextSibling: MiniNode | null;
  previousSibling: MiniNode | null;
  attributes: Map<string, string>;
  style: Record<string, string>;
  dataset: Record<string, string>;
  nodeValue: string | null;
  textContent: string;
  innerHTML: string;
  className: string;
  open: boolean;
  popoverOpen: boolean;
  showModal: () => void;
  close: () => void;
  showPopover: () => void;
  hidePopover: () => void;
  matches: (selector: string) => boolean;
  appendChild: (child: MiniNode) => MiniNode;
  insertBefore: (child: MiniNode, ref: MiniNode | null) => MiniNode;
  removeChild: (child: MiniNode) => MiniNode;
  setAttribute: (name: string, value: string) => void;
  setAttributeNS: (_ns: string | null, name: string, value: string) => void;
  removeAttribute: (name: string) => void;
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
  addEventListener: () => void;
  removeEventListener: () => void;
  querySelectorAll: (selector: string) => MiniNode[];
  querySelector: (selector: string) => MiniNode | null;
  remove: () => void;
};

type MiniDocument = {
  nodeType: number;
  nodeName: string;
  defaultView: unknown;
  documentElement: MiniNode;
  head: MiniNode;
  body: MiniNode;
  activeElement: MiniNode | null;
  createElement: (tag: string) => MiniNode;
  createElementNS: (ns: string, tag: string) => MiniNode;
  createTextNode: (text: string) => MiniNode;
  createComment: (text: string) => MiniNode;
  addEventListener: () => void;
  removeEventListener: () => void;
};

function matchesSimple(node: MiniNode, selector: string): boolean {
  if (node.nodeType !== 1) return false;
  let remaining = selector.trim();
  const tagMatch = /^[a-z0-9-]+/iu.exec(remaining);
  if (tagMatch) {
    if (node.nodeName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    remaining = remaining.slice(tagMatch[0].length);
  }
  const classMatches = [...remaining.matchAll(/\.([a-z0-9_-]+)/giu)];
  for (const m of classMatches) {
    const classes = (node.getAttribute('class') ?? '').split(/\s+/u).filter(Boolean);
    if (!classes.includes(m[1])) return false;
  }
  const attrMatches = [...remaining.matchAll(/\[([a-z0-9_-]+)(?:="([^"]*)")?\]/giu)];
  for (const m of attrMatches) {
    const attrName = m[1];
    const attrVal = m[2];
    if (attrVal === undefined) {
      if (!node.hasAttribute(attrName)) return false;
    } else if (node.getAttribute(attrName) !== attrVal) {
      return false;
    }
  }
  return true;
}

function collectNodes(root: MiniNode, predicate: (node: MiniNode) => boolean): MiniNode[] {
  const result: MiniNode[] = [];
  const visit = (node: MiniNode) => {
    for (const child of node.childNodes) {
      if (predicate(child)) result.push(child);
      visit(child);
    }
  };
  visit(root);
  return result;
}

function createMiniDom() {
  const linkSiblings = (parent: MiniNode) => {
    const children = parent.childNodes;
    parent.firstChild = children[0] ?? null;
    parent.lastChild = children[children.length - 1] ?? null;
    for (let i = 0; i < children.length; i++) {
      children[i].previousSibling = i > 0 ? children[i - 1] : null;
      children[i].nextSibling = i + 1 < children.length ? children[i + 1] : null;
    }
  };

  const makeNode = (
    nodeType: number,
    nodeName: string,
    ownerDocument: MiniDocument,
    namespaceURI?: string
  ): MiniNode => {
    const attributes = new Map<string, string>();
    const node: MiniNode = {
      nodeType,
      nodeName,
      tagName: nodeType === 1 ? nodeName : undefined,
      namespaceURI,
      ownerDocument,
      parentNode: null,
      childNodes: [],
      firstChild: null,
      lastChild: null,
      nextSibling: null,
      previousSibling: null,
      attributes,
      style: {},
      dataset: {},
      nodeValue: null,
      open: false,
      popoverOpen: false,
      showModal() {
        node.open = true;
      },
      close() {
        node.open = false;
      },
      showPopover() {
        node.popoverOpen = true;
      },
      hidePopover() {
        node.popoverOpen = false;
      },
      matches(selector: string) {
        if (selector === ':popover-open') return node.popoverOpen;
        return matchesSimple(node, selector);
      },
      get textContent() {
        if (nodeType === 3 || nodeType === 8) return node.nodeValue ?? '';
        return node.childNodes.map((child) => child.textContent).join('');
      },
      set textContent(value: string) {
        const text = String(value ?? '');
        if (nodeType === 3 || nodeType === 8) {
          node.nodeValue = text;
          return;
        }
        for (const child of node.childNodes) child.parentNode = null;
        node.childNodes = [];
        if (text) {
          const textNode = ownerDocument.createTextNode(text);
          node.appendChild(textNode);
        } else {
          linkSiblings(node);
        }
      },
      get innerHTML() {
        return '';
      },
      set innerHTML(value: string) {
        if (!value) {
          for (const child of node.childNodes) child.parentNode = null;
          node.childNodes = [];
          linkSiblings(node);
        }
      },
      get className() {
        return attributes.get('class') ?? '';
      },
      set className(value: string) {
        if (value) attributes.set('class', value);
        else attributes.delete('class');
      },
      appendChild(child: MiniNode) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = node;
        node.childNodes.push(child);
        linkSiblings(node);
        return child;
      },
      insertBefore(child: MiniNode, ref: MiniNode | null) {
        if (!ref) return node.appendChild(child);
        if (child.parentNode) child.parentNode.removeChild(child);
        const index = node.childNodes.indexOf(ref);
        child.parentNode = node;
        if (index < 0) node.childNodes.push(child);
        else node.childNodes.splice(index, 0, child);
        linkSiblings(node);
        return child;
      },
      removeChild(child: MiniNode) {
        const index = node.childNodes.indexOf(child);
        if (index >= 0) {
          node.childNodes.splice(index, 1);
          child.parentNode = null;
          linkSiblings(node);
        }
        return child;
      },
      setAttribute(name: string, value: string) {
        attributes.set(name, String(value));
      },
      setAttributeNS(_ns: string | null, name: string, value: string) {
        attributes.set(name, String(value));
      },
      removeAttribute(name: string) {
        attributes.delete(name);
      },
      getAttribute(name: string) {
        return attributes.get(name) ?? null;
      },
      hasAttribute(name: string) {
        return attributes.has(name);
      },
      addEventListener() {},
      removeEventListener() {},
      querySelectorAll(selector: string) {
        return collectNodes(node, (candidate) => matchesSimple(candidate, selector));
      },
      querySelector(selector: string) {
        return collectNodes(node, (candidate) => matchesSimple(candidate, selector))[0] ?? null;
      },
      remove() {
        node.parentNode?.removeChild(node);
      },
    };
    return node;
  };

  const doc = {
    nodeType: 9,
    nodeName: '#document',
    defaultView: null as unknown,
    documentElement: null as unknown as MiniNode,
    head: null as unknown as MiniNode,
    body: null as unknown as MiniNode,
    activeElement: null,
    createElement(tag: string) {
      return makeNode(1, tag.toUpperCase(), doc, 'http://www.w3.org/1999/xhtml');
    },
    createElementNS(ns: string, tag: string) {
      return makeNode(1, tag, doc, ns);
    },
    createTextNode(text: string) {
      const node = makeNode(3, '#text', doc);
      node.nodeValue = text;
      return node;
    },
    createComment(text: string) {
      const node = makeNode(8, '#comment', doc);
      node.nodeValue = text;
      return node;
    },
    addEventListener() {},
    removeEventListener() {},
  } as MiniDocument;

  doc.documentElement = doc.createElement('html');
  doc.head = doc.createElement('head');
  doc.body = doc.createElement('body');
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  class MiniNodeClass {}
  class MiniElementClass extends MiniNodeClass {}
  class MiniHTMLElementClass extends MiniElementClass {}
  class MiniHTMLIFrameElementClass extends MiniHTMLElementClass {}
  class MiniSVGElementClass extends MiniElementClass {}

  const win = {
    document: doc,
    navigator: { userAgent: 'node' },
    Element: MiniElementClass,
    HTMLElement: MiniHTMLElementClass,
    HTMLIFrameElement: MiniHTMLIFrameElementClass,
    SVGElement: MiniSVGElementClass,
    Node: Object.assign(MiniNodeClass, {
      ELEMENT_NODE: 1,
      TEXT_NODE: 3,
      COMMENT_NODE: 8,
      DOCUMENT_NODE: 9,
    }),
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;

  return { doc, win };
}

function mountWithDom(element: ReturnType<typeof createElement>) {
  const { doc, win } = createMiniDom();
  const globals = globalThis as Record<string, unknown>;
  const saved = {
    window: globals.window,
    document: globals.document,
    Element: globals.Element,
    HTMLElement: globals.HTMLElement,
    HTMLIFrameElement: globals.HTMLIFrameElement,
    SVGElement: globals.SVGElement,
    Node: globals.Node,
    IS_REACT_ACT_ENVIRONMENT: globals.IS_REACT_ACT_ENVIRONMENT,
  };

  globals.window = win;
  globals.document = doc;
  globals.Element = win.Element;
  globals.HTMLElement = win.HTMLElement;
  globals.HTMLIFrameElement = win.HTMLIFrameElement;
  globals.SVGElement = win.SVGElement;
  globals.Node = win.Node;
  globals.IS_REACT_ACT_ENVIRONMENT = true;

  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const root = createRoot(container as unknown as Element);

  act(() => {
    root.render(element);
  });

  return {
    container,
    rerender(next: ReturnType<typeof createElement>) {
      act(() => {
        root.render(next);
      });
    },
    unmount() {
      act(() => {
        root.unmount();
      });
      Object.assign(globals, saved);
    },
  };
}

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
  vi.useRealTimers();
});

describe('LiveAnnouncerProvider and shared notice primitives', () => {
  it('mounts persistent polite and assertive sr-only regions and supports repeated identical messages', () => {
    vi.useFakeTimers();
    let trigger: ((msg: string, politeness?: 'polite' | 'assertive') => void) | null = null;

    function Harness() {
      const announce = useLiveAnnouncer();
      trigger = announce;
      return null;
    }

    const view = mountWithDom(createElement(LiveAnnouncerProvider, null, createElement(Harness)));
    cleanup = view.unmount;

    const polite = view.container.querySelector('.sr-only[role="status"]');
    const assertive = view.container.querySelector('.sr-only[role="alert"]');
    expect(polite?.getAttribute('aria-live')).toBe('polite');
    expect(polite?.getAttribute('aria-atomic')).toBe('true');
    expect(assertive?.getAttribute('aria-live')).toBe('assertive');
    expect(assertive?.getAttribute('aria-atomic')).toBe('true');
    expect(polite?.textContent).toBe('');
    expect(assertive?.textContent).toBe('');

    act(() => {
      trigger?.('설정을 저장했어요.', 'polite');
    });
    expect(polite?.textContent).toBe('');
    act(() => {
      vi.advanceTimersByTime(25);
    });
    expect(polite?.textContent).toBe('설정을 저장했어요.');

    // Rapid duplicate within 100ms is deduplicated without clearing
    act(() => {
      vi.advanceTimersByTime(30);
      trigger?.('설정을 저장했어요.', 'polite');
    });
    expect(polite?.textContent).toBe('설정을 저장했어요.');

    // Repeated identical message after dedupe window briefly clears before re-writing
    act(() => {
      vi.advanceTimersByTime(100);
      trigger?.('설정을 저장했어요.', 'polite');
    });
    expect(polite?.textContent).toBe('');
    act(() => {
      vi.advanceTimersByTime(25);
    });
    expect(polite?.textContent).toBe('설정을 저장했어요.');

    // Assertive message routes to assertive region independently
    act(() => {
      trigger?.('저장에 실패했어요.', 'assertive');
    });
    act(() => {
      vi.advanceTimersByTime(25);
    });
    expect(assertive?.textContent).toBe('저장에 실패했어요.');
  });

  it('TransientNoticeProvider keeps popover purely visual and announces politely', () => {
    vi.useFakeTimers();
    let showToast: ((msg: string) => void) | null = null;

    function Trigger() {
      const notify = useTransientNotice();
      showToast = notify;
      return createElement(TransientNotice, { content: null });
    }

    const view = mountWithDom(
      createElement(
        LiveAnnouncerProvider,
        null,
        createElement(TransientNoticeProvider, null, createElement(Trigger))
      )
    );
    cleanup = view.unmount;

    const host = view.container.querySelector('.transient-notices');
    expect(host?.hasAttribute('aria-live')).toBe(false);

    act(() => {
      showToast?.('복사했어요.');
    });

    const item = view.container.querySelector('.transient-notice');
    expect(item?.hasAttribute('role')).toBe(false);
    expect(item?.textContent).toContain('복사했어요.');

    act(() => {
      vi.advanceTimersByTime(25);
    });
    expect(view.container.querySelector('.sr-only[role="status"]')?.textContent).toBe(
      '복사했어요.'
    );
  });

  it('NoticeBanner and DismissibleError announce without dynamic roles and support announcement/announce props', () => {
    vi.useFakeTimers();

    const view = mountWithDom(
      createElement(
        LiveAnnouncerProvider,
        null,
        createElement(
          NoticeBanner,
          { tone: 'info', announcement: '유지보수 중이에요.' } as Parameters<
            typeof NoticeBanner
          >[0],
          createElement('strong', null, '유지보수 중이에요.'),
          createElement('details', null, createElement('summary', null, '자세히'))
        ),
        createElement(DismissibleError, { error: '요청에 실패했어요.', onDismiss: () => {} })
      )
    );
    cleanup = view.unmount;

    const banners = view.container.querySelectorAll('.notice-banner');
    expect(banners).toHaveLength(2);
    for (const banner of banners) {
      expect(banner.hasAttribute('role')).toBe(false);
    }

    act(() => {
      vi.advanceTimersByTime(25);
    });
    expect(view.container.querySelector('.sr-only[role="status"]')?.textContent).toBe(
      '유지보수 중이에요.'
    );
    expect(view.container.querySelector('.sr-only[role="alert"]')?.textContent).toBe(
      '요청에 실패했어요.'
    );

    // announce={false} suppresses announcements
    view.rerender(
      createElement(
        LiveAnnouncerProvider,
        null,
        createElement(
          NoticeBanner,
          { tone: 'error', announce: false } as Parameters<typeof NoticeBanner>[0],
          '무시할 오류'
        )
      )
    );
    act(() => {
      vi.advanceTimersByTime(25);
    });
    expect(view.container.querySelector('.sr-only[role="alert"]')?.textContent).toBe(
      '요청에 실패했어요.'
    );
  });

  it('LoadingState delays polite loading announcement by 200ms and announces errors assertively', () => {
    vi.useFakeTimers();

    const view = mountWithDom(
      createElement(
        LiveAnnouncerProvider,
        null,
        createElement(LoadingState, { loading: true, label: '장면을 불러오는 중이에요…' })
      )
    );
    cleanup = view.unmount;

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(view.container.querySelector('.loading-state-status')).toBeNull();
    expect(view.container.querySelector('.sr-only[role="status"]')?.textContent).toBe('');

    act(() => {
      vi.advanceTimersByTime(50);
    });
    act(() => {
      vi.advanceTimersByTime(25);
    });
    const statusEl = view.container.querySelector('.loading-state-status');
    expect(statusEl).not.toBeNull();
    expect(statusEl?.hasAttribute('role')).toBe(false);
    expect(view.container.querySelector('.sr-only[role="status"]')?.textContent).toBe(
      '장면을 불러오는 중이에요…'
    );

    view.rerender(
      createElement(
        LiveAnnouncerProvider,
        null,
        createElement(LoadingState, {
          loading: false,
          error: '네트워크 연결을 확인해 주세요.',
          errorLabel: '불러오지 못했어요.',
        })
      )
    );
    act(() => {
      vi.advanceTimersByTime(25);
    });
    const errorEl = view.container.querySelector('.loading-state-error');
    expect(errorEl).not.toBeNull();
    expect(errorEl?.hasAttribute('role')).toBe(false);
    expect(view.container.querySelector('.sr-only[role="alert"]')?.textContent).toBe(
      '불러오지 못했어요. 네트워크 연결을 확인해 주세요.'
    );
  });

  it('Dialog renders its own scoped LiveAnnouncerProvider so modal notices announce inside the dialog subtree', () => {
    vi.useFakeTimers();
    let triggerDialogToast: ((msg: string) => void) | null = null;

    function ModalContent() {
      const [showError, setShowError] = useState(true);
      const notify = useTransientNotice();
      triggerDialogToast = notify;
      return createElement(
        'div',
        null,
        showError &&
          createElement(DismissibleError, {
            error: '모달 저장 오류예요.',
            onDismiss: () => setShowError(false),
          })
      );
    }

    const view = mountWithDom(
      createElement(
        LiveAnnouncerProvider,
        null,
        createElement(
          TransientNoticeProvider,
          null,
          createElement(
            Dialog,
            { open: true, title: '테스트 모달', onClose: () => {} } as Parameters<typeof Dialog>[0],
            createElement(ModalContent)
          )
        )
      )
    );
    cleanup = view.unmount;

    const dialog = view.container.querySelector('dialog');
    expect(dialog).not.toBeNull();
    const dialogPolite = dialog?.querySelector('.sr-only[role="status"]');
    const dialogAssertive = dialog?.querySelector('.sr-only[role="alert"]');
    expect(dialogPolite).not.toBeNull();
    expect(dialogAssertive).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(25);
    });
    expect(dialogAssertive?.textContent).toBe('모달 저장 오류예요.');

    act(() => {
      triggerDialogToast?.('모달에서 복사했어요.');
      vi.advanceTimersByTime(25);
    });
    expect(dialogPolite?.textContent).toBe('모달에서 복사했어요.');
  });
});
