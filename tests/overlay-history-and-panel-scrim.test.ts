import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { subscribeAppHistory } from '../web/lib/app-history.js';
import { SidePanelHost } from '../web/ui/SidePanelHost.js';
import { useHistoryLayer } from '../web/ui/useHistoryLayer.js';
import {
  createInitialWorkspaceNavState,
  workspaceNavReducer,
} from '../web/features/workspace/workspace-nav-reducer.js';

type EventListenerFn = (event: any) => void;

type MiniElement = {
  nodeType: number;
  nodeName: string;
  tagName?: string;
  namespaceURI?: string;
  ownerDocument: MiniDoc;
  parentNode: MiniElement | null;
  childNodes: MiniElement[];
  firstChild: MiniElement | null;
  lastChild: MiniElement | null;
  nextSibling: MiniElement | null;
  previousSibling: MiniElement | null;
  attributes: Map<string, string>;
  listeners: Map<string, Set<EventListenerFn>>;
  style: Record<string, string>;
  dataset: Record<string, string>;
  id: string;
  className: string;
  hidden: boolean;
  inert: boolean;
  tabIndex: number;
  isConnected: boolean;
  nodeValue: string | null;
  textContent: string;
  appendChild: (child: MiniElement) => MiniElement;
  insertBefore: (child: MiniElement, ref: MiniElement | null) => MiniElement;
  removeChild: (child: MiniElement) => MiniElement;
  setAttribute: (name: string, value: string) => void;
  removeAttribute: (name: string) => void;
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
  addEventListener: (type: string, fn: EventListenerFn) => void;
  removeEventListener: (type: string, fn: EventListenerFn) => void;
  dispatchEvent: (event: any) => boolean;
  focus: (opts?: { preventScroll?: boolean }) => void;
  contains: (target: MiniElement | null) => boolean;
  matches: (selector: string) => boolean;
  closest: (selector: string) => MiniElement | null;
  querySelectorAll: (selector: string) => MiniElement[];
  querySelector: (selector: string) => MiniElement | null;
  checkVisibility: () => boolean;
};

type MiniDoc = {
  nodeType: number;
  nodeName: string;
  defaultView: any;
  documentElement: MiniElement;
  head: MiniElement;
  body: MiniElement;
  activeElement: MiniElement | null;
  createElement: (tag: string) => MiniElement;
  createElementNS: (_ns: string, tag: string) => MiniElement;
  createTextNode: (text: string) => MiniElement;
  createComment: (text: string) => MiniElement;
  getElementById: (id: string) => MiniElement | null;
  querySelectorAll: (selector: string) => MiniElement[];
  querySelector: (selector: string) => MiniElement | null;
  addEventListener: (type: string, fn: EventListenerFn) => void;
  removeEventListener: (type: string, fn: EventListenerFn) => void;
};

type HistoryEntry = { state: any; url: string };

class MiniNodeBase {}
class MiniElementBase extends MiniNodeBase {}
class MiniHTMLElementBase extends MiniElementBase {}
class MiniIFrameBase extends MiniHTMLElementBase {}
class MiniSVGBase extends MiniElementBase {}

function createBrowserEnv(initialUrl = 'http://localhost/?chat=chat-1') {
  const winListeners = new Map<string, Set<EventListenerFn>>();
  const docListeners = new Map<string, Set<EventListenerFn>>();
  const entries: HistoryEntry[] = [{ state: null, url: initialUrl }];
  let historyIndex = 0;

  const linkSiblings = (parent: MiniElement) => {
    const children = parent.childNodes;
    parent.firstChild = children[0] ?? null;
    parent.lastChild = children[children.length - 1] ?? null;
    for (let i = 0; i < children.length; i++) {
      children[i].previousSibling = i > 0 ? children[i - 1] : null;
      children[i].nextSibling = i + 1 < children.length ? children[i + 1] : null;
    }
  };

  const setConnected = (node: MiniElement, connected: boolean) => {
    node.isConnected = connected;
    for (const child of node.childNodes) setConnected(child, connected);
  };

  const hasClass = (node: MiniElement, cls: string) =>
    node.className.split(/\s+/u).filter(Boolean).includes(cls);

  const matchSimple = (node: MiniElement, selector: string): boolean => {
    if (node.nodeType !== 1) return false;
    const s = selector.trim();
    if (s === 'button') return node.tagName === 'BUTTON';
    if (s === 'a[href]') return node.tagName === 'A' && node.hasAttribute('href');
    if (s === 'input') return node.tagName === 'INPUT';
    if (s === 'textarea') return node.tagName === 'TEXTAREA';
    if (s === 'select') return node.tagName === 'SELECT';
    if (s === 'summary') return node.tagName === 'SUMMARY';
    if (s === '[tabindex]:not([tabindex="-1"])')
      return node.hasAttribute('tabindex') && node.getAttribute('tabindex') !== '-1';
    if (s === ':disabled') return node.hasAttribute('disabled');
    if (s === 'select > button')
      return node.tagName === 'BUTTON' && node.parentNode?.tagName === 'SELECT';
    if (s === 'dialog[open]') return node.tagName === 'DIALOG' && node.hasAttribute('open');
    if (s === 'details[open]') return node.tagName === 'DETAILS' && node.hasAttribute('open');
    if (s === '.action-menu') return hasClass(node, 'action-menu');
    if (s === '.side-panel-scrim') return hasClass(node, 'side-panel-scrim');
    if (s.startsWith('.app-shell > :is(')) {
      return (
        !!node.parentNode &&
        hasClass(node.parentNode, 'app-shell') &&
        (hasClass(node, 'sidebar') ||
          hasClass(node, 'story-workspace') ||
          hasClass(node, 'side-panel-resizer'))
      );
    }
    if (s.startsWith('.')) return hasClass(node, s.slice(1));
    if (s.startsWith('#')) return node.id === s.slice(1);
    return node.tagName === s.toUpperCase();
  };

  const matchesSelector = (node: MiniElement, selector: string) =>
    selector.split(',').some((part) => matchSimple(node, part));

  const walk = (root: MiniElement, visit: (node: MiniElement) => void) => {
    for (const child of root.childNodes) {
      visit(child);
      walk(child, visit);
    }
  };

  const makeNode = (
    ownerDocument: MiniDoc,
    nodeType: number,
    nodeName: string,
    text = ''
  ): MiniElement => {
    let textValue = text;
    const attributes = new Map<string, string>();
    const listeners = new Map<string, Set<EventListenerFn>>();
    const proto = nodeType === 1 ? MiniHTMLElementBase.prototype : MiniNodeBase.prototype;
    const node: MiniElement = Object.create(proto);
    Object.assign(node, {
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
      listeners,
      style: {},
      dataset: {},
      hidden: false,
      inert: false,
      isConnected: false,
    });

    Object.defineProperties(node, {
      id: {
        get: () => attributes.get('id') ?? '',
        set: (v: string) => attributes.set('id', String(v)),
      },
      className: {
        get: () => attributes.get('class') ?? '',
        set: (v: string) => attributes.set('class', String(v)),
      },
      tabIndex: {
        get: () => {
          const attr = attributes.get('tabindex');
          if (attr !== undefined) return Number(attr);
          return node.tagName === 'BUTTON' || node.tagName === 'INPUT' ? 0 : -1;
        },
        set: (v: number) => attributes.set('tabindex', String(v)),
      },
      nodeValue: {
        get: () => (nodeType === 3 || nodeType === 8 ? textValue : null),
        set: (v: string | null) => {
          textValue = v ?? '';
        },
      },
      textContent: {
        get: () =>
          nodeType === 3 || nodeType === 8
            ? textValue
            : node.childNodes.map((c) => c.textContent).join(''),
        set: (v: string) => {
          textValue = String(v);
          if (nodeType === 1) {
            for (const c of node.childNodes) {
              c.parentNode = null;
              setConnected(c, false);
            }
            node.childNodes = [];
            if (textValue) {
              const t = makeNode(ownerDocument, 3, '#text', textValue);
              t.parentNode = node;
              setConnected(t, node.isConnected);
              node.childNodes.push(t);
            }
            linkSiblings(node);
          }
        },
      },
    });

    node.appendChild = (child) => node.insertBefore(child, null);
    node.insertBefore = (child, ref) => {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = node;
      const idx = ref ? node.childNodes.indexOf(ref) : -1;
      if (idx >= 0) node.childNodes.splice(idx, 0, child);
      else node.childNodes.push(child);
      linkSiblings(node);
      setConnected(child, node.isConnected);
      return child;
    };
    node.removeChild = (child) => {
      const idx = node.childNodes.indexOf(child);
      if (idx >= 0) {
        node.childNodes.splice(idx, 1);
        child.parentNode = null;
        linkSiblings(node);
        setConnected(child, false);
      }
      return child;
    };
    node.setAttribute = (name, value) => {
      if (name === 'hidden') node.hidden = true;
      attributes.set(name, String(value));
    };
    node.removeAttribute = (name) => {
      if (name === 'hidden') node.hidden = false;
      attributes.delete(name);
    };
    node.getAttribute = (name) => attributes.get(name) ?? null;
    node.hasAttribute = (name) => attributes.has(name);
    node.addEventListener = (type, fn) => {
      const set = listeners.get(type) ?? new Set<EventListenerFn>();
      set.add(fn);
      listeners.set(type, set);
    };
    node.removeEventListener = (type, fn) => {
      listeners.get(type)?.delete(fn);
    };
    node.dispatchEvent = (event) => {
      const evt = {
        ...event,
        target: event.target ?? node,
        currentTarget: node,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this.propagationStopped = true;
        },
        stopImmediatePropagation() {
          this.propagationStopped = true;
        },
      };
      let current: MiniElement | null = node;
      while (current && !evt.propagationStopped) {
        evt.currentTarget = current;
        for (const fn of [...(current.listeners.get(evt.type) ?? [])]) fn(evt);
        current = current.parentNode;
      }
      if (!evt.propagationStopped) {
        for (const fn of [...(docListeners.get(evt.type) ?? [])]) fn(evt);
      }
      return !evt.defaultPrevented;
    };
    node.focus = () => {
      if (!node.inert && !node.hidden) ownerDocument.activeElement = node;
    };
    node.contains = (target) => {
      let cur = target;
      while (cur) {
        if (cur === node) return true;
        cur = cur.parentNode;
      }
      return false;
    };
    node.matches = (selector) => matchesSelector(node, selector);
    node.closest = (selector) => {
      let cur: MiniElement | null = node;
      while (cur) {
        if (matchesSelector(cur, selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    };
    node.querySelectorAll = (selector) => {
      const found: MiniElement[] = [];
      walk(node, (el) => {
        if (matchesSelector(el, selector)) found.push(el);
      });
      return found;
    };
    node.querySelector = (selector) => node.querySelectorAll(selector)[0] ?? null;
    node.checkVisibility = () => !node.hidden;
    return node;
  };

  const doc: MiniDoc = {
    nodeType: 9,
    nodeName: '#document',
    defaultView: null,
    documentElement: null as any,
    head: null as any,
    body: null as any,
    activeElement: null,
    createElement: (tag) => makeNode(doc, 1, tag.toUpperCase()),
    createElementNS: (_ns, tag) => makeNode(doc, 1, tag.toUpperCase()),
    createTextNode: (text) => makeNode(doc, 3, '#text', text),
    createComment: (text) => makeNode(doc, 8, '#comment', text),
    getElementById: (id) => {
      let match: MiniElement | null = null;
      walk(doc.documentElement, (el) => {
        if (!match && el.id === id) match = el;
      });
      return match;
    },
    querySelectorAll: (selector) => doc.documentElement.querySelectorAll(selector),
    querySelector: (selector) => doc.documentElement.querySelector(selector),
    addEventListener: (type, fn) => {
      const set = docListeners.get(type) ?? new Set<EventListenerFn>();
      set.add(fn);
      docListeners.set(type, set);
    },
    removeEventListener: (type, fn) => {
      docListeners.get(type)?.delete(fn);
    },
  };

  doc.documentElement = makeNode(doc, 1, 'HTML');
  doc.documentElement.isConnected = true;
  doc.head = makeNode(doc, 1, 'HEAD');
  doc.body = makeNode(doc, 1, 'BODY');
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  doc.activeElement = doc.body;

  const dispatchWindow = (type: string, init: Record<string, unknown> = {}) => {
    let stopped = false;
    const event = {
      type,
      ...init,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopImmediatePropagation() {
        stopped = true;
      },
    };
    for (const fn of [...(winListeners.get(type) ?? [])]) {
      if (stopped) break;
      fn(event);
    }
    return event;
  };

  const resolveUrl = (url?: string | URL | null) => {
    if (!url) return entries[historyIndex].url;
    return new URL(String(url), entries[historyIndex].url).href;
  };

  const mockHistory = {
    get length() {
      return entries.length;
    },
    get state() {
      return entries[historyIndex].state;
    },
    pushState(state: any, _unused: string, url?: string | URL | null) {
      entries.splice(historyIndex + 1);
      entries.push({ state: state === null ? null : structuredClone(state), url: resolveUrl(url) });
      historyIndex = entries.length - 1;
    },
    replaceState(state: any, _unused: string, url?: string | URL | null) {
      entries[historyIndex] = {
        state: state === null ? null : structuredClone(state),
        url: resolveUrl(url),
      };
    },
    back() {
      if (historyIndex <= 0) return;
      historyIndex--;
      dispatchWindow('popstate', { state: entries[historyIndex].state });
    },
  };

  const mockLocation = {
    get href() {
      return entries[historyIndex].url;
    },
    get search() {
      return new URL(entries[historyIndex].url).search;
    },
  };

  const mockWindow: any = {
    document: doc,
    history: mockHistory,
    location: mockLocation,
    Node: MiniNodeBase,
    Element: MiniElementBase,
    HTMLElement: MiniHTMLElementBase,
    HTMLIFrameElement: MiniIFrameBase,
    SVGElement: MiniSVGBase,
    addEventListener(type: string, fn: EventListenerFn) {
      const set = winListeners.get(type) ?? new Set<EventListenerFn>();
      set.add(fn);
      winListeners.set(type, set);
    },
    removeEventListener(type: string, fn: EventListenerFn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent: (event: any) => dispatchWindow(event.type, event),
  };
  doc.defaultView = mockWindow;

  const saved = {
    window: (globalThis as any).window,
    document: (globalThis as any).document,
    history: (globalThis as any).history,
    location: (globalThis as any).location,
    addEventListener: (globalThis as any).addEventListener,
    removeEventListener: (globalThis as any).removeEventListener,
    Node: (globalThis as any).Node,
    Element: (globalThis as any).Element,
    HTMLElement: (globalThis as any).HTMLElement,
    HTMLIFrameElement: (globalThis as any).HTMLIFrameElement,
    SVGElement: (globalThis as any).SVGElement,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
  };

  (globalThis as any).window = mockWindow;
  (globalThis as any).document = doc;
  (globalThis as any).history = mockHistory;
  (globalThis as any).location = mockLocation;
  (globalThis as any).addEventListener = mockWindow.addEventListener;
  (globalThis as any).removeEventListener = mockWindow.removeEventListener;
  (globalThis as any).Node = MiniNodeBase;
  (globalThis as any).Element = MiniElementBase;
  (globalThis as any).HTMLElement = MiniHTMLElementBase;
  (globalThis as any).HTMLIFrameElement = MiniIFrameBase;
  (globalThis as any).SVGElement = MiniSVGBase;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  const cleanup = () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete (globalThis as any)[key];
      else (globalThis as any)[key] = value;
    }
  };

  return {
    doc,
    window: mockWindow,
    history: mockHistory,
    location: mockLocation,
    entries,
    getIndex: () => historyIndex,
    dispatchWindow,
    cleanup,
  };
}

let activeCleanup: (() => void) | null = null;

afterEach(() => {
  vi.useRealTimers();
  activeCleanup?.();
  activeCleanup = null;
});

describe('useHistoryLayer', () => {
  it('pushes a history entry when active, intercepts browser Back, and prevents app popstate listeners', () => {
    const env = createBrowserEnv('http://localhost/?chat=chat-1');
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as any);
    const appPop = vi.fn();
    const unsub = subscribeAppHistory(appPop);
    activeCleanup = () => {
      act(() => root.unmount());
      unsub();
      env.cleanup();
    };

    const onClose = vi.fn();
    function Harness({ active }: { active: boolean }) {
      useHistoryLayer({ active, stateKey: 'testOverlay', onClose });
      return null;
    }

    act(() => {
      root.render(createElement(Harness, { active: true }));
    });
    expect(env.history.length).toBe(2);
    expect(env.history.state).toHaveProperty('testOverlay');

    act(() => {
      env.history.back();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(appPop).not.toHaveBeenCalled();
    expect(env.getIndex()).toBe(0);
    expect(env.location.href).toBe('http://localhost/?chat=chat-1');
  });

  it('does not push history when inactive and runs onClose + afterClose immediately', () => {
    const env = createBrowserEnv();
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as any);
    activeCleanup = () => {
      act(() => root.unmount());
      env.cleanup();
    };

    const onClose = vi.fn();
    const closeRef: { current: ((afterClose?: () => void) => void) | null } = { current: null };
    function Harness() {
      closeRef.current = useHistoryLayer({ active: false, stateKey: 'testOverlay', onClose });
      return null;
    }

    act(() => {
      root.render(createElement(Harness));
    });
    expect(env.history.length).toBe(1);

    const after = vi.fn();
    closeRef.current?.(after);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledTimes(1);
  });

  it('resolves overlay history entry before running afterClose navigation continuation', () => {
    const env = createBrowserEnv('http://localhost/?chat=chat-1');
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as any);
    const appPop = vi.fn();
    const unsub = subscribeAppHistory(appPop);
    activeCleanup = () => {
      act(() => root.unmount());
      unsub();
      env.cleanup();
    };

    const order: string[] = [];
    const closeRef: { current: ((afterClose?: () => void) => void) | null } = { current: null };
    function Harness({ active }: { active: boolean }) {
      closeRef.current = useHistoryLayer({
        active,
        stateKey: 'uimoriSearch',
        onClose: () => {
          order.push(`close:${env.getIndex()}`);
        },
      });
      return null;
    }

    act(() => {
      root.render(createElement(Harness, { active: true }));
    });
    expect(env.history.length).toBe(2);

    act(() => {
      closeRef.current?.(() => {
        order.push(`navigate:${env.getIndex()}`);
        env.history.pushState(null, '', '?chat=chat-2');
      });
    });

    expect(order).toEqual(['close:0', 'navigate:0']);
    expect(appPop).not.toHaveBeenCalled();
    expect(env.history.length).toBe(2);
    expect(env.location.href).toBe('http://localhost/?chat=chat-2');
    expect(env.entries[0].url).toBe('http://localhost/?chat=chat-1');
  });

  it('reuses the active history entry when switching tabs with reuse: true', () => {
    const env = createBrowserEnv('http://localhost/?chat=chat-1');
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as any);
    const appPop = vi.fn();
    const unsub = subscribeAppHistory(appPop);
    activeCleanup = () => {
      act(() => root.unmount());
      unsub();
      env.cleanup();
    };

    const closed: string[] = [];
    function Panel({ name, open }: { name: string; open: boolean }) {
      useHistoryLayer({
        active: open,
        stateKey: 'uimoriSidePanel',
        reuse: true,
        onClose: () => closed.push(name),
      });
      return null;
    }
    function Tabs({ active }: { active: 'helper' | 'directing' | 'options' }) {
      return createElement(
        'div',
        null,
        createElement(Panel, { name: 'helper', open: active === 'helper' }),
        createElement(Panel, { name: 'directing', open: active === 'directing' }),
        createElement(Panel, { name: 'options', open: active === 'options' })
      );
    }

    act(() => {
      root.render(createElement(Tabs, { active: 'helper' }));
    });
    expect(env.history.length).toBe(2);

    act(() => {
      root.render(createElement(Tabs, { active: 'directing' }));
    });
    expect(env.history.length).toBe(2);

    act(() => {
      root.render(createElement(Tabs, { active: 'options' }));
    });
    expect(env.history.length).toBe(2);

    act(() => {
      env.history.back();
    });
    expect(closed).toEqual(['options']);
    expect(appPop).not.toHaveBeenCalled();
    expect(env.getIndex()).toBe(0);
  });
});

describe('SidePanelHost', () => {
  it('renders a scrim, inert-locks background, dismisses on scrim click, and restores opener focus', () => {
    const env = createBrowserEnv();
    const shell = env.doc.createElement('div');
    shell.className = 'app-shell panel-overlay';
    const sidebar = env.doc.createElement('aside');
    sidebar.className = 'sidebar';
    const workspace = env.doc.createElement('main');
    workspace.className = 'story-workspace';
    const opener = env.doc.createElement('button');
    opener.textContent = '열기';
    workspace.appendChild(opener);
    const hostMount = env.doc.createElement('div');
    shell.appendChild(sidebar);
    shell.appendChild(workspace);
    shell.appendChild(hostMount);
    env.doc.body.appendChild(shell);
    opener.focus();

    const root = createRoot(hostMount as any);
    activeCleanup = () => {
      act(() => root.unmount());
      env.cleanup();
    };

    let open = true;
    const onClose = vi.fn(() => {
      open = false;
      render();
    });

    const render = () => {
      root.render(
        createElement(
          SidePanelHost as any,
          {
            id: 'directing-panel',
            className: 'directing-panel',
            open,
            modal: true,
            label: '디렉팅 보드',
            onClose,
          },
          ((requestClose: () => void) =>
            createElement('button', { type: 'button', onClick: requestClose }, '닫기')) as any
        )
      );
    };

    act(() => render());

    const scrim = hostMount.querySelector('.side-panel-scrim');
    expect(scrim).not.toBeNull();
    expect(scrim?.getAttribute('aria-hidden')).toBe('true');
    expect(sidebar.inert).toBe(true);
    expect(workspace.inert).toBe(true);
    expect(env.history.length).toBe(2);

    act(() => {
      scrim?.dispatchEvent({ type: 'click', bubbles: true });
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(hostMount.querySelector('.side-panel-scrim')).toBeNull();
    expect(sidebar.inert).toBe(false);
    expect(workspace.inert).toBe(false);
    expect(env.getIndex()).toBe(0);
    expect(env.doc.activeElement).toBe(opener);
  });

  it('routes render-prop close button and global Escape through history without leaving entries behind', () => {
    const env = createBrowserEnv();
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as any);
    activeCleanup = () => {
      act(() => root.unmount());
      env.cleanup();
    };

    let open = true;
    const onClose = vi.fn(() => {
      open = false;
      render();
    });

    const render = () => {
      root.render(
        createElement(
          SidePanelHost as any,
          {
            id: 'helper-panel',
            className: 'helper-panel',
            open,
            modal: true,
            globalEscape: true,
            label: '도우미 패널',
            onClose,
          },
          ((requestClose: () => void) =>
            createElement(
              'button',
              { id: 'panel-close-btn', type: 'button', onClick: requestClose },
              '도우미 닫기'
            )) as any
        )
      );
    };

    act(() => render());
    expect(env.history.length).toBe(2);
    expect(env.getIndex()).toBe(1);

    act(() => {
      env.dispatchWindow('keydown', { key: 'Escape', keyCode: 27, isComposing: false });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(env.getIndex()).toBe(0);

    // Reopen and close via the render-prop close button
    open = true;
    act(() => render());
    expect(env.getIndex()).toBe(1);

    const closeBtn = env.doc.getElementById('panel-close-btn');
    act(() => {
      closeBtn?.dispatchEvent({ type: 'click', bubbles: true });
    });
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(env.getIndex()).toBe(0);
  });

  it('does not render a scrim or push history when modal is false', () => {
    const env = createBrowserEnv();
    const shell = env.doc.createElement('div');
    shell.className = 'app-shell panel-docked';
    const workspace = env.doc.createElement('main');
    workspace.className = 'story-workspace';
    const hostMount = env.doc.createElement('div');
    shell.appendChild(workspace);
    shell.appendChild(hostMount);
    env.doc.body.appendChild(shell);

    const root = createRoot(hostMount as any);
    activeCleanup = () => {
      act(() => root.unmount());
      env.cleanup();
    };

    act(() => {
      root.render(
        createElement(
          SidePanelHost as any,
          {
            id: 'helper-panel',
            className: 'helper-panel',
            open: true,
            modal: false,
            label: '도우미 패널',
            onClose: vi.fn(),
          },
          createElement('div', null, 'docked')
        )
      );
    });

    expect(hostMount.querySelector('.side-panel-scrim')).toBeNull();
    expect(workspace.inert).toBe(false);
    expect(env.history.length).toBe(1);
  });
});

describe('workspaceNavReducer HISTORY_POP', () => {
  it('closes modal, search, and open modal sidePanel and clears helper scope', () => {
    let state = createInitialWorkspaceNavState('closed');
    state = workspaceNavReducer(state, { type: 'OPEN_NAVIGATION' });
    state = workspaceNavReducer(state, { type: 'OPEN_SEARCH', keyboardQuery: '장면' });
    state = workspaceNavReducer(state, {
      type: 'HANDOFF_TO_HELPER',
      scopeOverride: { kind: 'chat', chatId: 'chat-1' },
      handoff: {
        kind: 'draft',
        epoch: 1,
        key: 'k1',
        text: '초안',
        scope: { kind: 'chat', chatId: 'chat-1' },
      },
    });

    const next = workspaceNavReducer(state, { type: 'HISTORY_POP', closeSidePanel: true });
    expect(next.modal).toEqual({ kind: 'none' });
    expect(next.search).toEqual({ open: false });
    expect(next.sidePanel).toEqual({ kind: 'closed' });
    expect(next.helper.scope).toBeNull();
  });

  it('preserves docked desktop sidePanel when closeSidePanel is false', () => {
    let state = createInitialWorkspaceNavState('closed');
    state = workspaceNavReducer(state, { type: 'OPEN_NAVIGATION' });
    state = workspaceNavReducer(state, { type: 'OPEN_SEARCH', keyboardQuery: null });
    state = workspaceNavReducer(state, { type: 'SHOW_SIDE_PANEL', tab: 'directing' });

    const next = workspaceNavReducer(state, { type: 'HISTORY_POP', closeSidePanel: false });
    expect(next.modal).toEqual({ kind: 'none' });
    expect(next.search).toEqual({ open: false });
    expect(next.sidePanel).toEqual({ kind: 'directing' });
  });

  it('preserves expanded full-workspace helper mode on HISTORY_POP', () => {
    let state = createInitialWorkspaceNavState('closed');
    state = workspaceNavReducer(state, { type: 'OPEN_HELPER_WORKSPACE' });
    state = workspaceNavReducer(state, { type: 'OPEN_SEARCH', keyboardQuery: null });

    const next = workspaceNavReducer(state, { type: 'HISTORY_POP', closeSidePanel: true });
    expect(next.search).toEqual({ open: false });
    expect(next.sidePanel).toEqual({ kind: 'helper', expanded: true, returnToSidecar: false });
  });

  it('returns the same state reference when no overlays are open', () => {
    const state = createInitialWorkspaceNavState('closed');
    const next = workspaceNavReducer(state, { type: 'HISTORY_POP', closeSidePanel: true });
    expect(next).toBe(state);
  });
});
