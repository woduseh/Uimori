import { createHash } from 'node:crypto';
import type { z } from 'zod';
import {
  compileStoryUiExpress,
  encodeStoryUi,
  isStoryUiImageUrl,
  parseStoryUi,
  STORY_UI_LEGACY_ONLY_FUNCTIONS,
  storyUiAccents,
  storyUiCatalog,
  storyUiFigureFrames,
  storyUiIconNames,
  storyUiImageKeys,
  storyUiImageName,
  storyUiMessagesProblem,
  storyUiNestedImageKeys,
  storyUiSchemaTag,
  storyUiSurfaces,
  storyUiTones,
  unwrapSchema,
  validateNativeWorkStarterPins,
  type StarterStoryUiPin,
  type StoryUiMessage,
} from '#story-ui';
import { scanStoryUi, type StoryUiComponentRecord, storyUiStyles } from '#story-ui/scan';
import { NATIVE_WORK_STARTER_PINS_MAX } from '../../core/native-work.js';

const GUIDANCE = `# Story interface

Follow the user's requested format and relevant card directions. Otherwise, Story UI is optional. Write entirely in prose or place a screen where its form, timing or interaction enriches the scene. Let the scene find its own ending, with or without choices.`;

const EXAMPLES = `## Examples

Use the story's language.

<a2ui>
root = Frame(Column([
  Message("어디야", "한서윤", "23:41"),
  Message("집 앞인데 왜", side="right", time="23:42")
]), "한서윤", kind="app")
</a2ui>

<a2ui>
$/_uimori/style = "fantasy"
$/_uimori/pin = "status"
root = Frame(sheet, "Status", kind="system")
sheet = Column([
  Gauge("HP", 64, 0, 120, tone="danger"),
  Button(Text("Stealth check"), action=Event("roll", {sides: 20, count: 1}))
])
</a2ui>`;

const RULES_BASE = `## Guidelines

- For choices, give each Button a distinct Event name or context. The host rolls dice once. Preserve the submitted action and recorded roll.
- Optional $/_uimori/style values include ${storyUiStyles.join(', ')} and theme IDs from storyUi.themeChoices (prefer user and bot themes).
- For persistent boards use $/_uimori/pin = "slot" (short lowercase name). Check storyUi.pinned and update the same slot only when its state changes.
- Custom CSS & images: style a block with $/_uimori/css = r"""& { --story-paper: #141722; --story-ink: white; color-scheme: dark; } .look-seal { border-radius: 50%; }""" (& = root, .story-ui-<component>, look="seal" -> .look-seal; --story-paper/surface/ink/muted/border/accent/accent-ink/accent-text/radius/font/display).`;
const RULES = `${RULES_BASE} For images, use known card assets ("{{img::Name}}") or existing /api/assets/, /api/package-image-blobs/, or /api/illustration-images/ paths.`;
const RULES_NO_BOT_ASSETS = `${RULES_BASE} Bot card assets are disabled for this chat; do not reference card assets or /api/package-image-blobs/ paths.`;

const SYNTAX_HEAD = `## Syntax

Put A2UI Express between literal <a2ui> and </a2ui> lines (outside Markdown fences) with one root per block. Define named components or nest inline; arguments can be positional (skip with _) or named. Use "...", multiline """...""", or raw r"""...""" strings.`;

const SYNTAX_TAIL = `Notation: positional order, ? = optional, * = dynamic (literal, $/path, or client fn), Children = [Child]|_template. Every component also accepts optional named weight:num (flex-grow) and look:str (CSS class). Text body/quote and Dialogue text accept simple Markdown. Stack layers later children over its first child. Schedule day/current and Map x/y are 0-based; Calendar dates start at 1.`;

const SYNTAX_LEGACY = `${SYNTAX_HEAD}

State & actions: initialize $/path = value; bind $/path or list-item relative $field ($ = item); repeat children with _template($/items, row); use Event("choose", {route: $/form/route}) and ?required or ?regex("pattern", "error"). formatString interpolates \${/path}.

${SYNTAX_TAIL}`;

const SYNTAX_NATIVE = `${SYNTAX_HEAD}

State & actions: initialize $/path = value; bind $/path or list-item relative $field ($ = item); repeat children with _template($/items, row); use Event("choose", {route: $/form/route}) and ?required, ?length(min, max), or ?numeric(min, max). Optional host-only static actions (no model call): Event("uimori.prefillComposer", {text: "..."}) drafts into the composer, Event("uimori.openPanel", {panel: "work"|"pinned"|"notes"}) opens a host panel. formatString interpolates \${/path}.

${SYNTAX_TAIL}`;

const REFERENCE_DETAILS = `## Reference notes

- Roll limits: sides 2–1000, count 1–20 (integers). Up to 16 pinned slots per chat.
- Reserved host actions (static literal args only, no model call): Event("uimori.prefillComposer", {text: "..."}) fills the composer draft (up to 2,000 chars, never auto-sends); Event("uimori.openPanel", {panel: "work" | "pinned" | "notes"}) opens the directing panel tab.
- CSS interiors: .story-ui-frame-head, .story-ui-frame-body, .story-ui-bubble; up to 4 lowercase look names. Set paper and ink together and keep controls usable in light/dark palettes and reduced motion. @import, @font-face and !important are ignored; CSS url() accepts stored paths only.`;

const SHORT_TAGS: Record<string, string> = {
  DynamicString: 'str*',
  DynamicNumber: 'num*',
  DynamicBoolean: 'bool*',
  DynamicStringList: '[str]*',
  DynamicValue: 'val*',
  DataBinding: 'Bind',
  FunctionCall: 'Fn',
  Child: 'Child',
  ChildList: 'Children',
  Action: 'Action',
  CheckRule: 'Check',
  IconName: 'IconName',
};

const enumKey = (values: readonly string[]) => [...values].sort().join('|');

function isIntSchema(schema: z.ZodType): boolean {
  const raw =
    (schema.def as { checks?: { _zod?: { def?: { check?: string; format?: string } } }[] })
      .checks ?? [];
  return raw.some((item) => {
    const def = item._zod?.def;
    return def?.check === 'number_format' && def.format === 'safeint';
  });
}

function visibleShapeEntries(shape: z.ZodRawShape, omitTrailingCommon: boolean) {
  const entries = Object.entries(shape);
  if (!omitTrailingCommon) return entries;
  if (entries.at(-1)?.[0] === 'look') entries.pop();
  if (entries.at(-1)?.[0] === 'weight') entries.pop();
  return entries;
}

function signatureParameters(
  shape: z.ZodRawShape,
  aliases: Map<string, string>,
  omitTrailingCommon = false
): string {
  return visibleShapeEntries(shape, omitTrailingCommon)
    .map(([name, raw]) => {
      const { inner, optional } = unwrapSchema(raw as z.ZodType);
      return `${name}${optional ? '?' : ''}:${parameterType(inner, aliases)}`;
    })
    .join(', ');
}

function parameterType(schema: z.ZodType, aliases: Map<string, string>): string {
  const { inner } = unwrapSchema(schema);
  const tagName = storyUiSchemaTag(inner);
  if (tagName) return SHORT_TAGS[tagName] ?? tagName;
  const def = inner.def as {
    type: string;
    entries?: Record<string, string>;
    element?: z.ZodType;
    options?: z.ZodType[];
  };
  if (def.type === 'enum' && def.entries) {
    const values = Object.values(def.entries);
    return aliases.get(enumKey(values)) ?? values.join('|');
  }
  if (def.type === 'array' && def.element) {
    return `[${parameterType(def.element, aliases)}]`;
  }
  if (def.type === 'object') {
    return `{${signatureParameters((inner as z.ZodObject<z.ZodRawShape>).shape, aliases)}}`;
  }
  if (def.type === 'union' && def.options) {
    return def.options.map((part) => parameterType(part, aliases)).join('|');
  }
  if (def.type === 'number') return isIntSchema(inner) ? 'int' : 'num';
  if (def.type === 'string') return 'str';
  if (def.type === 'boolean') return 'bool';
  return 'any';
}

const PROMPT_OMITTED_FUNCTIONS = new Set(['formatNumber', 'regex']);

function reference(includePurposes: boolean, allowRegex = true): string {
  const aliasDefs: [string, readonly string[]][] = [
    ['Tone', storyUiTones],
    ['Accent', storyUiAccents],
    ['Surface', storyUiSurfaces],
    ['FrameStyle', storyUiFigureFrames],
    [
      'Justify',
      ['start', 'center', 'end', 'spaceBetween', 'spaceAround', 'spaceEvenly', 'stretch'],
    ],
    ['Align', ['start', 'center', 'end', 'stretch']],
    ['IconName', storyUiIconNames],
  ];
  const aliases = new Map<string, string>(
    aliasDefs.map(([name, values]) => [enumKey(values), name])
  );
  const functions = [...storyUiCatalog.functions.values()].filter(
    (fn) =>
      (allowRegex || !STORY_UI_LEGACY_ONLY_FUNCTIONS.has(fn.name)) &&
      (includePurposes || !PROMPT_OMITTED_FUNCTIONS.has(fn.name))
  );
  return [
    allowRegex ? SYNTAX_LEGACY : SYNTAX_NATIVE,
    ...aliasDefs.map(([name, values]) => `${name} = ${values.join('|')}`),
    ...[...storyUiCatalog.components.values()]
      .filter((entry) => includePurposes || !entry.authoredOnly)
      .map((entry) => {
        const sig = `${entry.name}(${signatureParameters(entry.schema.shape, aliases, true)})`;
        return includePurposes && entry.purpose ? `${sig} ${entry.purpose}` : sig;
      }),
    'Client functions',
    ...functions.map((fn) => `${fn.name}(${signatureParameters(fn.argsSchema.shape, aliases)})`),
  ].join('\n');
}

const promptCache = new Map<string, string>();
export function storyUiPrompt(options?: { botAssets?: boolean; allowRegex?: boolean }): string {
  const botAssets = options?.botAssets !== false;
  const allowRegex = options?.allowRegex !== false;
  const key = `${botAssets ? '1' : '0'}:${allowRegex ? '1' : '0'}`;
  let cached = promptCache.get(key);
  if (cached === undefined) {
    cached = [
      GUIDANCE,
      reference(false, allowRegex),
      EXAMPLES,
      botAssets ? RULES : RULES_NO_BOT_ASSETS,
    ].join('\n\n');
    promptCache.set(key, cached);
  }
  return cached;
}

let fullReference: string | undefined;
export function storyUiReference(): string {
  return (fullReference ??= [GUIDANCE, reference(true), EXAMPLES, RULES, REFERENCE_DETAILS].join(
    '\n\n'
  ));
}

type ResolveImage = (name: string) => string | undefined;
type IsImageUrlAllowed = (url: string) => boolean;

function sanitizeDataModelImageUrls(
  value: unknown,
  isImageUrlAllowed: IsImageUrlAllowed
): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    if (isStoryUiImageUrl(value) && !isImageUrlAllowed(value)) {
      return { value: '', changed: true };
    }
    return { value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const sanitized = sanitizeDataModelImageUrls(item, isImageUrlAllowed);
      if (sanitized.changed) changed = true;
      return sanitized.value;
    });
    return changed ? { value: next, changed: true } : { value, changed: false };
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const sanitized = sanitizeDataModelImageUrls(v, isImageUrlAllowed);
      if (sanitized.changed) changed = true;
      next[k] = sanitized.value;
    }
    return changed ? { value: next, changed: true } : { value, changed: false };
  }
  return { value, changed: false };
}

export function sanitizeStoryUiMessagesImageUrls(
  messages: StoryUiMessage[],
  isImageUrlAllowed?: IsImageUrlAllowed
): { messages: StoryUiMessage[]; changed: boolean } {
  if (!isImageUrlAllowed || !messages.length) return { messages, changed: false };
  const surface = messages[0]?.createSurface;
  if (!surface) return { messages, changed: false };
  let changed = false;
  let bound = false;
  const nextComponents = surface.components.map((component) => {
    let compChanged = false;
    let nextComp: StoryUiComponentRecord | undefined;
    const ensureCopy = () => {
      if (!nextComp) nextComp = { ...component };
      compChanged = true;
      changed = true;
      return nextComp;
    };
    const topKey = storyUiImageKeys[component.component];
    if (topKey) {
      const val = component[topKey];
      if (val && typeof val === 'object') {
        bound = true;
      } else if (typeof val === 'string' && isStoryUiImageUrl(val) && !isImageUrlAllowed(val)) {
        ensureCopy()[topKey] = '';
      }
    }
    for (const [listKey, itemKey] of Object.entries(storyUiNestedImageKeys)) {
      const items = component[listKey];
      if (!Array.isArray(items)) continue;
      let listChanged = false;
      const nextItems = items.map((item) => {
        if (!item || typeof item !== 'object') return item;
        const nested = (item as Record<string, unknown>)[itemKey];
        if (nested && typeof nested === 'object') {
          bound = true;
          return item;
        }
        if (typeof nested === 'string' && isStoryUiImageUrl(nested) && !isImageUrlAllowed(nested)) {
          listChanged = true;
          return { ...(item as Record<string, unknown>), [itemKey]: '' };
        }
        return item;
      });
      if (listChanged) {
        ensureCopy()[listKey] = nextItems;
      }
    }
    return compChanged && nextComp ? nextComp : component;
  });
  let nextDataModel = surface.dataModel;
  if (bound && surface.dataModel !== undefined) {
    const sanitizedData = sanitizeDataModelImageUrls(surface.dataModel, isImageUrlAllowed);
    if (sanitizedData.changed) {
      nextDataModel = sanitizedData.value as typeof surface.dataModel;
      changed = true;
    }
  }
  if (!changed) return { messages, changed: false };
  const nextMessages: StoryUiMessage[] = [
    {
      ...messages[0]!,
      createSurface: {
        ...surface,
        components: nextComponents,
        ...(nextDataModel !== undefined ? { dataModel: nextDataModel } : {}),
      },
    },
    ...messages.slice(1),
  ];
  return { messages: nextMessages, changed: true };
}

function filterAllowedImageUrls(
  imageUrls: Record<string, string> | undefined,
  isImageUrlAllowed?: IsImageUrlAllowed
): { imageUrls: Record<string, string> | undefined; changed: boolean } {
  if (!imageUrls || !isImageUrlAllowed) return { imageUrls, changed: false };
  let changed = false;
  const entries: [string, string][] = [];
  for (const [name, url] of Object.entries(imageUrls)) {
    if (isStoryUiImageUrl(url) && isImageUrlAllowed(url)) {
      entries.push([name, url]);
    } else {
      changed = true;
    }
  }
  if (!changed) return { imageUrls, changed: false };
  return { imageUrls: entries.length ? Object.fromEntries(entries) : undefined, changed: true };
}

export function sanitizeStoryUiSegmentImages<
  T extends { messages: StoryUiMessage[]; imageUrls?: Record<string, string> },
>(segment: T, isImageUrlAllowed?: IsImageUrlAllowed): T {
  if (!isImageUrlAllowed) return segment;
  const sanitizedMessages = sanitizeStoryUiMessagesImageUrls(segment.messages, isImageUrlAllowed);
  const sanitizedUrls = filterAllowedImageUrls(segment.imageUrls, isImageUrlAllowed);
  if (!sanitizedMessages.changed && !sanitizedUrls.changed) return segment;
  const { imageUrls: _oldUrls, ...rest } = segment;
  return {
    ...rest,
    messages: sanitizedMessages.messages,
    ...(sanitizedUrls.imageUrls ? { imageUrls: sanitizedUrls.imageUrls } : {}),
  } as T;
}

function pinnedImageUrls(
  messages: StoryUiMessage[],
  resolveImage: ResolveImage,
  isImageUrlAllowed?: IsImageUrlAllowed
) {
  const { components, dataModel } = messages[0].createSurface;
  const names = new Set<string>();
  function collect(value: unknown) {
    if (value && typeof value === 'object') {
      for (const child of Object.values(value)) collect(child);
    } else {
      const name = storyUiImageName(value);
      if (name) names.add(name);
    }
  }
  let bound = false;
  for (const component of components) {
    const value = component[storyUiImageKeys[component.component]];
    if (value && typeof value === 'object') bound = true;
    else collect(value);
    for (const [list, key] of Object.entries(storyUiNestedImageKeys)) {
      const items = component[list];
      if (Array.isArray(items))
        for (const item of items) {
          if (item && typeof item === 'object') {
            const nested = (item as Record<string, unknown>)[key];
            if (nested && typeof nested === 'object') bound = true;
            else collect(nested);
          }
        }
    }
  }
  if (bound) collect(dataModel);
  const entries: [string, string][] = [];
  for (const name of names) {
    const url = resolveImage(name);
    if (isStoryUiImageUrl(url) && (!isImageUrlAllowed || isImageUrlAllowed(url))) {
      entries.push([name, url]);
    }
  }
  return entries.length ? Object.fromEntries(entries) : undefined;
}

const CBS_HINT_RE = /\{\{|\{#|<(?:user|char|bot)>|[\uE9b8-\uE9bf]/iu;

function unescapeA2uiString(raw: string): string {
  return raw.replace(/\\([\s\S])/gu, (match, char: string) => {
    switch (char) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case '\\':
        return '\\';
      case '"':
        return '"';
      default:
        return match;
    }
  });
}

function escapeA2uiString(value: string, triple: boolean): string {
  const escaped = value.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"');
  if (triple) return escaped.replace(/\r/gu, '\\r');
  return escaped.replace(/\n/gu, '\\n').replace(/\r/gu, '\\r').replace(/\t/gu, '\\t');
}

export function resolveStoryUiCbsInBlock(
  block: string,
  evaluate: (value: string) => string
): string {
  if (!CBS_HINT_RE.test(block)) return block;
  const openEnd = block.indexOf('>');
  const closeStart = block.lastIndexOf('</a2ui>');
  if (openEnd < 0 || closeStart <= openEnd) return block;
  const body = block.slice(openEnd + 1, closeStart);
  const n = body.length;
  let out = '';
  let last = 0;
  let i = 0;
  while (i < n) {
    const ch = body[i]!;
    if (body.startsWith('//', i) || ch === '#' || body.startsWith('--', i)) {
      const nl = body.indexOf('\n', i);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    if (body.startsWith('/*', i)) {
      const end = body.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (
      (ch === 'r' || ch === 'R') &&
      i + 1 < n &&
      body[i + 1] === '"' &&
      (i === 0 || !/[a-zA-Z0-9_]/u.test(body[i - 1]!))
    ) {
      const qPos = i + 1;
      const triple = body.startsWith('"""', qPos);
      let j = qPos + (triple ? 3 : 1);
      while (j < n) {
        if (triple && body.startsWith('"""', j)) {
          j += 3;
          break;
        }
        if (!triple && body[j] === '"') {
          j += 1;
          break;
        }
        j += 1;
      }
      i = j;
      continue;
    }
    if (ch === '"') {
      const start = i;
      const triple = body.startsWith('"""', i);
      const quoteLen = triple ? 3 : 1;
      let j = i + quoteLen;
      let closed = false;
      while (j < n) {
        if (body[j] === '\\') {
          j += 2;
          continue;
        }
        if (triple && body.startsWith('"""', j)) {
          closed = true;
          break;
        }
        if (!triple && body[j] === '"') {
          closed = true;
          break;
        }
        j += 1;
      }
      if (!closed) break;
      const innerRaw = body.slice(start + quoteLen, j);
      const tokenEnd = j + quoteLen;
      const unescaped = unescapeA2uiString(innerRaw);
      if (!storyUiImageName(unescaped) && CBS_HINT_RE.test(unescaped)) {
        try {
          const evaluated = evaluate(unescaped);
          if (evaluated !== unescaped) {
            const quote = triple ? '"""' : '"';
            out += body.slice(last, start);
            out += `${quote}${escapeA2uiString(evaluated, triple)}${quote}`;
            last = tokenEnd;
          }
        } catch {}
      }
      i = tokenEnd;
      continue;
    }
    i += 1;
  }
  if (last === 0) return block;
  out += body.slice(last);
  return `${block.slice(0, openEnd + 1)}${out}${block.slice(closeStart)}`;
}

export function maskStoryUiForRisuDisplay(text: string): {
  masked: string;
  tokenPrefix?: string;
  count: number;
} {
  const storySegments = parseStoryUi(text).filter((part) => part.kind !== 'prose');
  if (!storySegments.length) return { masked: text, count: 0 };
  let nonce = 0;
  let tokenPrefix: string;
  do {
    const hash = createHash('sha256')
      .update(`${text.length}:${nonce++}`)
      .digest('hex')
      .slice(0, 8)
      .toUpperCase();
    tokenPrefix = `UIMORISTORYUI${hash}I`;
  } while (text.includes(tokenPrefix));
  let masked = text;
  for (let ordinal = storySegments.length - 1; ordinal >= 0; ordinal--) {
    const part = storySegments[ordinal]!;
    masked =
      masked.slice(0, part.start) + `\n\n${tokenPrefix}${ordinal}END\n\n` + masked.slice(part.end);
  }
  return { masked, tokenPrefix, count: storySegments.length };
}

export function compileNativeWorkStarterPins(
  starterPins: readonly string[],
  options?: {
    resolveImage?: ResolveImage;
    isImageUrlAllowed?: IsImageUrlAllowed;
    lenient?: boolean;
  }
): StarterStoryUiPin[] {
  const buildPin = (
    slot: string,
    expression: string,
    messages: StoryUiMessage[]
  ): StarterStoryUiPin => {
    const sanitizedMessages = sanitizeStoryUiMessagesImageUrls(
      messages,
      options?.isImageUrlAllowed
    ).messages;
    const imageUrls =
      options?.resolveImage &&
      pinnedImageUrls(sanitizedMessages, options.resolveImage, options.isImageUrlAllowed);
    return {
      slot,
      segment: {
        kind: 'ui',
        id: `starter-${slot}`,
        start: 0,
        end: expression.length,
        expression,
        messages: sanitizedMessages,
        ...(imageUrls ? { imageUrls } : {}),
        surfaceId: sanitizedMessages[0]!.createSurface.surfaceId,
      },
    };
  };
  if (options?.lenient) {
    const out: StarterStoryUiPin[] = [];
    const seen = new Set<string>();
    for (const raw of starterPins.slice(0, NATIVE_WORK_STARTER_PINS_MAX)) {
      try {
        const [item] = validateNativeWorkStarterPins([raw], 1);
        if (!item || seen.has(item.slot)) continue;
        seen.add(item.slot);
        out.push(buildPin(item.slot, item.expression, item.messages));
      } catch {
        // Ignore legacy/corrupt starter pins during live board reads.
      }
    }
    return out;
  }
  return validateNativeWorkStarterPins(starterPins, NATIVE_WORK_STARTER_PINS_MAX).map(
    ({ slot, expression, messages }) => buildPin(slot, expression, messages)
  );
}

export function normalizeStoryUiOutput(
  text: string,
  resolveImage?: ResolveImage,
  options?: { allowRegex?: boolean; isImageUrlAllowed?: IsImageUrlAllowed }
): string {
  return compileStoryUiBlocks(text, {
    resolveImage,
    ...(options?.allowRegex === undefined ? {} : { allowRegex: options.allowRegex }),
    ...(options?.isImageUrlAllowed ? { isImageUrlAllowed: options.isImageUrlAllowed } : {}),
  }).text;
}

const storedFence = (value: unknown): value is StoryUiMessage[] => Array.isArray(value);

export function compileStoryUiBlocks(
  text: string,
  options: {
    resolveImage?: ResolveImage;
    isImageUrlAllowed?: IsImageUrlAllowed;
    previousText?: string;
    resolveCbs?: (value: string) => string;
    allowRegex?: boolean;
  } = {}
): { text: string; failures: string[] } {
  const allowRegex = options.allowRegex;
  const isImageUrlAllowed = options.isImageUrlAllowed;
  const stored = new Map<string, string>();
  const storedFences = new Set<string>();
  if (options.previousText)
    for (const segment of scanStoryUi(options.previousText, storedFence))
      if (segment.kind === 'ui') {
        const rawFence = options.previousText.slice(segment.start, segment.end);
        stored.set(segment.expression, rawFence);
        storedFences.add(rawFence);
      }
  const sanitizeStoredFence = (rawFence: string): string => {
    if (!isImageUrlAllowed) return rawFence;
    const scanned = scanStoryUi(rawFence, storedFence);
    const seg = scanned.length === 1 ? scanned[0] : undefined;
    if (!seg || seg.kind !== 'ui') return rawFence;
    const sanitizedMessages = sanitizeStoryUiMessagesImageUrls(seg.messages, isImageUrlAllowed);
    const sanitizedUrls = filterAllowedImageUrls(seg.imageUrls, isImageUrlAllowed);
    if (!sanitizedMessages.changed && !sanitizedUrls.changed) return rawFence;
    return encodeStoryUi(seg.expression, sanitizedMessages.messages, sanitizedUrls.imageUrls);
  };
  const failures: string[] = [];
  const compiled = parseStoryUi(text)
    .map((segment) => {
      const raw = text.slice(segment.start, segment.end);
      if (segment.kind === 'ui') {
        if (allowRegex === false && !storedFences.has(raw)) {
          const problem = storyUiMessagesProblem(segment.messages, { allowRegex: false });
          if (problem) {
            failures.push(problem);
            return segment.expression;
          }
        }
        return sanitizeStoredFence(raw);
      }
      if (segment.kind !== 'invalid' || !segment.text.startsWith('<a2ui>')) return raw;
      const before = segment.start > 0 && !/[\r\n]/.test(text[segment.start - 1]) ? '\n' : '';
      const after = segment.end < text.length && !/[\r\n]/.test(text[segment.end]) ? '\n' : '';
      const blockText = options.resolveCbs
        ? resolveStoryUiCbsInBlock(segment.text, options.resolveCbs)
        : segment.text;
      const fence = stored.get(blockText);
      if (fence) return `${before}${sanitizeStoredFence(fence)}${after}`;
      if (blockText.length > 100_000) {
        failures.push('The block is longer than 100,000 characters.');
        return blockText;
      }
      try {
        const compiledMessages = compileStoryUiExpress(
          blockText,
          allowRegex === undefined ? undefined : { allowRegex }
        );
        const problem = storyUiMessagesProblem(
          compiledMessages,
          allowRegex === undefined ? undefined : { allowRegex }
        );
        if (problem) {
          failures.push(problem);
          return blockText;
        }
        const messages = sanitizeStoryUiMessagesImageUrls(
          compiledMessages,
          isImageUrlAllowed
        ).messages;
        const imageUrls =
          options.resolveImage &&
          pinnedImageUrls(messages, options.resolveImage, isImageUrlAllowed);
        return `${before}${encodeStoryUi(blockText, messages, imageUrls)}${after}`;
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
        return blockText;
      }
    })
    .join('');
  return { text: compiled, failures };
}
