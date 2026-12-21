import { afterEach, describe, expect, it, vi } from 'vitest';
import { retainReaderNavigation } from '../web/features/reader/reader-navigation-scroll.js';

interface FakeStyle {
  getPropertyValue(name: string): string;
  getPropertyPriority(name: string): string;
  setProperty(name: string, value: string, priority?: string): void;
  removeProperty(name: string): void;
}

interface FakeElementOptions {
  top?: number;
  height?: number;
  scrollTop?: number;
  scrollHeight?: number;
  clientHeight?: number;
  isConnected?: boolean;
  offsetParent?: object | null;
  blockAnchor?: string;
  sourceContainer?: boolean;
  bodyScroll?: FakeElement | null;
  closestBodyScroll?: FakeElement | null;
  blocks?: FakeElement[];
  children?: FakeElement[];
  initialOverflowAnchor?: { value: string; priority?: string };
}

interface FakeElement {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  isConnected: boolean;
  offsetParent: object | null;
  dataset: { blockAnchor?: string };
  style: FakeStyle;
  firstElementChild: FakeElement | null;
  children: FakeElement[];
  listeners: Map<string, Set<EventListenerOrEventListenerObject>>;
  contains(child: unknown): boolean;
  querySelectorAll(selector: string): FakeElement[];
  querySelector(selector: string): FakeElement | null;
  closest(selector: string): FakeElement | null;
  matches(selector: string): boolean;
  getBoundingClientRect(): { top: number; height: number; bottom: number };
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
}

function createFakeElement(options: FakeElementOptions = {}): FakeElement {
  const properties = new Map<string, { value: string; priority: string }>();
  if (options.initialOverflowAnchor) {
    properties.set('overflow-anchor', {
      value: options.initialOverflowAnchor.value,
      priority: options.initialOverflowAnchor.priority ?? '',
    });
  }
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  const blocks = options.blocks ?? [];
  const children = options.children ?? [];
  const top = options.top ?? 0;
  const height = options.height ?? 100;

  const element: FakeElement = {
    scrollTop: options.scrollTop ?? 0,
    scrollHeight: options.scrollHeight ?? 2000,
    clientHeight: options.clientHeight ?? 600,
    isConnected: options.isConnected ?? true,
    offsetParent: options.offsetParent === undefined ? {} : options.offsetParent,
    dataset: options.blockAnchor !== undefined ? { blockAnchor: options.blockAnchor } : {},
    style: {
      getPropertyValue(name: string) {
        return properties.get(name)?.value ?? '';
      },
      getPropertyPriority(name: string) {
        return properties.get(name)?.priority ?? '';
      },
      setProperty(name: string, value: string, priority = '') {
        properties.set(name, { value, priority });
      },
      removeProperty(name: string) {
        properties.delete(name);
      },
    },
    firstElementChild: children[0] ?? null,
    children,
    listeners,
    contains(child: unknown) {
      return child === element || children.includes(child as FakeElement);
    },
    querySelectorAll(selector: string) {
      if (selector === '[data-block-anchor]') return blocks;
      if (selector === '[data-source-id]') return children;
      return [];
    },
    querySelector(selector: string) {
      if (selector === '[data-uimori-body-scroll][slot="body"]') {
        return options.bodyScroll ?? null;
      }
      return null;
    },
    closest(selector: string) {
      if (selector === '[data-uimori-body-scroll][slot="body"]') {
        return options.closestBodyScroll ?? null;
      }
      return null;
    },
    matches(selector: string) {
      if (selector === '[data-source-id][data-representation]') {
        return Boolean(options.sourceContainer);
      }
      return false;
    },
    getBoundingClientRect() {
      return { top, height, bottom: top + height };
    },
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      let bucket = listeners.get(type);
      if (!bucket) {
        bucket = new Set();
        listeners.set(type, bucket);
      }
      bucket.add(listener);
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      listeners.get(type)?.delete(listener);
    },
  };
  return element;
}

function setupBrowserGlobals() {
  const resizeDisconnects: number[] = [];
  const mutationDisconnects: number[] = [];
  const documentListeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrameId = 1;

  class FakeResizeObserver {
    observe() {}
    disconnect() {
      resizeDisconnects.push(1);
    }
  }

  class FakeMutationObserver {
    observe() {}
    disconnect() {
      mutationDisconnects.push(1);
    }
  }

  const fakeDocument = {
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      let bucket = documentListeners.get(type);
      if (!bucket) {
        bucket = new Set();
        documentListeners.set(type, bucket);
      }
      bucket.add(listener);
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      documentListeners.get(type)?.delete(listener);
    },
  };

  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('MutationObserver', FakeMutationObserver);
  vi.stubGlobal('document', fakeDocument);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = nextFrameId++;
    frames.set(id, cb);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    frames.delete(id);
  });

  const flushFrames = () => {
    const pending = [...frames.entries()];
    frames.clear();
    for (const [, cb] of pending) cb(0);
  };

  const activeDocumentListenerCount = () => {
    let total = 0;
    for (const bucket of documentListeners.values()) total += bucket.size;
    return total;
  };

  return {
    flushFrames,
    resizeDisconnects,
    mutationDisconnects,
    activeDocumentListenerCount,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('retainReaderNavigation', () => {
  it('falls back to the scene container without applying stale block offset or ratio', () => {
    const env = setupBrowserGlobals();
    const innerBody = createFakeElement({ scrollTop: 145 });
    const otherBlock = createFakeElement({ top: 380, height: 40, blockAnchor: 'blk-other' });
    const article = createFakeElement({
      top: 320,
      height: 500,
      sourceContainer: true,
      bodyScroll: innerBody,
      blocks: [otherBlock],
    });
    const reader = createFakeElement({
      top: 20,
      scrollTop: 100,
      children: [article],
    });
    const onApplied = vi.fn();

    const stop = retainReaderNavigation(
      reader as unknown as HTMLElement,
      {
        kind: 'source',
        element: article as unknown as HTMLElement,
        anchor: 'blk-stale',
        offset: 64,
        ratio: 0.5,
        fallbackToSource: true,
      },
      () => true,
      onApplied
    );

    expect(reader.style.getPropertyValue('overflow-anchor')).toBe('none');
    env.flushFrames();

    // Aligned to scene container top (100 + (320 - 20) = 400), ignoring stale offset (64) and ratio (0.5).
    expect(reader.scrollTop).toBe(400);
    expect(innerBody.scrollTop).toBe(0);
    expect(onApplied).toHaveBeenCalledTimes(1);
    expect(reader.style.getPropertyValue('overflow-anchor')).toBe('none');

    stop();
    expect(reader.style.getPropertyValue('overflow-anchor')).toBe('');
  });

  it('cleans up observers, listeners, and overflow-anchor when anchor misses without fallbackToSource', () => {
    const env = setupBrowserGlobals();
    const hiddenMatchingBlock = createFakeElement({
      top: 200,
      height: 40,
      blockAnchor: 'blk-missing',
      offsetParent: null,
    });
    const article = createFakeElement({
      top: 320,
      height: 500,
      sourceContainer: true,
      blocks: [hiddenMatchingBlock],
    });
    const reader = createFakeElement({
      top: 20,
      scrollTop: 100,
      children: [article],
      initialOverflowAnchor: { value: 'auto', priority: 'important' },
    });
    const onApplied = vi.fn();

    retainReaderNavigation(
      reader as unknown as HTMLElement,
      {
        kind: 'source',
        element: article as unknown as HTMLElement,
        anchor: 'blk-missing',
        offset: 40,
      },
      () => true,
      onApplied
    );

    expect(reader.style.getPropertyValue('overflow-anchor')).toBe('none');
    expect(env.activeDocumentListenerCount()).toBe(4);
    expect(reader.listeners.get('scroll')?.size).toBe(1);

    // observe() calls resize.disconnect() once before observing; stop() must disconnect both observers.
    const resizeBeforeFlush = env.resizeDisconnects.length;
    const mutationBeforeFlush = env.mutationDisconnects.length;

    env.flushFrames();

    expect(reader.scrollTop).toBe(100);
    expect(onApplied).not.toHaveBeenCalled();
    expect(reader.style.getPropertyValue('overflow-anchor')).toBe('auto');
    expect(reader.style.getPropertyPriority('overflow-anchor')).toBe('important');
    expect(env.resizeDisconnects.length).toBe(resizeBeforeFlush + 1);
    expect(env.mutationDisconnects.length).toBe(mutationBeforeFlush + 1);
    expect(env.activeDocumentListenerCount()).toBe(0);
    expect(reader.listeners.get('scroll')?.size ?? 0).toBe(0);
  });

  it('preserves offset when anchor is omitted (e.g. editor close focus restoration)', () => {
    const env = setupBrowserGlobals();
    const button = createFakeElement({ top: 260, height: 32 });
    const reader = createFakeElement({
      top: 20,
      scrollTop: 100,
      children: [button],
    });
    const onApplied = vi.fn();

    const stop = retainReaderNavigation(
      reader as unknown as HTMLElement,
      {
        kind: 'source',
        element: button as unknown as HTMLElement,
        offset: 80,
      },
      () => true,
      onApplied
    );

    env.flushFrames();

    // 100 + (260 - 20) - 80 = 260
    expect(reader.scrollTop).toBe(260);
    expect(onApplied).toHaveBeenCalledTimes(1);

    stop();
  });

  it('applies both offset and ratio when a visible block anchor matches', () => {
    const env = setupBrowserGlobals();
    const block = createFakeElement({ top: 220, height: 100, blockAnchor: 'blk-1 blk-2' });
    const article = createFakeElement({
      top: 120,
      height: 500,
      sourceContainer: true,
      blocks: [block],
    });
    const reader = createFakeElement({
      top: 20,
      scrollTop: 50,
      children: [article],
    });
    const onApplied = vi.fn();

    const stop = retainReaderNavigation(
      reader as unknown as HTMLElement,
      {
        kind: 'source',
        element: article as unknown as HTMLElement,
        anchor: 'blk-2',
        offset: 25,
        ratio: 0.4,
        fallbackToSource: true,
      },
      () => true,
      onApplied
    );

    env.flushFrames();

    // 50 + (220 - 20) - 25 + 0.4 * 100 = 265
    expect(reader.scrollTop).toBe(265);
    expect(onApplied).toHaveBeenCalledTimes(1);

    stop();
  });
});
