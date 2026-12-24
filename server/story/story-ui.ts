import { createHash } from 'node:crypto';
import {
  collectStoryUiImageTokenNames,
  encodeStoryUi,
  isStoryUiImageUrl,
  parseStoryUi,
  sanitizeStoryUiMarkupImageUrls,
  STORY_UI_MAX_MARKUP_CHARS,
  storyUiImageName,
  storyUiStyles,
  type StoryUiBlockSegment,
} from '#story-ui';

const GUIDANCE = `# Story UI

Follow the user's requested format and relevant card directions. Otherwise, Story UI is optional: write entirely in prose when prose works best, and embed \`<story-ui>\` only when visual form, media framing, or interaction genuinely enriches the scene. Let the scene end naturally, with or without choices.`;

const PRIMITIVES = `## Core tags (fast, theme-aware, progressively streamed)

Wrap screens in literal \`<story-ui>\`...\`</story-ui>\` (outside Markdown fences). Root attrs: \`style\` (${storyUiStyles.join('|')} or a theme ID from \`storyUi.themeChoices\`), \`pin\` (short lowercase slot like \`status\`). Markdown works inside containers.

- Layout: \`<Frame title? subtitle? kind?="panel|app|page|paper|terminal|system|note" accent? surface? ornament? backdrop?>\`, \`<Card title? surface? accent?>\`, \`<Row justify? align? scroll?>\`, \`<Column>\`, \`<Grid columns?="2|3|4">\`, \`<Divider/>\`
- UI & media: \`<Tabs><Tab title="...">...</Tab></Tabs>\`, \`<Details title="..." open?>\`, \`<Text variant?="body|display|headline|title|label|caption|quote|mono" tone? align?>\`, \`<Badge tone?>\`, \`<Image src="..." caption? frame?="plain|polaroid|editorial|manga|cinema|print|paper" fit?/>\`
- In-world: \`<Message sender? time? side?="left|right|center" status? avatar?>\`, \`<Post title? author? time? tag? meta? avatar? variant?="post|article|comment">\`, \`<Notice title? tone?>\`, \`<KeyValue title?><Item label="...">v</Item></KeyValue>\`, \`<Stat label value hint? tone?/>\`, \`<Gauge label value min? max? unit? tone? variant?="bar|ring"/>\`, \`<Timeline title?><Item title time? state?="done|current|pending|failed">...</Item></Timeline>\`, \`<Table title?>\` (Markdown table inside)
- Actions & inputs:
  - \`<Button action="name" variant?="default|primary|borderless" context?='{...}'>Label</Button>\` (extra attrs or \`data-arg-*\` join context).
  - Dice (host rolls once): \`<Button action="roll" roll="1d20">Stealth</Button>\` (or \`sides\` 2–1000, \`count\` 1–20).
  - Host intents (zero-token): \`<Button prefill="...">\` (\`uimori.prefillComposer\`); \`<Button panel="work|pinned|notes">\` (\`uimori.openPanel\`).
  - Local field sent on submit: \`<Field name="memo" label="..." type?="text|textarea|number|checkbox|choice|slider" value? placeholder? options?="A|B"/>\`.
- \`tone\`: \`neutral|accent|positive|caution|danger|info\`; \`accent\`: \`red|orange|amber|green|teal|blue|indigo|violet|pink|gray\`.`;

const CANVAS_GUIDE = `## Creative Canvas (unrestricted HTML + CSS + SVG)

For bespoke craft (receipt, newspaper, tarot card, spell scroll, map, diagram, chart, custom HUD/app), use \`<Canvas title?>\` inside \`<story-ui>\` (or inline \`<svg>\`). It renders in Shadow DOM inheriting \`--story-paper\`, \`--story-surface\`, \`--story-ink\`, \`--story-muted\`, \`--story-border\`, \`--story-accent\`, \`--story-accent-ink\`, \`--story-font\`, \`--story-mono\`, and \`color-scheme\`. Only \`<script>\`, \`on*\`, and external URLs are stripped. Triggers: \`data-action="name"\`, \`data-roll="1d20"\`, \`data-prefill="..."\`, \`data-panel="pinned"\`, \`<form data-action="name">\`, \`data-ui-tab\`/\`data-ui-tab-panel\`.`;

const EXAMPLES = `## Examples

<story-ui style="modern">
  <Frame title="한서윤" kind="app" accent="amber">
    <Message sender="한서윤" time="23:41">어디야</Message>
    <Message side="right" time="23:42">집 앞인데 왜</Message>
  </Frame>
</story-ui>

<story-ui style="editorial" pin="status">
  <Frame title="탐사 현황" kind="system">
    <Gauge label="체력" value="64" max="120" tone="danger" />
    <KeyValue><Item label="위치">북쪽 온실</Item></KeyValue>
    <Row>
      <Button action="roll" roll="1d20" variant="primary">은신 판정</Button>
      <Button action="retreat">물러난다</Button>
    </Row>
  </Frame>
</story-ui>`;

const RULES_BASE = `## Guidelines

- Use the story's language. Give each choice a distinct \`action\` or context; preserve submitted actions and host rolls.
- Set \`pin="slot"\` on \`<story-ui>\` for persistent boards (max 16 slots); check \`storyUi.pinned\` and update only on change.
- Optional scoped CSS: \`<style>\` inside \`<story-ui>\` (\`&\` root, \`--story-*\` tokens, \`.story-ui-*\` classes).`;

const RULES_ASSETS = `${RULES_BASE}
- Images (\`src\`, \`avatar\`, \`backdrop\`, \`<Canvas>\`): use \`"{{img::Name}}"\` or existing \`/api/assets/\`, \`/api/package-image-blobs/\`, \`/api/illustration-images/\` paths.`;

const RULES_NO_BOT_ASSETS = `${RULES_BASE}
- Bot card assets are disabled for this chat; omit card assets and \`/api/package-image-blobs/\` paths.`;

const promptCache = new Map<string, string>();
export function storyUiPrompt(options?: { botAssets?: boolean }): string {
  const botAssets = options?.botAssets !== false;
  const key = botAssets ? '1' : '0';
  let cached = promptCache.get(key);
  if (cached === undefined) {
    cached = [
      GUIDANCE,
      PRIMITIVES,
      CANVAS_GUIDE,
      EXAMPLES,
      botAssets ? RULES_ASSETS : RULES_NO_BOT_ASSETS,
    ].join('\n\n');
    promptCache.set(key, cached);
  }
  return cached;
}

export function storyUiReference(): string {
  return storyUiPrompt({ botAssets: true });
}

type ResolveImage = (name: string) => string | undefined;
type IsImageUrlAllowed = (url: string) => boolean;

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
  T extends { markup: string; imageUrls?: Record<string, string> },
>(segment: T, isImageUrlAllowed?: IsImageUrlAllowed): T {
  if (!isImageUrlAllowed) return segment;
  const sanitizedMarkup = sanitizeStoryUiMarkupImageUrls(segment.markup, isImageUrlAllowed);
  const sanitizedUrls = filterAllowedImageUrls(segment.imageUrls, isImageUrlAllowed);
  if (!sanitizedMarkup.changed && !sanitizedUrls.changed) return segment;
  const { imageUrls: _oldUrls, ...rest } = segment;
  return {
    ...rest,
    markup: sanitizedMarkup.markup,
    ...(sanitizedUrls.imageUrls ? { imageUrls: sanitizedUrls.imageUrls } : {}),
  } as T;
}

function resolvePinnedImageUrls(
  markup: string,
  resolveImage: ResolveImage,
  isImageUrlAllowed?: IsImageUrlAllowed
): Record<string, string> | undefined {
  const names = collectStoryUiImageTokenNames(markup);
  if (names.size === 0) return undefined;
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

function evaluateShieldedCbs(text: string, evaluate: (value: string) => string): string {
  if (!CBS_HINT_RE.test(text)) return text;
  const protectedTokens: string[] = [];
  const shielded = text.replace(
    /\{\{\s*(?:img|image|asset|emotion|raw|path)::([^{}\r\n]+)\}\}/giu,
    (match) => {
      if (!storyUiImageName(match)) return match;
      const idx = protectedTokens.length;
      protectedTokens.push(match);
      return `__UIMORI_IMG_TOK_${idx}__`;
    }
  );
  if (!CBS_HINT_RE.test(shielded)) return text;
  let evaluated = shielded;
  try {
    evaluated = evaluate(shielded);
  } catch {
    return text;
  }
  if (protectedTokens.length === 0) return evaluated;
  return evaluated.replace(/__UIMORI_IMG_TOK_(\d+)__/gu, (_, rawIdx: string) => {
    return protectedTokens[Number(rawIdx)] ?? '';
  });
}

/** Evaluates legacy Risu CBS expressions inside Story UI text/attribute content while preserving `<style>`, comments, and `{{img::...}}` tokens. */
export function resolveStoryUiCbsInBlock(
  block: string,
  evaluate: (value: string) => string
): string {
  if (!CBS_HINT_RE.test(block)) return block;
  let out = '';
  let pos = 0;
  const n = block.length;
  while (pos < n) {
    const lt = block.indexOf('<', pos);
    if (lt < 0) {
      out += evaluateShieldedCbs(block.slice(pos), evaluate);
      break;
    }
    if (lt > pos) {
      out += evaluateShieldedCbs(block.slice(pos, lt), evaluate);
    }
    if (block.startsWith('<!--', lt)) {
      const end = block.indexOf('-->', lt + 4);
      if (end < 0) {
        out += block.slice(lt);
        break;
      }
      out += block.slice(lt, end + 3);
      pos = end + 3;
      continue;
    }
    const styleOpen = /^<style\b[^>]*>/iu.exec(block.slice(lt));
    if (styleOpen) {
      const styleEnd = block.slice(lt + styleOpen[0].length).search(/<\/style\s*>/iu);
      if (styleEnd < 0) {
        out += block.slice(lt);
        break;
      }
      const closeMatch = /^<\/style\s*>/iu.exec(block.slice(lt + styleOpen[0].length + styleEnd))!;
      const totalEnd = lt + styleOpen[0].length + styleEnd + closeMatch[0].length;
      out += block.slice(lt, totalEnd);
      pos = totalEnd;
      continue;
    }
    const gt = block.indexOf('>', lt + 1);
    if (gt < 0) {
      out += block.slice(lt);
      break;
    }
    const tagRaw = block.slice(lt, gt + 1);
    out += tagRaw.replace(
      /(\s[A-Za-z_:][A-Za-z0-9_.:-]*\s*=\s*)(?:"([^"]*)"|'([^']*)')/gu,
      (full, prefix: string, dbl?: string, sgl?: string) => {
        const quote = dbl !== undefined ? '"' : "'";
        const rawVal = dbl ?? sgl ?? '';
        if (!CBS_HINT_RE.test(rawVal)) return full;
        const resolved = evaluateShieldedCbs(rawVal, evaluate).replace(/\r?\n/g, ' ');
        const escaped =
          quote === '"' ? resolved.replaceAll('"', '&quot;') : resolved.replaceAll("'", '&#39;');
        return `${prefix}${quote}${escaped}${quote}`;
      }
    );
    pos = gt + 1;
  }
  return out;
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

export function normalizeStoryUiOutput(
  text: string,
  resolveImage?: ResolveImage,
  options?: { isImageUrlAllowed?: IsImageUrlAllowed }
): string {
  return compileStoryUiBlocks(text, {
    resolveImage,
    ...(options?.isImageUrlAllowed ? { isImageUrlAllowed: options.isImageUrlAllowed } : {}),
  }).text;
}

export function compileStoryUiBlocks(
  text: string,
  options: {
    resolveImage?: ResolveImage;
    isImageUrlAllowed?: IsImageUrlAllowed;
    previousText?: string;
    resolveCbs?: (value: string) => string;
    resolvedMarkup?: ReadonlyMap<number, string>;
  } = {}
): { text: string; failures: string[] } {
  const isImageUrlAllowed = options.isImageUrlAllowed;
  const previousPinned = new Map<string, Record<string, string>>();
  if (options.previousText) {
    for (const seg of parseStoryUi(options.previousText)) {
      if (seg.kind === 'ui' && seg.imageUrls) {
        previousPinned.set(seg.markup, seg.imageUrls);
      }
    }
  }

  const failures: string[] = [];
  const compiled = parseStoryUi(text)
    .map((segment) => {
      const raw = text.slice(segment.start, segment.end);
      if (segment.kind !== 'ui') return raw;

      const uiSeg: StoryUiBlockSegment = segment;
      if (uiSeg.markup.length > STORY_UI_MAX_MARKUP_CHARS) {
        failures.push(`Story UI block exceeds ${STORY_UI_MAX_MARKUP_CHARS} characters.`);
        return raw;
      }

      let markup =
        options.resolvedMarkup?.get(segment.start) ??
        (options.resolveCbs
          ? resolveStoryUiCbsInBlock(uiSeg.markup, options.resolveCbs)
          : uiSeg.markup);
      if (isImageUrlAllowed) {
        markup = sanitizeStoryUiMarkupImageUrls(markup, isImageUrlAllowed).markup;
      }

      const existingUrls = uiSeg.imageUrls ?? previousPinned.get(markup);
      let imageUrls: Record<string, string> | undefined;
      if (existingUrls) {
        imageUrls = filterAllowedImageUrls(existingUrls, isImageUrlAllowed).imageUrls;
      }
      if (options.resolveImage) {
        const resolved = resolvePinnedImageUrls(markup, options.resolveImage, isImageUrlAllowed);
        if (resolved) {
          imageUrls = imageUrls ? { ...resolved, ...imageUrls } : resolved;
        }
      }

      const encoded = encodeStoryUi(markup, imageUrls);
      const needsFencePadding = encoded.startsWith('```');
      if (!needsFencePadding) return encoded;
      const before = segment.start > 0 && !/[\r\n]/.test(text[segment.start - 1]!) ? '\n' : '';
      const after = segment.end < text.length && !/[\r\n]/.test(text[segment.end]!) ? '\n' : '';
      return `${before}${encoded}${after}`;
    })
    .join('');

  return { text: compiled, failures };
}
