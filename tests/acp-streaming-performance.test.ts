import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ACP_MAX_IMAGE_BASE64_CHARS, ACP_MESSAGE_BODY_LIMIT } from '#contracts';
import { acpMessageFits } from '../web/features/helper/acp-message-size.js';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AcpMessage, AcpSessionDetail, AcpStreamEvent } from '../core/acp.js';
import * as readingMarkdown from '../core/reading-markdown.js';
import { AcpMessageList } from '../web/features/helper/AcpMessageList.js';
import { AcpSidebarList } from '../web/features/helper/AcpSidebarList.js';
import {
  HelperMessageProse,
  StreamingHelperMessageProse,
} from '../web/features/helper/HelperMessageProse.js';
import { createAcpStreamBatcher } from '../web/features/helper/acp-stream-batcher.js';
import { useAcpSessionStream } from '../web/features/helper/useAcpSessionStream.js';
import * as apiModule from '../web/lib/api.js';
import * as liveStreamModule from '../web/lib/live-stream.js';
import * as navigationTime from '../web/lib/navigation-time.js';

it('counts aggregate Base64 and the exact UTF-8 message envelope before sending attachments', () => {
  const image = {
    mimeType: 'image/png' as const,
    name: '한글 "파일".png',
    data: 'A'.repeat(ACP_MAX_IMAGE_BASE64_CHARS),
  };
  expect(acpMessageFits({ text: '', images: [image, image] })).toBe(true);
  expect(acpMessageFits({ text: '', images: [image, image, image] })).toBe(false);
  const metadata = {
    text: '요청\n내용',
    editor: {
      targetId: null,
      revision: null,
      title: '초안',
      kind: 'content' as const,
      model: { body: '가나다' },
    },
    selection: { sourceId: 's', sourceHash: 'h', text: '선택 🌙' },
    images: Array.from({ length: 3 }, () => ({ ...image, data: '' })),
  };
  const remaining =
    ACP_MESSAGE_BODY_LIMIT - Buffer.byteLength(JSON.stringify(metadata)) - 2 * image.data.length;
  const images = [image, image, { ...image, data: 'A'.repeat(remaining - (remaining % 4)) }];
  const text = metadata.text + 'x'.repeat(remaining % 4);
  expect(acpMessageFits({ ...metadata, images, text })).toBe(true);
  expect(acpMessageFits({ ...metadata, images, text: text + 'x' })).toBe(false);
});

type MiniClassList = {
  add: (...tokens: string[]) => void;
  remove: (...tokens: string[]) => void;
  contains: (token: string) => boolean;
  [Symbol.iterator]: () => Iterator<string>;
};

type MiniNode = {
  nodeType: number;
  nodeName: string;
  tagName?: string;
  namespaceURI?: string;
  ownerDocument: MiniDocument;
  parentNode: MiniNode | null;
  parentElement: MiniNode | null;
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
  classList: MiniClassList;
  appendChild: (child: MiniNode) => MiniNode;
  insertBefore: (child: MiniNode, ref: MiniNode | null) => MiniNode;
  removeChild: (child: MiniNode) => MiniNode;
  before: (...nodes: MiniNode[]) => void;
  setAttribute: (name: string, value: string) => void;
  setAttributeNS: (_ns: string | null, name: string, value: string) => void;
  removeAttribute: (name: string) => void;
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
  addEventListener: () => void;
  removeEventListener: () => void;
  querySelectorAll: (selector: string) => MiniNode[];
  querySelector: (selector: string) => MiniNode | null;
  getBoundingClientRect: () => {
    top: number;
    bottom: number;
    left: number;
    right: number;
    width: number;
    height: number;
  };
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

  const parseHtmlInto = (parent: MiniNode, html: string) => {
    for (const child of parent.childNodes) {
      child.parentNode = null;
      child.parentElement = null;
    }
    parent.childNodes = [];
    linkSiblings(parent);

    // Lightweight HTML parser sufficient for compiled markdown (<pre><code>, <p>, <div data-story-ui-slot>, <span>)
    const tokenRe = /<\/?([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>|([^<]+)/gu;
    const stack: MiniNode[] = [parent];
    for (const match of html.matchAll(tokenRe)) {
      const [full, tag, rawAttrs, text] = match;
      const current = stack.at(-1) ?? parent;
      if (text !== undefined) {
        if (text) {
          current.appendChild(makeNode(parent.ownerDocument, 3, '#text', text));
        }
        continue;
      }
      if (full.startsWith('</')) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const el = makeNode(parent.ownerDocument, 1, tag.toUpperCase());
      const attrRe = /([a-zA-Z0-9:-]+)(?:="([^"]*)")?/gu;
      for (const attrMatch of (rawAttrs ?? '').matchAll(attrRe)) {
        const [, attrName, attrValue] = attrMatch;
        if (attrName && attrName !== '/') {
          el.setAttribute(attrName, attrValue ?? '');
        }
      }
      current.appendChild(el);
      const voidTags = new Set(['BR', 'HR', 'IMG', 'INPUT', 'META', 'LINK']);
      if (!full.endsWith('/>') && !voidTags.has(el.nodeName)) {
        stack.push(el);
      }
    }
  };

  const walkElements = (root: MiniNode, visit: (node: MiniNode) => void) => {
    for (const child of root.childNodes) {
      if (child.nodeType === 1) {
        visit(child);
        walkElements(child, visit);
      }
    }
  };

  const matchesSimple = (node: MiniNode, selector: string): boolean => {
    const trimmed = selector.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith('.')) {
      return node.classList.contains(trimmed.slice(1));
    }
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      const attr = trimmed.slice(1, -1);
      return node.hasAttribute(attr);
    }
    return node.nodeName.toLowerCase() === trimmed.toLowerCase();
  };

  const matchesSelector = (node: MiniNode, selector: string): boolean => {
    if (selector.includes('>')) {
      const parts = selector.split('>').map((part) => part.trim());
      if (parts.length === 2) {
        return (
          matchesSimple(node, parts[1]) &&
          node.parentElement !== null &&
          matchesSimple(node.parentElement, parts[0])
        );
      }
    }
    return matchesSimple(node, selector);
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
    const dataset: Record<string, string> = {};
    const classTokens = () => (attributes.get('class') ?? '').split(/\s+/u).filter(Boolean);
    const classList: MiniClassList = {
      add: (...tokens) => {
        const set = new Set(classTokens());
        for (const token of tokens) if (token) set.add(token);
        attributes.set('class', [...set].join(' '));
      },
      remove: (...tokens) => {
        const set = new Set(classTokens());
        for (const token of tokens) set.delete(token);
        attributes.set('class', [...set].join(' '));
      },
      contains: (token) => classTokens().includes(token),
      [Symbol.iterator]: () => classTokens()[Symbol.iterator](),
    };

    const node: MiniNode = {
      nodeType,
      nodeName,
      tagName: nodeType === 1 ? nodeName : undefined,
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      ownerDocument,
      parentNode: null,
      parentElement: null,
      childNodes: [],
      firstChild: null,
      lastChild: null,
      nextSibling: null,
      previousSibling: null,
      attributes,
      style: {},
      dataset,
      classList,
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
          for (const child of node.childNodes) {
            child.parentNode = null;
            child.parentElement = null;
          }
          node.childNodes = [];
          if (textValue) {
            const textNode = makeNode(ownerDocument, 3, '#text', textValue);
            textNode.parentNode = node;
            textNode.parentElement = node;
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
        if (nodeType === 1) {
          parseHtmlInto(node, htmlValue);
        }
      },
      get className() {
        return attributes.get('class') ?? '';
      },
      set className(val: string) {
        attributes.set('class', String(val));
      },
      appendChild(child: MiniNode) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = node;
        child.parentElement = nodeType === 1 ? node : null;
        node.childNodes.push(child);
        linkSiblings(node);
        return child;
      },
      insertBefore(child: MiniNode, ref: MiniNode | null) {
        if (!ref) return node.appendChild(child);
        if (child.parentNode) child.parentNode.removeChild(child);
        const idx = node.childNodes.indexOf(ref);
        child.parentNode = node;
        child.parentElement = nodeType === 1 ? node : null;
        if (idx >= 0) node.childNodes.splice(idx, 0, child);
        else node.childNodes.push(child);
        linkSiblings(node);
        return child;
      },
      removeChild(child: MiniNode) {
        const idx = node.childNodes.indexOf(child);
        if (idx >= 0) {
          node.childNodes.splice(idx, 1);
          child.parentNode = null;
          child.parentElement = null;
          linkSiblings(node);
        }
        return child;
      },
      before(...nodes: MiniNode[]) {
        if (!node.parentNode) return;
        for (const next of nodes) {
          node.parentNode.insertBefore(next, node);
        }
      },
      setAttribute(name: string, value: string) {
        attributes.set(name, String(value));
        if (name.startsWith('data-')) {
          const camel = name
            .slice(5)
            .replace(/-([a-z])/gu, (_, letter: string) => letter.toUpperCase());
          dataset[camel] = String(value);
        }
      },
      setAttributeNS(_ns: string | null, name: string, value: string) {
        node.setAttribute(name, value);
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
        const results: MiniNode[] = [];
        walkElements(node, (el) => {
          if (matchesSelector(el, selector)) results.push(el);
        });
        return results;
      },
      querySelector(selector: string) {
        return node.querySelectorAll(selector)[0] ?? null;
      },
      getBoundingClientRect() {
        return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
      },
      remove() {
        if (node.parentNode) node.parentNode.removeChild(node);
      },
    };
    return node;
  };

  const doc: MiniDocument = {
    nodeType: 9,
    nodeName: '#document',
    defaultView: null,
    documentElement: null as unknown as MiniNode,
    head: null as unknown as MiniNode,
    body: null as unknown as MiniNode,
    activeElement: null,
    fonts: { addEventListener() {}, removeEventListener() {} },
    createElement(tag: string) {
      return makeNode(doc, 1, tag.toUpperCase());
    },
    createElementNS(_ns: string, tag: string) {
      return makeNode(doc, 1, tag.toUpperCase());
    },
    createTextNode(text: string) {
      return makeNode(doc, 3, '#text', text);
    },
    createComment(text: string) {
      return makeNode(doc, 8, '#comment', text);
    },
    addEventListener() {},
    removeEventListener() {},
  };

  doc.documentElement = makeNode(doc, 1, 'HTML');
  doc.head = makeNode(doc, 1, 'HEAD');
  doc.body = makeNode(doc, 1, 'BODY');
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  return doc;
}

function installMiniDom() {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLIFrameElement',
    'Element',
    'Node',
    'SVGElement',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;
  const prev = Object.fromEntries(keys.map((key) => [key, g[key]]));

  class MiniNodeClass {}
  class MiniElementClass extends MiniNodeClass {}
  class MiniHTMLElementClass extends MiniElementClass {}
  class MiniHTMLIFrameElementClass extends MiniHTMLElementClass {}
  class MiniSVGElementClass extends MiniElementClass {}

  const doc = createMiniDom();
  const win = {
    document: doc,
    navigator: { userAgent: 'vitest' },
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

  const assignments: Record<string, unknown> = {
    window: win,
    document: doc,
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    HTMLIFrameElement: win.HTMLIFrameElement,
    Element: win.Element,
    Node: win.Node,
    SVGElement: win.SVGElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [key, value] of Object.entries(assignments)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  return {
    document: doc,
    restore() {
      for (const key of keys) {
        if (prev[key] === undefined) {
          delete g[key];
        } else {
          Object.defineProperty(globalThis, key, {
            value: prev[key],
            configurable: true,
            writable: true,
          });
        }
      }
    },
  };
}

function createFakeScheduler() {
  let nextHandle = 1;
  const pending = new Map<number, () => void>();
  const canceled: number[] = [];

  return {
    scheduleFrame: (callback: () => void) => {
      const handle = nextHandle++;
      pending.set(handle, callback);
      return handle;
    },
    cancelFrame: (handle: number) => {
      canceled.push(handle);
      pending.delete(handle);
    },
    flushNextFrame: () => {
      const entries = [...pending.entries()];
      pending.clear();
      for (const [, cb] of entries) cb();
    },
    pendingCount: () => pending.size,
    canceledHandles: () => canceled,
  };
}

function makeSessionDetail(sessionId: string, messages: AcpMessage[] = []): AcpSessionDetail {
  return {
    session: {
      id: sessionId,
      scopeKey: 'library:work-1',
      chatId: null,
      title: '테스트 세션',
      scope: { kind: 'library', workId: 'work-1' },
      modelId: null,
      thoughtLevel: null,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    },
    messages,
    running: false,
    loadedFromAcp: false,
    pendingPermissions: [],
    configOptions: [],
    usage: null,
  };
}

function collectAriaLabels(node: MiniNode): string[] {
  const labels: string[] = [];
  const walk = (n: MiniNode) => {
    const label = n.getAttribute('aria-label');
    if (label) labels.push(label);
    for (const child of n.childNodes) walk(child);
  };
  walk(node);
  return labels;
}

function buildSyntheticLongStream(): { fullText: string; deltas: string[] } {
  const sections: string[] = [];
  let codeCount = 0;
  for (let i = 1; i <= 20; i++) {
    sections.push(
      `문단 ${i}: 이 문단은 도우미의 긴 설명을 시뮬레이션하는 한국어 문장입니다. 핵심 개념과 배경 맥락을 차근차근 정리해 드릴게요.\n\n`
    );
    if (i % 4 === 0) {
      codeCount++;
      sections.push(
        `\`\`\`ts\nexport function step${codeCount}(value: number): number {\n  return value + ${codeCount};\n}\n\`\`\`\n\n`
      );
    }
  }
  const fullText = sections.join('');
  const targetDeltas = 200;
  const deltas: string[] = [];
  for (let i = 0; i < targetDeltas; i++) {
    const start = Math.floor((i * fullText.length) / targetDeltas);
    const end = Math.floor(((i + 1) * fullText.length) / targetDeltas);
    deltas.push(fullText.slice(start, end));
  }
  return { fullText, deltas };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ACP frame-batched streaming and block-level prose', () => {
  it('keeps helper sidebar rows stable on unrelated renders and updates an approval transition', async () => {
    const dom = installMiniDom();
    vi.stubGlobal(
      'MutationObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    const container = dom.document.createElement('div');
    const root = createRoot(container as unknown as HTMLElement);
    const row = { ...makeSessionDetail('waiting').session, pendingPermissions: 1, running: true };
    const renderTime = vi.spyOn(navigationTime, 'navigationTimeLabel');
    const props = {
      sessions: [row],
      currentId: null,
      searchOpen: false,
      searchQuery: '',
      searchFocusToken: 0,
      onSearchQueryChange: vi.fn(),
      onCloseSearch: vi.fn(),
      onSelect: vi.fn(),
      onRename: vi.fn(),
      onDelete: vi.fn(),
    };
    try {
      await act(async () => root.render(createElement(AcpSidebarList, props)));
      expect(container.textContent).toContain('승인 대기');
      expect(renderTime).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 12; i++)
        await act(async () => root.render(createElement(AcpSidebarList, props)));
      expect(renderTime).toHaveBeenCalledTimes(1);
      await act(async () =>
        root.render(
          createElement(AcpSidebarList, { ...props, sessions: [{ ...row, pendingPermissions: 0 }] })
        )
      );
      expect(container.textContent).not.toContain('승인 대기');
      expect(renderTime).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
      dom.restore();
    }
  });

  it.each(['completed', 'failed', 'permission', 'cold'] as const)(
    'keeps fresh stream state when the initial session read resolves late (%s)',
    async (kind) => {
      const dom = installMiniDom();
      const root = createRoot(dom.document.createElement('div') as unknown as HTMLElement);
      const queryClient = new QueryClient();
      const id = 'late-session';
      const createdAt = '2026-01-01T00:00:00Z';
      const message: AcpMessage = { id: 'a', role: 'assistant', text: '처음', createdAt };
      const initial = { ...makeSessionDetail(id, [message]), loadedFromAcp: true, running: true };
      let resolveRead!: (value: AcpSessionDetail) => void;
      const read = new Promise<AcpSessionDetail>((resolve) => {
        resolveRead = resolve;
      });
      const endpoint = vi.spyOn(apiModule, 'callEndpoint').mockReturnValue(read);
      let emit!: (e: AcpStreamEvent) => void;
      vi.spyOn(liveStreamModule, 'liveStream').mockReturnValue({
        attachAcp: (_session: string, handler: { message: (raw: string) => void }) => {
          emit = (e) => handler.message(JSON.stringify(e));
          return () => {};
        },
      } as unknown as ReturnType<typeof liveStreamModule.liveStream>);
      let state!: ReturnType<typeof useAcpSessionStream>;
      function Harness() {
        state = useAcpSessionStream(id, true);
        return null;
      }
      try {
        await act(async () => {
          root.render(
            createElement(QueryClientProvider, { client: queryClient }, createElement(Harness))
          );
        });
        await act(async () => {
          emit({ type: 'snapshot', detail: kind === 'cold' ? makeSessionDetail(id) : initial });
          if (kind === 'completed') {
            emit({
              type: 'turn.finished',
              message: { ...message, text: '완료', stopReason: 'end_turn' },
              stopReason: 'end_turn',
            });
          } else if (kind === 'failed') {
            emit({ type: 'turn.failed', error: '실패' });
          } else if (kind === 'permission') {
            emit({
              type: 'permission.requested',
              permission: {
                sessionId: id,
                requestId: 'ask',
                toolCallId: 'call',
                toolName: 'chat_manage',
                risk: 'delete',
                title: '채팅 삭제',
                summary: '선택한 채팅을 삭제해요.',
                createdAt,
              },
            });
          }
        });
        if (kind === 'cold') expect(state.loading).toBe(true);
        await act(async () => {
          resolveRead(initial);
          await read;
        });
        expect(endpoint).toHaveBeenCalledTimes(1);
        expect(state.error).toBeNull();
        expect(state.loading).toBe(false);
        if (kind === 'completed') {
          expect(state.detail?.running).toBe(false);
          expect(state.detail?.messages.at(-1)?.text).toBe('완료');
        } else if (kind === 'failed') {
          expect(state.detail?.running).toBe(false);
          expect(state.detail?.messages.at(-1)?.error).toBe('실패');
        } else if (kind === 'permission') {
          expect(state.detail?.pendingPermissions[0]?.requestId).toBe('ask');
        } else {
          expect(state.detail).toEqual(initial);
        }
      } finally {
        await act(async () => root.unmount());
        queryClient.clear();
        dom.restore();
      }
    }
  );

  it('batches 50 consecutive message.delta events into 1 state commit and flushes immediately on turn.finished', async () => {
    const dom = installMiniDom();
    const container = dom.document.createElement('div');
    dom.document.body.appendChild(container);

    const scheduler = createFakeScheduler();
    let acpHandler: {
      open: () => void;
      error: () => void;
      message: (raw: string) => void;
    } | null = null;
    const detachSpy = vi.fn();

    vi.spyOn(apiModule, 'callEndpoint').mockResolvedValue(makeSessionDetail('session-1'));
    vi.spyOn(liveStreamModule, 'liveStream').mockReturnValue({
      attachAcp: (
        _sessionId: string,
        handler: {
          open: () => void;
          error: () => void;
          message: (raw: string) => void;
        }
      ) => {
        acpHandler = handler;
        return detachSpy;
      },
    } as unknown as ReturnType<typeof liveStreamModule.liveStream>);

    const queryClient = new QueryClient();
    const snapshots: Array<AcpSessionDetail | null> = [];
    let commitCount = 0;

    function Harness({ sessionId, active }: { sessionId: string | null; active: boolean }) {
      const state = useAcpSessionStream(sessionId, active, {
        scheduleFrame: scheduler.scheduleFrame,
        cancelFrame: scheduler.cancelFrame,
      });
      commitCount++;
      snapshots.push(state.detail);
      return createElement('div', null, state.detail?.messages.at(-1)?.text ?? '');
    }

    const root = createRoot(container as unknown as HTMLElement);
    try {
      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(Harness, { sessionId: 'session-1', active: true })
          )
        );
      });
      expect(acpHandler).not.toBeNull();

      // Deliver initial snapshot
      await act(async () => {
        acpHandler!.message(
          JSON.stringify({
            type: 'snapshot',
            detail: makeSessionDetail('session-1', [
              { id: 'u1', role: 'user', text: '질문', createdAt: '2026-01-01T00:00:00Z' },
            ]),
          } satisfies AcpStreamEvent)
        );
      });

      const commitsBeforeDeltas = commitCount;

      // Push 50 consecutive message.delta events in the same animation frame
      await act(async () => {
        for (let i = 1; i <= 50; i++) {
          acpHandler!.message(
            JSON.stringify({
              type: 'message.delta',
              text: `토큰${i} `,
            } satisfies AcpStreamEvent)
          );
        }
      });

      // No React state commit should have occurred before the animation frame fires
      expect(commitCount).toBe(commitsBeforeDeltas);
      expect(scheduler.pendingCount()).toBe(1);

      // Fire the animation frame -> exactly 1 state commit with all 50 deltas concatenated
      await act(async () => {
        scheduler.flushNextFrame();
      });

      expect(commitCount).toBe(commitsBeforeDeltas + 1);
      const streamedText = snapshots.at(-1)?.messages.at(-1)?.text ?? '';
      expect(streamedText).toContain('토큰1 ');
      expect(streamedText).toContain('토큰50 ');

      // Buffer more deltas, then send turn.finished -> must flush synchronously and cancel pending frame
      const commitsBeforeFinish = commitCount;
      await act(async () => {
        acpHandler!.message(
          JSON.stringify({ type: 'message.delta', text: '마지막 꼬리' } satisfies AcpStreamEvent)
        );
        expect(scheduler.pendingCount()).toBe(1);
        acpHandler!.message(
          JSON.stringify({
            type: 'turn.finished',
            stopReason: 'end_turn',
            message: {
              id: 'a-final',
              role: 'assistant',
              text: `${streamedText}마지막 꼬리`,
              createdAt: '2026-01-01T00:00:01Z',
            },
          } satisfies AcpStreamEvent)
        );
      });

      expect(scheduler.pendingCount()).toBe(0);
      expect(scheduler.canceledHandles().length).toBeGreaterThanOrEqual(1);
      expect(commitCount).toBe(commitsBeforeFinish + 1);
      expect(snapshots.at(-1)?.running).toBe(false);
      expect(snapshots.at(-1)?.messages.at(-1)?.id).toBe('a-final');

      // Verify pending frame is canceled on session switch / unmount without committing stale deltas
      const commitsBeforeSwitch = commitCount;
      await act(async () => {
        acpHandler!.message(
          JSON.stringify({ type: 'message.delta', text: '전환 전 잔여' } satisfies AcpStreamEvent)
        );
      });
      expect(scheduler.pendingCount()).toBe(1);

      await act(async () => {
        root.unmount();
      });
      expect(scheduler.pendingCount()).toBe(0);
      expect(detachSpy).toHaveBeenCalled();
      expect(commitCount).toBe(commitsBeforeSwitch);
    } finally {
      dom.restore();
    }
  });

  it('flushes buffered thought and message deltas synchronously before non-delta events', () => {
    const scheduler = createFakeScheduler();
    const flushes: Array<{ text: string; thought: string }> = [];
    const events: Array<{ type: string; pending: { text: string; thought: string } | null }> = [];

    const batcher = createAcpStreamBatcher({
      onFlush: (delta) => flushes.push(delta),
      onEvent: (event, pendingDelta) => events.push({ type: event.type, pending: pendingDelta }),
      deps: {
        scheduleFrame: scheduler.scheduleFrame,
        cancelFrame: scheduler.cancelFrame,
      },
    });

    batcher.push({ type: 'thought.delta', text: '생각1 ' });
    batcher.push({ type: 'message.delta', text: '본문1 ' });
    batcher.push({ type: 'thought.delta', text: '생각2' });
    batcher.push({
      type: 'permission.requested',
      permission: {
        requestId: 'perm-1',
        sessionId: 'session-1',
        toolCallId: 'tool-1',
        toolName: 'delete_draft',
        risk: 'delete',
        title: '초안 삭제',
        summary: '초안을 삭제할까요?',
        createdAt: '2026-01-01T00:00:00Z',
      },
    });

    expect(scheduler.pendingCount()).toBe(0);
    expect(flushes).toHaveLength(0);
    expect(events).toEqual([
      {
        type: 'permission.requested',
        pending: { text: '본문1 ', thought: '생각1 생각2' },
      },
    ]);
  });

  it('re-renders completed message rows 0 times and compiles completed blocks only once across 20 deltas', async () => {
    const dom = installMiniDom();
    const container = dom.document.createElement('div');
    dom.document.body.appendChild(container);

    const compileSpy = vi.spyOn(readingMarkdown, 'compileReadingMarkdown');
    const onRespondPermission = vi.fn(async () => {});

    let historicalUserReads = 0;
    let historicalAssistantReads = 0;

    const userMsg1: AcpMessage = {
      id: 'u-1',
      role: 'user',
      text: '이전 질문입니다.',
      createdAt: '2026-01-01T00:00:00Z',
    };
    Object.defineProperty(userMsg1, 'text', {
      enumerable: true,
      get() {
        historicalUserReads++;
        return '이전 질문입니다.';
      },
    });

    const assistantMsg1: AcpMessage = {
      id: 'a-1',
      role: 'assistant',
      text: '완료된 이전 답변입니다.',
      createdAt: '2026-01-01T00:00:01Z',
    };
    Object.defineProperty(assistantMsg1, 'toolCalls', {
      enumerable: true,
      get() {
        historicalAssistantReads++;
        return undefined;
      },
    });

    const userMsg2: AcpMessage = {
      id: 'u-2',
      role: 'user',
      text: '새 질문입니다.',
      createdAt: '2026-01-01T00:00:02Z',
    };

    let streamingText = '첫 번째 완료 문단입니다.\n\n두 번째 완료 문단입니다.\n\n진행 중';
    const makeMessages = (text: string): AcpMessage[] => [
      userMsg1,
      assistantMsg1,
      userMsg2,
      {
        id: '__acp_streaming__',
        role: 'assistant',
        text,
        createdAt: '2026-01-01T00:00:03Z',
      },
    ];

    const root = createRoot(container as unknown as HTMLElement);
    try {
      const EMPTY_PERMS: never[] = [];
      const renderList = (text: string) =>
        createElement(AcpMessageList, {
          messages: makeMessages(text),
          running: true,
          pendingPermissions: EMPTY_PERMS,
          onRespondPermission,
        });

      await act(async () => {
        root.render(renderList(streamingText));
      });

      const userReadsAfterInitial = historicalUserReads;
      const assistantReadsAfterInitial = historicalAssistantReads;
      const compilesAfterInitial = compileSpy.mock.calls.length;
      expect(userReadsAfterInitial).toBeGreaterThan(0);
      expect(assistantReadsAfterInitial).toBeGreaterThan(0);

      // Append 20 deltas to the trailing unfinished paragraph
      for (let i = 1; i <= 20; i++) {
        streamingText += ` 단어${i}`;
        await act(async () => {
          root.render(renderList(streamingText));
        });
      }

      // Completed historical user and assistant rows re-rendered 0 times
      expect(historicalUserReads).toBe(userReadsAfterInitial);
      expect(historicalAssistantReads).toBe(assistantReadsAfterInitial);
      // Completed blocks compiled 0 additional times while tail streams
      expect(compileSpy.mock.calls.length).toBe(compilesAfterInitial);
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.restore();
    }
  });

  it('preserves .helper-code-toolbar DOM identity while streaming, shows <a2ui> placeholder, and matches settled single-pass output', async () => {
    const dom = installMiniDom();
    const container = dom.document.createElement('div');
    dom.document.body.appendChild(container);
    const settledContainer = dom.document.createElement('div');
    dom.document.body.appendChild(settledContainer);

    const onRespondPermission = vi.fn(async () => {});
    const codeBlock1 = '```ts\nconst alpha = 1;\n```\n\n';
    const codeBlock2 = '```ts\nconst beta = 2;\n```\n\n';
    const root = createRoot(container as unknown as HTMLElement);
    const referenceRoot = createRoot(settledContainer as unknown as HTMLElement);

    try {
      // 1) Render streaming message with a completed code block and an active trailing paragraph
      let text = `도입 문단입니다.\n\n${codeBlock1}이어지는 문장`;
      await act(async () => {
        root.render(
          createElement(AcpMessageList, {
            messages: [
              {
                id: '__acp_streaming__',
                role: 'assistant',
                text,
                createdAt: '2026-01-01T00:00:00Z',
              },
            ],
            running: true,
            pendingPermissions: [],
            onRespondPermission,
          })
        );
      });

      const initialToolbars = container.querySelectorAll('.helper-code-toolbar');
      expect(initialToolbars).toHaveLength(1);
      const firstToolbarHost = initialToolbars[0];

      // Stream 10 more deltas into the trailing paragraph
      for (let i = 1; i <= 10; i++) {
        text += ` 추가${i}`;
        await act(async () => {
          root.render(
            createElement(AcpMessageList, {
              messages: [
                {
                  id: '__acp_streaming__',
                  role: 'assistant',
                  text,
                  createdAt: '2026-01-01T00:00:00Z',
                },
              ],
              running: true,
              pendingPermissions: [],
              onRespondPermission,
            })
          );
        });
      }

      // The .helper-code-toolbar host inside the completed code block must keep the exact same DOM node identity
      const toolbarsAfterStreaming = container.querySelectorAll('.helper-code-toolbar');
      expect(toolbarsAfterStreaming).toHaveLength(1);
      expect(toolbarsAfterStreaming[0]).toBe(firstToolbarHost);

      // 2) Incomplete <a2ui> block displays Korean placeholder without leaking raw tag
      const compileSpy = vi.spyOn(readingMarkdown, 'compileReadingMarkdown');
      const withIncompleteA2ui = `${text}\n\n<a2ui>\n{"type":"card"}`;
      await act(async () => {
        root.render(
          createElement(AcpMessageList, {
            messages: [
              {
                id: '__acp_streaming__',
                role: 'assistant',
                text: withIncompleteA2ui,
                createdAt: '2026-01-01T00:00:00Z',
              },
            ],
            running: true,
            pendingPermissions: [],
            onRespondPermission,
          })
        );
      });
      // Allow LoadingState's 200ms anti-flicker delay to reveal the placeholder
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 230));
      });
      expect(container.textContent).toContain('이야기 화면을 구성하는 중이에요…');
      expect(container.textContent).not.toContain('{"type":"card"}');
      // Only the newly closed paragraph (between codeBlock1 and <a2ui>) compiled; earlier blocks did not recompile
      expect(compileSpy).toHaveBeenCalledTimes(1);

      // 3) Settled message (running: false) switches back to single-pass HelperMessageProse with sequential labels
      const finalText = `도입 문단입니다.\n\n${codeBlock1}중간 설명입니다.\n\n${codeBlock2}마무리 문단입니다.`;
      await act(async () => {
        root.render(
          createElement(AcpMessageList, {
            messages: [
              {
                id: 'a-final',
                role: 'assistant',
                text: finalText,
                createdAt: '2026-01-01T00:00:00Z',
              },
            ],
            running: false,
            pendingPermissions: [],
            onRespondPermission,
          })
        );
        referenceRoot.render(createElement(HelperMessageProse, { text: finalText }));
      });

      const settledProse = container.querySelector('.helper-prose');
      const referenceProse = settledContainer.querySelector('.helper-prose');
      expect(settledProse).not.toBeNull();
      expect(referenceProse).not.toBeNull();
      expect(settledProse!.textContent).toBe(referenceProse!.textContent);

      const settledLabels = collectAriaLabels(settledProse!);
      const referenceLabels = collectAriaLabels(referenceProse!);
      expect(settledLabels).toEqual(referenceLabels);
      expect(settledLabels).toContain('코드 블록 1 복사');
      expect(settledLabels).toContain('코드 블록 2 복사');
    } finally {
      await act(async () => {
        root.unmount();
        referenceRoot.unmount();
      });
      dom.restore();
    }
  });

  it('benchmarks before-and-after 20-paragraph, 5-code-block, 200-delta stream and verifies linear compilation scaling', async () => {
    const dom = installMiniDom();
    const beforeContainer = dom.document.createElement('div');
    const afterContainer = dom.document.createElement('div');
    dom.document.body.appendChild(beforeContainer);
    dom.document.body.appendChild(afterContainer);

    const { deltas } = buildSyntheticLongStream();
    expect(deltas.length).toBeGreaterThanOrEqual(190);

    const compileSpy = vi.spyOn(readingMarkdown, 'compileReadingMarkdown');
    const beforeRoot = createRoot(beforeContainer as unknown as HTMLElement);
    const afterRoot = createRoot(afterContainer as unknown as HTMLElement);

    try {
      // BEFORE: unsplit full-message HelperMessageProse on every delta
      compileSpy.mockClear();
      let accumulated = '';
      for (const delta of deltas) {
        accumulated += delta;
        await act(async () => {
          beforeRoot.render(createElement(HelperMessageProse, { text: accumulated }));
        });
      }
      const beforeCompiles = compileSpy.mock.calls.length;

      // AFTER: block-level StreamingHelperMessageProse across the same deltas
      compileSpy.mockClear();
      accumulated = '';
      for (const delta of deltas) {
        accumulated += delta;
        await act(async () => {
          afterRoot.render(createElement(StreamingHelperMessageProse, { text: accumulated }));
        });
      }
      const afterCompiles = compileSpy.mock.calls.length;

      // Before compiles once per delta (~200 times); after compiles only once per closed block (25 blocks)
      expect(beforeCompiles).toBe(deltas.length);
      expect(afterCompiles).toBe(25);
      expect(afterCompiles).toBeLessThan(beforeCompiles / 5);
    } finally {
      await act(async () => {
        beforeRoot.unmount();
        afterRoot.unmount();
      });
      dom.restore();
    }
  });
});
