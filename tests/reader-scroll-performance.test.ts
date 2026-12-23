import { act, createElement, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReaderDetail } from '../core/types.js';
import { SceneNavigator } from '../web/features/reader/SceneNavigator.js';
import { useReaderReflow } from '../web/features/reader/useReaderReflow.js';
import {
  readerViewport,
  THEME_BODY_SCROLL_SELECTOR,
  themeBodyScroll,
} from '../web/features/settings/theme-body-scroll.js';

interface Rect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

class FakeElement {
  top = 0;
  height = 100;
  clientWidth = 640;
  clientHeight = 800;
  scrollTop = 0;
  scrollHeight = 100_000;
  offsetParent: object | null = {};
  dataset: Record<string, string> = {};
  firstElementChild: FakeElement | null = null;
  parentElement: FakeElement | null = null;
  children: FakeElement[] = [];
  isThemeBodyScroll = false;
  isSource = false;
  bodyScroll: FakeElement | null = null;
  ownerArticle: FakeElement | null = null;
  proseLines: FakeElement[] = [];
  blocks: FakeElement[] = [];
  listeners = new Map<string, Set<EventListener>>();
  rectCalls = 0;
  themeQueryCalls = 0;
  private rectCounter?: () => void;

  constructor(
    options: Partial<
      Pick<
        FakeElement,
        | 'top'
        | 'height'
        | 'clientWidth'
        | 'clientHeight'
        | 'scrollTop'
        | 'scrollHeight'
        | 'offsetParent'
        | 'dataset'
        | 'isThemeBodyScroll'
        | 'isSource'
        | 'bodyScroll'
        | 'ownerArticle'
        | 'proseLines'
        | 'blocks'
        | 'children'
      >
    > & { onRect?: () => void } = {}
  ) {
    Object.assign(this, options);
    this.rectCounter = options.onRect;
    this.firstElementChild = this.children[0] ?? null;
  }

  getBoundingClientRect(): Rect {
    this.rectCalls += 1;
    this.rectCounter?.();
    return {
      top: this.top,
      bottom: this.top + this.height,
      left: 0,
      right: this.clientWidth,
      width: this.clientWidth,
      height: this.height,
    };
  }

  getClientRects() {
    return this.offsetParent === null ? [] : [this.getBoundingClientRect()];
  }

  contains(target: unknown): boolean {
    if (target === this) return true;
    for (const child of this.children) {
      if (child.contains(target)) return true;
    }
    if (this.bodyScroll?.contains(target)) return true;
    return false;
  }

  matches(selector: string): boolean {
    if (selector === THEME_BODY_SCROLL_SELECTOR) return this.isThemeBodyScroll;
    if (selector === '[data-source-id][data-representation]') return this.isSource;
    return false;
  }

  closest(selector: string): FakeElement | null {
    if (selector === THEME_BODY_SCROLL_SELECTOR) {
      this.themeQueryCalls += 1;
      return this.isThemeBodyScroll ? this : null;
    }
    if (selector === '[data-source-id][data-representation]' || selector === '[data-source-id]') {
      return this.isSource ? this : this.ownerArticle;
    }
    return null;
  }

  querySelector(selector: string): FakeElement | null {
    if (selector === THEME_BODY_SCROLL_SELECTOR) {
      this.themeQueryCalls += 1;
      return this.bodyScroll;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    if (
      selector === '[data-source-id][data-representation]' ||
      selector === '[data-testid="source"]'
    ) {
      return this.children;
    }
    if (selector === '[data-uimori-prose]') return this.proseLines;
    if (selector === '[data-block-anchor]') return this.blocks;
    return [];
  }

  addEventListener(type: string, listener: EventListener) {
    let bucket = this.listeners.get(type);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(type, bucket);
    }
    bucket.add(listener);
  }

  removeEventListener(type: string, listener: EventListener) {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, target: FakeElement = this) {
    const bucket = this.listeners.get(type);
    if (!bucket) return;
    for (const listener of [...bucket]) {
      listener({ target } as unknown as Event);
    }
  }
}

type MiniDomNode = {
  nodeType: number;
  nodeName: string;
  tagName?: string;
  namespaceURI?: string;
  ownerDocument: MiniDomDocument;
  parentNode: MiniDomNode | null;
  childNodes: MiniDomNode[];
  firstChild: MiniDomNode | null;
  lastChild: MiniDomNode | null;
  nextSibling: MiniDomNode | null;
  previousSibling: MiniDomNode | null;
  attributes: Map<string, string>;
  style: Record<string, string>;
  dataset: Record<string, string>;
  nodeValue: string | null;
  textContent: string;
  innerHTML: string;
  className: string;
  appendChild: (child: MiniDomNode) => MiniDomNode;
  insertBefore: (child: MiniDomNode, ref: MiniDomNode | null) => MiniDomNode;
  removeChild: (child: MiniDomNode) => MiniDomNode;
  setAttribute: (name: string, value: string) => void;
  setAttributeNS: (_ns: string | null, name: string, value: string) => void;
  removeAttribute: (name: string) => void;
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
  addEventListener: () => void;
  removeEventListener: () => void;
  querySelectorAll: () => MiniDomNode[];
  querySelector: () => MiniDomNode | null;
  remove: () => void;
};

type MiniDomDocument = {
  nodeType: number;
  nodeName: string;
  defaultView: unknown;
  documentElement: MiniDomNode;
  head: MiniDomNode;
  body: MiniDomNode;
  activeElement: MiniDomNode | null;
  createElement: (tag: string) => MiniDomNode;
  createElementNS: (ns: string, tag: string) => MiniDomNode;
  createTextNode: (text: string) => MiniDomNode;
  createComment: (text: string) => MiniDomNode;
  addEventListener: () => void;
  removeEventListener: () => void;
};

function setupReactDomHarness() {
  const linkSiblings = (parent: MiniDomNode) => {
    const children = parent.childNodes;
    parent.firstChild = children[0] ?? null;
    parent.lastChild = children[children.length - 1] ?? null;
    for (let i = 0; i < children.length; i++) {
      children[i].previousSibling = i > 0 ? children[i - 1] : null;
      children[i].nextSibling = i + 1 < children.length ? children[i + 1] : null;
    }
  };

  const makeNode = (
    ownerDocument: MiniDomDocument,
    nodeType: number,
    nodeName: string,
    text = ''
  ): MiniDomNode => {
    let textValue = text;
    const attributes = new Map<string, string>();
    const node: MiniDomNode = {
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
        return node.childNodes.map((c) => c.textContent).join('');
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
      innerHTML: '',
      get className() {
        return attributes.get('class') ?? '';
      },
      set className(val: string) {
        attributes.set('class', val);
      },
      appendChild(child: MiniDomNode) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = node;
        node.childNodes.push(child);
        linkSiblings(node);
        return child;
      },
      insertBefore(child: MiniDomNode, ref: MiniDomNode | null) {
        if (!ref) return node.appendChild(child);
        if (child.parentNode) child.parentNode.removeChild(child);
        const idx = node.childNodes.indexOf(ref);
        child.parentNode = node;
        if (idx === -1) node.childNodes.push(child);
        else node.childNodes.splice(idx, 0, child);
        linkSiblings(node);
        return child;
      },
      removeChild(child: MiniDomNode) {
        const idx = node.childNodes.indexOf(child);
        if (idx !== -1) node.childNodes.splice(idx, 1);
        child.parentNode = null;
        linkSiblings(node);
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
      querySelectorAll() {
        return [];
      },
      querySelector() {
        return null;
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
    documentElement: null as unknown as MiniDomNode,
    head: null as unknown as MiniDomNode,
    body: null as unknown as MiniDomNode,
    activeElement: null,
    createElement(tag: string) {
      return makeNode(doc, 1, tag.toUpperCase());
    },
    createElementNS(ns: string, tag: string) {
      const node = makeNode(doc, 1, tag);
      node.namespaceURI = ns;
      return node;
    },
    createTextNode(text: string) {
      return makeNode(doc, 3, '#text', text);
    },
    createComment(text: string) {
      return makeNode(doc, 8, '#comment', text);
    },
    addEventListener() {},
    removeEventListener() {},
  } as MiniDomDocument;

  doc.documentElement = makeNode(doc, 1, 'HTML');
  doc.head = makeNode(doc, 1, 'HEAD');
  doc.body = makeNode(doc, 1, 'BODY');
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  const resizeCallbacks: Array<() => void> = [];
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 1;

  class FakeResizeObserver {
    private cb: () => void;
    constructor(cb: () => void) {
      this.cb = cb;
      resizeCallbacks.push(cb);
    }
    observe() {}
    disconnect() {
      const idx = resizeCallbacks.indexOf(this.cb);
      if (idx !== -1) resizeCallbacks.splice(idx, 1);
    }
  }

  class StubNode {}
  class StubElement extends StubNode {}
  class StubIFrameElement extends FakeElement {}
  class StubSVGElement extends StubElement {}

  const fakeWindow = {
    document: doc,
    Node: StubNode,
    Element: StubElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: StubIFrameElement,
    SVGElement: StubSVGElement,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = fakeWindow;

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', fakeWindow);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('Node', StubNode);
  vi.stubGlobal('Element', StubElement);
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('HTMLIFrameElement', StubIFrameElement);
  vi.stubGlobal('SVGElement', StubSVGElement);
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = nextFrame++;
    frames.set(id, cb);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    frames.delete(id);
  });

  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const root = createRoot(container as unknown as Element);

  return {
    root,
    triggerResize() {
      for (const cb of [...resizeCallbacks]) cb();
    },
    flushFrames() {
      const pending = [...frames.entries()];
      frames.clear();
      for (const [, cb] of pending) cb(0);
    },
  };
}

function buildOrderedReader(count: number, scrollTop: number, sceneHeight = 200) {
  let totalRectCalls = 0;
  const onRect = () => {
    totalRectCalls += 1;
  };
  const scenes: FakeElement[] = [];
  for (let i = 0; i < count; i++) {
    const top = i * sceneHeight - scrollTop;
    const prose = new FakeElement({
      top: top + 20,
      height: 40,
      dataset: { blockAnchor: `blk-${i}` },
      onRect,
    });
    const scene = new FakeElement({
      top,
      height: sceneHeight,
      isSource: true,
      dataset: { sourceId: `scene-${i}`, representation: 'original' },
      proseLines: [prose],
      blocks: [prose],
      onRect,
    });
    scenes.push(scene);
  }
  const reader = new FakeElement({
    top: 0,
    height: 800,
    clientHeight: 800,
    scrollTop,
    scrollHeight: count * sceneHeight,
    children: scenes,
    onRect,
  });
  const updateScroll = (nextScrollTop: number) => {
    reader.scrollTop = nextScrollTop;
    for (let i = 0; i < scenes.length; i++) {
      const top = i * sceneHeight - nextScrollTop;
      scenes[i].top = top;
      scenes[i].proseLines[0].top = top + 20;
    }
  };
  return {
    reader,
    scenes,
    updateScroll,
    getRectCalls: () => totalRectCalls,
    resetRectCalls: () => {
      totalRectCalls = 0;
      reader.rectCalls = 0;
      for (const scene of scenes) {
        scene.rectCalls = 0;
        scene.themeQueryCalls = 0;
        scene.proseLines[0].rectCalls = 0;
      }
    },
  };
}

function referenceLinearViewport(reader: FakeElement) {
  const outer = reader.getBoundingClientRect();
  const source = reader.children.find((item) => {
    const body = themeBodyScroll(item as unknown as HTMLElement) as unknown as FakeElement | null;
    const rect = (body ?? item).getBoundingClientRect();
    return rect.bottom > outer.top + 12 && (!body || rect.top < outer.bottom);
  });
  if (!source) return null;
  const scrollport =
    (themeBodyScroll(source as unknown as HTMLElement) as unknown as FakeElement | null) ?? reader;
  const viewport = scrollport.getBoundingClientRect();
  return {
    source,
    scrollport,
    top: Math.max(outer.top, viewport.top) + 12,
  };
}

const activeRoots: Root[] = [];

afterEach(() => {
  for (const root of activeRoots.splice(0)) {
    act(() => {
      root.unmount();
    });
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('readerViewport binary search', () => {
  it('matches linear scan across 500 ordered scenes in O(log N) rect calls and queries themeBodyScroll only once', () => {
    const sceneCount = 500;
    const sceneHeight = 200;
    const depths = [0, 50_000, 95_000];

    for (const scrollTop of depths) {
      const fixture = buildOrderedReader(sceneCount, scrollTop, sceneHeight);
      const expected = referenceLinearViewport(fixture.reader);
      fixture.resetRectCalls();

      const actual = readerViewport(fixture.reader as unknown as HTMLElement);

      expect(actual).toEqual(expected);
      // 1 outer rect + <= ceil(log2(500)) = 9 scene probes
      expect(fixture.getRectCalls()).toBeLessThanOrEqual(12);
      const queriedScenes = fixture.scenes.filter((scene) => scene.themeQueryCalls > 0);
      expect(queriedScenes).toHaveLength(1);
      expect(queriedScenes[0]).toBe(actual?.source);
    }
  });

  it('falls back to linear scan when a probed scene has offsetParent === null', () => {
    const fixture = buildOrderedReader(100, 15_000, 200);
    // Probe index 50 is checked first in binary search
    fixture.scenes[50].offsetParent = null;
    const expected = referenceLinearViewport(fixture.reader);
    fixture.resetRectCalls();

    const actual = readerViewport(fixture.reader as unknown as HTMLElement);
    expect(actual).toEqual(expected);
    expect(actual?.source).toBe(fixture.scenes[75]);
  });

  it('falls back to linear scan when a nested scrollport layout breaks monotonic ordering', () => {
    const fixture = buildOrderedReader(50, 4_000, 200);
    // Scene 20 outer box is visible (top=0, bottom=200), but its inner theme body is scrolled above threshold
    const clippedInner = new FakeElement({
      top: -300,
      height: 250,
      isThemeBodyScroll: true,
      ownerArticle: fixture.scenes[20],
    });
    fixture.scenes[20].bodyScroll = clippedInner;

    const expected = referenceLinearViewport(fixture.reader);
    fixture.resetRectCalls();

    const actual = readerViewport(fixture.reader as unknown as HTMLElement);
    expect(actual).toEqual(expected);
    expect(actual?.source).toBe(fixture.scenes[21]);
  });

  it('supports direct article fast path including clipped theme body scrollport', () => {
    const fixture = buildOrderedReader(500, 95_000, 200);
    const article = fixture.scenes[475];
    const body = new FakeElement({
      top: 900,
      height: 400,
      isThemeBodyScroll: true,
      ownerArticle: article,
    });
    article.bodyScroll = body;
    fixture.resetRectCalls();

    const result = readerViewport(
      fixture.reader as unknown as HTMLElement,
      article as unknown as HTMLElement
    );
    expect(result).toEqual({
      source: article,
      scrollport: body,
      top: 912,
    });
    // Zero scans of other scenes
    expect(fixture.scenes[0].rectCalls).toBe(0);
    expect(fixture.scenes[250].rectCalls).toBe(0);
  });
});

describe('useReaderReflow debouncing and restoration', () => {
  it('performs zero layout reads during active scroll and captures once after 150ms or scrollend', () => {
    vi.useFakeTimers();
    const harness = setupReactDomHarness();
    activeRoots.push(harness.root);

    const fixture = buildOrderedReader(500, 1_000, 200);
    const column = new FakeElement({ clientWidth: 720 });
    const readerRef = { current: fixture.reader as unknown as HTMLDivElement };
    const contentRef = { current: column as unknown as HTMLElement };

    function Harness() {
      useReaderReflow(readerRef, contentRef, true);
      return null;
    }

    act(() => {
      harness.root.render(createElement(Harness));
    });

    // Reset counters after initial mount capture
    fixture.resetRectCalls();

    // Simulate 20 active scroll frames over 100ms
    for (let i = 1; i <= 20; i++) {
      fixture.updateScroll(95_000 - (20 - i) * 10);
      fixture.reader.dispatch('scroll');
      vi.advanceTimersByTime(5);
    }

    // Zero capture calls during active scroll
    expect(fixture.getRectCalls()).toBe(0);

    // After 150ms of inactivity, captures once in O(log N) rect calls
    vi.advanceTimersByTime(150);
    const settleRectCalls = fixture.getRectCalls();
    expect(settleRectCalls).toBeGreaterThan(0);
    expect(settleRectCalls).toBeLessThan(20);

    // Subsequent scroll + scrollend captures immediately and cancels the 150ms fallback timer
    fixture.resetRectCalls();
    fixture.updateScroll(95_200);
    fixture.reader.dispatch('scroll');
    expect(fixture.getRectCalls()).toBe(0);

    fixture.reader.dispatch('scrollend');
    const scrollEndCalls = fixture.getRectCalls();
    expect(scrollEndCalls).toBeGreaterThan(0);
    expect(scrollEndCalls).toBeLessThan(20);

    // Advancing past 150ms does not trigger a duplicate capture
    fixture.resetRectCalls();
    vi.advanceTimersByTime(200);
    expect(fixture.getRectCalls()).toBe(0);
  });

  it('passes owning article directly when scrolling a theme-body scrollport', () => {
    vi.useFakeTimers();
    const harness = setupReactDomHarness();
    activeRoots.push(harness.root);

    const fixture = buildOrderedReader(500, 95_000, 200);
    const targetArticle = fixture.scenes[475];
    const bodyScroll = new FakeElement({
      top: 40,
      height: 500,
      scrollTop: 120,
      scrollHeight: 1500,
      clientHeight: 500,
      isThemeBodyScroll: true,
      ownerArticle: targetArticle,
    });
    targetArticle.bodyScroll = bodyScroll;

    const column = new FakeElement({ clientWidth: 720 });
    const readerRef = { current: fixture.reader as unknown as HTMLDivElement };
    const contentRef = { current: column as unknown as HTMLElement };

    function Harness() {
      useReaderReflow(readerRef, contentRef, true);
      return null;
    }

    act(() => {
      harness.root.render(createElement(Harness));
    });
    fixture.resetRectCalls();

    fixture.reader.dispatch('scroll', bodyScroll);
    expect(fixture.getRectCalls()).toBe(0);

    fixture.reader.dispatch('scrollend', bodyScroll);
    // Preceding scenes were never probed
    expect(fixture.scenes[0].rectCalls).toBe(0);
    expect(fixture.scenes[250].rectCalls).toBe(0);
    expect(targetArticle.proseLines[0].rectCalls).toBeGreaterThan(0);
  });

  it('restores exact paragraph offset and atEnd bottom-pinned state on column resize', () => {
    vi.useFakeTimers();
    const harness = setupReactDomHarness();
    activeRoots.push(harness.root);

    const fixture = buildOrderedReader(200, 20_000, 200);
    const column = new FakeElement({ clientWidth: 720 });
    const readerRef = { current: fixture.reader as unknown as HTMLDivElement };
    const contentRef = { current: column as unknown as HTMLElement };

    function Harness() {
      useReaderReflow(readerRef, contentRef, true);
      return null;
    }

    act(() => {
      harness.root.render(createElement(Harness));
    });

    // Scroll to scene 100 and settle
    fixture.updateScroll(20_000);
    fixture.reader.dispatch('scroll');
    vi.advanceTimersByTime(150);

    // Simulate column narrowing causing paragraph top to shift down by +45px
    const anchoredLine = fixture.scenes[100].proseLines[0];
    anchoredLine.top += 45;
    column.clientWidth = 560;
    harness.triggerResize();

    expect(fixture.reader.scrollTop).toBe(20_045);

    // Now scroll to bottom (atEnd) and settle
    const bottomScroll = fixture.reader.scrollHeight - fixture.reader.clientHeight;
    fixture.updateScroll(bottomScroll);
    fixture.reader.dispatch('scroll');
    fixture.reader.dispatch('scrollend');

    // Resize again while atEnd: should pin scrollTop to scrollHeight
    fixture.reader.scrollHeight = 42_000;
    column.clientWidth = 720;
    harness.triggerResize();
    expect(fixture.reader.scrollTop).toBe(42_000);
  });

  it('skips capture if column width already changed and cancels pending timers on unmount', () => {
    vi.useFakeTimers();
    const harness = setupReactDomHarness();
    activeRoots.push(harness.root);

    const fixture = buildOrderedReader(100, 5_000, 200);
    const column = new FakeElement({ clientWidth: 720 });
    const readerRef = { current: fixture.reader as unknown as HTMLDivElement };
    const contentRef = { current: column as unknown as HTMLElement };

    function Harness() {
      useReaderReflow(readerRef, contentRef, true);
      return null;
    }

    act(() => {
      harness.root.render(createElement(Harness));
    });
    fixture.resetRectCalls();

    fixture.reader.dispatch('scroll');
    // Width changes before the 150ms timer fires
    column.clientWidth = 600;
    vi.advanceTimersByTime(150);
    expect(fixture.getRectCalls()).toBe(0);

    // Unmount cancels pending timer and cleans up listeners
    column.clientWidth = 720;
    fixture.reader.dispatch('scroll');
    act(() => {
      harness.root.unmount();
    });
    activeRoots.pop();
    vi.advanceTimersByTime(200);
    expect(fixture.getRectCalls()).toBe(0);
    expect(fixture.reader.listeners.get('scroll')?.size ?? 0).toBe(0);
    expect(fixture.reader.listeners.get('scrollend')?.size ?? 0).toBe(0);
  });
});

describe('SceneNavigator binary search', () => {
  function makeDetail(count: number): ReaderDetail {
    const order = Array.from({ length: count }, (_, i) => `scene-${i}`);
    const navigation = order.map((id, i) => ({
      id,
      number: i + 1,
      label: `장면 ${i + 1}`,
      opening: false,
    }));
    return {
      chat: { id: 'chat-1', botId: 'bot-1' },
      reader: { order, navigation },
    } as unknown as ReaderDetail;
  }

  it('tracks active scene and awayFromBottom in O(log N) rect calls across 500 scenes', () => {
    const harness = setupReactDomHarness();
    activeRoots.push(harness.root);

    const count = 500;
    const fixture = buildOrderedReader(count, 95_000, 200);
    const readerRef = {
      current: fixture.reader as unknown as HTMLDivElement,
    } as RefObject<HTMLDivElement | null>;
    const labels: string[] = [];
    const latestVisibilities: boolean[] = [];

    act(() => {
      harness.root.render(
        createElement(SceneNavigator, {
          detail: makeDetail(count),
          reader: readerRef,
          target: 'scene-0',
          onSelect: () => {},
          onLatest: () => {},
          compact: true,
          progressEnabled: false,
          onLatestVisibilityChange: (visible: boolean) => latestVisibilities.push(visible),
          listOpen: false,
          onListOpenChange: () => {},
          onCurrentLabel: (label: string) => labels.push(label),
        })
      );
    });

    fixture.resetRectCalls();
    fixture.reader.dispatch('scroll');
    act(() => {
      harness.flushFrames();
    });

    // At scrollTop = 95_000 (scene 475 starts at top=0, bottom=200 > 32)
    expect(labels.at(-1)).toBe('476 / 500');
    expect(latestVisibilities.at(-1)).toBe(true);
    // 1 viewport rect + <= 9 binary search probes
    expect(fixture.getRectCalls()).toBeLessThanOrEqual(12);

    // Near bottom (distance <= 2): selects last scene without scanning preceding scenes
    fixture.resetRectCalls();
    const bottomScroll = fixture.reader.scrollHeight - fixture.reader.clientHeight - 1;
    fixture.updateScroll(bottomScroll);
    fixture.reader.dispatch('scroll');
    act(() => {
      harness.flushFrames();
    });

    expect(labels.at(-1)).toBe('500 / 500');
    expect(latestVisibilities.at(-1)).toBe(false);
    expect(fixture.getRectCalls()).toBeLessThanOrEqual(2);
  });

  it('preserves activeBody fast path without scanning scene list', () => {
    const harness = setupReactDomHarness();
    activeRoots.push(harness.root);

    const count = 500;
    const fixture = buildOrderedReader(count, 95_000, 200);
    const targetScene = fixture.scenes[476];
    const bodyScroll = new FakeElement({
      top: 100,
      height: 500,
      isThemeBodyScroll: true,
      ownerArticle: targetScene,
    });
    targetScene.bodyScroll = bodyScroll;

    const readerRef = {
      current: fixture.reader as unknown as HTMLDivElement,
    } as RefObject<HTMLDivElement | null>;
    const labels: string[] = [];

    act(() => {
      harness.root.render(
        createElement(SceneNavigator, {
          detail: makeDetail(count),
          reader: readerRef,
          target: 'scene-0',
          onSelect: () => {},
          onLatest: () => {},
          compact: true,
          progressEnabled: false,
          listOpen: false,
          onListOpenChange: () => {},
          onCurrentLabel: (label: string) => labels.push(label),
        })
      );
    });

    fixture.resetRectCalls();
    fixture.reader.dispatch('scroll', bodyScroll);
    act(() => {
      harness.flushFrames();
    });

    expect(labels.at(-1)).toBe('477 / 500');
    expect(fixture.scenes[0].rectCalls).toBe(0);
    expect(fixture.scenes[250].rectCalls).toBe(0);
    // Only viewport + activeBody rect calls
    expect(fixture.getRectCalls()).toBeLessThanOrEqual(2);
  });
});
