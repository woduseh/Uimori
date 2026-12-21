import { afterEach, describe, expect, it } from 'vitest';
import {
  isSafeSmilAttributeName,
  isSafeSmilValue,
  SAFE_SMIL_TARGET_ATTRS,
  SVG_URL_REF_ATTRS,
  sanitizeCustomViewHtml,
} from '../core/custom-views.js';
import { mountSanitizedShadowFragment } from '../web/features/reader/shadow-sanitizer.js';

type TestAttr = {
  name: string;
  localName: string;
  value: string;
};

type TestNode = {
  nodeType: number;
  localName: string;
  namespaceURI: string;
  parentNode: TestNode | null;
  childNodes: TestNode[];
  attributes: TestAttr[];
  textContent: string;
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
  removeAttributeNode: (attr: TestAttr) => void;
  removeChild: (child: TestNode) => TestNode;
  remove: () => void;
  closest: (selector: string) => TestNode | null;
  replaceChildren: (fragment: TestNode) => void;
};

function decodeEntitiesForDom(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]{1,6});?/gu, (_m, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16))
    )
    .replace(/&#([0-9]{1,7});?/gu, (_m, dec: string) =>
      String.fromCodePoint(Number.parseInt(dec, 10))
    )
    .replace(/&(quot|apos|amp|lt|gt|colon|tab|newline|lpar);/giu, (m, name: string) => {
      switch (name.toLowerCase()) {
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'colon':
          return ':';
        case 'tab':
          return '\t';
        case 'newline':
          return '\n';
        case 'lpar':
          return '(';
        default:
          return m;
      }
    });
}

function makeTestNode(
  nodeType: number,
  localName: string,
  namespaceURI = 'http://www.w3.org/1999/xhtml',
  textContent = ''
): TestNode {
  const node: TestNode = {
    nodeType,
    localName,
    namespaceURI,
    parentNode: null,
    childNodes: [],
    attributes: [],
    textContent,
    getAttribute(name: string) {
      const found = node.attributes.find((a) => a.name === name);
      return found ? found.value : null;
    },
    hasAttribute(name: string) {
      return node.attributes.some((a) => a.name.toLowerCase() === name.toLowerCase());
    },
    removeAttributeNode(attr: TestAttr) {
      const idx = node.attributes.indexOf(attr);
      if (idx >= 0) node.attributes.splice(idx, 1);
    },
    removeChild(child: TestNode) {
      const idx = node.childNodes.indexOf(child);
      if (idx >= 0) {
        node.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    },
    remove() {
      node.parentNode?.removeChild(node);
    },
    closest(selector: string) {
      const targets = selector.split(',').map((s) => s.trim().toLowerCase());
      let cur: TestNode | null = node;
      while (cur) {
        if (cur.nodeType === 1 && targets.includes(cur.localName.toLowerCase())) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    replaceChildren(fragment: TestNode) {
      for (const old of node.childNodes) old.parentNode = null;
      node.childNodes = [];
      for (const child of Array.from(fragment.childNodes)) {
        fragment.removeChild(child);
        child.parentNode = node;
        node.childNodes.push(child);
      }
    },
  };
  return node;
}

function parseMiniHtml(html: string): TestNode {
  const root = makeTestNode(11, '#document-fragment');
  const stack: TestNode[] = [root];
  const tokenRe = /<(\/?)([A-Za-z][A-Za-z0-9:-]*)([^>]*?)(\/?)>|([^<]+)/gu;
  for (const match of html.matchAll(tokenRe)) {
    const [, closing, tagName, rawAttrs, selfClosing, text] = match;
    const parent = stack[stack.length - 1]!;
    if (text !== undefined) {
      const textNode = makeTestNode(3, '#text', parent.namespaceURI, text);
      textNode.parentNode = parent;
      parent.childNodes.push(textNode);
      continue;
    }
    if (closing) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i]!.localName.toLowerCase() === tagName!.toLowerCase()) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const lowerTag = tagName!.toLowerCase();
    const ns =
      lowerTag === 'svg' || parent.namespaceURI === 'http://www.w3.org/2000/svg'
        ? 'http://www.w3.org/2000/svg'
        : lowerTag === 'math' || parent.namespaceURI === 'http://www.w3.org/1998/Math/MathML'
          ? 'http://www.w3.org/1998/Math/MathML'
          : 'http://www.w3.org/1999/xhtml';
    const el = makeTestNode(1, tagName!, ns);
    const attrRe =
      /([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
    for (const attrMatch of (rawAttrs ?? '').matchAll(attrRe)) {
      const name = attrMatch[1]!;
      const rawVal = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '';
      const localName = name.includes(':') ? name.slice(name.indexOf(':') + 1) : name;
      el.attributes.push({ name, localName, value: decodeEntitiesForDom(rawVal) });
    }
    el.parentNode = parent;
    parent.childNodes.push(el);
    if (!selfClosing) {
      stack.push(el);
    }
  }
  return root;
}

function serializeTestNode(node: TestNode): string {
  if (node.nodeType === 3) return node.textContent;
  if (node.nodeType === 11) return node.childNodes.map(serializeTestNode).join('');
  const attrs = node.attributes.map((a) => ` ${a.name}="${a.value}"`).join('');
  const inner = node.childNodes.map(serializeTestNode).join('');
  return `<${node.localName}${attrs}>${inner}</${node.localName}>`;
}

function installMiniDom(): () => void {
  const prevDoc = (globalThis as Record<string, unknown>).document;
  const prevNode = (globalThis as Record<string, unknown>).Node;

  class MockNode {
    static ELEMENT_NODE = 1;
    static TEXT_NODE = 3;
  }
  (globalThis as Record<string, unknown>).Node = MockNode;
  (globalThis as Record<string, unknown>).document = {
    createElement(tag: string) {
      if (tag === 'template') {
        let content = makeTestNode(11, '#document-fragment');
        return {
          get content() {
            return content;
          },
          set innerHTML(html: string) {
            content = parseMiniHtml(html);
          },
        };
      }
      return makeTestNode(1, tag);
    },
  };

  return () => {
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
    if (prevNode === undefined) delete (globalThis as Record<string, unknown>).Node;
    else (globalThis as Record<string, unknown>).Node = prevNode;
  };
}

describe('SMIL sanitizer allowlist and value validation', () => {
  let restoreDom: (() => void) | null = null;

  afterEach(() => {
    restoreDom?.();
    restoreDom = null;
  });

  it('allows safe non-URL SVG attributes and rejects all SVG_URL_REF_ATTRS and CSS URL properties', () => {
    for (const safeAttr of [
      'x',
      'y',
      'cx',
      'cy',
      'r',
      'rx',
      'ry',
      'width',
      'height',
      'd',
      'points',
      'transform',
      'opacity',
      'fill-opacity',
      'stroke-opacity',
      'stroke-width',
      'stroke-dashoffset',
      'stroke-dasharray',
      'stop-opacity',
      'stop-color',
      'offset',
      'viewBox',
      'dx',
      'dy',
      'rotate',
      'scale',
    ]) {
      expect(isSafeSmilAttributeName(safeAttr)).toBe(true);
    }

    for (const urlRefAttr of SVG_URL_REF_ATTRS) {
      expect(SAFE_SMIL_TARGET_ATTRS.has(urlRefAttr)).toBe(false);
      expect(isSafeSmilAttributeName(urlRefAttr)).toBe(false);
    }

    for (const unsafeAttr of [
      'background-image',
      'mask-image',
      'cursor',
      'list-style-image',
      'border-image-source',
      'href',
      'xlink:href',
      'src',
      'style',
      'onload',
      '&#109;ask',
      '',
    ]) {
      expect(isSafeSmilAttributeName(unsafeAttr)).toBe(false);
    }
  });

  it('rejects url(), image-set(), active schemes, and expression() in SMIL values including obfuscated variants', () => {
    for (const safeVal of [
      '20;30;20',
      '0 50 50; 360 50 50',
      '0; 1; 0',
      '#ff0000; #00ff00',
      'rgb(10, 20, 30); rgb(40, 50, 60)',
      'M0 0 L10 10',
    ]) {
      expect(isSafeSmilValue(safeVal)).toBe(true);
    }

    for (const unsafeVal of [
      'url(http://127.0.0.1:9999/smil-mask#m)',
      'URL("https://evil.example/x.svg#id")',
      '&#x75;rl(http://evil.example/leak)',
      'u&#114;l&#40;http://evil.example/leak)',
      'url&lpar;http://evil.example/leak)',
      'u\x00rl(http://evil.example/leak)',
      'u\trl(http://evil.example/leak)',
      'u/**/rl(http://evil.example/leak)',
      'image-set("https://evil.example/a.png" 1x)',
      '-webkit-image-set("https://evil.example/a.png" 1x)',
      'javascript:alert(1)',
      'java&#x0a;script:alert(1)',
      'vbscript:msgbox(1)',
      'data:image/svg+xml,<svg/>',
      'expression(alert(1))',
    ]) {
      expect(isSafeSmilValue(unsafeVal)).toBe(false);
    }
  });

  it('sanitizeCustomViewHtml blocks all SVG_URL_REF_ATTRS, CSS URL targets, missing attributeName, and unsafe SMIL values', () => {
    const svgPayload =
      '<svg width="40" height="40">' +
      '<rect width="40" height="40"><animate attributeName="mask" values="url(http://127.0.0.1:8080/smil-mask#m)" dur="1s" fill="freeze" /></rect>' +
      '<rect width="40" height="40"><animate attributeName="clip-path" values="url(http://127.0.0.1:8080/smil-clip#c)" dur="1s" fill="freeze" /></rect>' +
      '</svg>';
    const sanitizedProof = sanitizeCustomViewHtml(svgPayload, { disableAssets: true });
    expect(sanitizedProof).not.toContain('<animate');
    expect(sanitizedProof).not.toContain('url(');
    expect(sanitizedProof).not.toContain('smil-mask');
    expect(sanitizedProof).not.toContain('smil-clip');

    for (const target of [
      ...SVG_URL_REF_ATTRS,
      'background-image',
      'mask-image',
      'cursor',
      'list-style-image',
      'border-image-source',
    ]) {
      const cleaned = sanitizeCustomViewHtml(
        `<svg><rect><animate attributeName="${target}" values="url(https://evil.test/x#a)" dur="1s" /></rect></svg>`,
        { disableAssets: true }
      );
      expect(cleaned).not.toContain('<animate');
      expect(cleaned).not.toContain('evil.test');
    }

    // Missing attributeName on <animate> is dropped
    const noTarget = sanitizeCustomViewHtml(
      '<svg><rect><animate values="10;20" dur="1s"></animate></rect></svg>'
    );
    expect(noTarget).not.toContain('<animate');
    expect(noTarget).not.toContain('</animate>');

    // Entity-encoded and raw unsafe SMIL values in to/from/by/values are stripped even on safe targets
    const unsafeValues = sanitizeCustomViewHtml(
      '<svg><circle r="10">' +
        '<animate attributeName="r" to="&#x75;rl(https://evil.test/to)" from="url&lpar;https://evil.test/from)" by="javascript:alert(1)" values="expression(alert(2))" dur="1s" />' +
        '<animateTransform attributeName="transform" type="rotate" from="0 50 50" to="vbscript:x" values="data:text/html,x" dur="2s" />' +
        '<animateMotion values="image-set(https://evil.test/m.png 1x)" dur="2s" />' +
        '</circle></svg>'
    );
    expect(unsafeValues).not.toContain('evil.test');
    expect(unsafeValues).not.toContain('javascript:');
    expect(unsafeValues).not.toContain('vbscript:');
    expect(unsafeValues).not.toContain('data:');
    expect(unsafeValues).not.toContain('expression(');
    expect(unsafeValues).not.toContain('image-set(');
    expect(unsafeValues).toContain('from="0 50 50"');

    // Safe SMIL animations remain intact
    const safeSvg = sanitizeCustomViewHtml(
      '<svg viewBox="0 0 100 100">' +
        '<circle cx="50" cy="50" r="20">' +
        '<animate attributeName="r" values="20;30;20" dur="2s" repeatCount="indefinite" />' +
        '<animate attributeName="opacity" from="0.2" to="1" dur="1s" />' +
        '<animateTransform attributeName="transform" type="rotate" from="0 50 50" to="360 50 50" dur="4s" />' +
        '</circle></svg>'
    );
    expect(safeSvg).toContain('<animate attributeName="r" values="20;30;20"');
    expect(safeSvg).toContain('<animate attributeName="opacity" from="0.2" to="1"');
    expect(safeSvg).toContain(
      '<animateTransform attributeName="transform" type="rotate" from="0 50 50" to="360 50 50"'
    );
  });

  it('mountSanitizedShadowFragment blocks unsafe SMIL targets/values and preserves safe animations', () => {
    restoreDom = installMiniDom();

    const mountAndSerialize = (html: string) => {
      const root = makeTestNode(1, 'div');
      mountSanitizedShadowFragment(root as unknown as HTMLElement, html, {
        disableBotAssets: true,
      });
      return serializeTestNode(root);
    };

    const proofOut = mountAndSerialize(
      '<svg width="40" height="40">' +
        '<rect width="40" height="40"><animate attributeName="mask" values="url(http://127.0.0.1:8080/smil-mask#m)" dur="1s" fill="freeze" /></rect>' +
        '<rect width="40" height="40"><animate attributeName="clip-path" values="url(http://127.0.0.1:8080/smil-clip#c)" dur="1s" fill="freeze" /></rect>' +
        '</svg>'
    );
    expect(proofOut).not.toContain('<animate');
    expect(proofOut).not.toContain('url(');

    for (const target of [...SVG_URL_REF_ATTRS, 'background-image', 'mask-image']) {
      const out = mountAndSerialize(
        `<svg><rect><animate attributeName="${target}" values="url(https://evil.test/x#a)" dur="1s" /></rect></svg>`
      );
      expect(out).not.toContain('<animate');
      expect(out).not.toContain('evil.test');
    }

    // Missing attributeName on <animate> is removed
    const missingAttrOut = mountAndSerialize('<svg><rect><animate values="10;20" /></rect></svg>');
    expect(missingAttrOut).not.toContain('<animate');

    // Entity-encoded and raw unsafe SMIL values are stripped in to/from/by/values
    const unsafeValuesOut = mountAndSerialize(
      '<svg><circle r="10">' +
        '<animate attributeName="r" to="&#x75;rl(https://evil.test/to)" from="url&lpar;https://evil.test/from)" by="javascript:alert(1)" values="expression(alert(2))" dur="1s" />' +
        '<animateTransform attributeName="transform" type="rotate" from="0 50 50" to="vbscript:x" values="data:text/html,x" dur="2s" />' +
        '</circle></svg>'
    );
    expect(unsafeValuesOut).not.toContain('evil.test');
    expect(unsafeValuesOut).not.toContain('javascript:');
    expect(unsafeValuesOut).not.toContain('vbscript:');
    expect(unsafeValuesOut).not.toContain('data:');
    expect(unsafeValuesOut).not.toContain('expression(');
    expect(unsafeValuesOut).toContain('from="0 50 50"');

    // Safe SMIL animations remain intact
    const safeOut = mountAndSerialize(
      '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="20">' +
        '<animate attributeName="r" values="20;30;20" dur="2s" repeatCount="indefinite" />' +
        '<animate attributeName="opacity" from="0" to="1" dur="1s" />' +
        '</circle></svg>'
    );
    expect(safeOut).toContain('<animate attributeName="r" values="20;30;20"');
    expect(safeOut).toContain('<animate attributeName="opacity" from="0" to="1"');
  });
});
