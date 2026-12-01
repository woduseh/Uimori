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
root = Frame(sheet, "상태창", "레벨 12 · 견습 기사", kind="system", accent="violet")
sheet = Column([
  Gauge("체력", 64, 0, 120, tone="danger"),
  Grid([Stat("근력", 14), Stat("민첩", 9, "-2 부상")], columns=2),
  Timeline([{title: "성문 통과", state: "done"}, {title: "길드장 면담", state: "current"}], "의뢰 진행"),
  Button(Text("기척을 숨긴다 (은신 판정)"), action=Event("roll", {sides: 20, count: 1})),
  Button(Text("검을 뽑는다"), action=Event("draw_sword"))
])
</a2ui>`;

const RULES = `## Guidelines

- Choices & rolls: offer end-of-scene choices via Button + Event with distinct action names or context. For dice use Event("roll", {sides: 20, count: 1}); the host rolls once and records results.
- Style: set $/_uimori/style to ${storyUiStyles.join(', ')} or a theme: ID from storyUi.themeChoices (user and bot themes take priority).
- Pinned boards: for persistent boards (status, party, inventory, relations), set $/_uimori/pin = "slot" (short lowercase name). Latest pins stay in storyUi.pinned; rewrite a pinned block only when its state changes.
- Custom CSS & images: style a block with $/_uimori/css = r"""& { --story-paper: #141722; --story-ink: white; color-scheme: dark; } .look-seal { border-radius: 50%; }""" (& = root, .story-ui-<component>, look="seal" -> .look-seal; --story-paper/surface/ink/muted/border/accent/accent-ink/accent-text/radius/font/display). For images, use known card assets ("{{img::Name}}") or existing /api/assets/, /api/package-image-blobs/, or /api/illustration-images/ paths.`;

const SYNTAX = `## Syntax

Put A2UI Express between literal <a2ui> and </a2ui> lines (outside Markdown fences) with one root per block. Define named components or nest inline; arguments can be positional (skip with _) or named. Use "...", multiline """...""", or raw r"""...""" strings, and RFC 3339 timestamps for date-time inputs.

State & actions: initialize $/path = value; bind $/path or list-item relative $field ($ = item); repeat children with _template($/items, row); use Event("choose", {route: $/form/route}) and ?required or ?regex("pattern", "error"). formatDate uses Unicode TR35; formatString interpolates \${/path}.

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

const PROMPT_OMITTED_FUNCTIONS = new Set([
  'email',
  'formatCurrency',
  'formatNumber',
  'formatDate',
  'pluralize',
  'regex',
]);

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

export function normalizeStoryUiOutput(text: string, resolveImage?: ResolveImage): string {
  return compileStoryUiBlocks(text, { resolveImage }).text;
}

const storedFence = (value: unknown): value is StoryUiMessage[] => Array.isArray(value);

export function compileStoryUiBlocks(
  text: string,
  options: { resolveImage?: ResolveImage; previousText?: string } = {}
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
      const fence = stored.get(segment.text);
      if (fence) return `${before}${fence}${after}`;
      if (segment.text.length > 100_000) {
        failures.push('The block is longer than 100,000 characters.');
        return segment.text;
      }
      try {
        const messages = compileStoryUiExpress(segment.text);
        const problem = storyUiMessagesProblem(messages);
        if (problem) {
          failures.push(problem);
          return segment.text;
        }
        const imageUrls = options.resolveImage && pinnedImageUrls(messages, options.resolveImage);
        return `${before}${encodeStoryUi(segment.text, messages, imageUrls)}${after}`;
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
        return segment.text;
      }
    })
    .join('');
  return { text: compiled, failures };
}
