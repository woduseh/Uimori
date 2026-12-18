import {
  isSafeWorkCssUrl,
  sanitizeInlineCssDeclarations,
  sanitizeWorkCss,
  type SanitizeWorkCssOptions,
} from './package-media.js';
import { ValidationError } from './validation-error.js';

export const CUSTOM_VIEW_PLACEMENTS = ['block', 'inline', 'pin', 'overlay'] as const;
export type CustomViewPlacement = (typeof CUSTOM_VIEW_PLACEMENTS)[number];

export const CUSTOM_VIEW_PROP_TYPES = ['string', 'number', 'boolean', 'enum'] as const;
export type CustomViewPropType = (typeof CUSTOM_VIEW_PROP_TYPES)[number];

export const CUSTOM_VIEW_TAG_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u;
export const CUSTOM_VIEW_PROP_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/u;
export const CUSTOM_VIEW_SLOT_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/u;

export const NATIVE_WORK_MAX_CUSTOM_VIEWS = 64;
export const CUSTOM_VIEW_MAX_PROPS = 32;
export const CUSTOM_VIEW_MAX_SLOTS = 16;
export const CUSTOM_VIEW_MAX_TEMPLATE_CHARS = 100_000;
export const CUSTOM_VIEW_MAX_CSS_CHARS = 100_000;

export type NativeCustomViewProp = {
  name: string;
  type?: CustomViewPropType;
  default?: string;
  translatable?: boolean;
  enumValues?: string[];
  description?: string;
};

export type NativeCustomViewSlot = {
  name: string;
  translatable?: boolean;
  markdown?: boolean;
  description?: string;
};

export type NativeCustomViewDefinition = {
  tag: string;
  title: string;
  description?: string;
  placement?: CustomViewPlacement;
  pinSlot?: string;
  props?: NativeCustomViewProp[];
  slots?: NativeCustomViewSlot[];
  htmlTemplate: string;
  css?: string;
  includeInPrompt?: boolean;
};

export type ParsedCustomViewOccurrence = {
  id: string;
  tag: string;
  raw: string;
  start: number;
  end: number;
  attrs: Record<string, string>;
  slots: Record<string, string>;
  selfClosing: boolean;
  standalone: boolean;
};

const FORBIDDEN_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

function failView(reason: string): never {
  throw new ValidationError(400, 'NATIVE_WORK_INVALID', reason);
}

export function validateNativeCustomViews(value: unknown): NativeCustomViewDefinition[] {
  if (!Array.isArray(value) || value.length > NATIVE_WORK_MAX_CUSTOM_VIEWS) {
    failView('NATIVE_WORK_VIEWS_LIST');
  }
  const seenTags = new Set<string>();
  return value.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      failView('NATIVE_WORK_VIEW_OBJECT');
    }
    const raw = entry as Record<string, unknown>;
    const allowed = [
      'tag',
      'title',
      'description',
      'placement',
      'pinSlot',
      'props',
      'slots',
      'htmlTemplate',
      'css',
      'includeInPrompt',
    ];
    if (Reflect.ownKeys(raw).some((k) => typeof k !== 'string' || !allowed.includes(k))) {
      failView('NATIVE_WORK_VIEW_FIELDS');
    }
    if (typeof raw.tag !== 'string' || !CUSTOM_VIEW_TAG_PATTERN.test(raw.tag)) {
      failView('NATIVE_WORK_VIEW_TAG');
    }
    if (seenTags.has(raw.tag) || FORBIDDEN_NAMES.has(raw.tag)) {
      failView('NATIVE_WORK_VIEW_TAG_DUPLICATE');
    }
    seenTags.add(raw.tag);

    if (typeof raw.title !== 'string' || !raw.title.trim() || raw.title.trim().length > 120) {
      failView('NATIVE_WORK_VIEW_TITLE');
    }
    const view: NativeCustomViewDefinition = {
      tag: raw.tag,
      title: raw.title.trim(),
      htmlTemplate: '',
    };
    if (raw.description !== undefined) {
      if (typeof raw.description !== 'string' || raw.description.length > 500) {
        failView('NATIVE_WORK_VIEW_DESCRIPTION');
      }
      if (raw.description.trim()) view.description = raw.description.trim();
    }
    if (raw.placement !== undefined) {
      if (
        typeof raw.placement !== 'string' ||
        !(CUSTOM_VIEW_PLACEMENTS as readonly string[]).includes(raw.placement)
      ) {
        failView('NATIVE_WORK_VIEW_PLACEMENT');
      }
      view.placement = raw.placement as CustomViewPlacement;
    }
    if (raw.pinSlot !== undefined) {
      if (typeof raw.pinSlot !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/u.test(raw.pinSlot.trim())) {
        failView('NATIVE_WORK_VIEW_PIN_SLOT');
      }
      view.pinSlot = raw.pinSlot.trim();
    }
    if (raw.props !== undefined) {
      if (!Array.isArray(raw.props) || raw.props.length > CUSTOM_VIEW_MAX_PROPS) {
        failView('NATIVE_WORK_VIEW_PROPS');
      }
      const seenProps = new Set<string>();
      const props: NativeCustomViewProp[] = [];
      for (const item of raw.props) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          failView('NATIVE_WORK_VIEW_PROP_OBJECT');
        }
        const p = item as Record<string, unknown>;
        const propAllowed = [
          'name',
          'type',
          'default',
          'translatable',
          'enumValues',
          'description',
        ];
        if (Reflect.ownKeys(p).some((k) => typeof k !== 'string' || !propAllowed.includes(k))) {
          failView('NATIVE_WORK_VIEW_PROP_FIELDS');
        }
        if (
          typeof p.name !== 'string' ||
          !CUSTOM_VIEW_PROP_NAME_PATTERN.test(p.name) ||
          FORBIDDEN_NAMES.has(p.name) ||
          seenProps.has(p.name.toLowerCase())
        ) {
          failView('NATIVE_WORK_VIEW_PROP_NAME');
        }
        seenProps.add(p.name.toLowerCase());
        const prop: NativeCustomViewProp = { name: p.name };
        if (p.type !== undefined) {
          if (
            typeof p.type !== 'string' ||
            !(CUSTOM_VIEW_PROP_TYPES as readonly string[]).includes(p.type)
          ) {
            failView('NATIVE_WORK_VIEW_PROP_TYPE');
          }
          prop.type = p.type as CustomViewPropType;
        }
        if (p.default !== undefined) {
          if (typeof p.default !== 'string' || p.default.length > 500) {
            failView('NATIVE_WORK_VIEW_PROP_DEFAULT');
          }
          prop.default = p.default;
        }
        if (p.translatable !== undefined) {
          if (typeof p.translatable !== 'boolean') failView('NATIVE_WORK_VIEW_PROP_TRANSLATABLE');
          prop.translatable = p.translatable;
        }
        if (p.enumValues !== undefined) {
          if (
            !Array.isArray(p.enumValues) ||
            p.enumValues.length === 0 ||
            p.enumValues.length > 32 ||
            p.enumValues.some((v) => typeof v !== 'string' || !v.trim() || v.length > 100)
          ) {
            failView('NATIVE_WORK_VIEW_PROP_ENUM');
          }
          prop.enumValues = p.enumValues.map((v) => (v as string).trim());
        }
        if (p.description !== undefined) {
          if (typeof p.description !== 'string' || p.description.length > 240) {
            failView('NATIVE_WORK_VIEW_PROP_DESCRIPTION');
          }
          if (p.description.trim()) prop.description = p.description.trim();
        }
        props.push(prop);
      }
      if (props.length > 0) view.props = props;
    }
    if (raw.slots !== undefined) {
      if (!Array.isArray(raw.slots) || raw.slots.length > CUSTOM_VIEW_MAX_SLOTS) {
        failView('NATIVE_WORK_VIEW_SLOTS');
      }
      const seenSlots = new Set<string>();
      const slots: NativeCustomViewSlot[] = [];
      for (const item of raw.slots) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          failView('NATIVE_WORK_VIEW_SLOT_OBJECT');
        }
        const s = item as Record<string, unknown>;
        const slotAllowed = ['name', 'translatable', 'markdown', 'description'];
        if (Reflect.ownKeys(s).some((k) => typeof k !== 'string' || !slotAllowed.includes(k))) {
          failView('NATIVE_WORK_VIEW_SLOT_FIELDS');
        }
        if (
          typeof s.name !== 'string' ||
          !CUSTOM_VIEW_SLOT_NAME_PATTERN.test(s.name) ||
          FORBIDDEN_NAMES.has(s.name) ||
          seenSlots.has(s.name)
        ) {
          failView('NATIVE_WORK_VIEW_SLOT_NAME');
        }
        seenSlots.add(s.name);
        const slot: NativeCustomViewSlot = { name: s.name };
        if (s.translatable !== undefined) {
          if (typeof s.translatable !== 'boolean') failView('NATIVE_WORK_VIEW_SLOT_TRANSLATABLE');
          slot.translatable = s.translatable;
        }
        if (s.markdown !== undefined) {
          if (typeof s.markdown !== 'boolean') failView('NATIVE_WORK_VIEW_SLOT_MARKDOWN');
          slot.markdown = s.markdown;
        }
        if (s.description !== undefined) {
          if (typeof s.description !== 'string' || s.description.length > 240) {
            failView('NATIVE_WORK_VIEW_SLOT_DESCRIPTION');
          }
          if (s.description.trim()) slot.description = s.description.trim();
        }
        slots.push(slot);
      }
      if (slots.length > 0) view.slots = slots;
    }
    if (
      typeof raw.htmlTemplate !== 'string' ||
      !raw.htmlTemplate.trim() ||
      raw.htmlTemplate.length > CUSTOM_VIEW_MAX_TEMPLATE_CHARS
    ) {
      failView('NATIVE_WORK_VIEW_TEMPLATE');
    }
    view.htmlTemplate = raw.htmlTemplate;
    if (raw.css !== undefined) {
      if (typeof raw.css !== 'string' || raw.css.length > CUSTOM_VIEW_MAX_CSS_CHARS) {
        failView('NATIVE_WORK_VIEW_CSS');
      }
      if (raw.css.trim()) view.css = raw.css;
    }
    if (raw.includeInPrompt !== undefined) {
      if (typeof raw.includeInPrompt !== 'boolean') failView('NATIVE_WORK_VIEW_INCLUDE_IN_PROMPT');
      view.includeInPrompt = raw.includeInPrompt;
    }
    return view;
  });
}

type Range = readonly [number, number];

function computeCodeAndA2uiRanges(text: string): Range[] {
  const ranges: Range[] = [];
  const lines = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gmu;
  let opening: { start: number; marker: string } | undefined;
  for (let match = lines.exec(text); match; match = lines.exec(text)) {
    if (!opening) {
      if (match[1]![0] === '`' && match[2]!.includes('`')) continue;
      opening = { start: match.index, marker: match[1]! };
    } else if (
      match[1]![0] === opening.marker[0] &&
      match[1]!.length >= opening.marker.length &&
      !match[2]!.trim()
    ) {
      ranges.push([opening.start, lines.lastIndex]);
      opening = undefined;
    }
  }
  if (opening) ranges.push([opening.start, text.length]);

  const fences = [...ranges];
  const inFence = (pos: number) => fences.find(([s, e]) => pos >= s && pos < e);
  let pos = 0;
  while (pos < text.length) {
    const fence = inFence(pos);
    if (fence) {
      pos = fence[1];
      continue;
    }
    if (text[pos] === '\\') {
      pos += 2;
      continue;
    }
    if (text[pos] !== '`') {
      pos++;
      continue;
    }
    const start = pos;
    while (text[pos] === '`') pos++;
    const tickLen = pos - start;
    let scan = pos;
    while (scan < text.length) {
      if (inFence(scan) || /^\r?\n[ \t]*\r?\n/u.test(text.slice(scan))) break;
      if (text[scan] !== '`') {
        scan++;
        continue;
      }
      const endStart = scan;
      while (text[scan] === '`') scan++;
      if (scan - endStart === tickLen) {
        ranges.push([start, scan]);
        pos = scan;
        break;
      }
    }
  }

  const a2uiRe = /<(a2ui|uimori-ui)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu;
  for (let m = a2uiRe.exec(text); m; m = a2uiRe.exec(text)) {
    ranges.push([m.index, m.index + m[0].length]);
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return ranges;
}

function isInside(pos: number, ranges: readonly Range[]): boolean {
  for (const [s, e] of ranges) {
    if (pos >= s && pos < e) return true;
  }
  return false;
}

function unescapeXmlAttr(raw: string): string {
  return raw
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&#39;/gu, "'")
    .replace(/&#10;/gu, '\n')
    .replace(/&#13;/gu, '\r')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&amp;/gu, '&');
}

export function escapeHtmlText(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

function parseTagAttributes(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z][A-Za-z0-9_-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`/]+)))?/gu;
  for (let m = attrRe.exec(attrSource); m; m = attrRe.exec(attrSource)) {
    const key = m[1]!;
    if (FORBIDDEN_NAMES.has(key)) continue;
    const rawVal = m[2] ?? m[3] ?? m[4] ?? 'true';
    attrs[key] = unescapeXmlAttr(rawVal);
  }
  return attrs;
}

function parseNamedSlots(body: string): Record<string, string> {
  const slots: Record<string, string> = {};
  const namedRe = /<slot:([a-z][a-z0-9_-]*)\s*>([\s\S]*?)<\/slot:\1\s*>/gu;
  let defaultBody = '';
  let cursor = 0;
  for (let m = namedRe.exec(body); m; m = namedRe.exec(body)) {
    defaultBody += body.slice(cursor, m.index);
    const slotName = m[1]!;
    if (!FORBIDDEN_NAMES.has(slotName)) {
      slots[slotName] = m[2]!.trim();
    }
    cursor = m.index + m[0].length;
  }
  defaultBody += body.slice(cursor);
  if (defaultBody.trim().length > 0 || Object.keys(slots).length === 0) {
    slots.default = defaultBody.trim();
  }
  return slots;
}

function isStandaloneLineRange(text: string, start: number, end: number): boolean {
  let lineStart = start;
  while (lineStart > 0 && text[lineStart - 1] !== '\n' && text[lineStart - 1] !== '\r') lineStart--;
  if (text.slice(lineStart, start).trim().length > 0) return false;
  let lineEnd = end;
  while (lineEnd < text.length && text[lineEnd] !== '\n' && text[lineEnd] !== '\r') lineEnd++;
  if (text.slice(end, lineEnd).trim().length > 0) return false;
  return true;
}

export function hasCustomViewTag(text: string): boolean {
  return text.includes('<ui:') && /<ui:[a-z][a-z0-9-]*\b/u.test(text);
}

/**
 * Scans prose for `<ui:tag ...>...</ui:tag>` or `<ui:tag ... />` custom view occurrences
 * outside code spans/fences and `<a2ui>` blocks.
 */
export function scanCustomViewTags(
  text: string,
  allowedTags?: ReadonlySet<string>
): ParsedCustomViewOccurrence[] {
  if (!hasCustomViewTag(text)) return [];
  const excluded = computeCodeAndA2uiRanges(text);
  const out: ParsedCustomViewOccurrence[] = [];
  const openRe = /<ui:([a-z][a-z0-9-]{0,31})\b((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/gu;

  let cursor = 0;
  while (cursor < text.length) {
    openRe.lastIndex = cursor;
    const match = openRe.exec(text);
    if (!match) break;
    const start = match.index;
    if (isInside(start, excluded)) {
      cursor = start + match[0].length;
      continue;
    }
    const tag = match[1]!;
    if (allowedTags && !allowedTags.has(tag)) {
      cursor = start + match[0].length;
      continue;
    }
    const attrSource = match[2] ?? '';
    const isSelfClosing = match[3] === '/';
    const attrs = parseTagAttributes(attrSource);

    if (isSelfClosing) {
      const end = start + match[0].length;
      out.push({
        id: `cv-${out.length}:${start}`,
        tag,
        raw: text.slice(start, end),
        start,
        end,
        attrs,
        slots: {},
        selfClosing: true,
        standalone: isStandaloneLineRange(text, start, end),
      });
      cursor = end;
      continue;
    }

    // Find matching closing `</ui:tag>` accounting for nested same-tag `<ui:tag ...>`
    const tagTokenRe = new RegExp(
      `<ui:${tag}\\b(?:[^>"']|"[^"]*"|'[^']*')*?(/?)>|</ui:${tag}\\s*>`,
      'gu'
    );
    tagTokenRe.lastIndex = start + match[0].length;
    let depth = 1;
    let closeStart = -1;
    let closeEnd = -1;
    for (let tok = tagTokenRe.exec(text); tok; tok = tagTokenRe.exec(text)) {
      if (tok[0].startsWith('</')) {
        depth--;
        if (depth === 0) {
          closeStart = tok.index;
          closeEnd = tok.index + tok[0].length;
          break;
        }
      } else if (tok[1] !== '/') {
        depth++;
      }
    }
    if (closeStart < 0) {
      cursor = start + match[0].length;
      continue;
    }
    const innerBody = text.slice(start + match[0].length, closeStart);
    out.push({
      id: `cv-${out.length}:${start}`,
      tag,
      raw: text.slice(start, closeEnd),
      start,
      end: closeEnd,
      attrs,
      slots: parseNamedSlots(innerBody),
      selfClosing: false,
      standalone: isStandaloneLineRange(text, start, closeEnd),
    });
    cursor = closeEnd;
  }
  return out;
}

function sanitizeSerializedSlotValue(raw: string): string {
  // Neutralize accidental closing/nested custom view or slot markup inside slot text.
  return raw
    .replace(/<\/ui:/giu, '&lt;/ui:')
    .replace(/<ui:/giu, '&lt;ui:')
    .replace(/<\/?slot:/giu, (m) => `&lt;${m.slice(1)}`);
}

export function serializeCustomViewOccurrence(
  tag: string,
  attrs: Readonly<Record<string, string>>,
  slots: Readonly<Record<string, string>>,
  selfClosing: boolean
): string {
  const attrPart = Object.entries(attrs)
    .map(([k, v]) => ` ${k}="${escapeHtmlText(v)}"`)
    .join('');
  const slotEntries = Object.entries(slots).filter(([, v]) => v.length > 0);
  if (selfClosing && slotEntries.length === 0) {
    return `<ui:${tag}${attrPart} />`;
  }
  let inner = '';
  for (const [name, val] of slotEntries) {
    if (name !== 'default') {
      inner += `<slot:${name}>${sanitizeSerializedSlotValue(val)}</slot:${name}>`;
    }
  }
  if (slots.default) {
    const safeDefault = sanitizeSerializedSlotValue(slots.default);
    inner = inner ? `${inner}\n${safeDefault}` : safeDefault;
  }
  return `<ui:${tag}${attrPart}>${inner}</ui:${tag}>`;
}

const DEFAULT_TRANSLATABLE_PROP_RE =
  /^(?:title|subtitle|label|caption|summary|speaker|author|sender|recipient|subject|location|place|weather|time|date|mood|status|headline|hint|note|placeholder|text|message|description|quest|objective)$/iu;
const NON_TRANSLATABLE_VALUE_RE =
  /^(?:[+-]?(?:\d[\d,./:%-]*)|true|false|https?:\/\/\S+|\/api\/\S+|#[0-9a-fA-F]{3,8})$/iu;

export function extractCustomViewTranslatables(
  occurrence: ParsedCustomViewOccurrence,
  definition?: NativeCustomViewDefinition
): {
  texts: string[];
  rebuild: (translated: readonly string[]) => string;
} {
  const propMap = new Map((definition?.props ?? []).map((p) => [p.name.toLowerCase(), p] as const));
  const slotMap = new Map((definition?.slots ?? []).map((s) => [s.name, s] as const));

  const targets: { kind: 'attr' | 'slot'; key: string; original: string }[] = [];

  for (const [attrName, attrVal] of Object.entries(occurrence.attrs)) {
    const trimmed = attrVal.trim();
    if (!trimmed || NON_TRANSLATABLE_VALUE_RE.test(trimmed)) continue;
    const declared = propMap.get(attrName.toLowerCase());
    const shouldTranslate = declared
      ? declared.translatable === true
      : DEFAULT_TRANSLATABLE_PROP_RE.test(attrName);
    if (shouldTranslate) {
      targets.push({ kind: 'attr', key: attrName, original: attrVal });
    }
  }

  for (const [slotName, slotVal] of Object.entries(occurrence.slots)) {
    if (!slotVal.trim()) continue;
    const declared = slotMap.get(slotName);
    const shouldTranslate = declared ? declared.translatable !== false : true;
    if (shouldTranslate) {
      targets.push({ kind: 'slot', key: slotName, original: slotVal });
    }
  }

  return {
    texts: targets.map((t) => t.original),
    rebuild(translated: readonly string[]) {
      if (targets.length === 0) return occurrence.raw;
      const nextAttrs = { ...occurrence.attrs };
      const nextSlots = { ...occurrence.slots };
      targets.forEach((target, idx) => {
        const candidate = translated[idx];
        const value =
          typeof candidate === 'string' && candidate.trim().length > 0
            ? candidate
            : target.original;
        if (target.kind === 'attr') nextAttrs[target.key] = value;
        else nextSlots[target.key] = value;
      });
      return serializeCustomViewOccurrence(
        occurrence.tag,
        nextAttrs,
        nextSlots,
        occurrence.selfClosing
      );
    },
  };
}

export const ALLOWED_CUSTOM_VIEW_TAGS: ReadonlySet<string> = new Set([
  // Structural & Typography HTML5
  'div',
  'span',
  'p',
  'section',
  'article',
  'header',
  'footer',
  'aside',
  'nav',
  'main',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'del',
  'ins',
  'mark',
  'small',
  'sub',
  'sup',
  'code',
  'pre',
  'blockquote',
  'hr',
  'br',
  'wbr',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
  'colgroup',
  'col',
  'details',
  'summary',
  'dialog',
  'figure',
  'figcaption',
  'img',
  'picture',
  'audio',
  'button',
  'form',
  'label',
  'input',
  'select',
  'option',
  'optgroup',
  'textarea',
  'fieldset',
  'legend',
  'meter',
  'progress',
  'output',
  'time',
  'abbr',
  'kbd',
  'ruby',
  'rb',
  'rt',
  'rp',
  'a',
  'slot',
  'style',
  // Static Presentation SVG (NO script, foreignObject, animate*, or set!)
  'svg',
  'g',
  'defs',
  'symbol',
  'use',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'lineargradient',
  'radialgradient',
  'stop',
  'clippath',
  'mask',
  'pattern',
  'filter',
  'fegaussianblur',
  'feoffset',
  'feblend',
  'fecolormatrix',
  'fecomponenttransfer',
  'fecomposite',
  'feflood',
  'femerge',
  'femergenode',
  'femorphology',
  'feturbulence',
  'fedisplacementmap',
  'fedropshadow',
  'title',
  'desc',
  'image',
]);

const VOID_HTML_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const DROP_WITH_CONTENT_TAGS = new Set([
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'applet',
  'noscript',
  'plaintext',
  'xmp',
  'foreignobject',
  'math',
  'portal',
  'fencedframe',
  'template',
]);

const FORBIDDEN_VIEW_ATTRS = new Set([
  'srcdoc',
  'formaction',
  'action',
  'ping',
  'attributionsrc',
  'srcset',
  'imagesrcset',
  'background',
  'dynsrc',
  'lowsrc',
  'is',
  'xlink:actuate',
  'autofocus',
]);

function decodeHtmlReferences(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]{1,6});?/gu, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return '\ufffd';
      }
      return String.fromCodePoint(cp);
    })
    .replace(/&#([0-9]{1,7});?/gu, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return '\ufffd';
      }
      return String.fromCodePoint(cp);
    })
    .replace(/&(quot|apos|amp|lt|gt|colon|tab|newline);/giu, (m, name: string) => {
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
        default:
          return m;
      }
    });
}

export function isSafeCustomViewUrl(
  attrName: string,
  rawVal: string,
  options?: SanitizeWorkCssOptions
): boolean {
  const decoded = decodeHtmlReferences(rawVal).replaceAll('\0', '').trim();
  if (!decoded) return false;
  // Strip ASCII whitespace/control chars when testing scheme to defeat `java\nscript:`
  let compact = '';
  for (let i = 0; i < decoded.length; i++) {
    const code = decoded.charCodeAt(i);
    if (code > 0x20 && code !== 0x7f) compact += decoded[i];
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(compact)) {
    return false;
  }
  if (attrName === 'src' || attrName === 'poster') {
    if (options?.disableAssets && decoded.startsWith('/api/package-')) return false;
    return /^\/api\/(?:package-image-blobs\/[a-f0-9]{64}|package-media-blobs\/[a-f0-9]{64}|assets\/[A-Za-z0-9_-]+)$/u.test(
      decoded
    );
  }
  if (attrName === 'href' || attrName === 'xlink:href') {
    if (/^#[A-Za-z_][A-Za-z0-9_.-]*$/u.test(decoded)) return true;
    if (options?.disableAssets) return false;
    return /^\/api\/(?:package-image-blobs\/[a-f0-9]{64}|package-media-blobs\/[a-f0-9]{64})$/u.test(
      decoded
    );
  }
  return false;
}

function parseRawHtmlAttributes(attrChunk: string): { name: string; value: string | null }[] {
  const list: { name: string; value: string | null }[] = [];
  let i = 0;
  const len = attrChunk.length;
  while (i < len) {
    while (i < len && /[\s/]/u.test(attrChunk[i]!)) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && !/[\s=/<>'"`]/u.test(attrChunk[i]!)) i++;
    if (i === nameStart) {
      i++;
      continue;
    }
    const name = attrChunk.slice(nameStart, i);
    while (i < len && /\s/u.test(attrChunk[i]!)) i++;
    if (i < len && attrChunk[i] === '=') {
      i++;
      while (i < len && /\s/u.test(attrChunk[i]!)) i++;
      if (i >= len) {
        list.push({ name, value: '' });
        break;
      }
      const q = attrChunk[i]!;
      if (q === '"' || q === "'") {
        i++;
        const valStart = i;
        while (i < len && attrChunk[i] !== q) i++;
        const value = attrChunk.slice(valStart, i);
        if (i < len && attrChunk[i] === q) i++;
        list.push({ name, value });
      } else {
        const valStart = i;
        while (i < len && !/\s/u.test(attrChunk[i]!)) i++;
        list.push({ name, value: attrChunk.slice(valStart, i) });
      }
    } else {
      list.push({ name, value: null });
    }
  }
  return list;
}

/**
 * Sanitizes rendered Custom View HTML + SVG before mounting inside Shadow DOM.
 * Uses a character-level HTML5/SVG tag & attribute tokenizer with an explicit allowlist:
 * - Strips HTML comments, `<script>`, `<iframe>`, `<object>`, `<embed>`, `<foreignObject>`,
 *   SVG SMIL (`<set>`, `<animate*>`), `<style>` inside `<svg>`, and escapes any malformed `<`.
 * - Decodes HTML character references before validating attributes; strips all `on*`, `ping`,
 *   `attributionsrc`, `srcdoc`, `formaction`, `<form action>`, and external URLs.
 */
export function sanitizeCustomViewHtml(rawHtml: string, options?: SanitizeWorkCssOptions): string {
  // Strip NUL bytes and HTML comments up front so comment boundaries cannot hide tags.
  const input = rawHtml.replaceAll('\0', '').replace(/<!--[\s\S]*?(?:-->|$)/gu, '');
  const out: string[] = [];
  let i = 0;
  let svgDepth = 0;
  const len = input.length;

  while (i < len) {
    const lt = input.indexOf('<', i);
    if (lt < 0) {
      out.push(input.slice(i));
      break;
    }
    if (lt > i) {
      out.push(input.slice(i, lt));
    }

    // Parse candidate `<...>` tag respecting quoted attribute values
    let cursor = lt + 1;
    let isClosing = false;
    if (cursor < len && input[cursor] === '/') {
      isClosing = true;
      cursor++;
    }
    const nameStart = cursor;
    while (cursor < len && /[A-Za-z0-9:-]/u.test(input[cursor]!)) {
      cursor++;
    }
    const rawTagName = input.slice(nameStart, cursor);
    const nextCh = cursor < len ? input[cursor]! : '';
    const validAfterName =
      rawTagName.length > 0 &&
      /^[A-Za-z]/u.test(rawTagName) &&
      (nextCh === '>' || nextCh === '/' || /\s/u.test(nextCh));

    if (!validAfterName) {
      out.push('&lt;');
      i = lt + 1;
      continue;
    }

    // Scan to closing `>` while respecting quotes
    let gt = cursor;
    let quote: '"' | "'" | null = null;
    while (gt < len) {
      const ch = input[gt]!;
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      gt++;
    }
    if (gt >= len) {
      // Unclosed tag at end of string -> escape `<`
      out.push('&lt;');
      i = lt + 1;
      continue;
    }

    const lowerTag = rawTagName.toLowerCase();
    const rawBetween = input.slice(cursor, gt);
    const explicitSelfClose = !isClosing && /\/\s*$/u.test(rawBetween);

    // Handle `<style>...</style>` specially: forbidden inside `<svg>` (prevents SVG foreign-content mXSS),
    // sanitized via `sanitizeWorkCss` when at HTML level.
    if (lowerTag === 'style') {
      if (isClosing) {
        i = gt + 1;
        continue;
      }
      const closeStyleRe = /<\/style(?=[\s>/])[^>]*>/giu;
      closeStyleRe.lastIndex = gt + 1;
      const closeMatch = closeStyleRe.exec(input);
      const cssEnd = closeMatch ? closeMatch.index : len;
      if (svgDepth === 0 && !explicitSelfClose) {
        const safeCss = sanitizeWorkCss(input.slice(gt + 1, cssEnd), undefined, options);
        if (safeCss) {
          out.push(`<style>${safeCss}</style>`);
        }
      }
      i = closeMatch ? closeMatch.index + closeMatch[0].length : len;
      continue;
    }

    // Disallowed tags with dangerous inner content: skip until matching close tag
    if (DROP_WITH_CONTENT_TAGS.has(lowerTag)) {
      if (!isClosing && !explicitSelfClose) {
        const closeRe = new RegExp(`</${lowerTag}(?=[\\s>/])[^>]*>`, 'giu');
        closeRe.lastIndex = gt + 1;
        const closeMatch = closeRe.exec(input);
        i = closeMatch ? closeMatch.index + closeMatch[0].length : len;
      } else {
        i = gt + 1;
      }
      continue;
    }

    if (!ALLOWED_CUSTOM_VIEW_TAGS.has(lowerTag)) {
      i = gt + 1;
      continue;
    }

    if (isClosing) {
      if (lowerTag === 'svg' && svgDepth > 0) svgDepth--;
      if (!VOID_HTML_TAGS.has(lowerTag)) {
        out.push(`</${rawTagName}>`);
      }
      i = gt + 1;
      continue;
    }

    if (lowerTag === 'svg' && !explicitSelfClose) {
      svgDepth++;
    }

    const parsedAttrs = parseRawHtmlAttributes(
      explicitSelfClose ? rawBetween.replace(/\/\s*$/u, '') : rawBetween
    );
    const safeAttrs: string[] = [];
    const seenAttrs = new Set<string>();
    for (const attr of parsedAttrs) {
      if (!/^[A-Za-z_:][A-Za-z0-9_.:-]*$/u.test(attr.name)) continue;
      const lowerName = attr.name.toLowerCase();
      if (
        seenAttrs.has(lowerName) ||
        lowerName.startsWith('on') ||
        FORBIDDEN_VIEW_ATTRS.has(lowerName)
      ) {
        continue;
      }
      const decodedVal = attr.value !== null ? decodeHtmlReferences(attr.value) : null;
      if (
        lowerName === 'src' ||
        lowerName === 'href' ||
        lowerName === 'xlink:href' ||
        lowerName === 'poster'
      ) {
        if (decodedVal === null || !isSafeCustomViewUrl(lowerName, decodedVal, options)) {
          continue;
        }
        seenAttrs.add(lowerName);
        safeAttrs.push(`${attr.name}="${escapeHtmlText(decodedVal.trim())}"`);
        continue;
      }
      if (lowerName === 'style') {
        if (!decodedVal) continue;
        const cleanStyle = sanitizeInlineCssDeclarations(decodedVal, options);
        if (cleanStyle) {
          seenAttrs.add(lowerName);
          safeAttrs.push(`style="${escapeHtmlText(cleanStyle)}"`);
        }
        continue;
      }
      seenAttrs.add(lowerName);
      if (decodedVal === null) {
        safeAttrs.push(attr.name);
      } else {
        safeAttrs.push(`${attr.name}="${escapeHtmlText(decodedVal)}"`);
      }
    }

    const attrStr = safeAttrs.length > 0 ? ` ${safeAttrs.join(' ')}` : '';
    const shouldSelfClose = explicitSelfClose || VOID_HTML_TAGS.has(lowerTag);
    out.push(`<${rawTagName}${attrStr}${shouldSelfClose ? ' /' : ''}>`);
    i = gt + 1;
  }

  return out.join('');
}

export type CustomViewRenderContext = {
  workControls?: Readonly<Record<string, unknown>> | null;
  workState?: Readonly<Record<string, unknown>> | null;
  imageAliases?: Readonly<Record<string, string | null | undefined>>;
  disableBotAssets?: boolean;
};

function renderSlotBody(text: string, markdown: boolean): string {
  if (!text) return '';
  const escaped = escapeHtmlText(text);
  if (!markdown) {
    return escaped.replace(/\n/gu, '<br />');
  }
  // Safe lightweight inline markdown: **bold**, *italic*, `code`, and paragraphs/line-breaks
  const formatted = escaped
    .replace(/`([^`\n]+)`/gu, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/gu, '<strong>$1</strong>')
    .replace(/\*([^*\n]+)\*/gu, '<em>$1</em>');
  return formatted
    .split(/\n{2,}/u)
    .map((para) => `<p>${para.replace(/\n/gu, '<br />')}</p>`)
    .join('');
}

function safeOwnGet(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
  if (FORBIDDEN_NAMES.has(key) || !Object.hasOwn(obj, key)) return undefined;
  return (obj as Record<string, unknown>)[key];
}

function lookupTemplatePath(
  pathExpr: string,
  props: Readonly<Record<string, string>>,
  slots: Readonly<Record<string, string>>,
  ctx: CustomViewRenderContext,
  loopItem?: { value: unknown; index: number }
): unknown {
  const trimmed = pathExpr.trim();
  if (!trimmed || FORBIDDEN_NAMES.has(trimmed)) return undefined;
  if (trimmed === '@index' && loopItem) return loopItem.index;
  if (trimmed === '@number' && loopItem) return loopItem.index + 1;
  if (trimmed === 'this' && loopItem) return loopItem.value;
  if (trimmed.startsWith('this.') && loopItem) {
    const rest = trimmed.slice(5);
    const flatVal = safeOwnGet(loopItem.value, rest);
    if (flatVal !== undefined) return flatVal;
    let cur: unknown = loopItem.value;
    for (const part of rest.split('.')) {
      cur = safeOwnGet(cur, part);
      if (cur === undefined) return undefined;
    }
    return cur;
  }
  if (trimmed.startsWith('state.')) {
    const rest = trimmed.slice(6);
    if (!rest || FORBIDDEN_NAMES.has(rest)) return undefined;
    const ws = ctx.workState;
    // Prefer exact flat key (e.g. `data-ui-set-state="player.hp:77"` -> `workState["player.hp"]`) before nested object path.
    if (ws && Object.hasOwn(ws, rest)) {
      return ws[rest];
    }
    let cur: unknown = ws;
    for (const part of rest.split('.')) {
      cur = safeOwnGet(cur, part);
      if (cur === undefined) return undefined;
    }
    return cur;
  }
  if (trimmed.startsWith('controls.')) {
    const key = trimmed.slice(9);
    const val = safeOwnGet(ctx.workControls, key);
    if (val && typeof val === 'object' && !Array.isArray(val) && Object.hasOwn(val, 'customText')) {
      return String((val as { customText: unknown }).customText ?? '');
    }
    return val;
  }
  if (trimmed === 'slot') return Object.hasOwn(slots, 'default') ? slots.default : '';
  if (trimmed.startsWith('slot:') || trimmed.startsWith('slot.')) {
    const slotKey = trimmed.slice(5);
    return !FORBIDDEN_NAMES.has(slotKey) && Object.hasOwn(slots, slotKey) ? slots[slotKey] : '';
  }
  if (Object.hasOwn(props, trimmed)) return props[trimmed];
  if (ctx.workState && Object.hasOwn(ctx.workState, trimmed)) return ctx.workState[trimmed];
  if (ctx.workControls && Object.hasOwn(ctx.workControls, trimmed))
    return ctx.workControls[trimmed];
  return undefined;
}

function evalCondition(
  expr: string,
  props: Readonly<Record<string, string>>,
  slots: Readonly<Record<string, string>>,
  ctx: CustomViewRenderContext,
  loopItem?: { value: unknown; index: number }
): boolean {
  const eqMatch = /^(.+?)\s*(==|!=)\s*(?:"([^"]*)"|'([^']*)'|(\S+))$/u.exec(expr.trim());
  if (eqMatch) {
    const lhs = lookupTemplatePath(eqMatch[1]!, props, slots, ctx, loopItem);
    const rhsRaw = eqMatch[3] ?? eqMatch[4] ?? eqMatch[5] ?? '';
    const lhsStr = lhs === undefined || lhs === null ? '' : String(lhs);
    const equal = lhsStr === rhsRaw;
    return eqMatch[2] === '==' ? equal : !equal;
  }
  const val = lookupTemplatePath(expr, props, slots, ctx, loopItem);
  if (
    val === undefined ||
    val === null ||
    val === false ||
    val === '' ||
    val === 'false' ||
    val === '0'
  ) {
    return false;
  }
  if (Array.isArray(val)) return val.length > 0;
  return true;
}

function expandTemplateSegment(
  template: string,
  view: NativeCustomViewDefinition,
  props: Readonly<Record<string, string>>,
  slots: Readonly<Record<string, string>>,
  ctx: CustomViewRenderContext,
  loopItem?: { value: unknown; index: number },
  depth = 0
): string {
  if (depth > 8) return '';
  let out = template;

  // 1) {{#each expr}}...{{/each}}
  out = out.replace(
    /\{\{#each\s+([^{}]+?)\}\}([\s\S]*?)\{\{\/each\}\}/gu,
    (_full, listExpr: string, inner: string) => {
      const raw = lookupTemplatePath(listExpr, props, slots, ctx, loopItem);
      let list: unknown[] = [];
      if (Array.isArray(raw)) {
        list = raw.slice(0, 100);
      } else if (typeof raw === 'string' && raw.trim()) {
        const trimmed = raw.trim();
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed) as unknown;
            if (Array.isArray(parsed)) list = parsed.slice(0, 100);
          } catch {}
        }
        if (list.length === 0) {
          list = trimmed
            .split(trimmed.includes('|') ? '|' : ',')
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(0, 100);
        }
      }
      return list
        .map((item, idx) =>
          expandTemplateSegment(
            inner,
            view,
            props,
            slots,
            ctx,
            { value: item, index: idx },
            depth + 1
          )
        )
        .join('');
    }
  );

  // 2) {{#if expr}}...{{else}}...{{/if}} & {{#unless expr}}...{{/unless}}
  out = out.replace(
    /\{\{#(if|unless)\s+([^{}]+?)\}\}([\s\S]*?)\{\{\/\1\}\}/gu,
    (_full, kind: string, condExpr: string, body: string) => {
      const [thenBranch, elseBranch = ''] = body.split(/\{\{else\}\}/u, 2);
      const truthy = evalCondition(condExpr, props, slots, ctx, loopItem);
      const active = kind === 'if' ? truthy : !truthy;
      return expandTemplateSegment(
        active ? thenBranch! : elseBranch,
        view,
        props,
        slots,
        ctx,
        loopItem,
        depth + 1
      );
    }
  );

  const slotDefs = new Map((view.slots ?? []).map((s) => [s.name, s] as const));

  // 3) Value / Slot / Image alias interpolations
  out = out.replace(/\{\{\{?\s*([^{}]+?)\s*\}?\}\}/gu, (_full, exprRaw: string) => {
    const expr = exprRaw.trim();
    if (expr === 'slot' || expr.startsWith('slot:') || expr.startsWith('slot.')) {
      const slotName = expr === 'slot' ? 'default' : expr.slice(5);
      const rawSlot = slots[slotName] ?? '';
      const slotDef = slotDefs.get(slotName);
      return renderSlotBody(rawSlot, slotDef?.markdown === true);
    }
    if (expr.startsWith('img:')) {
      if (ctx.disableBotAssets) return '';
      const aliasKey = expr.slice(4).trim();
      const dynamicAlias = Object.hasOwn(props, aliasKey) ? props[aliasKey]! : aliasKey;
      const url =
        ctx.imageAliases?.[dynamicAlias] ?? ctx.imageAliases?.[dynamicAlias.toLowerCase()] ?? '';
      return url && isSafeWorkCssUrl(url, { disableAssets: ctx.disableBotAssets })
        ? escapeHtmlText(url)
        : '';
    }
    const val = lookupTemplatePath(expr, props, slots, ctx, loopItem);
    if (val === undefined || val === null) return '';
    if (typeof val === 'object') return escapeHtmlText(JSON.stringify(val));
    return escapeHtmlText(String(val));
  });

  // 4) Native HTML `<slot></slot>` and `<slot name="..."></slot>` tags inside template
  out = out.replace(
    /<slot(?:\s+name=(?:"([a-z0-9_-]+)"|'([a-z0-9_-]+)'))?\s*>(?:[\s\S]*?)<\/slot\s*>/giu,
    (_full, dName?: string, sName?: string) => {
      const slotName = dName ?? sName ?? 'default';
      const rawSlot = slots[slotName] ?? '';
      const slotDef = slotDefs.get(slotName);
      return renderSlotBody(rawSlot, slotDef?.markdown === true);
    }
  );

  return out;
}

export function resolveCustomViewProps(
  view: NativeCustomViewDefinition,
  attrs: Readonly<Record<string, string>>
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const prop of view.props ?? []) {
    if (prop.default !== undefined) {
      merged[prop.name] = prop.default;
    }
  }
  const declaredByLower = new Map(
    (view.props ?? []).map((p) => [p.name.toLowerCase(), p.name] as const)
  );
  for (const [k, v] of Object.entries(attrs)) {
    const canonical = declaredByLower.get(k.toLowerCase()) ?? k;
    merged[canonical] = v;
  }
  return merged;
}

export function renderCustomViewHtml(
  view: NativeCustomViewDefinition,
  occurrence: Pick<ParsedCustomViewOccurrence, 'attrs' | 'slots'>,
  ctx: CustomViewRenderContext = {}
): string {
  const resolvedProps = resolveCustomViewProps(view, occurrence.attrs);
  const expanded = expandTemplateSegment(
    view.htmlTemplate,
    view,
    resolvedProps,
    occurrence.slots,
    ctx
  );
  return sanitizeCustomViewHtml(expanded, { disableAssets: ctx.disableBotAssets });
}

/**
 * Projects `<ui:tag ...>...</ui:tag>` occurrences into clean human-readable text
 * for manuscript export, scene summaries, and JEV judgment projection.
 */
export function projectCustomViewPlainText(text: string): string {
  if (!text.includes('<ui:')) return text;
  const occurrences = scanCustomViewTags(text);
  if (occurrences.length === 0) return text;
  let out = '';
  let cursor = 0;
  for (const occ of occurrences) {
    out += text.slice(cursor, occ.start);
    const parts: string[] = [];
    for (const [attrName, attrVal] of Object.entries(occ.attrs)) {
      if (
        DEFAULT_TRANSLATABLE_PROP_RE.test(attrName) &&
        attrVal.trim() &&
        !NON_TRANSLATABLE_VALUE_RE.test(attrVal.trim())
      ) {
        parts.push(attrVal.trim());
      }
    }
    for (const [slotName, slotVal] of Object.entries(occ.slots)) {
      if (slotName !== 'default' && slotVal.trim()) parts.push(slotVal.trim());
    }
    if (occ.slots.default?.trim()) parts.push(occ.slots.default.trim());
    const projected = parts.join(occ.standalone ? '\n' : ' ');
    out += projected;
    cursor = occ.end;
  }
  out += text.slice(cursor);
  return out;
}

/**
 * Renders a concise Zone 2 prompt signature block so the writer model emits compact `<ui:tag>`
 * semantic tags instead of verbose HTML/JSON, keeping Zone 4 transcript token cost minimal.
 */
export function renderNativeWorkCustomViewsGuide(
  views: readonly NativeCustomViewDefinition[] | undefined
): string {
  const active = (views ?? []).filter((v) => v.includeInPrompt !== false);
  if (active.length === 0) return '';
  const lines: string[] = [
    'Use these compact `<ui:tag>` elements directly in prose when presenting structured in-world UI (keep tags concise; the reader renders full styled views automatically):',
  ];
  for (const view of active) {
    const propSigs = (view.props ?? []).map((p) => {
      const hint =
        p.type === 'enum' && p.enumValues?.length ? p.enumValues.join('|') : (p.type ?? 'string');
      return `${p.name}="${hint}"`;
    });
    const attrStr = propSigs.length > 0 ? ` ${propSigs.join(' ')}` : '';
    const namedSlots = (view.slots ?? []).filter((s) => s.name !== 'default');
    const hasDefaultSlot =
      !view.slots || view.slots.length === 0 || view.slots.some((s) => s.name === 'default');
    const slotPreview =
      namedSlots.length > 0
        ? `${namedSlots.map((s) => `<slot:${s.name}>...</slot:${s.name}>`).join('')}${hasDefaultSlot ? '...' : ''}`
        : hasDefaultSlot
          ? '...'
          : '';
    const tagExample = slotPreview
      ? `<ui:${view.tag}${attrStr}>${slotPreview}</ui:${view.tag}>`
      : `<ui:${view.tag}${attrStr} />`;
    const desc = view.description ? ` — ${view.title}: ${view.description}` : ` — ${view.title}`;
    lines.push(`- \`${tagExample}\`${desc}`);
  }
  return lines.join('\n');
}
