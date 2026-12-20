import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeStoryUi, parseStoryUi } from '#story-ui';
import { normalizeStoryUiOutput } from '../server/story/story-ui.js';
import { reconcileStoryUiSegments } from '../web/features/reader/story-ui-parser.js';
import * as storyUiTheme from '../web/features/reader/story-ui-theme.js';
import { StreamingStoryText } from '../web/features/reader/StreamingResponse.js';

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
  querySelectorAll: () => MiniNode[];
  querySelector: () => MiniNode | null;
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
      getBoundingClientRect() {
        return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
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
  const prev = Object.fromEntries(keys.map((key) => [key, g[key]]));
  const { window, document } = createMiniDom();
  const assignments: Record<string, unknown> = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLIFrameElement: window.HTMLIFrameElement,
    Element: window.Element,
    Node: window.Node,
    SVGElement: window.SVGElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [key, value] of Object.entries(assignments)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  return {
    document,
    restore() {
      for (const key of keys) {
        if (prev[key] === undefined) delete g[key];
        else
          Object.defineProperty(globalThis, key, {
            value: prev[key],
            configurable: true,
            writable: true,
          });
      }
    },
  };
}

describe('StreamingStoryText segment reconciliation and memoized StoryUi', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reconciles identical segments by reference and invalidates when markup differs', () => {
    const block = normalizeStoryUiOutput(
      '<story-ui>\n  <Text>Original</Text>\n  <Field name="draft" label="Draft" />\n</story-ui>'
    );
    const first = parseStoryUi(`서문\n\n${block}\n\n초기 본문`);
    const second = parseStoryUi(`서문\n\n${block}\n\n초기 본문 이어쓰기`);
    const reconciled = reconcileStoryUiSegments(first, second)!;

    expect(reconciled[0]).toBe(first[0]); // unchanged prose before block
    expect(reconciled[1]).toBe(first[1]); // unchanged ui segment
    expect(reconciled[2]).not.toBe(first[2]); // trailing prose changed

    // If markup changes with the same id/start/end (e.g. same-length translation),
    // reconciliation must not reuse the stale segment reference.
    const uiPart = first[1];
    expect(uiPart.kind).toBe('ui');
    if (uiPart.kind !== 'ui') throw new Error('expected ui segment');
    const translatedBlock = encodeStoryUi(uiPart.markup.replace('Original', 'Changed!'));
    const originalOnly = parseStoryUi(block);
    const translatedOnly = parseStoryUi(translatedBlock);
    const afterTranslate = reconcileStoryUiSegments(originalOnly, translatedOnly)!;
    expect(afterTranslate[0]).not.toBe(originalOnly[0]);
  });

  it('renders completed StoryUi once across 20 subsequent prose appends and streams open <story-ui> progressively', async () => {
    const dom = installMiniDom();
    const container = dom.document.createElement('div');
    dom.document.body.appendChild(container);

    const innerRenderSpy = vi.spyOn(storyUiTheme, 'useStoryUiPresentation');

    const block = normalizeStoryUiOutput(`<story-ui>
  <Frame title="상태창">
    <Text>상황 요약</Text>
    <Field name="note" label="메모" value="초기값" />
  </Frame>
</story-ui>`);

    let text = `도입 문장.\n\n${block}\n\n`;
    const root = createRoot(container as unknown as HTMLElement);

    try {
      await act(async () => {
        root.render(createElement(StreamingStoryText, { text }));
      });
      // Allow lazy StoryUi.tsx and Suspense to settle
      for (let i = 0; i < 40 && innerRenderSpy.mock.calls.length === 0; i++) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
        });
      }

      expect(innerRenderSpy).toHaveBeenCalledTimes(1);

      for (let chunk = 1; chunk <= 20; chunk++) {
        text += `이어지는 스트리밍 문장 ${chunk}. `;
        await act(async () => {
          root.render(createElement(StreamingStoryText, { text }));
        });
      }

      expect(innerRenderSpy).toHaveBeenCalledTimes(1);

      // Progressive streaming: an unclosed <story-ui> block renders live before </story-ui> arrives.
      await act(async () => {
        root.render(
          createElement(StreamingStoryText, {
            text: '도입\n\n<story-ui>\n  <Card title="실시간">스트리밍 중',
            finished: false,
          })
        );
      });
      const collectAll = (n: MiniNode): string =>
        `${n.nodeType === 3 ? n.textContent : n.innerHTML}${n.childNodes.map(collectAll).join('')}`;
      expect(collectAll(container)).toContain('실시간');
      expect(collectAll(container)).toContain('스트리밍 중');
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.restore();
    }
  });

  it('renders {{img::...}} live during streaming, hides incomplete tails, and respects botAssetsEnabled and unresolvedImagePolicy', async () => {
    const dom = installMiniDom();
    const container = dom.document.createElement('div');
    dom.document.body.appendChild(container);
    const imgUrl =
      '/api/package-image-blobs/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const root = createRoot(container as unknown as HTMLElement);

    const collectInnerHtml = (node: MiniNode): string =>
      `${node.innerHTML}${node.childNodes.map(collectInnerHtml).join('')}`;

    try {
      // 1) Resolved {{img::...}} renders immediately in pending paragraph AND hides incomplete tail
      await act(async () => {
        root.render(
          createElement(StreamingStoryText, {
            text: '도입 문장.\n\n{{img::hana_smile}} 이어지는 중 {{img::partial_cut',
            imageAliases: { hana_smile: imgUrl },
            botAssetsEnabled: true,
            unresolvedImagePolicy: 'omit',
          })
        );
      });
      const htmlLive = collectInnerHtml(container);
      expect(htmlLive).toContain(imgUrl);
      expect(htmlLive).not.toContain('{{img::partial_cut');

      // 2) Unresolved {{img::unknown}} is omitted cleanly in Native Visuals mode
      await act(async () => {
        root.render(
          createElement(StreamingStoryText, {
            text: '장면 {{img::unknown_tag}} 계속',
            imageAliases: { hana_smile: imgUrl },
            botAssetsEnabled: true,
            unresolvedImagePolicy: 'omit',
          })
        );
      });
      const htmlOmit = collectInnerHtml(container);
      expect(htmlOmit).not.toContain('{{img::unknown_tag}}');
      expect(htmlOmit).not.toContain(imgUrl);

      // 3) botAssetsEnabled=false suppresses image rendering during streaming
      await act(async () => {
        root.render(
          createElement(StreamingStoryText, {
            text: '도입 문장.\n\n{{img::hana_smile}}',
            imageAliases: { hana_smile: imgUrl },
            botAssetsEnabled: false,
            unresolvedImagePolicy: 'omit',
          })
        );
      });
      const htmlDisabled = collectInnerHtml(container);
      expect(htmlDisabled).not.toContain(imgUrl);
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.restore();
    }
  });
});
