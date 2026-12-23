import MarkdownIt from 'markdown-it';
import type { Token } from 'markdown-it';

export type ReadingBlock = { anchor: string; start: number; end: number };
export type ReadingImageAliases = Readonly<Record<string, string | null | undefined>>;
export type UnresolvedImagePolicy = 'literal' | 'omit';
export type ResolvedReadingImage = {
  url: string;
  alt?: string;
  role?: string;
  imageId?: string;
  entityId?: string;
  entitySlug?: string;
};
export type ReadingMediaSlot = {
  id: string;
  ordinal: number;
  alias: string;
  url: string;
  alt: string;
  standalone: boolean;
  start?: number;
  end?: number;
  role?: string;
  imageId?: string;
  entityId?: string;
  entitySlug?: string;
};
export type CompileReadingMarkdownOptions = {
  imageAliases?: ReadingImageAliases;
  disableBotAssets?: boolean;
  resolveImageAlias?: (alias: string) => ResolvedReadingImage | string | null | undefined;
  unresolvedImagePolicy?: UnresolvedImagePolicy;
};

const SAFE_READING_IMAGE_URL_RE =
  /^\/api\/(?:package-image-blobs\/[a-f0-9]{64}|assets\/[A-Za-z0-9_-]+)$/u;
const PACKAGE_BLOB_IMAGE_URL_RE = /^\/api\/package-image-blobs\/[a-f0-9]{64}$/u;
const READING_IMG_ALIAS_RE = /^\{\{\s*img::([^{}\r\n]+)\}\}$/iu;
const READING_AUDIO_CUE_RE = /^\{\{\s*(bgm|sfx)::([^{}\r\n]+)\}\}$/iu;
const FORBIDDEN_ALIAS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isSafeReadingImageUrl(value: unknown): value is string {
  return typeof value === 'string' && SAFE_READING_IMAGE_URL_RE.test(value);
}

export function filterReadingImageAliases(
  aliases: ReadingImageAliases | undefined
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!aliases) return result;
  for (const [rawKey, rawUrl] of Object.entries(aliases)) {
    const key = rawKey.trim().toLowerCase();
    if (!key || FORBIDDEN_ALIAS_KEYS.has(key) || !isSafeReadingImageUrl(rawUrl)) continue;
    result[key] = rawUrl;
  }
  return result;
}

type ReadingEnvironment = {
  images: Set<string>;
  imageAliases?: Map<string, string>;
  resolveImageAlias?: (alias: string) => ResolvedReadingImage | string | null | undefined;
  disableBotAssets?: boolean;
  unresolvedImagePolicy: UnresolvedImagePolicy;
  mediaSlots: ReadingMediaSlot[];
  sectionBase?: number;
  inlineCustomViewsByOffset?: Map<number, { id: string; length: number }>;
};

type StandaloneMediaMeta =
  | { kind: 'removed' }
  | { kind: 'omitted' }
  | { kind: 'audio-cue'; cueKind: 'bgm' | 'sfx'; alias: string }
  | { kind: 'resolved'; slot: ReadingMediaSlot };

function resolveReadingAlias(
  env: ReadingEnvironment | undefined,
  alias: string
): ResolvedReadingImage | null {
  if (!env || env.disableBotAssets) return null;
  if (env.resolveImageAlias) {
    const custom = env.resolveImageAlias(alias);
    if (typeof custom === 'string') {
      if (isSafeReadingImageUrl(custom)) return { url: custom };
    } else if (custom && isSafeReadingImageUrl(custom.url)) {
      return custom;
    }
  }
  const mapped = env.imageAliases?.get(alias.toLowerCase());
  if (mapped && isSafeReadingImageUrl(mapped)) return { url: mapped };
  return null;
}

function renderProsePositionAttrs(token: Token): string {
  const start = token.attrGet('data-prose-start');
  const end = token.attrGet('data-prose-end');
  return `${start !== null ? ` data-prose-start="${escapeHtml(String(start))}"` : ''}${end !== null ? ` data-prose-end="${escapeHtml(String(end))}"` : ''}`;
}
function protectTableCodePipes(line: string): string {
  const runs = [...line.matchAll(/`+/gu)];
  const next = new Map<number, number>();
  const closing = new Map<number, number>();
  for (let index = runs.length - 1; index >= 0; index--) {
    const end = next.get(runs[index][0].length);
    if (end !== undefined) closing.set(index, end);
    next.set(runs[index][0].length, index);
  }
  let output = '';
  let offset = 0;
  for (let index = 0; index < runs.length; index++) {
    const run = runs[index];
    const end = closing.get(index);
    let slashes = 0;
    for (let cursor = run.index - 1; cursor >= 0 && line[cursor] === '\\'; cursor--) slashes++;
    if (end === undefined || slashes % 2) continue;
    const finish = runs[end].index + runs[end][0].length;
    output +=
      line.slice(offset, run.index) +
      line.slice(run.index, finish).replace(/(?<!\\)\|/gu, '\u0000');
    offset = finish;
    index = end;
  }
  return output + line.slice(offset);
}
const rubyPattern =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: NUL represents a protected inline token, which cannot belong to validated ruby.
  /^<ruby>((?:(?:<rb>[^<>\n\u0000]+<\/rb>|[^<>\n\u0000]+)(?:<rp>[^<>\n\u0000]*<\/rp>)?<rt>[^<>\n\u0000]+<\/rt>(?:<rp>[^<>\n\u0000]*<\/rp>)?)+)<\/ruby>/u;
const INLINE_TAG_NAMES = new Set([
  'u',
  'sup',
  'sub',
  'mark',
  'small',
  'b',
  'i',
  's',
  'em',
  'strong',
  'del',
  'ins',
  'kbd',
  'abbr',
]);
const safeDetailsTagPattern = /^<(\/)?(details(?:\s+open)?|summary)>/iu;
const safeInlineSingleTagPattern =
  /^<(\/)?(u|sup|sub|mark|small|b|i|s|em|strong|del|ins|kbd|abbr)>/u;

function matchNestedInlineHtml(rest: string): { raw: string; rendered: string } | null {
  const open = /^<(u|sup|sub|mark|small|b|i|s|em|strong|del|ins|kbd|abbr)>/u.exec(rest);
  if (!open) return null;
  const lineEnd = rest.indexOf('\n');
  const closePos = rest.indexOf(`</${open[1]!}>`, open[0].length);
  if (closePos === -1 || (lineEnd !== -1 && closePos > lineEnd)) return null;
  const stack: string[] = [open[1]!];
  let cursor = open[0].length;
  let rendered = `<${open[1]!}>`;
  while (cursor < rest.length && stack.length > 0) {
    const ch = rest[cursor]!;
    if (ch === '\n') return null;
    if (ch === '<') {
      const slice = rest.slice(cursor);
      const br = /^<br\s*\/?>/u.exec(slice);
      if (br) {
        rendered += '<br>';
        cursor += br[0].length;
        continue;
      }
      const nextTag = safeInlineSingleTagPattern.exec(slice);
      if (!nextTag || !INLINE_TAG_NAMES.has(nextTag[2]!)) return null;
      if (nextTag[1]) {
        if (stack.pop() !== nextTag[2]) return null;
        rendered += `</${nextTag[2]!}>`;
      } else {
        if (stack.length >= 16) return null;
        stack.push(nextTag[2]!);
        rendered += `<${nextTag[2]!}>`;
      }
      cursor += nextTag[0].length;
      continue;
    }
    rendered += escapeHtml(ch);
    cursor++;
  }
  if (stack.length !== 0) return null;
  return { raw: rest.slice(0, cursor), rendered };
}
const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/gu,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!
  );

export function safeProseLink(value: string): string | undefined {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject controls before URL normalization.
  if (!value || /[\u0000-\u0020\u007f\\]/u.test(value)) return;
  if (value.startsWith('#') || (value.startsWith('/') && !value.startsWith('//'))) return value;
  try {
    return ['http:', 'https:', 'mailto:'].includes(new URL(value).protocol) ? value : undefined;
  } catch {
    return;
  }
}

function safeInlineHtml(children: Token[]): boolean {
  if (!children.some((token) => token.type === 'html_inline')) return true;
  const markup = children
    .map((token) =>
      token.type === 'html_inline'
        ? token.content
        : token.type === 'text'
          ? escapeHtml(token.content)
          : '\u0000'
    )
    .join('');
  const stack: string[] = [];
  for (let offset = 0; offset < markup.length; ) {
    if (markup[offset] !== '<') {
      offset++;
      continue;
    }
    const rest = markup.slice(offset);
    const ruby = rest.match(rubyPattern);
    if (ruby) {
      offset += ruby[0].length;
      continue;
    }
    const br = rest.match(/^<br\s*\/?>/u);
    if (br) {
      offset += br[0].length;
      continue;
    }
    const tag = rest.match(/^<(\/?)(u|sup|sub|mark|small|b|i|s|em|strong|del|ins|kbd|abbr)>/u);
    if (!tag) return false;
    if (tag[1]) {
      if (stack.pop() !== tag[2]) return false;
    } else stack.push(tag[2]);
    offset += tag[0].length;
  }
  return stack.length === 0;
}

export function markReadingProse(
  md: InstanceType<typeof MarkdownIt>,
  tightParagraphs = false
): void {
  for (const type of [
    'paragraph_open',
    'heading_open',
    ...(tightParagraphs ? [] : ['list_item_open']),
    'th_open',
    'td_open',
  ]) {
    const original = md.renderer.rules[type];
    md.renderer.rules[type] = (tokens, index, options, env, renderer) => {
      const token = tokens[index]!;
      const tightItem =
        type === 'list_item_open' &&
        tokens[index + 1]?.type === 'paragraph_open' &&
        tokens[index + 1]?.hidden &&
        tokens[index + 3]?.type === 'paragraph_close' &&
        tokens[index + 4]?.type === 'list_item_close';
      const inline = tokens[index + (tightItem ? 2 : 1)];
      if (
        (type !== 'list_item_open' || tightItem) &&
        inline?.type === 'inline' &&
        safeInlineHtml(inline.children ?? [])
      )
        token.attrSet('data-uimori-prose', '');
      return original
        ? original(tokens, index, options, env, renderer)
        : renderer.renderToken(tokens, index, options);
    };
  }
}

export function createReadingMarkdown(policy: 'plain' | 'native'): InstanceType<typeof MarkdownIt> {
  const md = new MarkdownIt({
    html: policy === 'native',
    breaks: true,
    linkify: false,
    typographer: false,
  });
  md.disable(['code']);
  const blockRules = md.block.ruler.getRules('');
  md.block.ruler.disable(['table']);
  const withoutTables = new Set(md.block.ruler.getRules(''));
  const tableRule = blockRules.find((rule) => !withoutTables.has(rule))!;
  md.block.ruler.enable(['table']);
  md.block.ruler.at(
    'table',
    (state, startLine, endLine, silent) => {
      if (startLine + 1 >= endLine) return false;
      const delimiter = state.src.slice(
        state.bMarks[startLine + 1] + state.tShift[startLine + 1],
        state.eMarks[startLine + 1]
      );
      if (!/^[\t |:\-]+$/u.test(delimiter)) return false;
      const original = state.src;
      const headerStart = state.bMarks[startLine] + state.tShift[startLine];
      const headerEnd = state.eMarks[startLine];
      state.src =
        original.slice(0, headerStart) +
        protectTableCodePipes(original.slice(headerStart, headerEnd)) +
        original.slice(headerEnd);
      const valid = tableRule(state, startLine, endLine, true);
      state.src = original;
      if (!valid || silent) return valid;
      const firstToken = state.tokens.length;
      const replacements: { start: number; end: number; text: string }[] = [];
      for (let line = startLine; line < endLine; line++) {
        if (state.isEmpty(line) || state.sCount[line] < state.blkIndent) break;
        const start = state.bMarks[line] + state.tShift[line];
        const end = state.eMarks[line];
        const text = state.src.slice(start, end);
        if (text.includes('`') && text.includes('|'))
          replacements.push({ start, end, text: protectTableCodePipes(text) });
      }
      const pieces: string[] = [];
      let offset = 0;
      for (const replacement of replacements) {
        pieces.push(original.slice(offset, replacement.start), replacement.text);
        offset = replacement.end;
      }
      state.src = pieces.join('') + original.slice(offset);
      try {
        const result = tableRule(state, startLine, endLine, silent);
        if (result && !silent)
          for (const token of state.tokens.slice(firstToken))
            token.content = token.content.replaceAll('\u0000', '|');
        return result;
      } finally {
        state.src = original;
      }
    },
    { alt: ['paragraph', 'reference'] }
  );
  markReadingProse(md, policy === 'plain');
  if (policy === 'native') return md;
  md.renderer.rules.s_open = () => '<del>';
  md.renderer.rules.s_close = () => '</del>';
  const paragraph = md.renderer.rules.paragraph_open!;
  md.renderer.rules.paragraph_open = (tokens, index, options, env, renderer) => {
    const token = tokens[index]!;
    const mediaMeta = (token.meta as { standaloneMedia?: StandaloneMediaMeta } | null)
      ?.standaloneMedia;
    if (mediaMeta) {
      const posAttrs = renderProsePositionAttrs(token);
      if (mediaMeta.kind === 'removed') {
        return `<div class="prose-media-slot" data-uimori-asset-removed="1"${posAttrs} hidden><span data-uimori-asset-removed="1" hidden></span>`;
      }
      if (mediaMeta.kind === 'omitted') {
        return `<div class="prose-media-slot prose-media-slot-omitted" data-native-media-omitted="1"${posAttrs} hidden>`;
      }
      if (mediaMeta.kind === 'audio-cue') {
        return `<div class="prose-audio-cue" data-audio-cue-kind="${escapeHtml(mediaMeta.cueKind)}" data-audio-cue="${escapeHtml(mediaMeta.alias)}"${posAttrs} hidden>`;
      }
      const { slot } = mediaMeta;
      const roleAttr = slot.role ? ` data-native-media-role="${escapeHtml(slot.role)}"` : '';
      return `<figure class="prose-media-slot" data-native-media-slot="${escapeHtml(slot.id)}" data-native-media-alias="${escapeHtml(slot.alias)}"${roleAttr}${posAttrs}><img class="prose-embedded-image" src="${escapeHtml(slot.url)}" alt="${escapeHtml(slot.alt)}" loading="lazy" decoding="async">`;
    }
    const result = paragraph(tokens, index, options, env, renderer);
    return token.hidden ? `<span${renderer.renderAttrs(token)}>` : result;
  };
  md.renderer.rules.paragraph_close = (tokens, index, options, _env, renderer) => {
    const token = tokens[index]!;
    const mediaMeta = (token.meta as { standaloneMedia?: StandaloneMediaMeta } | null)
      ?.standaloneMedia;
    if (mediaMeta) {
      return mediaMeta.kind === 'resolved' ? '</figure>\n' : '</div>\n';
    }
    return token.hidden ? '</span>' : renderer.renderToken(tokens, index, options);
  };
  const rules = md.inline.ruler.getRules('');
  md.inline.ruler.disable(['image']);
  const withoutImages = new Set(md.inline.ruler.getRules(''));
  const imageRule = rules.find((rule) => !withoutImages.has(rule))!;
  md.inline.ruler.enable(['image']);
  md.inline.ruler.at('image', (state, silent) => {
    const start = state.pos;
    const count = state.tokens.length;
    const result = imageRule(state, silent);
    if (result && !silent)
      for (const token of state.tokens.slice(count)) {
        if (token.type === 'image') token.meta = { source: state.src.slice(start, state.pos) };
      }
    return result;
  });
  md.validateLink = (url) => !!safeProseLink(url);
  const closers = new WeakMap<object, { tag: number; template: number }>();
  md.inline.ruler.before('html_inline', 'reading_html', (state, silent) => {
    const readingEnv = state.env as ReadingEnvironment | undefined;
    const inlineView = readingEnv?.inlineCustomViewsByOffset?.get(
      (readingEnv.sectionBase ?? 0) + state.pos
    );
    if (inlineView && inlineView.length > 0) {
      if (!silent) {
        const token = state.push('reading_html', '', 0);
        const startPos = (readingEnv?.sectionBase ?? 0) + state.pos;
        const endPos = startPos + inlineView.length;
        token.content = `<span class="prose-inline-custom-view" data-story-ui-slot="${escapeHtml(inlineView.id)}" data-prose-start="${startPos}" data-prose-end="${endPos}"></span>`;
      }
      state.pos += inlineView.length;
      return true;
    }
    if (!['<', '{', '['].includes(state.src[state.pos])) return false;
    let last = closers.get(state);
    if (!last) {
      last = { tag: state.src.lastIndexOf('>'), template: state.src.lastIndexOf('}}') };
      closers.set(state, last);
    }
    const rest = state.src.slice(state.pos);
    const ruby = rest.match(rubyPattern);
    const nested = !ruby ? matchNestedInlineHtml(rest) : null;
    const br = !ruby && !nested ? rest.match(/^<br\s*\/?>/u) : null;
    const details = !ruby && !nested && !br ? rest.match(safeDetailsTagPattern) : null;
    const raw =
      !ruby && !nested && !br && !details && state.pos < last.tag
        ? rest.match(/^<\/?[A-Za-z][^>]*>/u)
        : null;
    const template =
      !ruby && !nested && !br && !details && !raw
        ? ((state.pos < last.template ? rest.match(/^\{\{[\s\S]*?\}\}/u) : null) ??
          rest.match(/^\[\[p_[a-f0-9]+_\d+\]\]/u))
        : null;
    const matchedLen =
      ruby?.[0].length ??
      nested?.raw.length ??
      br?.[0].length ??
      details?.[0].length ??
      raw?.[0].length ??
      template?.[0].length ??
      0;
    if (!matchedLen) return false;
    if (!silent) {
      const token = state.push(
        ruby || nested || br || details ? 'reading_html' : 'reading_literal',
        '',
        0
      );
      if (ruby) {
        token.content =
          '<ruby>' +
          [
            ...ruby[1].matchAll(
              /(?:<rb>([^<>\n]+)<\/rb>|([^<>\n]+))(?:<rp>[^<>\n]*<\/rp>)?<rt>([^<>\n]+)<\/rt>(?:<rp>[^<>\n]*<\/rp>)?/gu
            ),
          ]
            .map(
              (part) =>
                `${escapeHtml(part[1] ?? part[2])}<rp>(</rp><rt>${escapeHtml(part[3])}</rt><rp>)</rp>`
            )
            .join('') +
          '</ruby>';
      } else if (nested) token.content = nested.rendered;
      else if (br) token.content = '<br>';
      else if (details) {
        const closing = Boolean(details[1]);
        const name = details[2]!.toLowerCase();
        token.content = closing
          ? `</${name.split(/\s/u)[0]}>`
          : name.startsWith('details')
            ? name.includes('open')
              ? '<details open>'
              : '<details>'
            : '<summary>';
      } else token.content = raw?.[0] ?? template?.[0] ?? '';
    }
    state.pos += matchedLen;
    return true;
  });
  md.renderer.rules.reading_html = (tokens, index) => tokens[index].content;
  md.renderer.rules.reading_literal = (tokens, index, _options, env) => {
    const token = tokens[index]!;
    if ((token.meta as { standaloneMediaHandled?: boolean } | null)?.standaloneMediaHandled) {
      return '';
    }
    const raw = token.content;
    const imgMatch = READING_IMG_ALIAS_RE.exec(raw);
    if (imgMatch) {
      const alias = imgMatch[1]!.trim();
      if (alias) {
        const readingEnv = env as ReadingEnvironment | undefined;
        if (readingEnv?.disableBotAssets) {
          return '<span data-uimori-asset-removed="1" hidden></span>';
        }
        const resolved = resolveReadingAlias(readingEnv, alias);
        if (resolved) {
          const ordinal = readingEnv!.mediaSlots.length;
          const slot: ReadingMediaSlot = {
            id: `media-${ordinal}`,
            ordinal,
            alias,
            url: resolved.url,
            alt: resolved.alt ?? alias,
            standalone: false,
            ...(resolved.role ? { role: resolved.role } : {}),
            ...(resolved.imageId ? { imageId: resolved.imageId } : {}),
            ...(resolved.entityId ? { entityId: resolved.entityId } : {}),
            ...(resolved.entitySlug ? { entitySlug: resolved.entitySlug } : {}),
          };
          readingEnv!.mediaSlots.push(slot);
          const roleAttr = slot.role ? ` data-native-media-role="${escapeHtml(slot.role)}"` : '';
          return `<span class="prose-inline-media-slot" data-native-media-slot="${escapeHtml(slot.id)}" data-native-media-alias="${escapeHtml(slot.alias)}"${roleAttr}><img class="prose-embedded-image" src="${escapeHtml(slot.url)}" alt="${escapeHtml(slot.alt)}" loading="lazy" decoding="async"></span>`;
        }
        if (readingEnv?.unresolvedImagePolicy === 'omit') {
          return '';
        }
      }
    }
    const audioMatch = READING_AUDIO_CUE_RE.exec(raw);
    if (audioMatch) {
      const cueKind = audioMatch[1]!.toLowerCase() === 'sfx' ? 'sfx' : 'bgm';
      const alias = audioMatch[2]!.trim();
      if (alias) {
        const readingEnv = env as ReadingEnvironment | undefined;
        if (readingEnv?.disableBotAssets) {
          return '<span data-uimori-asset-removed="1" hidden></span>';
        }
        return `<span class="prose-audio-cue" data-audio-cue-kind="${cueKind}" data-audio-cue="${escapeHtml(alias)}" hidden></span>`;
      }
    }
    return `<span data-reading-literal>${escapeHtml(raw)}</span>`;
  };
  md.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
    tokens[index].attrSet('rel', 'noreferrer noopener');
    return renderer.renderToken(tokens, index, options);
  };
  md.renderer.rules.image = (tokens, index, _options, env) => {
    const token = tokens[index];
    const url = String(token.attrGet('src') ?? '');
    const alt = token.content;
    const readingEnv = env as ReadingEnvironment | undefined;
    if (readingEnv?.images.has(url)) {
      return `<img class="prose-embedded-image" src="${escapeHtml(url)}" alt="${escapeHtml(alt)}" loading="lazy" decoding="async">`;
    }
    if (readingEnv?.disableBotAssets && PACKAGE_BLOB_IMAGE_URL_RE.test(url)) {
      return '<span data-uimori-asset-removed="1" hidden></span>';
    }
    return `<span data-reading-literal>${escapeHtml((token.meta as { source: string }).source)}</span>`;
  };
  md.renderer.rules.fence = (tokens, index) => {
    const token = tokens[index];
    const storySlot = (token.meta as { storySlot?: string } | null)?.storySlot;
    if (storySlot !== undefined)
      return `<div data-story-ui-slot="${escapeHtml(storySlot)}" ${token.attrs?.map(([name, value]) => `${name}="${escapeHtml(String(value))}"`).join(' ') ?? ''}></div>`;
    const mapped = token.meta as { lines: { start: number; end: number }[] } | null;
    const content = token.content.split('\n');
    const code = content
      .map((line, position) => {
        const range = mapped?.lines[position];
        const value = escapeHtml(line) + (position < content.length - 1 ? '\n' : '');
        return range
          ? `<span data-prose-start="${range.start}" data-prose-end="${range.end}">${value}</span>`
          : value;
      })
      .join('');
    return `<pre><code>${code}</code></pre>\n`;
  };
  for (const tag of ['th', 'td']) {
    const original = md.renderer.rules[`${tag}_open`]!;
    md.renderer.rules[`${tag}_open`] = (tokens, index, options, env, renderer) => {
      const token = tokens[index];
      const align = String(token.attrGet('style') ?? '').match(
        /^text-align:(left|right|center)$/u
      )?.[1];
      token.attrs = token.attrs?.filter(([name]) => name !== 'style') ?? null;
      if (tag === 'th') token.attrSet('scope', 'col');
      if (align) token.attrSet('class', `prose-table-${align}`);
      return original(tokens, index, options, env, renderer);
    };
  }
  md.renderer.rules.table_open = () => '<div class="prose-table-wrap"><table>\n';
  md.renderer.rules.table_close = () => '</table></div>\n';
  return md;
}

const plain = createReadingMarkdown('plain');
type StorySlot = {
  id: string;
  start: number;
  end?: number;
  kind?: string;
  inline?: boolean;
  standalone?: boolean;
};

function compileSection(
  text: string,
  base: number,
  blocks: readonly ReadingBlock[],
  environment: ReadingEnvironment,
  storySlots: readonly StorySlot[]
) {
  environment.sectionBase = base;
  const tokens = plain.parse(text, environment);
  const lines = text.match(/[^\r\n]*(?:\r\n|\n|\r|$)/gu)?.filter(Boolean) ?? [];
  const offsets = [base];
  for (const line of lines) offsets.push(offsets.at(-1)! + line.length);
  const endOffset = (endLine: number, startLine: number) => {
    while (endLine > startLine && !lines[endLine - 1]?.trim()) endLine--;
    const startPos = offsets[startLine] ?? base;
    const rawEnd =
      (offsets[endLine] ?? base + text.length) -
      (lines[endLine - 1]?.match(/(?:\r\n|\n|\r)$/u)?.[0].length ?? 0);
    return Math.max(startPos, rawEnd);
  };
  const inlineAnchors: string[] = [];
  const emittedAnchors = new Set<string>();
  const byEnd = new Map(blocks.map((block) => [block.end, block.anchor]));
  const stack: Token[] = [];
  const chunks: string[] = [];
  let chunkStart = 0;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.type === 'fence' && token.map)
      token.meta = {
        storySlot: storySlots.find((slot) => slot.start === offsets[token.map![0]])?.id,
        lines: lines.slice(token.map[0] + 1, token.map[1]).map((line, position) => ({
          start: offsets[token.map![0] + 1 + position],
          end: offsets[token.map![0] + 1 + position] + line.replace(/(?:\r\n|\n|\r)$/u, '').length,
        })),
      };
    if (
      token.map &&
      token.nesting !== -1 &&
      [
        'paragraph_open',
        'heading_open',
        'list_item_open',
        'fence',
        'hr',
        'tr_open',
        'table_open',
      ].includes(token.type)
    ) {
      token.attrSet('data-prose-start', String(offsets[token.map[0]]));
      token.attrSet('data-prose-end', String(endOffset(token.map[1], token.map[0])));
    }
    if (
      token.type === 'paragraph_open' &&
      !token.hidden &&
      tokens[index + 1]?.type === 'inline' &&
      tokens[index + 2]?.type === 'paragraph_close'
    ) {
      const inlineChildren = tokens[index + 1]!.children ?? [];
      const significant = inlineChildren.filter(
        (child) => !(child.type === 'text' && !child.content.trim())
      );
      if (significant.length === 1 && significant[0]!.type === 'reading_literal') {
        const mediaChild = significant[0]!;
        const audioMatch = READING_AUDIO_CUE_RE.exec(mediaChild.content);
        if (audioMatch) {
          const cueKind = audioMatch[1]!.toLowerCase() === 'sfx' ? 'sfx' : 'bgm';
          const alias = audioMatch[2]?.trim();
          if (alias) {
            const closeToken = tokens[index + 2]!;
            const mediaMeta: StandaloneMediaMeta = environment.disableBotAssets
              ? { kind: 'removed' }
              : { kind: 'audio-cue', cueKind, alias };
            token.meta = { ...(token.meta ?? {}), standaloneMedia: mediaMeta };
            closeToken.meta = { ...(closeToken.meta ?? {}), standaloneMedia: mediaMeta };
            mediaChild.meta = { ...(mediaChild.meta ?? {}), standaloneMediaHandled: true };
          }
        }
        const imgMatch = !audioMatch ? READING_IMG_ALIAS_RE.exec(mediaChild.content) : null;
        const alias = imgMatch?.[1]?.trim();
        if (alias) {
          const closeToken = tokens[index + 2]!;
          if (environment.disableBotAssets) {
            const mediaMeta: StandaloneMediaMeta = { kind: 'removed' };
            token.meta = { ...(token.meta ?? {}), standaloneMedia: mediaMeta };
            closeToken.meta = { ...(closeToken.meta ?? {}), standaloneMedia: mediaMeta };
            mediaChild.meta = { ...(mediaChild.meta ?? {}), standaloneMediaHandled: true };
          } else {
            const resolved = resolveReadingAlias(environment, alias);
            if (resolved) {
              const ordinal = environment.mediaSlots.length;
              const start = token.map ? offsets[token.map[0]] : undefined;
              const end = token.map ? endOffset(token.map[1], token.map[0]) : undefined;
              const slot: ReadingMediaSlot = {
                id: `media-${ordinal}`,
                ordinal,
                alias,
                url: resolved.url,
                alt: resolved.alt ?? alias,
                standalone: true,
                ...(start !== undefined ? { start } : {}),
                ...(end !== undefined ? { end } : {}),
                ...(resolved.role ? { role: resolved.role } : {}),
                ...(resolved.imageId ? { imageId: resolved.imageId } : {}),
                ...(resolved.entityId ? { entityId: resolved.entityId } : {}),
                ...(resolved.entitySlug ? { entitySlug: resolved.entitySlug } : {}),
              };
              environment.mediaSlots.push(slot);
              const mediaMeta: StandaloneMediaMeta = { kind: 'resolved', slot };
              token.meta = { ...(token.meta ?? {}), standaloneMedia: mediaMeta };
              closeToken.meta = { ...(closeToken.meta ?? {}), standaloneMedia: mediaMeta };
              mediaChild.meta = { ...(mediaChild.meta ?? {}), standaloneMediaHandled: true };
            } else if (environment.unresolvedImagePolicy === 'omit') {
              const mediaMeta: StandaloneMediaMeta = { kind: 'omitted' };
              token.meta = { ...(token.meta ?? {}), standaloneMedia: mediaMeta };
              closeToken.meta = { ...(closeToken.meta ?? {}), standaloneMedia: mediaMeta };
              mediaChild.meta = { ...(mediaChild.meta ?? {}), standaloneMediaHandled: true };
            }
          }
        }
      }
    }
    if (token.type === 'inline' && tokens[index - 2]?.type === 'list_item_open') {
      const task = token.children?.[0];
      const match = task?.type === 'text' && task.content.match(/^\[([ xX])\] /u);
      if (task && match) {
        tokens[index - 2].attrSet('class', 'prose-task-item');
        task.content = task.content.slice(match[0].length);
        const checkbox = new MarkdownIt.Token('reading_html', '', 0);
        checkbox.content = `<input type="checkbox" disabled${match[1] !== ' ' ? ' checked=""' : ''}>`;
        token.children!.unshift(checkbox);
      }
    }
    if (token.nesting === 1) {
      stack.push(token);
      continue;
    }
    const opening = token.nesting === -1 ? stack.pop() : token;
    const parent = stack.at(-1);
    const parentAllowsFlowSlot =
      !parent || parent.type === 'blockquote_open' || parent.type === 'list_item_open';
    const insideTable = stack.some((item) => item.type === 'table_open');
    if (insideTable || !parentAllowsFlowSlot) continue;
    const resolvedEnd = opening?.map ? endOffset(opening.map[1], opening.map[0]) : undefined;
    const anchor = resolvedEnd !== undefined ? byEnd.get(resolvedEnd) : undefined;
    if (!anchor || emittedAnchors.has(anchor)) {
      if (!stack.length) {
        chunks.push(
          plain.renderer.render(tokens.slice(chunkStart, index + 1), plain.options, environment)
        );
        chunkStart = index + 1;
      }
      continue;
    }
    // If an outer container that can host a flow slot ends at the exact same offset (e.g. final
    // paragraph inside a list or blockquote), emit the slot after that outer container for full-width flow.
    const outerMatchesEnd = stack.some((ancestor, ancestorIndex) => {
      if (!ancestor.map || endOffset(ancestor.map[1], ancestor.map[0]) !== resolvedEnd)
        return false;
      const grandParent = ancestorIndex > 0 ? stack[ancestorIndex - 1] : undefined;
      return (
        !grandParent ||
        grandParent.type === 'blockquote_open' ||
        grandParent.type === 'list_item_open'
      );
    });
    if (outerMatchesEnd) continue;
    chunks.push(
      plain.renderer.render(tokens.slice(chunkStart, index + 1), plain.options, environment)
    );
    chunkStart = index + 1;
    emittedAnchors.add(anchor);
    inlineAnchors.push(anchor);
    chunks.push(`<div data-prose-slot="${escapeHtml(anchor)}"></div>`);
  }
  if (chunkStart < tokens.length)
    chunks.push(plain.renderer.render(tokens.slice(chunkStart), plain.options, environment));
  return { html: chunks.join(''), inlineAnchors };
}
export function compileReadingMarkdown(
  text: string,
  blocks: readonly ReadingBlock[] = [],
  imageUrls: readonly string[] = [],
  storySlots: readonly StorySlot[] = [],
  options: CompileReadingMarkdownOptions = {}
) {
  const disableBotAssets = options.disableBotAssets === true;
  let imageAliases: Map<string, string> | undefined;
  if (!disableBotAssets && options.imageAliases) {
    const map = new Map<string, string>();
    for (const [rawKey, rawUrl] of Object.entries(options.imageAliases)) {
      const key = rawKey.trim().toLowerCase();
      if (!key || FORBIDDEN_ALIAS_KEYS.has(key) || !isSafeReadingImageUrl(rawUrl)) continue;
      map.set(key, rawUrl);
    }
    if (map.size > 0) imageAliases = map;
  }
  const environment: ReadingEnvironment = {
    images: new Set(
      imageUrls.filter(
        (url) =>
          isSafeReadingImageUrl(url) && (!disableBotAssets || !PACKAGE_BLOB_IMAGE_URL_RE.test(url))
      )
    ),
    ...(imageAliases ? { imageAliases } : {}),
    ...(!disableBotAssets && options.resolveImageAlias
      ? { resolveImageAlias: options.resolveImageAlias }
      : {}),
    ...(disableBotAssets ? { disableBotAssets: true } : {}),
    unresolvedImagePolicy: options.unresolvedImagePolicy ?? 'literal',
    mediaSlots: [],
  };
  const inlineCustomViewsByOffset = new Map<number, { id: string; length: number }>();
  for (const slot of storySlots) {
    if (
      slot.kind === 'custom-view' &&
      slot.inline === true &&
      slot.standalone !== true &&
      slot.end !== undefined &&
      slot.start >= 0 &&
      slot.end > slot.start &&
      slot.end <= text.length
    ) {
      inlineCustomViewsByOffset.set(slot.start, { id: slot.id, length: slot.end - slot.start });
    }
  }
  if (inlineCustomViewsByOffset.size > 0) {
    environment.inlineCustomViewsByOffset = inlineCustomViewsByOffset;
  }
  const isFencedSlot = (slot: StorySlot) => text.startsWith('```', slot.start);
  const spliced = storySlots
    .filter(
      (slot): slot is StorySlot & { end: number } =>
        (slot.kind === 'invalid' ||
          ((slot.kind === 'ui' || slot.kind === 'legacy') && !isFencedSlot(slot)) ||
          (slot.kind === 'custom-view' && !(slot.inline === true && slot.standalone !== true))) &&
        slot.end !== undefined &&
        slot.start >= 0 &&
        slot.end >= slot.start &&
        slot.end <= text.length
    )
    .sort((left, right) => left.start - right.start);
  const html: string[] = [];
  const inlineAnchors: string[] = [];
  let cursor = 0;
  const prose = (end: number) => {
    if (end <= cursor) return;
    const section = compileSection(
      text.slice(cursor, end),
      cursor,
      blocks,
      environment,
      storySlots
    );
    html.push(section.html);
    inlineAnchors.push(...section.inlineAnchors);
  };
  for (const slot of spliced) {
    if (slot.start < cursor) continue;
    prose(slot.start);
    html.push(
      `<div data-story-ui-slot="${escapeHtml(slot.id)}" data-prose-start="${slot.start}" data-prose-end="${slot.end}"></div>`
    );
    cursor = slot.end;
  }
  prose(text.length);
  return { html: html.join(''), inlineAnchors, mediaSlots: environment.mediaSlots };
}

const fenceOpening = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const fenceClosing = /^ {0,3}(`{3,}|~{3,})[\t ]*$/u;

export type ParagraphBlockCursor = {
  readonly text: string;
  readonly blocks: readonly string[];
  readonly pending: string;
  readonly scannedEnd: number;
  readonly blockStart: number;
  readonly boundary: number;
  readonly fence: string | undefined;
  readonly storyUi: boolean;
};

export function createParagraphBlockCursor(): ParagraphBlockCursor {
  return {
    text: '',
    blocks: [],
    pending: '',
    scannedEnd: 0,
    blockStart: 0,
    boundary: 0,
    fence: undefined,
    storyUi: false,
  };
}

export function advanceParagraphBlockCursor(
  previous: ParagraphBlockCursor | null,
  text: string
): ParagraphBlockCursor {
  if (previous && previous.text === text) return previous;
  const canReuse =
    previous !== null &&
    previous.scannedEnd > 0 &&
    text.length >= previous.text.length &&
    text.slice(0, previous.text.length) === previous.text;
  let fence = canReuse ? previous.fence : undefined;
  let storyUi = canReuse ? previous.storyUi : false;
  let blockStart = canReuse ? previous.blockStart : 0;
  let boundary = canReuse ? previous.boundary : 0;
  let pos = canReuse ? previous.scannedEnd : 0;
  let newBlocks: string[] | null = null;

  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    if (nl < 0) break;
    const offset = nl + 1;
    const contentEnd = nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    const content = text.slice(pos, contentEnd);
    pos = offset;

    if (fence) {
      const closing = content.match(fenceClosing)?.[1];
      if (closing?.[0] === fence[0] && closing.length >= fence.length) fence = undefined;
      continue;
    }
    const opening = content.match(fenceOpening);
    if (opening && !(opening[1][0] === '`' && opening[2].includes('`'))) {
      fence = opening[1];
      continue;
    }
    if (content.includes('<')) {
      const contentWithoutInlineCode = content.includes('`')
        ? content.replace(/(`+)[^\r\n]*?\1/gu, '')
        : content;
      const opened = Math.max(
        contentWithoutInlineCode.lastIndexOf('<story-ui'),
        contentWithoutInlineCode.lastIndexOf('<a2ui>')
      );
      const closed = Math.max(
        contentWithoutInlineCode.lastIndexOf('</story-ui>'),
        contentWithoutInlineCode.lastIndexOf('</a2ui>')
      );
      if (opened > closed) storyUi = true;
      else if (closed >= 0) storyUi = false;
    }
    if (!storyUi && !content.trim()) {
      const chunk = text.slice(blockStart, offset);
      if (chunk.trim()) {
        if (!newBlocks) newBlocks = [];
        newBlocks.push(chunk);
      }
      blockStart = offset;
      boundary = offset;
    }
  }

  const blocks = canReuse
    ? newBlocks
      ? [...previous.blocks, ...newBlocks]
      : previous.blocks
    : (newBlocks ?? []);

  return {
    text,
    blocks,
    pending: text.slice(boundary),
    scannedEnd: pos,
    blockStart,
    boundary,
    fence,
    storyUi,
  };
}

export function splitCompletedParagraphBlocks(text: string): {
  blocks: string[];
  pending: string;
} {
  const result = advanceParagraphBlockCursor(null, text);
  return { blocks: result.blocks as string[], pending: result.pending };
}
