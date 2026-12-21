import {
  Profiler,
  act,
  createElement,
  memo,
  useRef,
  useState,
  type ProfilerOnRenderCallback,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { Illustration } from '../core/illustration.js';
import type { PresentationVisualScene } from '../core/native-visual-scene.js';
import type { Source } from '../core/types.js';
import { useIllustrationLayout } from '../web/features/illustration/IllustrationStrip.js';
import { Prose } from '../web/features/reader/Prose.js';
import { SceneProseBody } from '../web/features/reader/SceneProseBody.js';
import {
  SourceReaderEnvContext,
  SourceReaderVolatileContext,
  type SourceReaderEnv,
} from '../web/features/reader/SourceReaderEnvContext.js';
import {
  VisualStageProvider,
  useVisualStageActions,
  useVisualStageState,
  type ActiveVisualStageState,
  type VisualStageActions,
} from '../web/features/reader/visuals/VisualStageContext.js';
import type { usePackagePresentation } from '../web/features/library/PackagePresentation.js';
import type { createNativeRisuAction } from '../web/features/reader/useNativeRisuAction.js';

type Rect = {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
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
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  appendChild: (child: MiniNode) => MiniNode;
  insertBefore: (child: MiniNode, ref: MiniNode | null) => MiniNode;
  removeChild: (child: MiniNode) => MiniNode;
  setAttribute: (name: string, value: string) => void;
  setAttributeNS: (_ns: string | null, name: string, value: string) => void;
  removeAttribute: (name: string) => void;
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
  dispatchEvent: (event: { type: string }) => void;
  querySelectorAll: (selector: string) => MiniNode[];
  querySelector: (selector: string) => MiniNode | null;
  getBoundingClientRect: () => Rect;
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
  fonts: { addEventListener: () => void; removeEventListener: () => void };
  createElement: (tag: string) => MiniNode;
  createElementNS: (ns: string, tag: string) => MiniNode;
  createTextNode: (text: string) => MiniNode;
  createComment: (text: string) => MiniNode;
  createTreeWalker: () => { nextNode: () => null };
  addEventListener: () => void;
  removeEventListener: () => void;
};

function toDatasetKey(attrName: string): string {
  return attrName.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

function matchesSelector(node: MiniNode, selector: string): boolean {
  if (node.nodeType !== 1) return false;
  const attrMatch = /^\[([a-z0-9-]+)\]$/i.exec(selector.trim());
  if (attrMatch) return node.attributes.has(attrMatch[1]!);
  return false;
}

function createMiniDom(rectResolver: (node: MiniNode) => Rect) {
  const linkSiblings = (parent: MiniNode) => {
    const children = parent.childNodes;
    parent.firstChild = children[0] ?? null;
    parent.lastChild = children[children.length - 1] ?? null;
    for (let i = 0; i < children.length; i++) {
      children[i]!.previousSibling = i > 0 ? children[i - 1]! : null;
      children[i]!.nextSibling = i + 1 < children.length ? children[i + 1]! : null;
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
    const listeners = new Map<string, Set<() => void>>();
    const dataset: Record<string, string> = {};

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
      dataset,
      scrollTop: 0,
      scrollHeight: 2000,
      clientHeight: 600,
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
        const str = String(value);
        attributes.set(name, str);
        if (name.startsWith('data-')) dataset[toDatasetKey(name)] = str;
      },
      setAttributeNS(_ns: string | null, name: string, value: string) {
        node.setAttribute(name, value);
      },
      removeAttribute(name: string) {
        attributes.delete(name);
        if (name.startsWith('data-')) delete dataset[toDatasetKey(name)];
      },
      getAttribute(name: string) {
        return attributes.get(name) ?? null;
      },
      hasAttribute(name: string) {
        return attributes.has(name);
      },
      addEventListener(type: string, listener: () => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(listener);
      },
      removeEventListener(type: string, listener: () => void) {
        listeners.get(type)?.delete(listener);
      },
      dispatchEvent(event: { type: string }) {
        for (const listener of listeners.get(event.type) ?? []) listener();
      },
      querySelectorAll(selector: string) {
        const out: MiniNode[] = [];
        const walk = (current: MiniNode) => {
          for (const child of current.childNodes) {
            if (matchesSelector(child, selector)) out.push(child);
            walk(child);
          }
        };
        walk(node);
        return out;
      },
      querySelector(selector: string) {
        return node.querySelectorAll(selector)[0] ?? null;
      },
      getBoundingClientRect() {
        return rectResolver(node);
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
    activeElement: null as MiniNode | null,
    fonts: { addEventListener() {}, removeEventListener() {} },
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
    createTreeWalker() {
      return { nextNode: () => null };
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
    navigator: { userAgent: 'vitest' },
    addEventListener() {},
    removeEventListener() {},
    getSelection: () => null,
    getComputedStyle: () => ({}),
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }),
  };
  doc.defaultView = win;

  return { doc, win };
}

const BLOB = (seed: string) => `/api/package-image-blobs/${seed.repeat(64).slice(0, 64)}`;

function makeVisualScene(index: number, withEmptyInitial = false): PresentationVisualScene {
  return {
    version: 1,
    initial: withEmptyInitial
      ? {
          mode: 'stage',
          locationName: `장면 ${index}`,
          atmosphere: 'day',
          actors: [],
        }
      : {
          mode: 'stage',
          locationName: `장면 ${index}`,
          atmosphere: 'day',
          backdrop: {
            imageId: `bg-${index}`,
            url: BLOB(String(index % 10)),
            alt: `배경 ${index}`,
            role: 'background',
          },
          actors: [],
        },
    beats: [
      {
        ordinal: 0,
        raw: `{{img::beat_${index}_0}}`,
        role: 'portrait',
        match: 'exact',
        imageId: `actor-${index}-0`,
        url: BLOB('c'),
        alt: `표정 ${index}-0`,
        entityId: 'alice',
        entitySlug: 'alice',
        expression: 'smile',
      },
      {
        ordinal: 1,
        raw: `{{img::beat_${index}_1}}`,
        role: 'portrait',
        match: 'exact',
        imageId: `actor-${index}-1`,
        url: BLOB('d'),
        alt: `표정 ${index}-1`,
        entityId: 'alice',
        entitySlug: 'alice',
        expression: 'surprised',
      },
    ],
  };
}

function makeSource(index: number): Source {
  return {
    id: `src-${index}`,
    chatId: 'chat-1',
    parentRevision: null,
    runId: null,
    text: `장면 ${index}의 첫 번째 문단입니다.\n\n장면 ${index}의 두 번째 문단입니다.`,
    hash: `hash-${index}`,
  };
}

type SavedGlobals = {
  window: unknown;
  document: unknown;
  Node: unknown;
  Element: unknown;
  HTMLElement: unknown;
  HTMLIFrameElement: unknown;
  SVGElement: unknown;
  NodeFilter: unknown;
  navigator: unknown;
  requestAnimationFrame: unknown;
  cancelAnimationFrame: unknown;
  ResizeObserver: unknown;
  IS_REACT_ACT_ENVIRONMENT: unknown;
};

let savedGlobals: SavedGlobals | null = null;
const activeRoots: Root[] = [];

function installDomEnv(rectResolver: (node: MiniNode) => Rect) {
  const g = globalThis as Record<string, unknown>;
  savedGlobals = {
    window: g.window,
    document: g.document,
    Node: g.Node,
    Element: g.Element,
    HTMLElement: g.HTMLElement,
    HTMLIFrameElement: g.HTMLIFrameElement,
    SVGElement: g.SVGElement,
    NodeFilter: g.NodeFilter,
    navigator: g.navigator,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
    ResizeObserver: g.ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };

  const dom = createMiniDom(rectResolver);
  let nextRafId = 1;
  const rafQueue = new Map<number, FrameRequestCallback>();
  let rafScheduledCount = 0;

  const requestAnimationFrameMock = (cb: FrameRequestCallback) => {
    rafScheduledCount += 1;
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  const cancelAnimationFrameMock = (id: number) => {
    rafQueue.delete(id);
  };
  const flushNextRafRound = () => {
    const batch = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of batch) cb(performance.now());
    return batch.length;
  };
  const pendingRafCount = () => rafQueue.size;
  const resetRafCount = () => {
    rafScheduledCount = 0;
  };
  const getRafScheduledCount = () => rafScheduledCount;

  g.window = dom.win;
  g.document = dom.doc;
  g.Node = dom.win.Node;
  g.Element = dom.win.Element;
  g.HTMLElement = dom.win.HTMLElement;
  g.HTMLIFrameElement = dom.win.HTMLIFrameElement;
  g.SVGElement = dom.win.SVGElement;
  g.NodeFilter = {
    SHOW_ELEMENT: 1,
    SHOW_TEXT: 4,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3,
  };
  Object.defineProperty(g, 'navigator', {
    value: dom.win.navigator,
    configurable: true,
    writable: true,
  });
  g.requestAnimationFrame = requestAnimationFrameMock;
  g.cancelAnimationFrame = cancelAnimationFrameMock;
  g.ResizeObserver = class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  g.IS_REACT_ACT_ENVIRONMENT = true;

  return {
    dom,
    flushNextRafRound,
    pendingRafCount,
    resetRafCount,
    getRafScheduledCount,
  };
}

afterEach(() => {
  for (const root of activeRoots.splice(0)) {
    act(() => {
      root.unmount();
    });
  }
  if (savedGlobals) {
    const g = globalThis as Record<string, unknown>;
    for (const [key, value] of Object.entries(savedGlobals)) {
      if (value === undefined) delete g[key];
      else {
        Object.defineProperty(g, key, {
          value,
          configurable: true,
          writable: true,
        });
      }
    }
    savedGlobals = null;
  }
});

const NOOP = () => {};
const NOOP_ASYNC = async () => {};
const EMPTY_ARRAY: never[] = [];
const EMPTY_BLOCKS: NonNullable<Source['blocks']> = [];
const BOOKMARK_REF = { current: null };
const NATIVE_ACTION = (() => Promise.resolve()) as unknown as ReturnType<
  typeof createNativeRisuAction
>;
const ENV_VALUE: SourceReaderEnv = {
  assets: [],
  refresh: NOOP_ASYNC,
  onSceneContextSaved: (_, context) => context,
  onError: NOOP,
  onFork: NOOP_ASYNC,
  isNativeWork: true,
  botAssetsEnabled: true,
};
const VOLATILE_VALUE = {};

describe('VisualStageContext split and layout scan performance', () => {
  for (const sceneCount of [5, 15, 30]) {
    it(`triggers 0 SceneProseBody re-renders and 0 extra rAF rounds across scroll transitions at N=${sceneCount}`, () => {
      let scrollTop = 0;
      const measuredSourceIds: string[] = [];
      const sceneHeight = 400;

      const env = installDomEnv((node) => {
        if (node.dataset.testScrollport === 'true') {
          return { top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600 };
        }
        if (node.dataset.sourceId) {
          measuredSourceIds.push(node.dataset.sourceId);
          const idx = Number(node.dataset.sourceId.replace('src-', ''));
          const top = idx * sceneHeight - scrollTop;
          return {
            top,
            bottom: top + sceneHeight,
            left: 0,
            right: 800,
            width: 800,
            height: sceneHeight,
          };
        }
        if (node.dataset.visualStageBeat !== undefined) {
          const parentSourceId = node.parentNode?.dataset.sourceId ?? 'src-0';
          const idx = Number(parentSourceId.replace('src-', ''));
          const beatIdx = Number(node.dataset.visualStageBeat);
          const top = idx * sceneHeight + (beatIdx + 1) * 120 - scrollTop;
          return { top, bottom: top + 20, left: 0, right: 800, width: 800, height: 20 };
        }
        return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
      });

      const sources = Array.from({ length: sceneCount }, (_, i) => makeSource(i));
      const sourceIds = sources.map((s) => s.id);
      const presentations = sources.map(
        (_, i) =>
          ({
            data: { visualScene: makeVisualScene(i), issues: [] },
            pending: false,
            error: null,
          }) as unknown as ReturnType<typeof usePackagePresentation>
      );

      let sceneUpdates = 0;
      let dockRenderCount = 0;
      const latestStage: { current: ActiveVisualStageState | null } = { current: null };

      const onSceneRender: ProfilerOnRenderCallback = (_id, phase) => {
        if (phase !== 'mount') sceneUpdates += 1;
      };

      function DockConsumer() {
        const { activeStage, vnStageEnabled } = useVisualStageState();
        dockRenderCount += 1;
        latestStage.current = activeStage;
        return createElement('div', {
          'data-testid': 'dock',
          'data-enabled': String(vnStageEnabled),
          'data-source': activeStage?.sourceId ?? '',
          'data-beat': String(activeStage?.activeBeatOrdinal ?? -1),
        });
      }

      const scrollportHolder: { current: MiniNode | null } = { current: null };
      function Harness() {
        const scrollportRef = useRef<HTMLDivElement | null>(null);
        return createElement(
          SourceReaderEnvContext.Provider,
          { value: ENV_VALUE },
          createElement(
            SourceReaderVolatileContext.Provider,
            { value: VOLATILE_VALUE },
            createElement(
              VisualStageProvider,
              {
                scrollportRef,
                sourceIds,
                vnStageEnabled: true,
              },
              createElement(DockConsumer),
              createElement(
                'div',
                {
                  'data-test-scrollport': 'true',
                  ref: (el: HTMLDivElement | null) => {
                    scrollportRef.current = el;
                    scrollportHolder.current = el as unknown as MiniNode | null;
                    if (scrollportHolder.current) {
                      scrollportHolder.current.scrollHeight = sceneCount * sceneHeight;
                      scrollportHolder.current.clientHeight = 600;
                    }
                  },
                },
                sources.map((source, i) =>
                  createElement(
                    'article',
                    { key: source.id, 'data-source-id': source.id },
                    createElement('span', { 'data-visual-stage-beat': '0' }),
                    createElement('span', { 'data-visual-stage-beat': '1' }),
                    createElement(
                      Profiler,
                      { id: `scene-${i}`, onRender: onSceneRender },
                      createElement(SceneProseBody, {
                        source,
                        mode: 'original',
                        hasPackages: true,
                        presentation: presentations[i]!,
                        nativeAction: NATIVE_ACTION,
                        editor: null,
                        pending: '',
                        translationOutdated: false,
                        translationLoading: false,
                        blocks: EMPTY_BLOCKS,
                        translationBlocks: EMPTY_BLOCKS,
                        illustrations: EMPTY_ARRAY,
                        assets: EMPTY_ARRAY,
                        jobs: EMPTY_ARRAY,
                        displayJobs: EMPTY_ARRAY,
                        hasActivityNode: false,
                        revisionTarget: null,
                        bookmarkRef: BOOKMARK_REF,
                        onRetranslate: NOOP,
                        onSwitchMode: NOOP,
                        onApplyRevision: NOOP_ASYNC,
                        onRefresh: NOOP_ASYNC,
                        onReportActionError: NOOP,
                      })
                    )
                  )
                )
              )
            )
          )
        );
      }

      const container = env.dom.doc.createElement('div');
      env.dom.doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);
      activeRoots.push(root);

      act(() => {
        root.render(createElement(Harness));
      });
      act(() => {
        env.flushNextRafRound();
      });

      expect(latestStage.current?.sourceId).toBe('src-0');
      expect(latestStage.current?.activeBeatOrdinal).toBe(0);

      // Reset counters before measuring scroll transition across scene & beat boundaries
      sceneUpdates = 0;
      dockRenderCount = 0;
      measuredSourceIds.length = 0;
      env.resetRafCount();

      // Scroll to scene 2, beat 1
      scrollTop = 2 * sceneHeight + 100;
      if (scrollportHolder.current) scrollportHolder.current.scrollTop = scrollTop;

      const startMs = performance.now();
      act(() => {
        scrollportHolder.current?.dispatchEvent({ type: 'scroll' });
        env.flushNextRafRound();
      });
      const elapsedMs = performance.now() - startMs;

      expect(latestStage.current?.sourceId).toBe('src-2');
      expect(latestStage.current?.activeBeatOrdinal).toBe(1);
      expect(sceneUpdates).toBe(0);
      expect(dockRenderCount).toBe(1);
      // Only 1 rAF scheduled by the scroll event, and 0 feedback rAFs queued after commit
      expect(env.getRafScheduledCount()).toBe(1);
      expect(env.pendingRafCount()).toBe(0);
      // Short-circuit: only scenes 0, 1, 2, 3 were measured (stopped at first scene past readingLine)
      expect(measuredSourceIds).toEqual(['src-0', 'src-1', 'src-2', 'src-3']);
      if (sceneCount === 30) {
        expect(elapsedMs).toBeLessThan(16.6);
      }
    });
  }

  it('preserves atBottom, beat anchor resolution, sameStageState deduplication, non-scrollable fallback, and stable actions identity', () => {
    let scrollTop = 0;
    let scrollHeight = 2000;
    let clientHeight = 600;

    const env = installDomEnv((node) => {
      if (node.dataset.testScrollport === 'true') {
        return {
          top: 0,
          bottom: clientHeight,
          left: 0,
          right: 800,
          width: 800,
          height: clientHeight,
        };
      }
      if (node.dataset.sourceId) {
        const idx = Number(node.dataset.sourceId.replace('src-', ''));
        const top = idx * 400 - scrollTop;
        return { top, bottom: top + 400, left: 0, right: 800, width: 800, height: 400 };
      }
      if (node.dataset.visualStageBeat !== undefined) {
        const parentSourceId = node.parentNode?.dataset.sourceId ?? 'src-0';
        const idx = Number(parentSourceId.replace('src-', ''));
        const beatIdx = Number(node.dataset.visualStageBeat);
        const top = idx * 400 + 250 + beatIdx * 100 - scrollTop;
        return { top, bottom: top + 20, left: 0, right: 800, width: 800, height: 20 };
      }
      return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
    });

    const observedActions: VisualStageActions[] = [];
    const latestStage: { current: ActiveVisualStageState | null } = { current: null };
    let dockRenders = 0;
    let setProviderProps!: (next: { sourceIds: string[]; vnStageEnabled: boolean }) => void;
    const scrollportHolder: { current: MiniNode | null } = { current: null };

    function SceneRegistrar({
      sourceId,
      scene,
    }: {
      sourceId: string;
      scene: PresentationVisualScene;
    }) {
      const actions = useVisualStageActions();
      observedActions.push(actions);
      const registeredRef = useRef(false);
      if (!registeredRef.current) {
        registeredRef.current = true;
        actions.registerScene(sourceId, scene);
      }
      return null;
    }

    function DockObserver() {
      const { activeStage } = useVisualStageState();
      dockRenders += 1;
      latestStage.current = activeStage;
      return null;
    }

    const scene0 = makeVisualScene(0, true);
    const scene1 = makeVisualScene(1, false);
    const scene2 = makeVisualScene(2, false);

    function Harness() {
      const scrollportRef = useRef<HTMLDivElement | null>(null);
      const [props, setProps] = useState({
        sourceIds: ['src-0', 'src-1', 'src-2'],
        vnStageEnabled: true,
      });
      setProviderProps = setProps;

      return createElement(
        VisualStageProvider,
        {
          scrollportRef,
          sourceIds: props.sourceIds,
          vnStageEnabled: props.vnStageEnabled,
        },
        createElement(DockObserver),
        createElement(
          'div',
          {
            'data-test-scrollport': 'true',
            ref: (el: HTMLDivElement | null) => {
              scrollportRef.current = el;
              scrollportHolder.current = el as unknown as MiniNode | null;
              if (scrollportHolder.current) {
                scrollportHolder.current.scrollHeight = scrollHeight;
                scrollportHolder.current.clientHeight = clientHeight;
              }
            },
          },
          [
            { id: 'src-0', scene: scene0 },
            { id: 'src-1', scene: scene1 },
            { id: 'src-2', scene: scene2 },
          ].map(({ id, scene }) =>
            createElement(
              'article',
              { key: id, 'data-source-id': id },
              createElement('span', { 'data-visual-stage-beat': '0' }),
              createElement('span', { 'data-visual-stage-beat': '1' }),
              createElement(SceneRegistrar, { sourceId: id, scene })
            )
          )
        )
      );
    }

    const container = env.dom.doc.createElement('div');
    env.dom.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    activeRoots.push(root);

    // 1. Non-scrollable fallback when initial stage is empty -> picks last beat ordinal (1)
    scrollHeight = 500;
    clientHeight = 600;
    act(() => {
      root.render(createElement(Harness));
    });
    act(() => {
      env.flushNextRafRound();
    });
    expect(latestStage.current?.sourceId).toBe('src-0');
    expect(latestStage.current?.activeBeatOrdinal).toBe(1);

    // 2. Scrollable atBottom -> picks last registered scene (src-2) and its last beat (1)
    scrollHeight = 2000;
    scrollTop = 1400;
    if (scrollportHolder.current) {
      scrollportHolder.current.scrollHeight = scrollHeight;
      scrollportHolder.current.scrollTop = scrollTop;
    }
    act(() => {
      scrollportHolder.current?.dispatchEvent({ type: 'scroll' });
      env.flushNextRafRound();
    });
    expect(latestStage.current?.sourceId).toBe('src-2');
    expect(latestStage.current?.activeBeatOrdinal).toBe(1);

    // 3. sameStageState deduplication: another scroll at the same position triggers 0 dock updates
    const dockRendersBefore = dockRenders;
    act(() => {
      scrollportHolder.current?.dispatchEvent({ type: 'scroll' });
      env.flushNextRafRound();
    });
    expect(dockRenders).toBe(dockRendersBefore);

    // 4. Changing provider props keeps actions identity constant while recomputing state
    const initialActions = observedActions[0]!;
    act(() => {
      setProviderProps({ sourceIds: ['src-0', 'src-1', 'src-2'], vnStageEnabled: false });
    });
    act(() => {
      env.flushNextRafRound();
    });
    expect(latestStage.current).toBeNull();
    for (const actionRef of observedActions) {
      expect(actionRef).toBe(initialActions);
    }
  });
});

describe('useIllustrationLayout memoization', () => {
  it('keeps plainExcerptTargets, nativeTargets, inline, and inlineByKey referentially stable and avoids Prose re-renders', () => {
    const env = installDomEnv(() => ({
      top: 0,
      bottom: 20,
      left: 0,
      right: 800,
      width: 800,
      height: 20,
    }));

    const illustrations: Illustration[] = [
      {
        id: 'ill-1',
        chatId: 'chat-1',
        sourceRevision: 'src-1',
        sourceHash: 'hash-1',
        task: 'render',
        status: 'completed',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        target: {
          id: 'target-1',
          endAnchor: 'p-1',
          endExcerpt: '첫 번째 문단',
          focus: '창가 풍경',
        },
        display: {
          revision: 1,
        },
        picture: {
          images: [{ url: BLOB('e'), caption: '창가' }],
        },
      } as unknown as Illustration,
    ];
    const anchors = ['p-1'];
    const blocks = [
      { anchor: 'p-1', start: 0, end: 12, kind: 'paragraph' as const, text: '첫 번째 문단입니다.' },
    ];
    const snapshots: ReturnType<typeof useIllustrationLayout>[] = [];
    let proseRenderCount = 0;
    let triggerParentRerender!: () => void;

    const MemoProseProbe = memo(function MemoProseProbe(props: Parameters<typeof Prose>[0]) {
      proseRenderCount += 1;
      return createElement(Prose, props);
    });

    function Host() {
      const [, setTick] = useState(0);
      triggerParentRerender = () => setTick((n) => n + 1);

      const layout = useIllustrationLayout({
        sourceId: 'src-1',
        sourceHash: 'hash-1',
        contentHash: 'hash-1',
        illustrations,
        mode: 'original',
        anchors,
        canInline: true,
        nativeMode: false,
        defaultCollapsed: false,
        refresh: NOOP_ASYNC,
        onError: NOOP,
      });
      snapshots.push(layout);

      return createElement(MemoProseProbe, {
        text: '첫 번째 문단입니다.',
        blocks,
        alignmentBlocks: blocks,
        sourceId: 'src-1',
        excerptTargets: layout.plainExcerptTargets,
        renderExcerptCut: layout.inlineByKey,
        afterBlock: layout.inline,
      });
    }

    const container = env.dom.doc.createElement('div');
    env.dom.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    activeRoots.push(root);

    act(() => {
      root.render(createElement(Host));
    });
    expect(proseRenderCount).toBe(1);
    proseRenderCount = 0;

    act(() => {
      triggerParentRerender();
    });

    expect(snapshots.length).toBeGreaterThanOrEqual(2);
    const first = snapshots[0]!;
    const second = snapshots[snapshots.length - 1]!;
    expect(second.plainExcerptTargets).toBe(first.plainExcerptTargets);
    expect(second.nativeTargets).toBe(first.nativeTargets);
    expect(second.inline).toBe(first.inline);
    expect(second.inlineByKey).toBe(first.inlineByKey);
    expect(proseRenderCount).toBe(0);
  });
});
