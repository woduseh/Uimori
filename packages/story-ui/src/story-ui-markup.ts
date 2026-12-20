export const STORY_UI_CATALOG_ID = 'urn:uimori:story-ui:2';

export const STORY_UI_MAX_MARKUP_CHARS = 200_000;
const MAX_DEPTH = 32;
const MAX_NODES = 1_500;
const MAX_ATTRS = 32;

const FORBIDDEN_ATTRS = new Set(['__proto__', 'constructor', 'prototype']);

export type StoryUiTextNode = {
  kind: 'text';
  text: string;
};

export type StoryUiElementNode = {
  kind: 'element';
  tag: string;
  attrs: Record<string, string>;
  children: StoryUiNode[];
};

export type StoryUiCanvasNode = {
  kind: 'canvas';
  attrs: Record<string, string>;
  html: string;
};

export type StoryUiNode = StoryUiTextNode | StoryUiElementNode | StoryUiCanvasNode;

export type StoryUiDocument = {
  style?: string;
  pin?: string;
  css?: string;
  attrs: Record<string, string>;
  nodes: StoryUiNode[];
  streaming: boolean;
};

export type StoryUiDeclaredAction = {
  componentId: string;
  name: string;
  label: string;
  context: Record<string, unknown>;
  source: 'button' | 'canvas';
  acceptsFormInputs?: boolean;
  roll?: { sides: number; count: number; modifier?: number };
};

export type StoryUiParseOptions = {
  streaming?: boolean;
};

const CANONICAL_TAG_MAP: Readonly<
  Record<string, { tag: string; defaults?: Record<string, string> }>
> = {
  frame: { tag: 'Frame' },
  card: { tag: 'Card' },
  box: { tag: 'Card' },
  panel: { tag: 'Card' },
  row: { tag: 'Row' },
  hstack: { tag: 'Row' },
  column: { tag: 'Column' },
  col: { tag: 'Column' },
  vstack: { tag: 'Column' },
  grid: { tag: 'Grid' },
  divider: { tag: 'Divider' },
  hr: { tag: 'Divider' },
  tabs: { tag: 'Tabs' },
  tab: { tag: 'Tab' },
  details: { tag: 'Details' },
  accordion: { tag: 'Details' },
  spoiler: { tag: 'Details' },
  text: { tag: 'Text' },
  heading: { tag: 'Text', defaults: { variant: 'headline' } },
  badge: { tag: 'Badge' },
  tag: { tag: 'Badge' },
  pill: { tag: 'Badge' },
  chip: { tag: 'Badge' },
  image: { tag: 'Image' },
  img: { tag: 'Image' },
  figure: { tag: 'Image' },
  message: { tag: 'Message' },
  msg: { tag: 'Message' },
  bubble: { tag: 'Message' },
  post: { tag: 'Post' },
  article: { tag: 'Post', defaults: { variant: 'article' } },
  comment: { tag: 'Post', defaults: { variant: 'comment' } },
  notice: { tag: 'Notice' },
  callout: { tag: 'Notice' },
  alert: { tag: 'Notice' },
  banner: { tag: 'Notice' },
  stat: { tag: 'Stat' },
  metric: { tag: 'Stat' },
  gauge: { tag: 'Gauge' },
  meter: { tag: 'Gauge' },
  progress: { tag: 'Gauge' },
  ring: { tag: 'Gauge', defaults: { variant: 'ring' } },
  keyvalue: { tag: 'KeyValue' },
  'key-value': { tag: 'KeyValue' },
  kv: { tag: 'KeyValue' },
  facts: { tag: 'KeyValue' },
  timeline: { tag: 'Timeline' },
  route: { tag: 'Timeline', defaults: { direction: 'horizontal' } },
  steps: { tag: 'Timeline' },
  table: { tag: 'Table' },
  datatable: { tag: 'Table' },
  'data-table': { tag: 'Table' },
  item: { tag: 'Item' },
  entry: { tag: 'Item' },
  button: { tag: 'Button' },
  btn: { tag: 'Button' },
  field: { tag: 'Field' },
  input: { tag: 'Field' },
  textfield: { tag: 'Field', defaults: { type: 'text' } },
  'text-field': { tag: 'Field', defaults: { type: 'text' } },
  checkbox: { tag: 'Field', defaults: { type: 'checkbox' } },
  choice: { tag: 'Field', defaults: { type: 'choice' } },
  choicepicker: { tag: 'Field', defaults: { type: 'choice' } },
  slider: { tag: 'Field', defaults: { type: 'slider' } },
  select: { tag: 'Field', defaults: { type: 'choice' } },
  option: { tag: 'Option' },
};

const CANVAS_WRAPPER_TAGS = new Set(['canvas', 'html', 'artifact', 'view']);
const VOID_TAGS = new Set(['Divider', 'Image', 'Gauge', 'br']);
const DROPPED_RAW_TAGS = new Set(['script', 'iframe', 'object', 'embed', 'applet', 'noscript']);
const DROPPED_VOID_TAGS = new Set(['meta', 'link', 'base']);

export function decodeHtmlEntities(input: string): string {
  if (!input.includes('&')) return input;
  return input.replace(
    /&(?:#x([0-9a-fA-F]{1,6})|#(\d{1,7})|([a-zA-Z]+));/gu,
    (match, hex, dec, named) => {
      if (hex) {
        const code = Number.parseInt(hex, 16);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
      }
      if (dec) {
        const code = Number.parseInt(dec, 10);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
      }
      switch (named) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        case 'nbsp':
          return ' ';
        default:
          return match;
      }
    }
  );
}

function setSafeAttr(target: Record<string, string>, rawKey: string, value: string): void {
  const key = rawKey.trim().toLowerCase();
  if (!key || FORBIDDEN_ATTRS.has(key) || key.startsWith('on')) return;
  if (Object.keys(target).length >= MAX_ATTRS && !Object.hasOwn(target, key)) return;
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** Parses HTML/JSX-like attributes inside a tag body (between tag name and `>` or `/>`). */
export function parseTagAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const n = raw.length;
  let i = 0;
  while (i < n) {
    while (i < n && /\s/u.test(raw[i]!)) i++;
    if (i >= n) break;
    const nameStart = i;
    while (i < n && /[A-Za-z0-9_:-]/u.test(raw[i]!)) i++;
    if (i === nameStart) {
      i++;
      continue;
    }
    const name = raw.slice(nameStart, i);
    while (i < n && /\s/u.test(raw[i]!)) i++;
    if (i >= n || raw[i] !== '=') {
      setSafeAttr(attrs, name, 'true');
      continue;
    }
    i++; // skip '='
    while (i < n && /\s/u.test(raw[i]!)) i++;
    if (i >= n) {
      setSafeAttr(attrs, name, '');
      break;
    }
    const ch = raw[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      const valStart = i;
      while (i < n && raw[i] !== quote) {
        if (raw[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        i++;
      }
      const val = raw.slice(valStart, i);
      if (i < n && raw[i] === quote) i++;
      setSafeAttr(attrs, name, decodeHtmlEntities(val.replace(/\\(["'\\])/gu, '$1')));
    } else if (ch === '{') {
      // Support JSX-style numeric/boolean/JSON expressions: columns={2}, open={true}, context={{...}}
      let depth = 0;
      const valStart = i + 1;
      let q: '"' | "'" | null = null;
      while (i < n) {
        const c = raw[i]!;
        if (q) {
          if (c === '\\') {
            i += 2;
            continue;
          }
          if (c === q) q = null;
        } else if (c === '"' || c === "'") {
          q = c;
        } else if (c === '{') {
          depth++;
        } else if (c === '}') {
          depth--;
          if (depth === 0) break;
        }
        i++;
      }
      const inner = raw.slice(valStart, i).trim();
      if (i < n && raw[i] === '}') i++;
      const unwrapped =
        (inner.startsWith('"') && inner.endsWith('"')) ||
        (inner.startsWith("'") && inner.endsWith("'"))
          ? inner.slice(1, -1)
          : inner;
      setSafeAttr(attrs, name, decodeHtmlEntities(unwrapped));
    } else {
      const valStart = i;
      while (i < n && !/[\s/>]/u.test(raw[i]!)) i++;
      setSafeAttr(attrs, name, decodeHtmlEntities(raw.slice(valStart, i)));
    }
  }
  return attrs;
}

/** Finds the end index (`>`) of an opening tag starting at `start` (`<`), respecting quotes and `{...}`. */
function findTagClose(input: string, start: number): number {
  const n = input.length;
  let i = start + 1;
  let quote: '"' | "'" | null = null;
  let braceDepth = 0;
  while (i < n) {
    const ch = input[i]!;
    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{') {
      braceDepth++;
    } else if (ch === '}' && braceDepth > 0) {
      braceDepth--;
    } else if (ch === '>' && braceDepth === 0) {
      return i;
    }
    i++;
  }
  return -1;
}

/** Finds matching closing tag for a raw-body element (Canvas, style, svg, dropped raw tags). */
function findRawClosingTag(
  input: string,
  from: number,
  tagNameLower: string,
  nestedAware: boolean
): { closeStart: number; closeEnd: number } | null {
  const openRe = new RegExp(`<(${tagNameLower})(?=[\\s/>])`, 'giu');
  const closeRe = new RegExp(`</${tagNameLower}\\s*>`, 'giu');
  if (!nestedAware) {
    closeRe.lastIndex = from;
    const m = closeRe.exec(input);
    return m ? { closeStart: m.index, closeEnd: m.index + m[0].length } : null;
  }
  // Nested-aware scan for `<svg>` (which may contain nested `<svg>`) or `<Canvas>`
  let depth = 1;
  let pos = from;
  while (pos < input.length) {
    const nextLt = input.indexOf('<', pos);
    if (nextLt < 0) return null;
    closeRe.lastIndex = nextLt;
    const cm = closeRe.exec(input);
    if (cm && cm.index === nextLt) {
      depth--;
      if (depth === 0) return { closeStart: cm.index, closeEnd: cm.index + cm[0].length };
      pos = cm.index + cm[0].length;
      continue;
    }
    openRe.lastIndex = nextLt;
    const om = openRe.exec(input);
    if (om && om.index === nextLt) {
      const end = findTagClose(input, nextLt);
      if (end < 0) return null;
      const selfClosing = input[end - 1] === '/';
      if (!selfClosing) depth++;
      pos = end + 1;
      continue;
    }
    pos = nextLt + 1;
  }
  return null;
}

/** Trims incomplete trailing `<style>` or partial `<tag...` chunk from streaming Canvas HTML. */
function trimStreamingCanvasTail(html: string): string {
  let out = html;
  // Drop an unclosed trailing `<style>` block so half-written CSS doesn't flash as text or broken rules.
  const lastStyleOpen = out.search(/<style\b[^>]*>(?![\s\S]*<\/style>)/iu);
  if (lastStyleOpen >= 0) {
    out = out.slice(0, lastStyleOpen);
  }
  // Drop an unclosed trailing tag fragment like `<div class="foo`
  const lastLt = out.lastIndexOf('<');
  if (lastLt >= 0 && out.indexOf('>', lastLt) < 0) {
    out = out.slice(0, lastLt);
  }
  return out;
}

function appendText(list: StoryUiNode[], text: string): void {
  if (!text) return;
  const last = list.at(-1);
  if (last?.kind === 'text') {
    last.text += text;
  } else if (text.trim()) {
    list.push({ kind: 'text', text });
  }
}

export function parseStoryUiMarkup(
  rawMarkup: string,
  options?: StoryUiParseOptions
): StoryUiDocument {
  const streaming = options?.streaming === true;
  const bounded =
    rawMarkup.length > STORY_UI_MAX_MARKUP_CHARS
      ? rawMarkup.slice(0, STORY_UI_MAX_MARKUP_CHARS)
      : rawMarkup;

  let body = bounded.trim();
  let rootAttrs: Record<string, string> = {};

  // Strip outer <story-ui ...> ... </story-ui> wrapper if present.
  const openRoot = /^<story-ui(?=[\s/>])/iu.exec(body);
  if (openRoot) {
    const closeIdx = findTagClose(body, 0);
    if (closeIdx < 0) {
      // Incomplete opening `<story-ui ...` during early streaming
      return { attrs: {}, nodes: [], streaming: true };
    }
    const selfClosing = body[closeIdx - 1] === '/';
    const attrSlice = body.slice(openRoot[0].length, selfClosing ? closeIdx - 1 : closeIdx);
    rootAttrs = parseTagAttributes(attrSlice);
    if (selfClosing) {
      body = '';
    } else {
      body = body.slice(closeIdx + 1);
      const closeRoot = /<\/story-ui\s*>\s*$/iu.exec(body);
      if (closeRoot) {
        body = body.slice(0, closeRoot.index);
      }
    }
  }

  const rootNodes: StoryUiNode[] = [];
  const stack: { rawTag: string; node: StoryUiElementNode }[] = [];
  const cssBlocks: string[] = [];
  if (rootAttrs.css?.trim()) cssBlocks.push(rootAttrs.css.trim());

  let nodeCount = 0;
  let pos = 0;
  const n = body.length;

  const currentChildren = (): StoryUiNode[] =>
    stack.length > 0 ? stack[stack.length - 1]!.node.children : rootNodes;

  while (pos < n && nodeCount < MAX_NODES) {
    const lt = body.indexOf('<', pos);
    if (lt < 0) {
      appendText(currentChildren(), decodeHtmlEntities(body.slice(pos)));
      break;
    }
    if (lt > pos) {
      appendText(currentChildren(), decodeHtmlEntities(body.slice(pos, lt)));
    }

    // HTML comment `<!-- ... -->`
    if (body.startsWith('<!--', lt)) {
      const end = body.indexOf('-->', lt + 4);
      if (end < 0) break; // Drop unclosed trailing comment during streaming
      pos = end + 3;
      continue;
    }

    // Closing tag `</Tag>`
    if (body[lt + 1] === '/') {
      const gt = body.indexOf('>', lt + 2);
      if (gt < 0) break; // Drop incomplete closing tag tail during streaming
      const closeName = body
        .slice(lt + 2, gt)
        .trim()
        .toLowerCase();
      const canonicalClose = CANONICAL_TAG_MAP[closeName]?.tag ?? closeName;
      // Pop up to matching open tag on stack (auto-closing any unclosed descendants)
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s]!.rawTag === closeName || stack[s]!.node.tag === canonicalClose) {
          stack.length = s;
          break;
        }
      }
      pos = gt + 1;
      continue;
    }

    // Opening tag `<Tag ...>`
    const tagMatch = /^<([A-Za-z][A-Za-z0-9_-]*)/u.exec(body.slice(lt));
    if (!tagMatch) {
      // Literal `<` in prose (e.g. `HP < 20`)
      appendText(currentChildren(), '<');
      pos = lt + 1;
      continue;
    }

    const closeIdx = findTagClose(body, lt);
    if (closeIdx < 0) {
      // Unfinished opening tag tail during streaming: drop cleanly rather than flashing raw markup.
      if (streaming) break;
      appendText(currentChildren(), body.slice(lt));
      break;
    }

    const rawName = tagMatch[1]!;
    const lowerName = rawName.toLowerCase();
    const selfClosing = body[closeIdx - 1] === '/';
    const attrSlice = body.slice(lt + 1 + rawName.length, selfClosing ? closeIdx - 1 : closeIdx);
    const parsedAttrs = parseTagAttributes(attrSlice);
    const afterOpen = closeIdx + 1;

    // Dropped dangerous void tags
    if (DROPPED_VOID_TAGS.has(lowerName)) {
      pos = afterOpen;
      continue;
    }

    // Dropped dangerous raw-body tags (script, iframe, object, ...)
    if (DROPPED_RAW_TAGS.has(lowerName)) {
      if (selfClosing) {
        pos = afterOpen;
      } else {
        const closing = findRawClosingTag(body, afterOpen, lowerName, false);
        pos = closing ? closing.closeEnd : n;
      }
      continue;
    }

    // Top-level or nested `<style>` outside `<Canvas>` becomes scoped block CSS
    if (lowerName === 'style') {
      if (selfClosing) {
        pos = afterOpen;
      } else {
        const closing = findRawClosingTag(body, afterOpen, 'style', false);
        if (closing) {
          const cssText = body.slice(afterOpen, closing.closeStart).trim();
          if (cssText) cssBlocks.push(cssText);
          pos = closing.closeEnd;
        } else {
          // Incomplete <style> while streaming: wait until closed
          pos = n;
        }
      }
      continue;
    }

    // `<Canvas>` / `<Html>` / `<Artifact>` / `<View>` raw HTML+CSS+SVG escape hatch
    if (CANVAS_WRAPPER_TAGS.has(lowerName)) {
      nodeCount++;
      if (selfClosing) {
        currentChildren().push({ kind: 'canvas', attrs: parsedAttrs, html: '' });
        pos = afterOpen;
      } else {
        const closing = findRawClosingTag(body, afterOpen, lowerName, true);
        const rawHtml = closing
          ? body.slice(afterOpen, closing.closeStart)
          : streaming
            ? trimStreamingCanvasTail(body.slice(afterOpen))
            : body.slice(afterOpen);
        currentChildren().push({ kind: 'canvas', attrs: parsedAttrs, html: rawHtml });
        pos = closing ? closing.closeEnd : n;
      }
      continue;
    }

    // Direct `<svg ...>...</svg>` outside `<Canvas>` is automatically wrapped as a safe Canvas node
    if (lowerName === 'svg') {
      nodeCount++;
      if (selfClosing) {
        currentChildren().push({
          kind: 'canvas',
          attrs: { inline: 'svg' },
          html: body.slice(lt, afterOpen),
        });
        pos = afterOpen;
      } else {
        const closing = findRawClosingTag(body, afterOpen, 'svg', true);
        const svgHtml = closing
          ? body.slice(lt, closing.closeEnd)
          : streaming
            ? `${trimStreamingCanvasTail(body.slice(lt))}</svg>`
            : `${body.slice(lt)}</svg>`;
        currentChildren().push({ kind: 'canvas', attrs: { inline: 'svg' }, html: svgHtml });
        pos = closing ? closing.closeEnd : n;
      }
      continue;
    }

    const mapped = CANONICAL_TAG_MAP[lowerName];
    const tag = mapped ? mapped.tag : lowerName;
    const attrs = mapped?.defaults ? { ...mapped.defaults, ...parsedAttrs } : parsedAttrs;
    const element: StoryUiElementNode = { kind: 'element', tag, attrs, children: [] };
    nodeCount++;
    currentChildren().push(element);

    const isVoid = selfClosing || VOID_TAGS.has(tag) || VOID_TAGS.has(lowerName);
    if (!isVoid && stack.length < MAX_DEPTH) {
      stack.push({ rawTag: lowerName, node: element });
    }
    pos = afterOpen;
  }

  return {
    ...(rootAttrs.style ? { style: rootAttrs.style } : {}),
    ...(rootAttrs.pin ? { pin: rootAttrs.pin } : {}),
    ...(cssBlocks.length > 0 ? { css: cssBlocks.join('\n') } : {}),
    attrs: rootAttrs,
    nodes: rootNodes,
    streaming,
  };
}

export function nodePlainText(nodes: readonly StoryUiNode[]): string {
  const parts: string[] = [];
  const walk = (list: readonly StoryUiNode[]) => {
    for (const node of list) {
      if (node.kind === 'text') {
        parts.push(node.text);
      } else if (node.kind === 'element') {
        walk(node.children);
      } else if (node.kind === 'canvas') {
        parts.push(extractCanvasVisibleText(node.html));
      }
    }
  };
  walk(nodes);
  return parts.join('').replace(/\s+/gu, ' ').trim();
}

export function extractCanvasVisibleText(html: string): string {
  const stripped = html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, ' ')
    .replace(/<!--[\s\S]*?-->/gu, ' ')
    .replace(/<[^>]+>/gu, ' ');
  return decodeHtmlEntities(stripped).replace(/\s+/gu, ' ').trim();
}

export function parseRollSpec(
  attrs: Record<string, string>
): { sides: number; count: number; modifier?: number } | undefined {
  const rawRoll = attrs.roll ?? attrs['data-roll'];
  if (rawRoll && rawRoll !== 'true') {
    const diceMatch = /^\s*(\d+)?d(\d+)(?:\s*([+-]\s*\d+))?\s*$/iu.exec(rawRoll);
    if (diceMatch) {
      const count = diceMatch[1] ? Number.parseInt(diceMatch[1], 10) : 1;
      const sides = Number.parseInt(diceMatch[2]!, 10);
      const modifier = diceMatch[3]
        ? Number.parseInt(diceMatch[3].replace(/\s+/gu, ''), 10)
        : undefined;
      if (
        Number.isInteger(sides) &&
        sides >= 2 &&
        sides <= 1000 &&
        Number.isInteger(count) &&
        count >= 1 &&
        count <= 20 &&
        (modifier === undefined || (Number.isInteger(modifier) && Math.abs(modifier) <= 1000))
      ) {
        return modifier !== undefined ? { sides, count, modifier } : { sides, count };
      }
    }
    const singleSides = Number.parseInt(rawRoll, 10);
    if (Number.isInteger(singleSides) && singleSides >= 2 && singleSides <= 1000) {
      return { sides: singleSides, count: 1 };
    }
  }
  const sidesRaw = attrs.sides ?? attrs['data-sides'];
  if (sidesRaw !== undefined) {
    const sides = Number.parseInt(sidesRaw, 10);
    const countRaw = attrs.count ?? attrs['data-count'];
    const count = countRaw !== undefined ? Number.parseInt(countRaw, 10) : 1;
    if (
      Number.isInteger(sides) &&
      sides >= 2 &&
      sides <= 1000 &&
      Number.isInteger(count) &&
      count >= 1 &&
      count <= 20
    ) {
      return { sides, count };
    }
  }
  return undefined;
}

const BUTTON_NON_ARG_ATTRS = new Set([
  'id',
  'action',
  'event',
  'label',
  'variant',
  'tone',
  'accent',
  'look',
  'weight',
  'mode',
  'confirm',
  'disabled',
  'context',
  'data-context',
  'roll',
  'sides',
  'count',
  'prefill',
  'class',
  'style',
  'title',
  'aria-label',
  'type',
]);

const CANVAS_RESERVED_DATA_ATTRS = new Set([
  'data-action',
  'data-context',
  'data-roll',
  'data-sides',
  'data-count',
  'data-prefill',
  'data-panel',
  'data-state',
  'data-mode',
]);

function coerceAttrScalar(raw: string): unknown {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(raw)) {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return raw;
}

function buildActionContextFromAttrs(
  attrs: Record<string, string>,
  source: 'button' | 'canvas'
): Record<string, unknown> {
  const context: Record<string, unknown> = {};
  const rawJson = attrs.context ?? attrs['data-context'];
  if (rawJson) {
    try {
      const parsed: unknown = JSON.parse(rawJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (!FORBIDDEN_ATTRS.has(k)) context[k] = v;
        }
      }
    } catch {
      // Ignore invalid JSON context gracefully
    }
  }
  for (const [key, value] of Object.entries(attrs)) {
    if (key.startsWith('data-arg-')) {
      const argName = key.slice('data-arg-'.length);
      if (argName && !FORBIDDEN_ATTRS.has(argName)) context[argName] = coerceAttrScalar(value);
      continue;
    }
    if (source === 'canvas') {
      if (
        key.startsWith('data-') &&
        !key.startsWith('data-ui-') &&
        !CANVAS_RESERVED_DATA_ATTRS.has(key)
      ) {
        const argName = key.slice('data-'.length);
        if (argName && !FORBIDDEN_ATTRS.has(argName) && !Object.hasOwn(context, argName)) {
          context[argName] = coerceAttrScalar(value);
        }
      }
    } else if (
      !key.startsWith('data-') &&
      !key.startsWith('aria-') &&
      !BUTTON_NON_ARG_ATTRS.has(key) &&
      !FORBIDDEN_ATTRS.has(key) &&
      !Object.hasOwn(context, key)
    ) {
      if (key === 'operations') {
        try {
          context.operations = JSON.parse(value);
          continue;
        } catch {}
      }
      context[key] = key === 'text' || key === 'panel' ? value : coerceAttrScalar(value);
    }
  }
  const roll = parseRollSpec(attrs);
  if (roll) {
    context.sides = roll.sides;
    context.count = roll.count;
    if (roll.modifier !== undefined) context.modifier = roll.modifier;
  }
  return context;
}

/**
 * Scans raw `<Canvas>` HTML for interactive triggers (`data-action`, `data-roll`,
 * `data-prefill`, `data-panel`, `data-state`, `<form data-action>`) so both
 * client and server share one deterministic list of declared actions.
 */
export function scanCanvasDeclaredActions(
  html: string,
  canvasIndex: number
): StoryUiDeclaredAction[] {
  const actions: StoryUiDeclaredAction[] = [];
  const cleaned = html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, '')
    .replace(/<!--[\s\S]*?-->/gu, '');

  let pos = 0;
  let actionIdx = 0;
  const n = cleaned.length;
  while (pos < n) {
    const lt = cleaned.indexOf('<', pos);
    if (lt < 0) break;
    if (cleaned[lt + 1] === '/' || cleaned[lt + 1] === '!') {
      const gt = cleaned.indexOf('>', lt + 2);
      pos = gt < 0 ? n : gt + 1;
      continue;
    }
    const tagMatch = /^<([A-Za-z][A-Za-z0-9_-]*)/u.exec(cleaned.slice(lt));
    if (!tagMatch) {
      pos = lt + 1;
      continue;
    }
    const closeIdx = findTagClose(cleaned, lt);
    if (closeIdx < 0) break;
    const rawTag = tagMatch[1]!.toLowerCase();
    const selfClosing = cleaned[closeIdx - 1] === '/';
    const attrSlice = cleaned.slice(lt + 1 + rawTag.length, selfClosing ? closeIdx - 1 : closeIdx);
    const attrs = parseTagAttributes(attrSlice);
    pos = closeIdx + 1;

    const declaredAction = attrs['data-action']?.trim();
    const declaredRoll = parseRollSpec(attrs);
    const declaredPrefill = attrs['data-prefill'];
    const declaredPanel = attrs['data-panel'];
    const declaredState = attrs['data-state'];

    if (
      !declaredAction &&
      !declaredRoll &&
      declaredPrefill === undefined &&
      !declaredPanel &&
      !declaredState
    ) {
      continue;
    }

    let label = attrs['aria-label']?.trim() || attrs.title?.trim() || '';
    if (!label && !selfClosing) {
      const endTag = findRawClosingTag(cleaned, pos, rawTag, true);
      if (endTag) {
        label = extractCanvasVisibleText(cleaned.slice(pos, endTag.closeStart)).slice(0, 120);
      }
    }

    const componentId = attrs.id?.trim()
      ? `canvas-${canvasIndex}-${attrs.id.trim()}`
      : `canvas-${canvasIndex}-act-${actionIdx}`;
    actionIdx++;

    if (declaredPrefill !== undefined) {
      actions.push({
        componentId,
        name: 'uimori.prefillComposer',
        label: label || '초안 채우기',
        context: { text: declaredPrefill },
        source: 'canvas',
      });
    } else if (declaredPanel) {
      actions.push({
        componentId,
        name: 'uimori.openPanel',
        label: label || declaredPanel,
        context: { panel: declaredPanel },
        source: 'canvas',
      });
    } else if (declaredState) {
      let parsedState: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(declaredState);
        if (Array.isArray(parsed)) parsedState = { operations: parsed };
        else if (parsed && typeof parsed === 'object')
          parsedState = parsed as Record<string, unknown>;
      } catch {}
      actions.push({
        componentId,
        name: 'uimori.state',
        label: label || '상태 변경',
        context: parsedState,
        source: 'canvas',
      });
    } else if (declaredRoll && (!declaredAction || declaredAction === 'roll')) {
      const ctx = buildActionContextFromAttrs(attrs, 'canvas');
      ctx.sides = declaredRoll.sides;
      ctx.count = declaredRoll.count;
      actions.push({
        componentId,
        name: 'roll',
        label: label || `${declaredRoll.count}d${declaredRoll.sides}`,
        context: ctx,
        source: 'canvas',
        roll: declaredRoll,
      });
    } else if (declaredAction) {
      const ctx = buildActionContextFromAttrs(attrs, 'canvas');
      actions.push({
        componentId,
        name: declaredAction,
        label: label || declaredAction,
        context: ctx,
        source: 'canvas',
        ...(rawTag === 'form' ? { acceptsFormInputs: true } : {}),
        ...(declaredAction === 'roll' && declaredRoll ? { roll: declaredRoll } : {}),
      });
    }
  }
  return actions;
}

export function collectStoryUiDeclaredActions(doc: StoryUiDocument): {
  actions: StoryUiDeclaredAction[];
  fieldNames: Set<string>;
} {
  const actions: StoryUiDeclaredAction[] = [];
  const fieldNames = new Set<string>();
  let buttonIdx = 0;
  let canvasIdx = 0;

  const walk = (nodes: readonly StoryUiNode[]) => {
    for (const node of nodes) {
      if (node.kind === 'canvas') {
        actions.push(...scanCanvasDeclaredActions(node.html, canvasIdx));
        canvasIdx++;
        continue;
      }
      if (node.kind !== 'element') continue;
      if (node.tag === 'Field') {
        const name = node.attrs.name?.trim() || node.attrs.label?.trim();
        if (name && !FORBIDDEN_ATTRS.has(name)) fieldNames.add(name);
      } else if (node.tag === 'Button') {
        const componentId = node.attrs.id?.trim() || `btn-${buttonIdx}`;
        buttonIdx++;
        const rawAction = node.attrs.action?.trim() || node.attrs.event?.trim();
        const roll = parseRollSpec(node.attrs);
        const prefill = node.attrs.prefill;
        const panel = node.attrs.panel;
        const label =
          nodePlainText(node.children) || node.attrs.label?.trim() || rawAction || '선택';

        if (prefill !== undefined && !rawAction) {
          actions.push({
            componentId,
            name: 'uimori.prefillComposer',
            label,
            context: { text: prefill },
            source: 'button',
          });
        } else if (panel && !rawAction) {
          actions.push({
            componentId,
            name: 'uimori.openPanel',
            label,
            context: { panel },
            source: 'button',
          });
        } else {
          const name = rawAction || (roll ? 'roll' : `choice_${buttonIdx}`);
          const context = buildActionContextFromAttrs(node.attrs, 'button');
          if (
            name === 'uimori.prefillComposer' &&
            prefill !== undefined &&
            context.text === undefined
          ) {
            context.text = prefill;
          }
          actions.push({
            componentId,
            name,
            label,
            context,
            source: 'button',
            ...(name === 'roll' && roll ? { roll } : {}),
          });
        }
      }
      walk(node.children);
    }
  };
  walk(doc.nodes);
  return { actions, fieldNames };
}

const IMAGE_TOKEN_GLOBAL_RE = /\{\{\s*(?:img|image|asset|emotion|raw|path)::([^{}\r\n]+)\}\}/giu;
const STORED_API_IMAGE_GLOBAL_RE =
  /\/api\/(?:assets|package-image-blobs|illustration-images)\/[A-Za-z0-9_-]+/gu;

export function collectStoryUiImageTokenNames(markup: string): Set<string> {
  const names = new Set<string>();
  for (const match of markup.matchAll(IMAGE_TOKEN_GLOBAL_RE)) {
    const name = match[1]?.trim();
    if (name) names.add(name);
  }
  return names;
}

export function sanitizeStoryUiMarkupImageUrls(
  markup: string,
  isImageUrlAllowed: (url: string) => boolean
): { markup: string; changed: boolean } {
  let changed = false;
  const next = markup.replace(STORED_API_IMAGE_GLOBAL_RE, (url) => {
    if (isImageUrlAllowed(url)) return url;
    changed = true;
    return '';
  });
  return { markup: next, changed };
}
