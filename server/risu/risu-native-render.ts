import { createReadingMarkdown } from '../../core/reading-markdown.js';
import {
  nativeRisuAssetNameResolver,
  nativeRisuDisplayBackground,
  nativeRisuRegex,
  type RisuContentSource,
} from '../../core/risu-native.js';
import {
  createNativeRisuCbs,
  type NativeRisuCbsContext,
  type NativeRisuCbsEvaluator,
} from './risu-native-cbs.js';
import { runNativeRisuWorker } from './risu-native-worker.js';

export type NativeRisuRenderInput = {
  native: RisuContentSource;
  text: string;
  context: Omit<NativeRisuCbsContext, 'native' | 'random'>;
  timeoutMs?: number;
  storyUiTokenPrefix?: string;
  translation?: boolean;
  disableAssets?: boolean;
};
export type NativeRisuRenderResult = {
  html: string;
  css: string;
  issues: string[];
};
export const NATIVE_RISU_REGEX_MODES = [
  'editinput',
  'editoutput',
  'editprocess',
  'editdisplay',
  'edittrans',
] as const;
export type NativeRisuRegexMode = (typeof NATIVE_RISU_REGEX_MODES)[number];
export type NativeRisuTextInput = NativeRisuRenderInput & {
  mode: NativeRisuRegexMode;
  trace?: boolean;
};
export type NativeRisuTextStep = { script: number | null; before: string; after: string };
export type NativeRisuTextResult = {
  text: string;
  variables: Record<string, string>;
  issues: string[];
  steps?: NativeRisuTextStep[];
  stepsTruncated?: boolean;
};
const TRACE_MAX_CHARS = 4_000_000;
export const NATIVE_RISU_ASSET_TAG =
  /{{(raw|path|img|image|video|audio|bgm|bg|emotion|asset|video-img|source)::([^{}]*?)}}/gims;
const escapeAttribute = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
const assetNames = new Set([
  'asset',
  'image',
  'img',
  'emotion',
  'raw',
  'path',
  'source',
  'bg',
  'audio',
  'video',
  'video-img',
  'bgm',
]);

const localAssetUrl = /^\/api\/(?:package-image-blobs|assets)\/[A-Za-z0-9_.-]+$/u;
const assetMaxDifference = 4;

// https://github.com/kwaroran/RisuAI/blob/cad8595aa39620df4246f56918f0962c2aa0263a/src/ts/parser/parser.svelte.ts#L653-L662 (2026-11-20):
// Risu's trimmer strips one of these media extensions, trims, then deletes the characters
// matched by `/[_ -.]/g`; other whitespace such as tabs stays.
function normalizedAssetName(value: string): string {
  let name = value.toLocaleLowerCase();
  for (const extension of [
    'webp',
    'png',
    'jpg',
    'jpeg',
    'gif',
    'mp4',
    'webm',
    'avi',
    'm4p',
    'm4v',
    'mp3',
    'wav',
    'ogg',
  ])
    if (name.endsWith(`.${extension}`)) name = name.slice(0, -extension.length - 1);
  return name.trim().replace(/[_ .-]/gu, '');
}

// https://github.com/kwaroran/RisuAI/blob/cad8595aa39620df4246f56918f0962c2aa0263a/src/ts/parser/parser.svelte.ts#L599-L651 (2026-11-20):
// getClosestMatch keeps the asset with the smallest getDistance, a Levenshtein distance over
// UTF-16 code units (`charAt`), and rejects it when that distance exceeds assetMaxDifference.
function assetDistance(a: string, b: string, limit: number): number {
  const outside = limit + 1;
  if (Math.abs(a.length - b.length) > limit) return outside;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let previous = new Uint32Array(b.length + 1).fill(outside);
  let current = new Uint32Array(b.length + 1).fill(outside);
  for (let j = 0; j <= Math.min(b.length, limit); j++) previous[j] = j;
  for (let i = 1; i <= a.length; i++) {
    const start = Math.max(1, i - limit);
    const end = Math.min(b.length, i + limit);
    current[start - 1] = start === 1 ? Math.min(i, outside) : outside;
    let smallest = current[start - 1];
    for (let j = start; j <= end; j++) {
      current[j] = Math.min(
        previous[j - 1] + (a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1),
        previous[j] + 1,
        current[j - 1] + 1
      );
      smallest = Math.min(smallest, current[j]);
    }
    if (smallest > limit) return outside;
    if (end < b.length) current[end + 1] = outside;
    [previous, current] = [current, previous];
  }
  return previous[b.length];
}

export function createAssetResolver(
  input: Pick<NativeRisuRenderInput, 'native'> & {
    context: Pick<NativeRisuRenderInput['context'], 'assetUrls' | 'nativeWorkAssetUrls'>;
  }
): (name: string) => string | undefined {
  const urls = input.context.assetUrls ?? {};
  const nativeWorkUrls = input.context.nativeWorkAssetUrls ?? {};
  const exact = new Map<string, string>();
  const candidates: { name: string; url: string }[] = [];
  const aliasesOf = nativeRisuAssetNameResolver(input.native);
  for (const asset of input.native.assets) {
    const aliases = aliasesOf(asset);
    const url = aliases.map((name) => urls[name]).find(Boolean) ?? urls[asset.imageId];
    if (!url || !localAssetUrl.test(url)) continue;
    for (const alias of aliases) exact.set(alias.toLocaleLowerCase(), url);
    candidates.push({ name: normalizedAssetName(asset.name), url });
  }
  const storedUrls = new Set(candidates.map((asset) => asset.url));
  for (const [name, url] of Object.entries(urls)) {
    if (storedUrls.has(url)) exact.set(name.toLocaleLowerCase(), url);
  }
  for (const [name, url] of Object.entries(nativeWorkUrls)) {
    const key = name.toLocaleLowerCase();
    if (localAssetUrl.test(url) && !exact.has(key)) exact.set(key, url);
  }
  const resolved = new Map<string, string | undefined>();
  return (rawName) => {
    const name = rawName.trim().toLocaleLowerCase();
    const match = exact.get(name) ?? exact.get(name.replace(/\$\d{1,2}/gu, '').trim());
    if (match) return match;
    if (resolved.has(name)) return resolved.get(name);
    const normalized = normalizedAssetName(name);
    let closest: string | undefined;
    let distance = assetMaxDifference + 1;
    for (const asset of candidates) {
      const next = assetDistance(normalized, asset.name, distance - 1);
      if (next < distance) {
        closest = asset.url;
        distance = next;
        if (distance === 0) break;
      }
    }
    resolved.set(name, closest);
    return closest;
  };
}

const DISABLED_ASSET_SENTINEL = '__uimori_disabled_asset__';
const DISABLED_ASSET_MARKER = '<span data-uimori-asset-removed="1" hidden></span>';
const DISABLED_ASSET_CSS_PROPS = new Set([
  'background',
  'background-image',
  'mask',
  'mask-image',
  '-webkit-mask',
  '-webkit-mask-image',
  'border-image',
  'border-image-source',
  'list-style',
  'list-style-image',
  'content',
]);
const DISABLED_ASSET_IMG_TAG_RE = /<img\b[^>]*>/giu;
const DISABLED_ASSET_AUDIO_TAG_RE = /<audio\b[^>]*>[\s\S]*?<\/audio\s*>/giu;
const DISABLED_ASSET_VIDEO_TAG_RE = /<video\b[^>]*>[\s\S]*?<\/video\s*>/giu;
const EMPTY_WRAPPER_PASS_RE =
  /<(p|figure|div|span|center|table|thead|tbody|tr|td)\b(?![^>]*\bclass\s*=\s*['"][^'"]*\brisu-chat(?:-text)?\b)(?![^>]*\bdata-uimori-story-ui\b)(?![^>]*\bdata-risu-message-index\b)(?![^>]*\brisu-(?:btn|trigger|form)\b)[^>]*>\s*(?:<span data-uimori-asset-removed="1" hidden><\/span>\s*)+<\/\1\s*>/giu;
const EMPTY_BG_WRAPPER_RE =
  /<(div|figure|span|section)\b[^>]*\bdata-uimori-asset-removed="bg"[^>]*>\s*<\/\1\s*>/giu;

function decodeCssIdentEscapes(raw: string): string {
  return raw.replace(
    /\\(?:([0-9a-f]{1,6})(?:\r\n|[\t\n\f\r ])?|([^\n\r\f]))/giu,
    (_m, hex: string | undefined, ch: string | undefined) => {
      if (ch !== undefined) return ch;
      const code = Number.parseInt(hex!, 16);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '\uFFFD';
      return String.fromCodePoint(code);
    }
  );
}

function skipCssCommentOrString(css: string, index: number): number {
  const ch = css[index];
  if (ch === '/' && css[index + 1] === '*') {
    const end = css.indexOf('*/', index + 2);
    return end === -1 ? css.length : end + 2;
  }
  if (ch === '"' || ch === "'") {
    let i = index + 1;
    while (i < css.length) {
      if (css[i] === '\\') {
        i += 2;
        continue;
      }
      if (css[i] === ch) return i + 1;
      i++;
    }
    return css.length;
  }
  return -1;
}

function consumeCssIdent(css: string, start: number): number {
  let i = start;
  while (i < css.length) {
    const ch = css[i]!;
    if (ch === '\\') {
      if (i + 1 >= css.length) break;
      const next = css[i + 1]!;
      if (next === '\n' || next === '\r' || next === '\f') break;
      if (/[0-9a-f]/iu.test(next)) {
        let j = i + 1;
        while (j < css.length && j - (i + 1) < 6 && /[0-9a-f]/iu.test(css[j]!)) j++;
        if (css[j] === '\r' && css[j + 1] === '\n') j += 2;
        else if (
          css[j] === ' ' ||
          css[j] === '\t' ||
          css[j] === '\n' ||
          css[j] === '\r' ||
          css[j] === '\f'
        )
          j++;
        i = j;
        continue;
      }
      i += 2;
      continue;
    }
    if (/[a-zA-Z0-9_-]/u.test(ch) || ch.charCodeAt(0) >= 0x80) {
      i++;
      continue;
    }
    break;
  }
  return i;
}

function cssValueReferencesDisabledAsset(value: string): boolean {
  let i = 0;
  while (i < value.length) {
    const skipped = skipCssCommentOrString(value, i);
    if (skipped !== -1) {
      i = skipped;
      continue;
    }
    const identEnd = consumeCssIdent(value, i);
    if (identEnd > i && value[identEnd] === '(') {
      const fnName = decodeCssIdentEscapes(value.slice(i, identEnd)).trim().toLowerCase();
      if (fnName === 'url' || fnName === 'image-set' || fnName === '-webkit-image-set') {
        let depth = 1;
        let j = identEnd + 1;
        const isBareUrl = fnName === 'url';
        while (j < value.length && depth > 0) {
          if (value[j] === '/' && value[j + 1] === '*') {
            const commentEnd = value.indexOf('*/', j + 2);
            j = commentEnd === -1 ? value.length : commentEnd + 2;
            continue;
          }
          if (value[j] === '\\') {
            j += 2;
            continue;
          }
          if (value[j] === '"' || value[j] === "'") {
            const quote = value[j];
            if (!isBareUrl || value.slice(identEnd + 1, j).trim() === '') {
              j++;
              while (j < value.length) {
                if (value[j] === '\\') {
                  j += 2;
                  continue;
                }
                if (value[j] === quote) {
                  j++;
                  break;
                }
                j++;
              }
              continue;
            }
          }
          if (value[j] === '(') depth++;
          else if (value[j] === ')') depth--;
          j++;
        }
        const args = decodeCssIdentEscapes(
          value.slice(identEnd + 1, Math.max(identEnd + 1, j - 1))
        );
        if (args.includes(DISABLED_ASSET_SENTINEL) || /\/api\/package-image-blobs\//iu.test(args)) {
          return true;
        }
        i = j;
        continue;
      }
      // Enter other functions (e.g. var(), cross-fade()) so nested url() calls are still scanned
      i = identEnd + 1;
      continue;
    }
    i = identEnd > i ? identEnd : i + 1;
  }
  return false;
}

function stripDisabledAssetCss(css: string): { css: string; removed: boolean } {
  if (!css.includes(DISABLED_ASSET_SENTINEL) && !/\/api\/package-image-blobs\//iu.test(css)) {
    return { css, removed: false };
  }
  let out = '';
  let removed = false;
  let segmentStart = 0;
  let parenDepth = 0;
  let i = 0;
  const flushDecl = (end: number, includeTerminator: string) => {
    const raw = css.slice(segmentStart, end);
    // Find first top-level ':' outside comments/strings
    let colonIdx = -1;
    let k = 0;
    while (k < raw.length) {
      const skipped = skipCssCommentOrString(raw, k);
      if (skipped !== -1) {
        k = skipped;
        continue;
      }
      if (raw[k] === ':') {
        colonIdx = k;
        break;
      }
      k++;
    }
    if (colonIdx !== -1) {
      const prop = decodeCssIdentEscapes(raw.slice(0, colonIdx).replace(/\/\*[\s\S]*?\*\//gu, ''))
        .trim()
        .toLowerCase();
      const val = raw.slice(colonIdx + 1);
      if (DISABLED_ASSET_CSS_PROPS.has(prop) && cssValueReferencesDisabledAsset(val)) {
        removed = true;
        if (includeTerminator === '}') out += '}';
        return;
      }
    }
    out += raw + includeTerminator;
  };
  while (i < css.length) {
    const skipped = skipCssCommentOrString(css, i);
    if (skipped !== -1) {
      i = skipped;
      continue;
    }
    const ch = css[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
    } else if (ch === ')' && parenDepth > 0) {
      parenDepth--;
    } else if (parenDepth === 0 && (ch === '{' || ch === ';' || ch === '}')) {
      if (ch === '{') {
        out += css.slice(segmentStart, i + 1);
      } else {
        flushDecl(i, ch);
      }
      segmentStart = i + 1;
    }
    i++;
  }
  if (segmentStart < css.length) {
    flushDecl(css.length, '');
  }
  return { css: out, removed };
}

function isDisabledMediaSrc(tag: string): boolean {
  const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu.exec(tag);
  if (!srcMatch) return true;
  const src = (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '').trim();
  return (
    src === '' ||
    src.includes(DISABLED_ASSET_SENTINEL) ||
    /^\/api\/package-image-blobs\//iu.test(src)
  );
}

export function stripDisabledAssetHtml(html: string): string {
  let out = html
    .replace(DISABLED_ASSET_IMG_TAG_RE, (tag) =>
      isDisabledMediaSrc(tag) ? DISABLED_ASSET_MARKER : tag
    )
    .replace(DISABLED_ASSET_AUDIO_TAG_RE, (tag) =>
      isDisabledMediaSrc(tag) ? DISABLED_ASSET_MARKER : tag
    )
    .replace(DISABLED_ASSET_VIDEO_TAG_RE, (tag) =>
      isDisabledMediaSrc(tag) ? DISABLED_ASSET_MARKER : tag
    )
    .replace(/<([a-z][a-z0-9-]*)\b([^>]*)>/giu, (openTag, tagName: string, attrs: string) => {
      if (!/\bstyle\s*=/iu.test(attrs)) return openTag;
      let removedAny = false;
      const cleanedAttrs = attrs.replace(
        /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/iu,
        (_styleAttr, dq: string | undefined, sq: string | undefined) => {
          const quote = dq !== undefined ? '"' : "'";
          const stripped = stripDisabledAssetCss(dq ?? sq ?? '');
          if (!stripped.removed) return _styleAttr;
          removedAny = true;
          const value = stripped.css.trim();
          return value ? `style=${quote}${value}${quote}` : '';
        }
      );
      if (!removedAny) return openTag;
      const marked = /\bdata-uimori-asset-removed=/iu.test(cleanedAttrs)
        ? cleanedAttrs
        : `${cleanedAttrs} data-uimori-asset-removed="bg"`;
      return `<${tagName}${marked}>`;
    })
    .replace(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/giu, (block, css: string) => {
      const stripped = stripDisabledAssetCss(css);
      return stripped.removed ? block.replace(css, stripped.css) : block;
    })
    .replaceAll(DISABLED_ASSET_SENTINEL, '');
  for (let pass = 0; pass < 4; pass++) {
    const next = out
      .replace(EMPTY_BG_WRAPPER_RE, DISABLED_ASSET_MARKER)
      .replace(EMPTY_WRAPPER_PASS_RE, DISABLED_ASSET_MARKER);
    if (next === out) break;
    out = next;
  }
  return out;
}

function assets(
  text: string,
  resolve: (name: string) => string | undefined,
  issues: string[],
  disableAssets = false
) {
  return text.replace(NATIVE_RISU_ASSET_TAG, (tag, rawType: string, name: string) => {
    const type = rawType.toLowerCase();
    if (disableAssets) {
      return ['raw', 'path', 'source'].includes(type)
        ? DISABLED_ASSET_SENTINEL
        : DISABLED_ASSET_MARKER;
    }
    const url = resolve(name);
    if (!url) {
      issues.push(`asset:${name.trim()}`);
      return type === 'raw' || type === 'path' || type === 'source' ? '' : tag;
    }
    if (['raw', 'path', 'source'].includes(type)) return url;
    const safe = escapeAttribute(url);
    if (type === 'audio' || type === 'bgm') return `<audio controls src="${safe}"></audio>`;
    if (type === 'video' || type === 'video-img') return `<video controls src="${safe}"></video>`;
    if (type === 'bg')
      return `<div class="risu-background" style="background-image:url('${safe}')"></div>`;
    const img = `<img src="${safe}" alt="${escapeAttribute(name)}">`;
    return type === 'image' ? `<div class="risu-inlay-image">${img}</div>` : img;
  });
}

export type CompiledNativeRisuRegexEntry = ReturnType<typeof nativeRisuRegexPlan>[number] & {
  dynamic: boolean;
  regex?: RegExp;
  compileError: boolean;
  kind: 'move' | 'replace' | 'noop' | 'unsupported-command';
  moveTop: boolean;
  replaceWith: string;
};

export function compileNativeRisuRegexPlan(
  native: RisuContentSource,
  mode: NativeRisuRegexMode
): CompiledNativeRisuRegexEntry[] {
  const compiled: CompiledNativeRisuRegexEntry[] = [];
  for (const entry of nativeRisuRegexPlan(native, mode)) {
    if (!entry.script.in) continue;
    const dynamic = entry.actions.includes('cbs');
    let regex: RegExp | undefined;
    let compileError = false;
    if (!dynamic) {
      try {
        regex = new RegExp(entry.script.in, entry.flags);
      } catch {
        compileError = true;
      }
    }
    let kind: CompiledNativeRisuRegexEntry['kind'];
    let moveTop = false;
    let replaceWith = '';
    if (entry.moving) {
      kind = 'move';
      moveTop = entry.replacement.startsWith('@@move_top') || entry.actions.includes('move_top');
      replaceWith = entry.replacement.replace(/^@@move_(?:top|bottom)\s*/u, '');
    } else if (entry.replacement.startsWith('@@')) {
      if (/^@@(?:emo|inject)\b/iu.test(entry.replacement)) {
        const stripped = entry.replacement.replace(/^@@(?:emo|inject)[^\n]*\n?/iu, '');
        kind = stripped ? 'replace' : 'noop';
        replaceWith = stripped;
      } else {
        kind = 'unsupported-command';
      }
    } else {
      kind = 'replace';
      replaceWith = entry.replacement;
    }
    compiled.push({
      ...entry,
      dynamic,
      regex,
      compileError,
      kind,
      moveTop,
      replaceWith,
    });
  }
  return compiled;
}

export function processNativeRisuTextWithPlan(options: {
  text: string;
  mode: NativeRisuRegexMode;
  cbs: NativeRisuCbsEvaluator;
  plan: readonly CompiledNativeRisuRegexEntry[];
  messageIndex?: number;
  issues: string[];
  trace?: boolean;
}): { text: string; steps?: NativeRisuTextStep[]; stepsTruncated?: boolean } {
  if (options.text.length > 2_000_000) throw new Error('RISU_NATIVE_TEXT_LIMIT');
  const role =
    options.mode === 'editinput' ? 'user' : options.mode === 'editoutput' ? 'assistant' : undefined;
  const steps: NativeRisuTextStep[] = [];
  let traced = 0;
  let stepsTruncated = false;
  const record = (script: number | null, before: string, after: string) => {
    if (!options.trace || before === after) return;
    traced += before.length + after.length;
    if (traced > TRACE_MAX_CHARS) stepsTruncated = true;
    else steps.push({ script, before, after });
  };
  let text = options.cbs.parse(options.text, role, options.messageIndex);
  record(null, options.text, text);
  for (const entry of options.plan) {
    const before = text;
    if (entry.compileError) {
      options.issues.push(`regex:${entry.index}`);
      continue;
    }
    try {
      const regex = entry.dynamic
        ? new RegExp(options.cbs.parse(entry.script.in, role, options.messageIndex), entry.flags)
        : entry.regex!;
      if (entry.kind === 'move') {
        regex.lastIndex = 0;
        const found = regex.exec(text);
        if (found) {
          regex.lastIndex = 0;
          const moved = found[0].replace(regex, entry.replaceWith);
          regex.lastIndex = 0;
          text = text.replace(regex, '');
          text = entry.moveTop ? `${moved}\n${text}` : `${text}\n${moved}`;
        }
      } else if (entry.kind === 'replace') {
        regex.lastIndex = 0;
        text = text.replace(regex, entry.replaceWith);
      } else if (entry.kind === 'unsupported-command') {
        options.issues.push(`regex-command:${entry.index}`);
      }
      if (text.length > 2_000_000) throw new Error('RISU_NATIVE_TEXT_LIMIT');
      if (text !== before) text = options.cbs.parse(text, role, options.messageIndex);
    } catch (error) {
      if (error instanceof Error && /LIMIT|TIMEOUT/u.test(error.message)) throw error;
      options.issues.push(`regex:${entry.index}`);
    }
    record(entry.index, before, text);
  }
  return {
    text,
    ...(options.trace ? { steps, ...(stepsTruncated ? { stepsTruncated } : {}) } : {}),
  };
}

// https://github.com/kwaroran/RisuAI/blob/cad8595aa39620df4246f56918f0962c2aa0263a/src/ts/process/scripts.ts#L133-L341 (2026-11-20):
// processScriptFull runs risuChatParser on the text, then applies the regex scripts of the given
// mode sorted by descending `<order N>`, running risuChatParser again on each replacement.
export function processNativeRisuTextInWorker(input: NativeRisuTextInput): NativeRisuTextResult {
  if (input.text.length > 2_000_000) throw new Error('RISU_NATIVE_TEXT_LIMIT');
  const context = {
    ...input.context,
    native: input.native,
    variables: { ...input.context.variables },
  };
  const cbs = createNativeRisuCbs(context);
  const plan = compileNativeRisuRegexPlan(input.native, input.mode);
  const issues: string[] = [];
  const result = processNativeRisuTextWithPlan({
    text: input.text,
    mode: input.mode,
    cbs,
    plan,
    issues,
    trace: input.trace,
  });
  return {
    ...result,
    variables: context.variables,
    issues: [...new Set([...issues, ...cbs.issues])],
  };
}

export function nativeRisuRegexPlan(native: RisuContentSource, mode: NativeRisuRegexMode) {
  return nativeRisuRegex(native)
    .map((script, index) => ({ script, index }))
    .filter(({ script }) => script.type === mode)
    .map(({ script, index }) => {
      const actions: string[] = [];
      let order = 0;
      const flag = (script.ableFlag ? script.flag || 'g' : 'g').replace(
        /<([^>]+)>/gu,
        (_tag, metas: string) => {
          for (const meta of metas.split(',').map((value) => value.trim())) {
            if (meta.startsWith('order ')) order = Number.parseInt(meta.slice(6), 10) || 0;
            else actions.push(meta);
          }
          return '';
        }
      );
      let replacement = script.out.replaceAll('$n', '\n').replaceAll('{{data}}', '$&');
      const moving =
        replacement.startsWith('@@move_top') ||
        replacement.startsWith('@@move_bottom') ||
        actions.includes('move_top') ||
        actions.includes('move_bottom');
      let flags = [...new Set(flag.replace(/[^dgimsuvy]/gu, '').split(''))].join('') || 'u';
      if (moving) flags = flags.replaceAll('g', '');
      if (replacement.endsWith('>') && !actions.includes('no_end_nl')) replacement += '\n';
      return { script, index, order, actions, flags, moving, replacement };
    })
    .sort((a, b) => b.order - a.order || a.index - b.index);
}

export function processNativeRisuText(
  input: NativeRisuTextInput,
  signal?: AbortSignal
): Promise<NativeRisuTextResult> {
  return runNativeRisuWorker(
    new URL('./risu-native-render.js', import.meta.url),
    'processNativeRisuTextInWorker',
    input,
    input.timeoutMs,
    signal
  );
}

let nativeMarkdown: ReturnType<typeof createReadingMarkdown> | undefined;

function getNativeReadingMarkdown() {
  return (nativeMarkdown ??= createReadingMarkdown('native'));
}

export function renderNativeRisuMessageInWorker(
  input: NativeRisuRenderInput
): NativeRisuRenderResult {
  const disableAssets = input.disableAssets === true || input.context.disableAssets === true;
  const issues: string[] = [];
  const resolveAsset = createAssetResolver(input);
  let initialText = assets(input.text, resolveAsset, issues, disableAssets);
  let initialVariables = input.context.variables;
  if (input.translation) {
    const trans = processNativeRisuTextInWorker({
      ...input,
      text: initialText,
      mode: 'edittrans',
    });
    issues.push(...trans.issues);
    initialText = trans.text;
    initialVariables = trans.variables;
  }
  const processed = processNativeRisuTextInWorker({
    ...input,
    context: { ...input.context, variables: initialVariables },
    text: initialText,
    mode: 'editdisplay',
  });
  issues.push(...processed.issues);
  const cbs = createNativeRisuCbs({
    ...input.context,
    native: input.native,
    variables: processed.variables,
    ...(disableAssets ? { disableAssets: true } : {}),
  });
  let text = assets(processed.text, resolveAsset, issues, disableAssets);
  const background = assets(
    cbs.parse(nativeRisuDisplayBackground(input.native)),
    resolveAsset,
    issues,
    disableAssets
  );
  const styles: string[] = [];
  text = text.replace(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/giu, (_tag, css: string) => {
    styles.push(css);
    return `\n\n<risu-style data-index="${styles.length - 1}"></risu-style>\n\n`;
  });
  if (input.storyUiTokenPrefix) {
    const escaped = input.storyUiTokenPrefix.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    text = text.replace(
      new RegExp(`${escaped}(\\d+)END`, 'gu'),
      (_token, ordinal: string) => `\n\n<div data-uimori-story-ui="${ordinal}"></div>\n\n`
    );
  }
  const md = getNativeReadingMarkdown();
  const environment = {};
  const tokens = md.parse(text, environment);
  let html = md.renderer.render(tokens, md.options, environment);
  html = html.replace(/<risu-style data-index="(\d+)"><\/risu-style>/gu, (_tag, index: string) => {
    const css = styles[Number(index)];
    return css === undefined ? '' : `<style>${css.replace(/<\/(?=style)/giu, '<\\/')}</style>`;
  });
  html = `${background}<div class="risu-chat risu-chat-text">${html}</div>`;
  if (disableAssets) html = stripDisabledAssetHtml(html);
  if (html.length > 4_000_000) throw new Error('RISU_NATIVE_TEXT_LIMIT');
  return {
    html,
    css: '',
    issues: [...new Set([...issues, ...cbs.issues].filter((name) => !assetNames.has(name)))],
  };
}

export function renderNativeRisuMessage(
  input: NativeRisuRenderInput,
  signal?: AbortSignal
): Promise<NativeRisuRenderResult> {
  return runNativeRisuWorker(
    new URL('./risu-native-render.js', import.meta.url),
    'renderNativeRisuMessageInWorker',
    input,
    input.timeoutMs,
    signal
  );
}

/**
 * Renders Risu character onboarding HTML (modal body or custom floating button) in an isolated
 * worker following RisuAI's `parseOnboardingHTML` pipeline:
 * 1) asset tags (`{{img::...}}`, `{{raw::...}}`, ...),
 * 2) read-only CBS evaluation with live chat variables,
 * 3) second-pass asset tags (for asset macros produced inside `{{#when}}` etc.),
 * 4) disabled-asset cleanup when `botAssets` is turned off.
 * Unlike chat messages, onboarding HTML is NOT run through markdown-it so creator HTML/CSS stays intact.
 * @deprecated Only the 1.x Risu onboarding API renders these templates.
 */
export function renderNativeRisuOnboardingHtmlInWorker(
  input: NativeRisuRenderInput
): NativeRisuRenderResult {
  const disableAssets = input.disableAssets === true || input.context.disableAssets === true;
  const issues: string[] = [];
  const resolveAsset = createAssetResolver(input);
  const initialText = assets(input.text, resolveAsset, issues, disableAssets);
  const cbs = createNativeRisuCbs({
    ...input.context,
    native: input.native,
    variables: { ...input.context.variables },
    rmVar: true,
    displaying: true,
    firstMessage: true,
    messageIndex: -1,
    ...(disableAssets ? { disableAssets: true } : {}),
  });
  const evaluated = cbs.parse(initialText, 'assistant', -1);
  let html = assets(evaluated, resolveAsset, issues, disableAssets);
  if (disableAssets) html = stripDisabledAssetHtml(html);
  if (html.length > 4_000_000) throw new Error('RISU_NATIVE_TEXT_LIMIT');
  return {
    html,
    css: '',
    issues: [...new Set([...issues, ...cbs.issues].filter((name) => !assetNames.has(name)))],
  };
}

/** @deprecated 1.x Risu onboarding compatibility. The reader no longer opens the wizard. */
export function renderNativeRisuOnboardingHtml(
  input: NativeRisuRenderInput,
  signal?: AbortSignal
): Promise<NativeRisuRenderResult> {
  return runNativeRisuWorker(
    new URL('./risu-native-render.js', import.meta.url),
    'renderNativeRisuOnboardingHtmlInWorker',
    input,
    input.timeoutMs,
    signal
  );
}
