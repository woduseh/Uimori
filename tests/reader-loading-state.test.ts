import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReaderDetail } from '../core/types.js';
import { ReaderLoadingState } from '../web/features/reader/ReaderLoadingState.js';
import {
  resolveVisibleReaderDetail,
  retainReaderDetailOnCacheMiss,
} from '../web/features/story/useReaderLoader.js';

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
  remove: () => void;
  [key: string]: unknown;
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
    ownerDocument: MiniDocument,
    nodeType: number,
    nodeName: string,
    text = ''
  ): MiniNode => {
    let textValue = text;
    let htmlValue = '';
    const attributes = new Map<string, string>();
    const node: MiniNode = {
      nodeType,
      nodeName,
      tagName: nodeType === 1 ? nodeName : undefined,
      namespaceURI: 'http://www.w3.org/1999/xhtml',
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
      get nodeValue() {
        return nodeType === 3 || nodeType === 8 ? textValue : null;
      },
      set nodeValue(val: string | null) {
        textValue = val ?? '';
      },
      get textContent() {
        if (nodeType === 3 || nodeType === 8) return textValue;
        return node.childNodes.map((child) => child.textContent).join('');
      },
      set textContent(val: string) {
        textValue = String(val);
        if (nodeType === 1) {
          for (const child of node.childNodes) child.parentNode = null;
          node.childNodes = [];
          if (textValue) {
            const textNode = makeNode(ownerDocument, 3, '#text', textValue);
            textNode.parentNode = node;
            node.childNodes.push(textNode);
          }
          linkSiblings(node);
        }
      },
      get innerHTML() {
        return htmlValue;
      },
      set innerHTML(val: string) {
        htmlValue = String(val);
      },
      get className() {
        return attributes.get('class') ?? '';
      },
      set className(val: string) {
        attributes.set('class', val);
      },
      appendChild(child: MiniNode) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = node;
        node.childNodes.push(child);
        linkSiblings(node);
        return child;
      },
      insertBefore(child: MiniNode, ref: MiniNode | null) {
        if (child.parentNode) child.parentNode.removeChild(child);
        const index = ref ? node.childNodes.indexOf(ref) : -1;
        child.parentNode = node;
        if (index >= 0) node.childNodes.splice(index, 0, child);
        else node.childNodes.push(child);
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
    activeElement: null as MiniNode | null,
    createElement(tag: string) {
      return makeNode(doc, 1, tag.toUpperCase());
    },
    createElementNS(ns: string, tag: string) {
      const el = makeNode(doc, 1, tag);
      el.namespaceURI = ns;
      return el;
    },
    createTextNode(text: string) {
      return makeNode(doc, 3, '#text', text);
    },
    createComment(text: string) {
      return makeNode(doc, 8, '#comment', text);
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
    Node: MiniNodeClass,
    Element: MiniElementClass,
    HTMLElement: MiniHTMLElementClass,
    HTMLIFrameElement: MiniHTMLIFrameElementClass,
    SVGElement: MiniSVGElementClass,
    navigator: { userAgent: 'node' },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;

  return { doc, win };
}

function findByClass(node: MiniNode, className: string): MiniNode | null {
  if (node.nodeType === 1 && node.className.split(/\s+/u).filter(Boolean).includes(className)) {
    return node;
  }
  for (const child of node.childNodes) {
    const found = findByClass(child, className);
    if (found) return found;
  }
  return null;
}

function findByTag(node: MiniNode, tagName: string): MiniNode | null {
  if (node.nodeType === 1 && node.tagName === tagName.toUpperCase()) return node;
  for (const child of node.childNodes) {
    const found = findByTag(child, tagName);
    if (found) return found;
  }
  return null;
}

function makeDetail(chatId: string, order = ['scene-1']): ReaderDetail {
  return {
    chat: {
      id: chatId,
      title: `Chat ${chatId}`,
      botId: 'bot-1',
      headRevision: order.at(-1) ?? null,
      settingsRevision: 0,
      settings: { maxCalls: 1 },
    },
    sources: order.map((id) => ({
      id,
      chatId,
      runId: `run-${id}`,
      parentRevision: null,
      hash: id,
      text: `Scene ${id}`,
    })),
    runs: [],
    jobs: [],
    reader: {
      cursor: 1,
      order,
      start: 0,
      total: order.length,
      projection: true,
      previous: null,
      next: null,
      latest: null,
      navigation: [],
      activeJobs: 0,
      presentationRevisions: {},
    },
  };
}

describe('ReaderLoadingState', () => {
  const globalKeys = [
    'window',
    'document',
    'Node',
    'Element',
    'HTMLElement',
    'HTMLIFrameElement',
    'SVGElement',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;
  const savedGlobals = new Map<string, unknown>();

  afterEach(() => {
    vi.useRealTimers();
    const g = globalThis as Record<string, unknown>;
    for (const key of globalKeys) {
      if (!savedGlobals.has(key)) continue;
      const previous = savedGlobals.get(key);
      if (previous === undefined) delete g[key];
      else g[key] = previous;
    }
    savedGlobals.clear();
  });

  function mountReaderLoadingState() {
    const { doc, win } = createMiniDom();
    const g = globalThis as Record<string, unknown>;
    for (const key of globalKeys) {
      if (!savedGlobals.has(key)) savedGlobals.set(key, g[key]);
    }
    g.window = win;
    g.document = doc;
    g.Node = win.Node;
    g.Element = win.Element;
    g.HTMLElement = win.HTMLElement;
    g.HTMLIFrameElement = win.HTMLIFrameElement;
    g.SVGElement = win.SVGElement;
    g.IS_REACT_ACT_ENVIRONMENT = true;
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    return { container, root };
  }

  it('waits 200ms before showing the loading skeleton to avoid fast-load flicker and reveals the slow notice after 3000ms', () => {
    vi.useFakeTimers();
    const { container, root } = mountReaderLoadingState();
    const onRetry = vi.fn();

    act(() => {
      root.render(createElement(ReaderLoadingState, { loading: true, error: null, onRetry }));
    });

    expect(findByClass(container, 'reader-loading')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(199);
    });
    expect(findByClass(container, 'reader-loading')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(findByClass(container, 'reader-loading')).not.toBeNull();
    expect(findByClass(container, 'reader-loading-skeleton')).not.toBeNull();
    expect(container.textContent).toContain('본문을 불러오는 중이에요…');
    expect(findByClass(container, 'reader-loading-slow')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(2799);
    });
    expect(findByClass(container, 'reader-loading-slow')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(findByClass(container, 'reader-loading-slow')).not.toBeNull();
    expect(container.textContent).toContain('평소보다 조금 오래 걸리고 있어요.');

    act(() => {
      root.render(createElement(ReaderLoadingState, { loading: false, error: null, onRetry }));
    });
    expect(findByClass(container, 'reader-loading')).toBeNull();

    act(() => {
      root.unmount();
    });
  });

  it('renders error copy and retry action and shows retry status while reloading', () => {
    const { container, root } = mountReaderLoadingState();
    const onRetry = vi.fn();

    act(() => {
      root.render(
        createElement(ReaderLoadingState, {
          loading: false,
          error: '서버에 연결하지 못했어요.',
          onRetry,
        })
      );
    });

    expect(findByClass(container, 'reader-loading-error')).not.toBeNull();
    expect(container.textContent).toContain('본문을 불러오지 못했어요.');
    expect(container.textContent).toContain('서버에 연결하지 못했어요.');
    expect(findByClass(container, 'reader-loading-retry')).toBeNull();

    const retryButton = findByTag(container, 'button');
    expect(retryButton).not.toBeNull();
    expect(retryButton?.textContent).toContain('본문 다시 불러오기');

    const reactPropsKey = Object.keys(retryButton!).find((key) => key.startsWith('__reactProps$'));
    expect(reactPropsKey).toBeDefined();
    const props = retryButton![reactPropsKey!] as { onClick?: () => void };
    act(() => {
      props.onClick?.();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);

    act(() => {
      root.render(
        createElement(ReaderLoadingState, {
          loading: true,
          error: '서버에 연결하지 못했어요.',
          onRetry,
        })
      );
    });
    expect(findByClass(container, 'reader-loading-retry')).not.toBeNull();
    expect(container.textContent).toContain('본문을 다시 불러오는 중이에요…');

    act(() => {
      root.unmount();
    });
  });
});

describe('reader detail retention and visibility helpers', () => {
  it('retains loaded detail on same-chat cache miss and clears it on cross-chat or empty navigation', () => {
    const chatOneDetail = makeDetail('chat-1', ['s1', 's2']);

    expect(retainReaderDetailOnCacheMiss(chatOneDetail, 'chat-1')).toBe(chatOneDetail);
    expect(retainReaderDetailOnCacheMiss(chatOneDetail, 'chat-2')).toBeNull();
    expect(retainReaderDetailOnCacheMiss(chatOneDetail, '')).toBeNull();
    expect(retainReaderDetailOnCacheMiss(null, 'chat-1')).toBeNull();
  });

  it('keeps detail visible during active same-chat loads and background refresh errors, and clears retained detail on uncached load error', () => {
    const chatOneDetail = makeDetail('chat-1', ['s1', 's2']);

    expect(resolveVisibleReaderDetail(chatOneDetail, null, false)).toBe(chatOneDetail);
    expect(resolveVisibleReaderDetail(chatOneDetail, '불러오기 실패', false)).toBeNull();
    expect(resolveVisibleReaderDetail(chatOneDetail, '불러오기 실패', true)).toBe(chatOneDetail);
    expect(resolveVisibleReaderDetail(null, null, false)).toBeNull();
  });
});
