import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Bookmark } from '../core/reading-state.js';

type EventListenerEntry = {
  listener: (event: MiniEvent) => void;
  capture: boolean;
};

type MiniEvent = {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  target: MiniNode | null;
  currentTarget: MiniNode | null;
  preventDefault: () => void;
  stopPropagation: () => void;
  stopImmediatePropagation: () => void;
};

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
  value: string;
  defaultValue: string;
  disabled: boolean;
  open: boolean;
  showModal: () => void;
  close: () => void;
  focus: () => void;
  closest: (selector: string) => MiniNode | null;
  contains: (other: MiniNode | null) => boolean;
  matches: (selector: string) => boolean;
  appendChild: (child: MiniNode) => MiniNode;
  insertBefore: (child: MiniNode, ref: MiniNode | null) => MiniNode;
  removeChild: (child: MiniNode) => MiniNode;
  setAttribute: (name: string, value: string) => void;
  setAttributeNS: (_ns: string | null, name: string, value: string) => void;
  removeAttribute: (name: string) => void;
  getAttribute: (name: string) => string | null;
  getAttributeNames: () => string[];
  hasAttribute: (name: string) => boolean;
  addEventListener: (
    type: string,
    listener: (event: MiniEvent) => void,
    options?: boolean | { capture?: boolean }
  ) => void;
  removeEventListener: (
    type: string,
    listener: (event: MiniEvent) => void,
    options?: boolean | { capture?: boolean }
  ) => void;
  dispatchEvent: (event: MiniEvent) => boolean;
  querySelectorAll: (selector: string) => MiniNode[];
  querySelector: (selector: string) => MiniNode | null;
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
  addEventListener: (
    type: string,
    listener: (event: MiniEvent) => void,
    options?: boolean | { capture?: boolean }
  ) => void;
  removeEventListener: (
    type: string,
    listener: (event: MiniEvent) => void,
    options?: boolean | { capture?: boolean }
  ) => void;
  dispatchEvent: (event: MiniEvent) => boolean;
};

function createMiniDom() {
  class MiniNodeClass {}
  class MiniElementClass extends MiniNodeClass {}
  class MiniHTMLElementClass extends MiniElementClass {}
  class MiniHTMLIFrameElementClass extends MiniHTMLElementClass {}
  class MiniSVGElementClass extends MiniElementClass {}

  const listenersMap = new WeakMap<object, Map<string, EventListenerEntry[]>>();
  const docListeners = new Map<string, EventListenerEntry[]>();

  const addListener = (
    map: Map<string, EventListenerEntry[]>,
    type: string,
    listener: (event: MiniEvent) => void,
    options?: boolean | { capture?: boolean }
  ) => {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = map.get(type) ?? [];
    list.push({ listener, capture });
    map.set(type, list);
  };

  const removeListener = (
    map: Map<string, EventListenerEntry[]>,
    type: string,
    listener: (event: MiniEvent) => void,
    options?: boolean | { capture?: boolean }
  ) => {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = map.get(type);
    if (!list) return;
    const index = list.findIndex(
      (entry) => entry.listener === listener && entry.capture === capture
    );
    if (index >= 0) list.splice(index, 1);
  };

  const linkSiblings = (parent: MiniNode) => {
    const children = parent.childNodes;
    parent.firstChild = children[0] ?? null;
    parent.lastChild = children[children.length - 1] ?? null;
    for (let i = 0; i < children.length; i++) {
      children[i].previousSibling = i > 0 ? children[i - 1] : null;
      children[i].nextSibling = i + 1 < children.length ? children[i + 1] : null;
    }
  };

  const matchesSimpleSelector = (node: MiniNode, selector: string): boolean => {
    if (node.nodeType !== 1) return false;
    if (selector.startsWith('.')) {
      const cls = selector.slice(1);
      return node.className.split(/\s+/).includes(cls);
    }
    if (selector === ':disabled') return Boolean(node.disabled);
    return node.nodeName.toLowerCase() === selector.toLowerCase();
  };

  const makeNode = (
    ownerDocument: MiniDocument,
    nodeType: number,
    nodeName: string,
    text = '',
    isSvg = false
  ): MiniNode => {
    let textValue = text;
    let htmlValue = '';
    let valueStr = '';
    const attributes = new Map<string, string>();
    const nodeListeners = new Map<string, EventListenerEntry[]>();
    const base =
      nodeType === 1
        ? Object.create(isSvg ? MiniSVGElementClass.prototype : MiniHTMLElementClass.prototype)
        : Object.create(MiniNodeClass.prototype);

    const node: MiniNode = Object.assign(base, {
      nodeType,
      nodeName,
      tagName: nodeType === 1 ? nodeName : undefined,
      namespaceURI: isSvg ? 'http://www.w3.org/2000/svg' : 'http://www.w3.org/1999/xhtml',
      ownerDocument,
      parentNode: null,
      childNodes: [] as MiniNode[],
      firstChild: null,
      lastChild: null,
      nextSibling: null,
      previousSibling: null,
      attributes,
      style: {},
      dataset: {},
      disabled: false,
      open: false,
      showModal() {
        node.open = true;
        attributes.set('open', '');
      },
      close() {
        node.open = false;
        attributes.delete('open');
      },
      focus() {
        ownerDocument.activeElement = node;
      },
      closest(selector: string) {
        let current: MiniNode | null = node;
        while (current) {
          if (matchesSimpleSelector(current, selector)) return current;
          current = current.parentNode;
        }
        return null;
      },
      contains(other: MiniNode | null) {
        let current = other;
        while (current) {
          if (current === node) return true;
          current = current.parentNode;
        }
        return false;
      },
      matches(selector: string) {
        return matchesSimpleSelector(node, selector);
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
        if (name === 'disabled') node.disabled = true;
        if (name === 'value') valueStr = String(value);
      },
      setAttributeNS(_ns: string | null, name: string, value: string) {
        attributes.set(name, String(value));
      },
      removeAttribute(name: string) {
        attributes.delete(name);
        if (name === 'disabled') node.disabled = false;
      },
      getAttribute(name: string) {
        return attributes.get(name) ?? null;
      },
      getAttributeNames() {
        return [...attributes.keys()];
      },
      hasAttribute(name: string) {
        return attributes.has(name);
      },
      addEventListener(
        type: string,
        listener: (event: MiniEvent) => void,
        options?: boolean | { capture?: boolean }
      ) {
        addListener(nodeListeners, type, listener, options);
      },
      removeEventListener(
        type: string,
        listener: (event: MiniEvent) => void,
        options?: boolean | { capture?: boolean }
      ) {
        removeListener(nodeListeners, type, listener, options);
      },
      dispatchEvent(event: MiniEvent) {
        event.target = node;
        const path: MiniNode[] = [];
        let current: MiniNode | null = node;
        while (current) {
          path.push(current);
          current = current.parentNode;
        }
        for (let i = path.length - 1; i >= 0; i--) {
          if (event.propagationStopped) break;
          const el = path[i];
          const entries = [...(listenersMap.get(el)?.get(event.type) ?? [])];
          for (const entry of entries) {
            if (!entry.capture) continue;
            event.currentTarget = el;
            entry.listener(event);
            if (event.propagationStopped) break;
          }
        }
        for (let i = 0; i < path.length; i++) {
          if (event.propagationStopped) break;
          if (i > 0 && !event.bubbles) break;
          const el = path[i];
          const entries = [...(listenersMap.get(el)?.get(event.type) ?? [])];
          for (const entry of entries) {
            if (entry.capture) continue;
            event.currentTarget = el;
            entry.listener(event);
            if (event.propagationStopped) break;
          }
        }
        if (event.bubbles && !event.propagationStopped) {
          for (const entry of [...(docListeners.get(event.type) ?? [])]) {
            if (entry.capture) continue;
            event.currentTarget = null;
            entry.listener(event);
            if (event.propagationStopped) break;
          }
        }
        return !event.defaultPrevented;
      },
      querySelectorAll(selector: string) {
        const result: MiniNode[] = [];
        const walk = (n: MiniNode) => {
          for (const child of n.childNodes) {
            if (matchesSimpleSelector(child, selector)) result.push(child);
            walk(child);
          }
        };
        walk(node);
        return result;
      },
      querySelector(selector: string) {
        return node.querySelectorAll(selector)[0] ?? null;
      },
      remove() {
        node.parentNode?.removeChild(node);
      },
    });

    Object.defineProperties(node, {
      children: {
        get: () => node.childNodes.filter((child) => child.nodeType === 1),
        enumerable: true,
      },
      nodeValue: {
        get: () => (nodeType === 3 || nodeType === 8 ? textValue : null),
        set: (val: string | null) => {
          textValue = val ?? '';
        },
        enumerable: true,
      },
      textContent: {
        get: () =>
          nodeType === 3 || nodeType === 8
            ? textValue
            : node.childNodes.map((child) => child.textContent).join(''),
        set: (val: string) => {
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
        enumerable: true,
      },
      innerHTML: {
        get: () => htmlValue,
        set: (val: string) => {
          htmlValue = String(val);
        },
        enumerable: true,
      },
      className: {
        get: () => attributes.get('class') ?? '',
        set: (val: string) => {
          attributes.set('class', val);
        },
        enumerable: true,
      },
      value: {
        get: () => valueStr,
        set: (val: string) => {
          valueStr = String(val);
        },
        enumerable: true,
      },
      defaultValue: {
        get: () => valueStr,
        set: (val: string) => {
          valueStr = String(val);
        },
        enumerable: true,
      },
    });

    listenersMap.set(node, nodeListeners);
    return node;
  };

  const doc: MiniDocument = {
    nodeType: 9,
    nodeName: '#document',
    defaultView: null as unknown,
    documentElement: null as unknown as MiniNode,
    head: null as unknown as MiniNode,
    body: null as unknown as MiniNode,
    activeElement: null,
    createElement(tag: string) {
      return makeNode(doc, 1, tag.toUpperCase());
    },
    createElementNS(ns: string, tag: string) {
      const el = makeNode(doc, 1, tag, '', ns === 'http://www.w3.org/2000/svg');
      el.namespaceURI = ns;
      return el;
    },
    createTextNode(text: string) {
      return makeNode(doc, 3, '#text', text);
    },
    createComment(text: string) {
      return makeNode(doc, 8, '#comment', text);
    },
    addEventListener(type, listener, options) {
      addListener(docListeners, type, listener, options);
    },
    removeEventListener(type, listener, options) {
      removeListener(docListeners, type, listener, options);
    },
    dispatchEvent() {
      return true;
    },
  };

  doc.documentElement = doc.createElement('html');
  doc.head = doc.createElement('head');
  doc.body = doc.createElement('body');
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  const win = {
    document: doc,
    navigator: { userAgent: 'node' },
    HTMLElement: MiniHTMLElementClass,
    HTMLIFrameElement: MiniHTMLIFrameElementClass,
    Element: MiniElementClass,
    Node: MiniNodeClass,
    SVGElement: MiniSVGElementClass,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    getComputedStyle: () => ({}),
  };
  doc.defaultView = win;

  return { window: win, document: doc };
}

function createEvent(type: string): MiniEvent {
  const event: MiniEvent = {
    type,
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    propagationStopped: false,
    target: null,
    currentTarget: null,
    preventDefault() {
      event.defaultPrevented = true;
    },
    stopPropagation() {
      event.propagationStopped = true;
    },
    stopImmediatePropagation() {
      event.propagationStopped = true;
    },
  };
  return event;
}

function installMiniDom() {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    'window',
    'document',
    'HTMLElement',
    'HTMLIFrameElement',
    'Element',
    'Node',
    'SVGElement',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;
  const previous = new Map<string, { had: boolean; value: unknown }>();
  for (const key of keys) {
    previous.set(key, { had: key in g, value: g[key] });
  }
  const { window: win, document: doc } = createMiniDom();
  g.window = win;
  g.document = doc;
  g.HTMLElement = win.HTMLElement;
  g.HTMLIFrameElement = win.HTMLIFrameElement;
  g.Element = win.Element;
  g.Node = win.Node;
  g.SVGElement = win.SVGElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  return {
    document: doc,
    restore() {
      for (const key of keys) {
        const prev = previous.get(key)!;
        if (prev.had) g[key] = prev.value;
        else delete g[key];
      }
    },
  };
}

function makeBookmark(overrides: Partial<Bookmark> & { id: string; sourceId?: string }): Bookmark {
  const sourceId = overrides.sourceId ?? overrides.target?.sourceId ?? 'src-1';
  const chatId = overrides.target?.chatId ?? 'chat-1';
  return {
    id: overrides.id,
    revision: overrides.revision ?? 1,
    target: overrides.target ?? {
      chatId,
      sourceId,
      representation: 'original',
    },
    title: overrides.title ?? '장면 1',
    note: overrides.note ?? '',
    quote: overrides.quote ?? '본문 인용',
    createdAt: overrides.createdAt ?? '2026-01-01T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-01-01T00:00:00.000Z',
  };
}

function findButtonByLabel(root: MiniNode, label: string): MiniNode | null {
  return (
    root.querySelectorAll('button').find((btn) => btn.getAttribute('aria-label') === label) ?? null
  );
}

function hasIconClass(button: MiniNode | null, iconClass: string): boolean {
  if (!button) return false;
  return button.querySelectorAll('svg').some((svg) => svg.className.includes(iconClass));
}

describe('BookmarkButton shared query cache state', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
    vi.doUnmock('../web/lib/api.js');
    vi.resetModules();
  });

  async function loadBookmarkModule(callEndpointMock: ReturnType<typeof vi.fn>) {
    vi.resetModules();
    vi.doMock('../web/lib/api.js', async () => {
      const actual = await vi.importActual<typeof import('../web/lib/api.js')>('../web/lib/api.js');
      return {
        ...actual,
        callEndpoint: callEndpointMock,
      };
    });
    const [{ BookmarkButton }, { personalWorkspaceEndpoints }, { queryKeys }] = await Promise.all([
      import('../web/features/reader/Bookmarks.js'),
      import('#contracts'),
      import('../web/lib/query-client.js'),
    ]);
    return { BookmarkButton, endpoints: personalWorkspaceEndpoints, queryKeys };
  }

  function createQueryClient() {
    const client = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          staleTime: Number.POSITIVE_INFINITY,
        },
      },
    });
    cleanups.push(() => client.clear());
    return client;
  }

  it('restores BookmarkCheck from cached bookmarks on remount and edits instead of duplicating on click', async () => {
    const dom = installMiniDom();
    cleanups.push(dom.restore);

    const older = makeBookmark({
      id: 'bm-1',
      sourceId: 'src-1',
      title: '첫 책갈피',
      note: '이전 메모',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const newer = makeBookmark({
      id: 'bm-2',
      sourceId: 'src-1',
      title: '최근 책갈피',
      note: '최신 메모',
      createdAt: '2026-01-01T00:01:00.000Z',
    });
    const otherScene = makeBookmark({
      id: 'bm-3',
      sourceId: 'src-2',
      title: '다른 장면 책갈피',
    });

    const callEndpointMock = vi.fn(async (endpoint: { path?: string }) => {
      if (endpoint.path?.includes('/bookmarks') && !endpoint.path.includes(':id')) {
        return [older, newer, otherScene];
      }
      throw new Error(`Unexpected endpoint call: ${String(endpoint.path)}`);
    });
    const { BookmarkButton, endpoints, queryKeys } = await loadBookmarkModule(callEndpointMock);
    const queryClient = createQueryClient();
    queryClient.setQueryData<Bookmark[]>(queryKeys.bookmarks('chat-1'), [older, newer, otherScene]);

    const capture = vi.fn(() => ({
      target: { chatId: 'chat-1', sourceId: 'src-1', representation: 'original' as const },
      quote: '인용',
    }));

    const renderInto = (container: MiniNode) => {
      const root = createRoot(container as unknown as HTMLElement);
      act(() => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(BookmarkButton, {
              chatId: 'chat-1',
              sourceId: 'src-1',
              title: '장면 1',
              capture,
            })
          )
        );
      });
      return root;
    };

    // First mount
    const container1 = dom.document.createElement('div');
    dom.document.body.appendChild(container1);
    const root1 = renderInto(container1);
    expect(
      hasIconClass(
        findButtonByLabel(container1, '책갈피 추가됨, 메모 편집'),
        'lucide-bookmark-check'
      )
    ).toBe(true);
    expect(findButtonByLabel(container1, '새 책갈피 추가')).not.toBeNull();

    // Unmount and remount fresh BookmarkButton against the same query cache
    act(() => root1.unmount());
    container1.remove();

    const container2 = dom.document.createElement('div');
    dom.document.body.appendChild(container2);
    const root2 = renderInto(container2);
    cleanups.push(() => {
      act(() => root2.unmount());
      container2.remove();
    });

    const savedButton = findButtonByLabel(container2, '책갈피 추가됨, 메모 편집');
    expect(hasIconClass(savedButton, 'lucide-bookmark-check')).toBe(true);
    expect(findButtonByLabel(container2, '새 책갈피 추가')).not.toBeNull();

    // Clicking the saved button opens BookmarkEditor for the latest matching bookmark without calling addBookmark
    act(() => {
      savedButton!.dispatchEvent(createEvent('click'));
    });

    const dialog = container2.querySelector('.bookmark-dialog');
    expect(dialog).not.toBeNull();
    expect(dialog?.open).toBe(true);
    expect(dialog?.querySelector('input')?.value).toBe('최근 책갈피');
    expect(dialog?.querySelector('textarea')?.value).toBe('최신 메모');
    expect(callEndpointMock).not.toHaveBeenCalledWith(endpoints.addBookmark, expect.anything());
    expect(capture).not.toHaveBeenCalled();
  });

  it('reverts the icon and closes BookmarkEditor when the bookmark is deleted from the query cache', async () => {
    const dom = installMiniDom();
    cleanups.push(dom.restore);

    const existing = makeBookmark({
      id: 'bm-1',
      sourceId: 'src-1',
      title: '장면 1',
      note: '메모',
    });

    const callEndpointMock = vi.fn(async (endpoint: { path?: string }) => {
      if (endpoint.path?.includes('/bookmarks')) return [existing];
      throw new Error(`Unexpected endpoint call: ${String(endpoint.path)}`);
    });
    const { BookmarkButton, queryKeys } = await loadBookmarkModule(callEndpointMock);
    const queryClient = createQueryClient();
    queryClient.setQueryData<Bookmark[]>(queryKeys.bookmarks('chat-1'), [existing]);

    const container = dom.document.createElement('div');
    dom.document.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    cleanups.push(() => {
      act(() => root.unmount());
      container.remove();
    });

    act(() => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(BookmarkButton, {
            chatId: 'chat-1',
            sourceId: 'src-1',
            title: '장면 1',
            capture: () => ({
              target: { chatId: 'chat-1', sourceId: 'src-1', representation: 'original' as const },
              quote: '인용',
            }),
          })
        )
      );
    });

    const savedButton = findButtonByLabel(container, '책갈피 추가됨, 메모 편집');
    expect(hasIconClass(savedButton, 'lucide-bookmark-check')).toBe(true);

    // Open BookmarkEditor
    act(() => {
      savedButton!.dispatchEvent(createEvent('click'));
    });
    expect(container.querySelector('.bookmark-dialog')?.open).toBe(true);

    // Delete the bookmark from the shared query cache (e.g. from BookmarkList or SSE invalidation)
    await act(async () => {
      queryClient.setQueryData<Bookmark[]>(queryKeys.bookmarks('chat-1'), []);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelector('.bookmark-dialog')).toBeNull();
    expect(findButtonByLabel(container, '책갈피 추가됨, 메모 편집')).toBeNull();
    expect(findButtonByLabel(container, '새 책갈피 추가')).toBeNull();
    expect(hasIconClass(findButtonByLabel(container, '책갈피 추가'), 'lucide-bookmark-plus')).toBe(
      true
    );
  });

  it('falls back to an earlier bookmark on the same scene when the newest bookmark is deleted', async () => {
    const dom = installMiniDom();
    cleanups.push(dom.restore);

    const first = makeBookmark({
      id: 'bm-1',
      sourceId: 'src-1',
      title: '첫 번째 책갈피',
      note: '첫 메모',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const second = makeBookmark({
      id: 'bm-2',
      sourceId: 'src-1',
      title: '두 번째 책갈피',
      note: '둘째 메모',
      createdAt: '2026-01-01T00:01:00.000Z',
    });

    const callEndpointMock = vi.fn(async (endpoint: { path?: string }) => {
      if (endpoint.path?.includes('/bookmarks')) return [first, second];
      throw new Error(`Unexpected endpoint call: ${String(endpoint.path)}`);
    });
    const { BookmarkButton, queryKeys } = await loadBookmarkModule(callEndpointMock);
    const queryClient = createQueryClient();
    queryClient.setQueryData<Bookmark[]>(queryKeys.bookmarks('chat-1'), [first, second]);

    const container = dom.document.createElement('div');
    dom.document.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    cleanups.push(() => {
      act(() => root.unmount());
      container.remove();
    });

    act(() => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(BookmarkButton, {
            chatId: 'chat-1',
            sourceId: 'src-1',
            title: '장면 1',
            capture: () => null,
          })
        )
      );
    });

    // Open editor for newest bookmark, then delete only the newest bookmark
    act(() => {
      findButtonByLabel(container, '책갈피 추가됨, 메모 편집')!.dispatchEvent(createEvent('click'));
    });
    expect(container.querySelector('.bookmark-dialog')?.querySelector('input')?.value).toBe(
      '두 번째 책갈피'
    );

    await act(async () => {
      queryClient.setQueryData<Bookmark[]>(queryKeys.bookmarks('chat-1'), [first]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Editor for deleted bm-2 closes, while button stays saved pointing to bm-1
    expect(container.querySelector('.bookmark-dialog')).toBeNull();
    const savedButton = findButtonByLabel(container, '책갈피 추가됨, 메모 편집');
    expect(hasIconClass(savedButton, 'lucide-bookmark-check')).toBe(true);

    act(() => {
      savedButton!.dispatchEvent(createEvent('click'));
    });
    expect(container.querySelector('.bookmark-dialog')?.querySelector('input')?.value).toBe(
      '첫 번째 책갈피'
    );
  });

  it('updates queryKeys.bookmarks(chatId) immediately when adding a bookmark', async () => {
    const dom = installMiniDom();
    cleanups.push(dom.restore);

    let serverBookmarks: Bookmark[] = [];
    const callEndpointMock = vi.fn(
      async (endpoint: { method?: string; path?: string }, params: Record<string, unknown>) => {
        if (endpoint.method === 'GET' && endpoint.path?.includes('/bookmarks')) {
          return serverBookmarks;
        }
        if (endpoint.method === 'POST' && endpoint.path?.includes('/bookmarks')) {
          const created = makeBookmark({
            id: String(params.id),
            target: params.target as Bookmark['target'],
            title: String(params.title),
            note: String(params.note ?? ''),
            quote: String(params.quote ?? ''),
          });
          serverBookmarks = [...serverBookmarks, created];
          return created;
        }
        throw new Error(`Unexpected endpoint call: ${endpoint.method} ${endpoint.path}`);
      }
    );

    const { BookmarkButton, queryKeys } = await loadBookmarkModule(callEndpointMock);
    const queryClient = createQueryClient();
    queryClient.setQueryData<Bookmark[]>(queryKeys.bookmarks('chat-1'), []);

    const container = dom.document.createElement('div');
    dom.document.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    cleanups.push(() => {
      act(() => root.unmount());
      container.remove();
    });

    act(() => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(BookmarkButton, {
            chatId: 'chat-1',
            sourceId: 'src-1',
            title: '장면 1',
            capture: () => ({
              target: { chatId: 'chat-1', sourceId: 'src-1', representation: 'original' as const },
              quote: '새 인용',
            }),
          })
        )
      );
    });

    const addButton = findButtonByLabel(container, '책갈피 추가');
    expect(hasIconClass(addButton, 'lucide-bookmark-plus')).toBe(true);

    await act(async () => {
      addButton!.dispatchEvent(createEvent('click'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const cached = queryClient.getQueryData<Bookmark[]>(queryKeys.bookmarks('chat-1'));
    expect(cached).toHaveLength(1);
    expect(cached?.[0].target.sourceId).toBe('src-1');
    expect(
      hasIconClass(
        findButtonByLabel(container, '책갈피 추가됨, 메모 편집'),
        'lucide-bookmark-check'
      )
    ).toBe(true);
    expect(findButtonByLabel(container, '새 책갈피 추가')).not.toBeNull();
  });
});
