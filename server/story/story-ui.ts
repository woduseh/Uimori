import { createHash } from 'node:crypto';
import type { z } from 'zod';
import {
  storyUiAccents,
  storyUiCatalog,
  storyUiIconNames,
  storyUiImageKeys,
  storyUiNestedImageKeys,
  storyUiSchemaTag,
  storyUiSurfaces,
  storyUiTones,
  unwrapSchema,
} from '#story-ui';
import { compileStoryUiExpress } from '#story-ui';
import { scanStoryUi } from '#story-ui/scan';
import { storyUiStyles } from '#story-ui/scan';
import {
  encodeStoryUi,
  isStoryUiImageUrl,
  parseStoryUi,
  storyUiImageName,
  type StoryUiMessage,
  storyUiMessagesProblem,
} from '#story-ui';

const GUIDANCE = `# Story interface

Story UI is enabled. Render in-world artifacts (chats, posts, documents, status boards, choices/dice) with <a2ui>...</a2ui> blocks at the moment characters encounter them, matching Frame kind to the medium. Keep ordinary narrative in prose without repeating UI wording or adding routine scene recaps.`;

const EXAMPLES = `## Examples

Form reference only; write in the story's language.

<a2ui>
root = Frame(chat, "한서윤", kind="app", accent="amber")
chat = Column([
  Message("어디야", "한서윤", "23:41"),
  Message("집 앞인데 왜", side="right", time="23:42", status="1")
])
</a2ui>

<a2ui>
$/_uimori/style = "fantasy"
$/_uimori/pin = "status"
root = Frame(sheet, "Status", "Lv. 12 · Apprentice Knight", kind="system", accent="violet")
sheet = Column([
  Gauge("HP", 64, 0, 120, tone="danger"),
  Grid([Stat("STR", 14), Stat("AGI", 9, "-2 injured")], columns=2),
  Timeline([{title: "Passed the gate", state: "done"}, {title: "Meet the guildmaster", state: "current"}], "Quest Progress"),
  Button(Text("Hide your presence (Stealth check)"), action=Event("roll", {sides: 20, count: 1})),
  Button(Text("Draw your sword"), action=Event("draw_sword"))
])
</a2ui>`;

const RULES = `## Guidelines

- Choices & rolls: offer end-of-scene choices via Button + Event with distinct action names or context. For dice use Event("roll", {sides: 20, count: 1}); the host rolls once and records results.
- Style: set $/_uimori/style to ${storyUiStyles.join(', ')} or a theme: ID from storyUi.themeChoices (user and bot themes take priority).
- Pinned boards: for persistent boards (status, party, inventory, relations), set $/_uimori/pin = "slot" (short lowercase name). Latest pins stay in storyUi.pinned; rewrite a pinned block only when its state changes.
- Custom CSS & images: style a block with $/_uimori/css = r"""& { --story-paper: #141722; --story-ink: white; color-scheme: dark; } .look-seal { border-radius: 50%; }""" (& = root, .story-ui-<component>, look="seal" -> .look-seal; --story-paper/surface/ink/muted/border/accent/accent-ink/accent-text/radius/font/display). For images, use known card assets ("{{img::Name}}") or existing /api/assets/, /api/package-image-blobs/, or /api/illustration-images/ paths.`;

const SYNTAX = `## Syntax

Put A2UI Express between literal <a2ui> and </a2ui> lines (outside Markdown fences) with one root per block. Define named components or nest inline; arguments can be positional (skip with _) or named. Use "...", multiline """...""", or raw r"""...""" strings.

State & actions: initialize $/path = value; bind $/path or list-item relative $field ($ = item); repeat children with _template($/items, row); use Event("choose", {route: $/form/route}) and ?required or ?regex("pattern", "error"). formatString interpolates \${/path}.

Notation: positional order, ? = optional, * = dynamic (literal, $/path, or client fn), Children = [Child]|_template. Every component also accepts optional named weight:num (flex-grow) and look:str (CSS class). Text body/quote and Dialogue text accept simple Markdown. Stack layers later children over its first child. Schedule day/current and Map x/y are 0-based; Calendar dates start at 1.`;

const REFERENCE_DETAILS = `## Reference notes

- Roll limits: sides 2–1000, count 1–20 (integers). Up to 16 pinned slots per chat.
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

function reference(includePurposes: boolean): string {
  const aliasDefs: [string, readonly string[]][] = [
    ['Tone', storyUiTones],
    ['Accent', storyUiAccents],
    ['Surface', storyUiSurfaces],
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
    (fn) => includePurposes || !PROMPT_OMITTED_FUNCTIONS.has(fn.name)
  );
  return [
    SYNTAX,
    ...aliasDefs.map(([name, values]) => `${name} = ${values.join('|')}`),
    ...[...storyUiCatalog.components.values()].map((entry) => {
      const sig = `${entry.name}(${signatureParameters(entry.schema.shape, aliases, true)})`;
      return includePurposes && entry.purpose ? `${sig} ${entry.purpose}` : sig;
    }),
    'Client functions',
    ...functions.map((fn) => `${fn.name}(${signatureParameters(fn.argsSchema.shape, aliases)})`),
  ].join('\n');
}

let prompt: string | undefined;
export function storyUiPrompt(): string {
  return (prompt ??= [GUIDANCE, reference(false), EXAMPLES, RULES].join('\n\n'));
}

let fullReference: string | undefined;
export function storyUiReference(): string {
  return (fullReference ??= [GUIDANCE, reference(true), EXAMPLES, RULES, REFERENCE_DETAILS].join(
    '\n\n'
  ));
}

type ResolveImage = (name: string) => string | undefined;

function pinnedImageUrls(messages: StoryUiMessage[], resolveImage: ResolveImage) {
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
        for (const item of items)
          if (item && typeof item === 'object') collect((item as Record<string, unknown>)[key]);
    }
  }
  if (bound) collect(dataModel);
  const entries: [string, string][] = [];
  for (const name of names) {
    const url = resolveImage(name);
    if (isStoryUiImageUrl(url)) entries.push([name, url]);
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

export function normalizeStoryUiOutput(text: string, resolveImage?: ResolveImage): string {
  return compileStoryUiBlocks(text, { resolveImage }).text;
}

const storedFence = (value: unknown): value is StoryUiMessage[] => Array.isArray(value);

export function compileStoryUiBlocks(
  text: string,
  options: {
    resolveImage?: ResolveImage;
    previousText?: string;
    resolveCbs?: (value: string) => string;
  } = {}
): { text: string; failures: string[] } {
  const stored = new Map<string, string>();
  if (options.previousText)
    for (const segment of scanStoryUi(options.previousText, storedFence))
      if (segment.kind === 'ui')
        stored.set(segment.expression, options.previousText.slice(segment.start, segment.end));
  const failures: string[] = [];
  const compiled = parseStoryUi(text)
    .map((segment) => {
      if (segment.kind !== 'invalid' || !segment.text.startsWith('<a2ui>'))
        return text.slice(segment.start, segment.end);
      const before = segment.start > 0 && !/[\r\n]/.test(text[segment.start - 1]) ? '\n' : '';
      const after = segment.end < text.length && !/[\r\n]/.test(text[segment.end]) ? '\n' : '';
      const blockText = options.resolveCbs
        ? resolveStoryUiCbsInBlock(segment.text, options.resolveCbs)
        : segment.text;
      const fence = stored.get(blockText);
      if (fence) return `${before}${fence}${after}`;
      if (blockText.length > 100_000) {
        failures.push('The block is longer than 100,000 characters.');
        return blockText;
      }
      try {
        const messages = compileStoryUiExpress(blockText);
        const problem = storyUiMessagesProblem(messages);
        if (problem) {
          failures.push(problem);
          return blockText;
        }
        const imageUrls = options.resolveImage && pinnedImageUrls(messages, options.resolveImage);
        return `${before}${encodeStoryUi(blockText, messages, imageUrls)}${after}`;
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
        return blockText;
      }
    })
    .join('');
  return { text: compiled, failures };
}
