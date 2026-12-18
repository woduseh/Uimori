import {
  isSafeWorkCssUrl,
  sanitizeInlineCssDeclarations,
  sanitizeWorkCss,
  type SanitizeWorkCssOptions,
} from './package-media.js';
import { ValidationError } from './validation-error.js';

export const CUSTOM_VIEW_PLACEMENTS = ['block', 'inline', 'pin', 'overlay', 'dock'] as const;
export type CustomViewPlacement = (typeof CUSTOM_VIEW_PLACEMENTS)[number];

export const CUSTOM_VIEW_RENDER_MODES = ['template', 'script'] as const;
export type CustomViewRenderMode = (typeof CUSTOM_VIEW_RENDER_MODES)[number];

export const CUSTOM_VIEW_DOCK_PRESENTATIONS = ['drawer', 'popover', 'modal'] as const;
export type CustomViewDockPresentation = (typeof CUSTOM_VIEW_DOCK_PRESENTATIONS)[number];

export const CUSTOM_VIEW_DOCK_POSITIONS = ['bottom-right', 'bottom-left', 'top-right'] as const;
export type CustomViewDockPosition = (typeof CUSTOM_VIEW_DOCK_POSITIONS)[number];

export type NativeCustomViewDockConfig = {
  label?: string;
  icon?: string;
  badgeStateKey?: string;
  presentation?: CustomViewDockPresentation;
  position?: CustomViewDockPosition;
  order?: number;
  defaultOpen?: boolean;
};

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
  dock?: NativeCustomViewDockConfig;
  renderMode?: CustomViewRenderMode;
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
      'dock',
      'renderMode',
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
    if (raw.dock !== undefined) {
      if (
        !raw.dock ||
        typeof raw.dock !== 'object' ||
        Array.isArray(raw.dock) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(raw.dock))
      ) {
        failView('NATIVE_WORK_VIEW_DOCK');
      }
      const d = raw.dock as Record<string, unknown>;
      const dockAllowed = [
        'label',
        'icon',
        'badgeStateKey',
        'presentation',
        'position',
        'order',
        'defaultOpen',
      ];
      if (Reflect.ownKeys(d).some((k) => typeof k !== 'string' || !dockAllowed.includes(k))) {
        failView('NATIVE_WORK_VIEW_DOCK_FIELDS');
      }
      const dock: NativeCustomViewDockConfig = {};
      if (d.label !== undefined) {
        if (typeof d.label !== 'string' || !d.label.trim() || d.label.trim().length > 60) {
          failView('NATIVE_WORK_VIEW_DOCK_LABEL');
        }
        dock.label = d.label.trim();
      }
      if (d.icon !== undefined) {
        if (typeof d.icon !== 'string' || d.icon.trim().length > 16) {
          failView('NATIVE_WORK_VIEW_DOCK_ICON');
        }
        if (d.icon.trim()) dock.icon = d.icon.trim();
      }
      if (d.badgeStateKey !== undefined) {
        if (
          typeof d.badgeStateKey !== 'string' ||
          !/^[A-Za-z0-9_.-]{1,64}$/u.test(d.badgeStateKey.trim()) ||
          FORBIDDEN_NAMES.has(d.badgeStateKey.trim())
        ) {
          failView('NATIVE_WORK_VIEW_DOCK_BADGE_KEY');
        }
        dock.badgeStateKey = d.badgeStateKey.trim();
      }
      if (d.presentation !== undefined) {
        if (
          typeof d.presentation !== 'string' ||
          !(CUSTOM_VIEW_DOCK_PRESENTATIONS as readonly string[]).includes(d.presentation)
        ) {
          failView('NATIVE_WORK_VIEW_DOCK_PRESENTATION');
        }
        dock.presentation = d.presentation as CustomViewDockPresentation;
      }
      if (d.position !== undefined) {
        if (
          typeof d.position !== 'string' ||
          !(CUSTOM_VIEW_DOCK_POSITIONS as readonly string[]).includes(d.position)
        ) {
          failView('NATIVE_WORK_VIEW_DOCK_POSITION');
        }
        dock.position = d.position as CustomViewDockPosition;
      }
      if (d.order !== undefined) {
        if (
          typeof d.order !== 'number' ||
          !Number.isSafeInteger(d.order) ||
          d.order < -100 ||
          d.order > 100
        ) {
          failView('NATIVE_WORK_VIEW_DOCK_ORDER');
        }
        dock.order = d.order;
      }
      if (d.defaultOpen !== undefined) {
        if (typeof d.defaultOpen !== 'boolean') failView('NATIVE_WORK_VIEW_DOCK_DEFAULT_OPEN');
        dock.defaultOpen = d.defaultOpen;
      }
      if (Object.keys(dock).length > 0) view.dock = dock;
    }
    if (raw.renderMode !== undefined) {
      if (
        typeof raw.renderMode !== 'string' ||
        !(CUSTOM_VIEW_RENDER_MODES as readonly string[]).includes(raw.renderMode)
      ) {
        failView('NATIVE_WORK_VIEW_RENDER_MODE');
      }
      view.renderMode = raw.renderMode as CustomViewRenderMode;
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
    const isScriptRendered = view.renderMode === 'script';
    if (raw.htmlTemplate === undefined && isScriptRendered) {
      view.htmlTemplate = '';
    } else if (
      typeof raw.htmlTemplate !== 'string' ||
      (!isScriptRendered && !raw.htmlTemplate.trim()) ||
      raw.htmlTemplate.length > CUSTOM_VIEW_MAX_TEMPLATE_CHARS
    ) {
      failView('NATIVE_WORK_VIEW_TEMPLATE');
    } else {
      view.htmlTemplate = raw.htmlTemplate;
    }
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
  'textpath',
  'marker',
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
  'feconvolvematrix',
  'fediffuselighting',
  'fedistantlight',
  'feflood',
  'fefunca',
  'fefuncb',
  'fefuncg',
  'fefuncr',
  'femerge',
  'femergenode',
  'femorphology',
  'fepointlight',
  'fespecularlighting',
  'fespotlight',
  'fetile',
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

export const SVG_URL_REF_ATTRS: ReadonlySet<string> = new Set([
  'fill',
  'stroke',
  'clip-path',
  'mask',
  'filter',
  'marker-start',
  'marker-mid',
  'marker-end',
]);

/**
 * Sanitizes SVG paint / reference attributes (`fill`, `stroke`, `clip-path`, `mask`, `filter`, `marker-*`)
 * so `url(#id)` fragment references work safely while external/data/javascript URLs are stripped.
 */
export function sanitizeSvgReferenceAttr(rawVal: string): string | null {
  const cleaned = rawVal.replaceAll('\0', '').trim();
  if (!cleaned) return null;
  if (/(?:javascript|vbscript|expression)\s*[:(]/iu.test(cleaned)) {
    return null;
  }
  if (!/url\s*\(/iu.test(cleaned)) {
    return cleaned;
  }
  const m =
    /^url\(\s*['"]?(#[A-Za-z_][A-Za-z0-9_.-]*)['"]?\s*\)(?:\s+([#A-Za-z0-9_.,%\s-]+))?$/iu.exec(
      cleaned
    );
  if (!m) return null;
  const fragment = m[1]!;
  const fallback = m[2]?.trim();
  return fallback ? `url(${fragment}) ${fallback}` : `url(${fragment})`;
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
      if (SVG_URL_REF_ATTRS.has(lowerName) && decodedVal !== null) {
        const cleanRef = sanitizeSvgReferenceAttr(decodedVal);
        if (cleanRef) {
          seenAttrs.add(lowerName);
          safeAttrs.push(`${attr.name}="${escapeHtmlText(cleanRef)}"`);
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

export type CustomViewMetaOpeningSummary = {
  id: string;
  title: string;
  routeId?: string;
  language?: string;
  group?: string;
  summary?: string;
  tags?: string[];
  recommended?: boolean;
  coverUrl?: string;
};

export type CustomViewMetaContext = {
  canChangeOpening?: boolean;
  openingId?: string | null;
  openingTitle?: string | null;
  userName?: string;
  sceneCount?: number;
  turnNumber?: number;
  bgm?: string | null;
  openings?: readonly CustomViewMetaOpeningSummary[];
};

export type CustomViewRenderContext = {
  workControls?: Readonly<Record<string, unknown>> | null;
  workState?: Readonly<Record<string, unknown>> | null;
  imageAliases?: Readonly<Record<string, string | null | undefined>>;
  disableBotAssets?: boolean;
  meta?: CustomViewMetaContext;
  extraVars?: Readonly<Record<string, unknown>>;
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
  if (!obj || typeof obj !== 'object') return undefined;
  if (FORBIDDEN_NAMES.has(key)) return undefined;
  if (Array.isArray(obj)) {
    if (key === 'length') return obj.length;
    if (/^(?:0|[1-9]\d*)$/u.test(key)) return obj[Number(key)];
    return undefined;
  }
  if (!Object.hasOwn(obj, key)) return undefined;
  return (obj as Record<string, unknown>)[key];
}

function walkPath(root: unknown, rest: string): unknown {
  if (!rest || FORBIDDEN_NAMES.has(rest)) return undefined;
  const flatVal = safeOwnGet(root, rest);
  if (flatVal !== undefined) return flatVal;
  let cur: unknown = root;
  for (const part of rest.split('.')) {
    cur = safeOwnGet(cur, part);
    if (cur === undefined) return undefined;
  }
  return cur;
}

type LoopScopeFrame = {
  value: unknown;
  index: number;
  length: number;
  key?: string;
};

function lookupTemplatePath(
  pathExpr: string,
  props: Readonly<Record<string, string>>,
  slots: Readonly<Record<string, string>>,
  ctx: CustomViewRenderContext,
  loopStack: readonly LoopScopeFrame[]
): unknown {
  let trimmed = pathExpr.trim();
  if (!trimmed || FORBIDDEN_NAMES.has(trimmed)) return undefined;

  let stackIdx = loopStack.length - 1;
  while (trimmed.startsWith('../') && stackIdx >= 0) {
    trimmed = trimmed.slice(3);
    stackIdx--;
  }
  const loopItem = stackIdx >= 0 ? loopStack[stackIdx] : undefined;

  if (trimmed === '@index' && loopItem) return loopItem.index;
  if (trimmed === '@number' && loopItem) return loopItem.index + 1;
  if (trimmed === '@first' && loopItem) return loopItem.index === 0;
  if (trimmed === '@last' && loopItem) return loopItem.index === loopItem.length - 1;
  if (trimmed === '@key' && loopItem) return loopItem.key ?? loopItem.index;
  if (trimmed === 'this' && loopItem) return loopItem.value;
  if (trimmed.startsWith('this.') && loopItem) {
    return walkPath(loopItem.value, trimmed.slice(5));
  }
  if (trimmed === 'user') {
    if (ctx.extraVars && Object.hasOwn(ctx.extraVars, 'user')) return ctx.extraVars.user;
    return ctx.meta?.userName ?? 'User';
  }
  if (trimmed.startsWith('meta.')) {
    return walkPath(ctx.meta, trimmed.slice(5));
  }
  if (trimmed === 'meta') {
    return ctx.meta;
  }
  if (trimmed.startsWith('state.')) {
    return walkPath(ctx.workState, trimmed.slice(6));
  }
  if (trimmed.startsWith('controls.')) {
    const rest = trimmed.slice(9);
    const val = walkPath(ctx.workControls, rest);
    if (val && typeof val === 'object' && !Array.isArray(val) && Object.hasOwn(val, 'customText')) {
      return String((val as { customText: unknown }).customText ?? '');
    }
    return val;
  }
  if (trimmed.startsWith('props.')) {
    return safeOwnGet(props, trimmed.slice(6));
  }
  if (trimmed === 'slot') return Object.hasOwn(slots, 'default') ? slots.default : '';
  if (trimmed.startsWith('slot:') || trimmed.startsWith('slot.')) {
    const slotKey = trimmed.slice(5);
    return !FORBIDDEN_NAMES.has(slotKey) && Object.hasOwn(slots, slotKey) ? slots[slotKey] : '';
  }
  if (
    loopItem &&
    loopItem.value &&
    typeof loopItem.value === 'object' &&
    !Array.isArray(loopItem.value)
  ) {
    const fromLoop = walkPath(loopItem.value, trimmed);
    if (fromLoop !== undefined) return fromLoop;
  }
  if (ctx.extraVars) {
    const fromExtra = walkPath(ctx.extraVars, trimmed);
    if (fromExtra !== undefined) return fromExtra;
  }
  if (Object.hasOwn(props, trimmed)) return props[trimmed];
  if (ctx.workState) {
    const fromState = walkPath(ctx.workState, trimmed);
    if (fromState !== undefined) return fromState;
  }
  if (ctx.workControls) {
    const fromCtrl = walkPath(ctx.workControls, trimmed);
    if (fromCtrl !== undefined) {
      if (
        fromCtrl &&
        typeof fromCtrl === 'object' &&
        !Array.isArray(fromCtrl) &&
        Object.hasOwn(fromCtrl, 'customText')
      ) {
        return String((fromCtrl as { customText: unknown }).customText ?? '');
      }
      return fromCtrl;
    }
  }
  return undefined;
}

type ExprToken =
  | { kind: 'op'; value: string }
  | { kind: 'paren'; value: '(' | ')' }
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'bool'; value: boolean }
  | { kind: 'null' }
  | { kind: 'path'; value: string };

function tokenizeConditionExpr(expr: string): ExprToken[] {
  const tokens: ExprToken[] = [];
  let i = 0;
  const len = expr.length;
  while (i < len) {
    const ch = expr[i]!;
    if (/\s/u.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ kind: 'paren', value: ch });
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      let buf = '';
      while (i < len && expr[i] !== q) {
        if (expr[i] === '\\' && i + 1 < len) {
          buf += expr[i + 1];
          i += 2;
        } else {
          buf += expr[i];
          i++;
        }
      }
      if (i < len && expr[i] === q) i++;
      tokens.push({ kind: 'string', value: buf });
      continue;
    }
    const three = expr.slice(i, i + 3);
    if (three === '===' || three === '!==') {
      tokens.push({ kind: 'op', value: three });
      i += 3;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (
      two === '&&' ||
      two === '||' ||
      two === '==' ||
      two === '!=' ||
      two === '>=' ||
      two === '<='
    ) {
      tokens.push({ kind: 'op', value: two });
      i += 2;
      continue;
    }
    if (ch === '!' || ch === '>' || ch === '<') {
      tokens.push({ kind: 'op', value: ch });
      i++;
      continue;
    }
    // Number literal (signed only if not following a value token)
    const prev = tokens.at(-1);
    const expectsValue =
      !prev || prev.kind === 'op' || (prev.kind === 'paren' && prev.value === '(');
    if (
      /[0-9]/u.test(ch) ||
      (ch === '-' && expectsValue && i + 1 < len && /[0-9]/u.test(expr[i + 1]!))
    ) {
      const start = i;
      if (ch === '-') i++;
      while (i < len && /[0-9.]/u.test(expr[i]!)) i++;
      const num = Number(expr.slice(start, i));
      if (Number.isFinite(num)) {
        tokens.push({ kind: 'number', value: num });
        continue;
      }
      i = start;
    }
    const start = i;
    while (i < len && !/[\s()!&|=<>'"]/u.test(expr[i]!)) i++;
    const word = expr.slice(start, i);
    if (!word) {
      i++;
      continue;
    }
    if (word === 'true') tokens.push({ kind: 'bool', value: true });
    else if (word === 'false') tokens.push({ kind: 'bool', value: false });
    else if (word === 'null') tokens.push({ kind: 'null' });
    else if (word === 'and') tokens.push({ kind: 'op', value: '&&' });
    else if (word === 'or') tokens.push({ kind: 'op', value: '||' });
    else if (word === 'not') tokens.push({ kind: 'op', value: '!' });
    else if (word === 'contains' || word === 'in') tokens.push({ kind: 'op', value: word });
    else tokens.push({ kind: 'path', value: word });
  }
  return tokens;
}

function isTemplateTruthy(val: unknown): boolean {
  if (
    val === undefined ||
    val === null ||
    val === false ||
    val === '' ||
    val === 'false' ||
    val === '0' ||
    val === 0 ||
    (typeof val === 'number' && Number.isNaN(val))
  ) {
    return false;
  }
  if (Array.isArray(val)) return val.length > 0;
  return true;
}

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function compareValues(lhs: unknown, op: string, rhs: unknown): boolean {
  if (op === 'contains') {
    if (Array.isArray(lhs)) {
      const needle = rhs === undefined || rhs === null ? '' : String(rhs);
      return lhs.some((item) => item === rhs || String(item) === needle);
    }
    if (typeof lhs === 'string') {
      return lhs.includes(rhs === undefined || rhs === null ? '' : String(rhs));
    }
    return false;
  }
  if (op === 'in') {
    return compareValues(rhs, 'contains', lhs);
  }
  if (op === '===' || op === '!==') {
    const eq = lhs === rhs;
    return op === '===' ? eq : !eq;
  }
  if (op === '==' || op === '!=') {
    const lhsNorm = lhs === undefined || lhs === null ? '' : String(lhs);
    const rhsNorm = rhs === undefined || rhs === null ? '' : String(rhs);
    const eq = lhs === rhs || lhsNorm === rhsNorm;
    return op === '==' ? eq : !eq;
  }
  const ln = toFiniteNumber(lhs);
  const rn = toFiniteNumber(rhs);
  if (ln !== null && rn !== null) {
    if (op === '>') return ln > rn;
    if (op === '>=') return ln >= rn;
    if (op === '<') return ln < rn;
    if (op === '<=') return ln <= rn;
  }
  const ls = lhs === undefined || lhs === null ? '' : String(lhs);
  const rs = rhs === undefined || rhs === null ? '' : String(rhs);
  if (op === '>') return ls > rs;
  if (op === '>=') return ls >= rs;
  if (op === '<') return ls < rs;
  if (op === '<=') return ls <= rs;
  return false;
}

export function evalTemplateCondition(
  expr: string,
  props: Readonly<Record<string, string>>,
  slots: Readonly<Record<string, string>>,
  ctx: CustomViewRenderContext,
  loopStack: readonly LoopScopeFrame[] = []
): boolean {
  const tokens = tokenizeConditionExpr(expr);
  if (tokens.length === 0) return false;
  let pos = 0;

  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  const parsePrimary = (): unknown => {
    const tok = peek();
    if (!tok) return undefined;
    if (tok.kind === 'paren' && tok.value === '(') {
      consume();
      const val = parseOr();
      if (peek()?.kind === 'paren' && (peek() as { value: string }).value === ')') consume();
      return val;
    }
    if (tok.kind === 'op' && tok.value === '!') {
      consume();
      return !isTemplateTruthy(parsePrimary());
    }
    consume();
    if (tok.kind === 'string' || tok.kind === 'number' || tok.kind === 'bool') return tok.value;
    if (tok.kind === 'null') return null;
    if (tok.kind === 'path') return lookupTemplatePath(tok.value, props, slots, ctx, loopStack);
    return undefined;
  };

  const parseComparison = (): unknown => {
    const lhs = parsePrimary();
    const next = peek();
    if (
      next &&
      next.kind === 'op' &&
      ['==', '!=', '===', '!==', '>', '>=', '<', '<=', 'contains', 'in'].includes(next.value)
    ) {
      consume();
      const rhs = parsePrimary();
      return compareValues(lhs, next.value, rhs);
    }
    return lhs;
  };

  const parseAnd = (): unknown => {
    let val = parseComparison();
    while (peek()?.kind === 'op' && (peek() as { value: string }).value === '&&') {
      consume();
      const rhs = parseComparison();
      val = isTemplateTruthy(val) && isTemplateTruthy(rhs);
    }
    return val;
  };

  const parseOr = (): unknown => {
    let val = parseAnd();
    while (peek()?.kind === 'op' && (peek() as { value: string }).value === '||') {
      consume();
      const rhs = parseAnd();
      val = isTemplateTruthy(val) || isTemplateTruthy(rhs);
    }
    return val;
  };

  return isTemplateTruthy(parseOr());
}

type TemplateNode =
  | { type: 'text'; value: string }
  | { type: 'expr'; raw: string; triple: boolean; original: string }
  | {
      type: 'if';
      negate: boolean;
      branches: { cond: string; body: TemplateNode[] }[];
      elseBody: TemplateNode[];
    }
  | {
      type: 'each';
      expr: string;
      body: TemplateNode[];
      elseBody: TemplateNode[];
    };

const TEMPLATE_MAX_DEPTH = 16;
const TEMPLATE_MAX_EACH_ITEMS = 500;

function parseTemplateAst(template: string, preserveMediaTokens: boolean): TemplateNode[] {
  type Frame =
    | { kind: 'root'; nodes: TemplateNode[] }
    | {
        kind: 'if';
        negate: boolean;
        branches: { cond: string; body: TemplateNode[] }[];
        elseBody: TemplateNode[];
        inElse: boolean;
        current: TemplateNode[];
      }
    | {
        kind: 'each';
        expr: string;
        body: TemplateNode[];
        elseBody: TemplateNode[];
        inElse: boolean;
        current: TemplateNode[];
      };

  const root: Frame = { kind: 'root', nodes: [] };
  const stack: Frame[] = [root];
  const currentList = (): TemplateNode[] => {
    const top = stack[stack.length - 1]!;
    return top.kind === 'root' ? top.nodes : top.current;
  };

  const tokenRe = /\{\{\{([\s\S]*?)\}\}\}|\{\{([^{}]+?)\}\}/gu;
  let cursor = 0;

  for (let match = tokenRe.exec(template); match; match = tokenRe.exec(template)) {
    if (match.index > cursor) {
      currentList().push({ type: 'text', value: template.slice(cursor, match.index) });
    }
    cursor = match.index + match[0].length;
    const isTriple = match[1] !== undefined;
    const inner = (match[1] ?? match[2] ?? '').trim();

    if (!isTriple && preserveMediaTokens && /^(?:img|bgm|sfx)::/iu.test(inner)) {
      currentList().push({ type: 'text', value: match[0] });
      continue;
    }

    if (!isTriple) {
      const ifMatch = /^#(if|unless)\s+([\s\S]+)$/u.exec(inner);
      if (ifMatch && stack.length <= TEMPLATE_MAX_DEPTH) {
        const body: TemplateNode[] = [];
        stack.push({
          kind: 'if',
          negate: ifMatch[1] === 'unless',
          branches: [{ cond: ifMatch[2]!.trim(), body }],
          elseBody: [],
          inElse: false,
          current: body,
        });
        continue;
      }
      const elseIfMatch = /^else\s+if\s+([\s\S]+)$/u.exec(inner);
      if (elseIfMatch) {
        const top = stack[stack.length - 1]!;
        if (top.kind === 'if' && !top.negate && !top.inElse) {
          const body: TemplateNode[] = [];
          top.branches.push({ cond: elseIfMatch[1]!.trim(), body });
          top.current = body;
          continue;
        }
      }
      if (inner === 'else') {
        const top = stack[stack.length - 1]!;
        if ((top.kind === 'if' || top.kind === 'each') && !top.inElse) {
          top.inElse = true;
          top.current = top.elseBody;
          continue;
        }
      }
      if (inner === '/if' || inner === '/unless') {
        const expectedNegate = inner === '/unless';
        const top = stack[stack.length - 1]!;
        if (top.kind === 'if' && top.negate === expectedNegate) {
          stack.pop();
          currentList().push({
            type: 'if',
            negate: top.negate,
            branches: top.branches,
            elseBody: top.elseBody,
          });
          continue;
        }
      }
      const eachMatch = /^#each\s+([\s\S]+)$/u.exec(inner);
      if (eachMatch && stack.length <= TEMPLATE_MAX_DEPTH) {
        const body: TemplateNode[] = [];
        stack.push({
          kind: 'each',
          expr: eachMatch[1]!.trim(),
          body,
          elseBody: [],
          inElse: false,
          current: body,
        });
        continue;
      }
      if (inner === '/each') {
        const top = stack[stack.length - 1]!;
        if (top.kind === 'each') {
          stack.pop();
          currentList().push({
            type: 'each',
            expr: top.expr,
            body: top.body,
            elseBody: top.elseBody,
          });
          continue;
        }
      }
    }

    currentList().push({
      type: 'expr',
      raw: inner,
      triple: isTriple,
      original: match[0],
    });
  }

  if (cursor < template.length) {
    currentList().push({ type: 'text', value: template.slice(cursor) });
  }

  // Close any unclosed author blocks gracefully instead of dropping content.
  while (stack.length > 1) {
    const dangling = stack.pop()!;
    if (dangling.kind === 'if') {
      currentList().push({
        type: 'if',
        negate: dangling.negate,
        branches: dangling.branches,
        elseBody: dangling.elseBody,
      });
    } else if (dangling.kind === 'each') {
      currentList().push({
        type: 'each',
        expr: dangling.expr,
        body: dangling.body,
        elseBody: dangling.elseBody,
      });
    }
  }

  return root.nodes;
}

export type ExpandTemplateOptions = {
  escapeHtml?: boolean;
  preserveMediaTokens?: boolean;
  slotDefs?: ReadonlyMap<string, NativeCustomViewSlot>;
  props?: Readonly<Record<string, string>>;
  slots?: Readonly<Record<string, string>>;
};

function resolveImageAliasExpr(
  rawAliasExpr: string,
  props: Readonly<Record<string, string>>,
  slots: Readonly<Record<string, string>>,
  ctx: CustomViewRenderContext,
  loopStack: readonly LoopScopeFrame[]
): string {
  if (ctx.disableBotAssets) return '';
  const trimmed = rawAliasExpr.trim();
  if (!trimmed) return '';
  let candidate = trimmed;
  if (
    trimmed === 'this' ||
    trimmed.startsWith('this.') ||
    trimmed.startsWith('state.') ||
    trimmed.startsWith('controls.') ||
    trimmed.startsWith('meta.') ||
    trimmed.startsWith('props.') ||
    trimmed.startsWith('../') ||
    Object.hasOwn(props, trimmed)
  ) {
    const lookedUp = lookupTemplatePath(trimmed, props, slots, ctx, loopStack);
    if (typeof lookedUp === 'string' && lookedUp.trim()) {
      candidate = lookedUp.trim();
    } else if (Object.hasOwn(props, trimmed) && props[trimmed]!.trim()) {
      candidate = props[trimmed]!.trim();
    } else if (
      trimmed.startsWith('state.') ||
      trimmed.startsWith('this.') ||
      trimmed.startsWith('controls.') ||
      trimmed.startsWith('meta.') ||
      trimmed.startsWith('../')
    ) {
      return '';
    }
  }
  const url =
    ctx.imageAliases?.[candidate] ??
    ctx.imageAliases?.[candidate.toLowerCase()] ??
    (isSafeWorkCssUrl(candidate, { disableAssets: ctx.disableBotAssets }) ? candidate : '');
  return url && isSafeWorkCssUrl(url, { disableAssets: ctx.disableBotAssets }) ? url : '';
}

export function expandMustacheTemplate(
  template: string,
  ctx: CustomViewRenderContext = {},
  options: ExpandTemplateOptions = {}
): string {
  const escapeOutput = options.escapeHtml !== false;
  const preserveMediaTokens = options.preserveMediaTokens === true;
  const props = options.props ?? {};
  const slots = options.slots ?? {};
  const slotDefs = options.slotDefs ?? new Map<string, NativeCustomViewSlot>();

  const ast = parseTemplateAst(template, preserveMediaTokens);

  const evalNodes = (
    nodes: readonly TemplateNode[],
    loopStack: readonly LoopScopeFrame[],
    depth: number
  ): string => {
    if (depth > TEMPLATE_MAX_DEPTH) return '';
    let out = '';
    for (const node of nodes) {
      if (node.type === 'text') {
        out += node.value;
        continue;
      }
      if (node.type === 'if') {
        let matched = false;
        for (const branch of node.branches) {
          const condResult = evalTemplateCondition(branch.cond, props, slots, ctx, loopStack);
          const active = node.negate ? !condResult : condResult;
          if (active) {
            out += evalNodes(branch.body, loopStack, depth + 1);
            matched = true;
            break;
          }
        }
        if (!matched && node.elseBody.length > 0) {
          out += evalNodes(node.elseBody, loopStack, depth + 1);
        }
        continue;
      }
      if (node.type === 'each') {
        const raw = lookupTemplatePath(node.expr, props, slots, ctx, loopStack);
        const entries: { key?: string; value: unknown }[] = [];
        if (Array.isArray(raw)) {
          for (const item of raw.slice(0, TEMPLATE_MAX_EACH_ITEMS)) {
            entries.push({ value: item });
          }
        } else if (raw && typeof raw === 'object') {
          for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(
            0,
            TEMPLATE_MAX_EACH_ITEMS
          )) {
            if (!FORBIDDEN_NAMES.has(k)) entries.push({ key: k, value: v });
          }
        } else if (typeof raw === 'string' && raw.trim()) {
          const trimmed = raw.trim();
          if (trimmed.startsWith('[')) {
            try {
              const parsed = JSON.parse(trimmed) as unknown;
              if (Array.isArray(parsed)) {
                for (const item of parsed.slice(0, TEMPLATE_MAX_EACH_ITEMS)) {
                  entries.push({ value: item });
                }
              }
            } catch {}
          }
          if (entries.length === 0) {
            for (const item of trimmed
              .split(trimmed.includes('|') ? '|' : ',')
              .map((s) => s.trim())
              .filter(Boolean)
              .slice(0, TEMPLATE_MAX_EACH_ITEMS)) {
              entries.push({ value: item });
            }
          }
        }
        if (entries.length === 0) {
          if (node.elseBody.length > 0) {
            out += evalNodes(node.elseBody, loopStack, depth + 1);
          }
          continue;
        }
        for (let idx = 0; idx < entries.length; idx++) {
          const entry = entries[idx]!;
          out += evalNodes(
            node.body,
            [
              ...loopStack,
              {
                value: entry.value,
                index: idx,
                length: entries.length,
                ...(entry.key !== undefined ? { key: entry.key } : {}),
              },
            ],
            depth + 1
          );
        }
        continue;
      }
      // node.type === 'expr'
      const expr = node.raw;
      if (expr === 'slot' || expr.startsWith('slot:') || expr.startsWith('slot.')) {
        const slotName = expr === 'slot' ? 'default' : expr.slice(5);
        const rawSlot = slots[slotName] ?? '';
        const slotDef = slotDefs.get(slotName);
        out += escapeOutput ? renderSlotBody(rawSlot, slotDef?.markdown === true) : rawSlot;
        continue;
      }
      if (expr.startsWith('img:')) {
        const url = resolveImageAliasExpr(expr.slice(4), props, slots, ctx, loopStack);
        out += url ? (escapeOutput ? escapeHtmlText(url) : url) : '';
        continue;
      }
      const val = lookupTemplatePath(expr, props, slots, ctx, loopStack);
      if (val === undefined || val === null) continue;
      const textVal = typeof val === 'object' ? JSON.stringify(val) : String(val);
      out += escapeOutput ? escapeHtmlText(textVal) : textVal;
    }
    return out;
  };

  let out = evalNodes(ast, [], 0);

  if (escapeOutput && (slots.default !== undefined || Object.keys(slots).length > 0)) {
    // Native HTML `<slot></slot>` and `<slot name="..."></slot>` tags inside template
    out = out.replace(
      /<slot(?:\s+name=(?:"([a-z0-9_-]+)"|'([a-z0-9_-]+)'))?\s*>(?:[\s\S]*?)<\/slot\s*>/giu,
      (_full, dName?: string, sName?: string) => {
        const slotName = dName ?? sName ?? 'default';
        const rawSlot = slots[slotName] ?? '';
        const slotDef = slotDefs.get(slotName);
        return renderSlotBody(rawSlot, slotDef?.markdown === true);
      }
    );
  }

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
  const slotDefs = new Map((view.slots ?? []).map((s) => [s.name, s] as const));
  const expanded = expandMustacheTemplate(view.htmlTemplate, ctx, {
    escapeHtml: true,
    preserveMediaTokens: false,
    slotDefs,
    props: resolvedProps,
    slots: occurrence.slots,
  });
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
  const active = (views ?? []).filter((v) =>
    v.placement === 'dock' ? v.includeInPrompt === true : v.includeInPrompt !== false
  );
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
