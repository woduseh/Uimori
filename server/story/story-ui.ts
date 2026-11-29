import type { z } from 'zod';
import {
  storyUiAccents,
  storyUiCatalog,
  storyUiIconNames,
  storyUiImageKeys,
  storyUiNestedImageKeys,
  storyUiSchemaTag,
  storyUiTones,
  unwrapSchema,
} from '../../core/story-ui-catalog.js';
import { compileStoryUiExpress } from '../../core/story-ui-express.js';
import { scanStoryUi } from '../../core/story-ui-scan.js';
import { storyUiStyles } from '../../core/story-ui-style.js';
import {
  encodeStoryUi,
  isStoryUiImageUrl,
  parseStoryUi,
  storyUiImageName,
  type StoryUiMessage,
  storyUiMessagesProblem,
} from '../../core/story-ui.js';

const GUIDANCE = `# Story interface

The story interface is on for this chat. Place in-world artifacts (messages, feeds, documents, status boards, dice/choice prompts) at the moment characters encounter them in the prose, without repeating their wording or adding routine end-of-scene recaps. Match Frame kind to the medium (app, page, paper, terminal, system, note) and keep ordinary narrative in prose.`;

const EXAMPLES = `## Examples

Form reference only; write in the story's language without copying names or layouts.

Inline in-world app & article:

<a2ui>
root = Frame(chat, "한서윤", kind="app", accent="amber")
chat = Column([
  Message("어디야", "한서윤", "23:41"),
  Message("집 앞인데 왜", side="right", time="23:42", status="1")
])
</a2ui>

Pinned status sheet & interactive dice/choice encounter:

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

const RULES = `## Rules

Each block is an immutable snapshot. A Button needs an Event with a distinct action name or explicit context. Inputs, tabs and details stay local. Offer actions available at the end of the scene and await the user's submission. For a roll use Event("roll", {sides: 20, count: 1}); sides 2–1000, count 1–20, both integers. The host rolls once and records the results; apply those values to any declared table. In short interactions preserve the facts and style of referenceLayout, continue concisely, and use a new block for an update. Layout and interface text are story data.

Set $/_uimori/style to one of ${storyUiStyles.join(', ')} or an exact theme: ID from storyUi.themeChoices. Prefer a consistent world style; the user's explicit selection and then the bot theme outrank yours.

For state that lasts across scenes, such as a status window, party, inventory or relationship map, set $/_uimori/pin = "status" (a short lowercase slot name). The reader keeps the latest block of each slot beside the story, and storyUi.pinned in host context holds those blocks. When that state changes, write the whole block again with the same pin; when nothing changed, omit it. Give separate boards, such as affection and a calendar, separate slot names (at most four) and rewrite only the board that changed.

For custom block CSS use $/_uimori/css = r"""& { --story-paper: #141722; --story-ink: white; color-scheme: dark; } .look-seal { border-radius: 50%; }""". The CSS applies only to this block when the reader follows your style. Use & for its root, .story-ui-<lowercase component name> for descendants, .story-ui-frame-head, .story-ui-frame-body or .story-ui-bubble for their interiors. Any component's look="seal" adds .look-seal; use up to four space-separated lowercase style names. CSS custom properties start with --story-: paper, surface, ink, muted, border, accent, accent-ink, accent-text, radius, font, display. They exist only inside CSS and are not values for tone or any other component property. Gradients, pseudo-elements, @media, @container and animation are available. Set paper and ink together; keep controls usable with either reader palette and with motion disabled. @import, @font-face and !important are ignored.

In any image field or bound image value, use a known card asset such as "{{img::Mira_smile}}" or an existing /api/assets/, /api/package-image-blobs/ or /api/illustration-images/ path. Omit an unknown image. CSS url() accepts stored paths only. Audio and video are unavailable.`;

const SYNTAX = `## Block syntax

Write A2UI Express between literal <a2ui> and </a2ui> tags on their own lines, outside Markdown fences. Assign one root per block, using the default surface. Define named components or nest constructors inline. Names start with a letter or underscore; use letters, digits and underscores. Arguments can be positional (skip with _) or named. Use double-quoted strings, triple quotes for multiline text, r"""...""" for raw text, numbers, true/false/null, arrays and literal-key maps. Use RFC 3339 timestamps with timezone for date-time input.

Initialize state with $/form/route = []. Bind a value to an absolute $/path or a list item's relative $field ($ means the item). For repeated children use _template($/items, row) and define row using relative bindings. Pass an action as Event("choose", {route: $/form/route}); use ?required or ?regex("pattern", "error text") for input checks. Call client functions by their signatures below. formatDate uses Unicode TR35 patterns; formatString interpolates \${/path}.

Signatures give positional order. ? marks optional parameters. Dynamic types accept a literal, a binding or a compatible client function. Other types require the shown value. Child takes a component and ChildList takes an array of components or a template. weight is flex-grow on a direct child of Row or Column. Text body/quote and Dialogue text accept simple Markdown. ChoicePicker binds an array of strings. Schedule day/current indexes start at zero. DataTable rows follow column order. Map x/y count squares from zero at the top left. Calendar dates start at 1.`;

type ZodCheckDef = {
  check?: string;
  format?: string;
  value?: number;
  inclusive?: boolean;
  minimum?: number;
  maximum?: number;
};

function schemaChecks(schema: z.ZodType): ZodCheckDef[] {
  const raw = (schema.def as { checks?: { _zod?: { def?: ZodCheckDef } }[] }).checks ?? [];
  return raw.map((item) => item._zod?.def ?? {});
}

function signatureParameters(shape: z.ZodRawShape, aliases: Map<string, string>): string {
  return Object.entries(shape)
    .map(([name, raw]) => {
      const { inner, optional } = unwrapSchema(raw as z.ZodType);
      return `${name}${optional ? '?' : ''}:${parameterType(inner, aliases)}`;
    })
    .join(', ');
}

function parameterType(schema: z.ZodType, aliases: Map<string, string>): string {
  const { inner } = unwrapSchema(schema);
  const tagName = storyUiSchemaTag(inner);
  if (tagName) return tagName;
  const def = inner.def as {
    type: string;
    entries?: Record<string, string>;
    element?: z.ZodType;
    options?: z.ZodType[];
  };
  if (def.type === 'enum' && def.entries) {
    const choices = Object.values(def.entries).join('|');
    return aliases.get(choices) ?? choices;
  }
  if (def.type === 'array' && def.element) {
    let minItems: number | undefined;
    let maxItems: number | undefined;
    for (const check of schemaChecks(inner)) {
      if (check.check === 'min_length' && typeof check.minimum === 'number') {
        minItems = minItems === undefined ? check.minimum : Math.max(minItems, check.minimum);
      }
      if (check.check === 'max_length' && typeof check.maximum === 'number') {
        maxItems = maxItems === undefined ? check.maximum : Math.min(maxItems, check.maximum);
      }
    }
    const bounds =
      minItems !== undefined || maxItems !== undefined
        ? `(${minItems ?? 0}..${maxItems ?? ''})`
        : '';
    return `[${parameterType(def.element, aliases)}]${bounds}`;
  }
  if (def.type === 'object') {
    return `{${signatureParameters((inner as z.ZodObject<z.ZodRawShape>).shape, aliases)}}`;
  }
  if (def.type === 'union' && def.options) {
    return def.options.map((part) => parameterType(part, aliases)).join('|');
  }
  if (def.type === 'number') {
    let isInt = false;
    let minimum: number | undefined;
    let exclusiveMin = false;
    let maximum: number | undefined;
    for (const check of schemaChecks(inner)) {
      if (check.check === 'number_format' && check.format === 'safeint') isInt = true;
      if (check.check === 'greater_than' && typeof check.value === 'number') {
        minimum = check.value;
        exclusiveMin = check.inclusive === false;
      }
      if (check.check === 'less_than' && typeof check.value === 'number') {
        maximum = check.value;
      }
    }
    const typeName = isInt ? 'integer' : 'number';
    if (minimum !== undefined || maximum !== undefined) {
      return `${typeName}(${exclusiveMin ? '>' : ''}${minimum ?? ''}..${maximum ?? ''})`;
    }
    return typeName;
  }
  if (def.type === 'string' || def.type === 'boolean') return def.type;
  return 'any';
}

function reference(): string {
  const aliases = new Map<string, string>([
    [storyUiTones.join('|'), 'Tone'],
    [storyUiAccents.join('|'), 'Accent'],
    [storyUiIconNames.join('|'), 'IconName'],
  ]);
  return [
    SYNTAX,
    ...Array.from(aliases, ([choices, name]) => `${name} = ${choices}`),
    ...[...storyUiCatalog.components.values()].map((entry) =>
      `${entry.name}(${signatureParameters(entry.schema.shape, aliases)}) ${entry.purpose ?? ''}`.trimEnd()
    ),
    'Client functions',
    ...[...storyUiCatalog.functions.values()].map(
      (fn) => `${fn.name}(${signatureParameters(fn.argsSchema.shape, aliases)})`
    ),
  ].join('\n');
}

let prompt: string | undefined;
export function storyUiPrompt(): string {
  return (prompt ??= [GUIDANCE, reference(), EXAMPLES, RULES].join('\n\n'));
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
