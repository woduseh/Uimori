import { createReadingMarkdown } from '../../core/reading-markdown.js';
import {
  nativeRisuAssetNameResolver,
  nativeRisuDisplayBackground,
  nativeRisuRegex,
  normalizeRisuContentSource,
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
    context: Pick<NativeRisuRenderInput['context'], 'assetUrls'>;
  }
): (name: string) => string | undefined {
  const urls = input.context.assetUrls ?? {};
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
  for (const [name, url] of Object.entries(urls))
    if (storedUrls.has(url)) exact.set(name.toLocaleLowerCase(), url);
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
    if (resolved.size >= 1024) resolved.clear();
    resolved.set(name, closest);
    return closest;
  };
}

const DISABLED_ASSET_SENTINEL = '__uimori_disabled_asset__';
const DISABLED_ASSET_MARKER = '<span data-uimori-asset-removed="1" hidden></span>';
const DISABLED_ASSET_BG_DECL_RE =
  /background(?:-image)?\s*:\s*[^;{}]*url\(\s*['"]?(?:__uimori_disabled_asset__|\/api\/package-image-blobs\/[^)'"]*)['"]?\s*\)[^;{}]*;?/giu;
const DISABLED_ASSET_IMG_TAG_RE = /<img\b[^>]*>/giu;
const DISABLED_ASSET_AUDIO_TAG_RE = /<audio\b[^>]*>[\s\S]*?<\/audio\s*>/giu;
const DISABLED_ASSET_VIDEO_TAG_RE = /<video\b[^>]*>[\s\S]*?<\/video\s*>/giu;
const EMPTY_WRAPPER_PASS_RE =
  /<(p|figure|div|span|center|table|thead|tbody|tr|td)\b(?![^>]*\bclass\s*=\s*['"][^'"]*\brisu-chat(?:-text)?\b)(?![^>]*\bdata-uimori-story-ui\b)(?![^>]*\bdata-risu-message-index\b)(?![^>]*\brisu-(?:btn|trigger|form)\b)[^>]*>\s*(?:<span data-uimori-asset-removed="1" hidden><\/span>\s*)+<\/\1\s*>/giu;
const EMPTY_BG_WRAPPER_RE =
  /<(div|figure|span|section)\b[^>]*\bdata-uimori-asset-removed="bg"[^>]*>\s*<\/\1\s*>/giu;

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
      if (!/\bstyle\s*=/iu.test(attrs) || !DISABLED_ASSET_BG_DECL_RE.test(attrs)) return openTag;
      DISABLED_ASSET_BG_DECL_RE.lastIndex = 0;
      const cleanedAttrs = attrs.replace(
        /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/iu,
        (_styleAttr, dq: string | undefined, sq: string | undefined) => {
          const quote = dq !== undefined ? '"' : "'";
          const value = (dq ?? sq ?? '').replace(DISABLED_ASSET_BG_DECL_RE, '').trim();
          return value ? `style=${quote}${value}${quote}` : '';
        }
      );
      const marked = /\bdata-uimori-asset-removed=/iu.test(cleanedAttrs)
        ? cleanedAttrs
        : `${cleanedAttrs} data-uimori-asset-removed="bg"`;
      return `<${tagName}${marked}>`;
    })
    .replace(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/giu, (block, css: string) =>
      block.replace(css, css.replace(DISABLED_ASSET_BG_DECL_RE, ''))
    )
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

type CompiledNativeRisuRenderContext = {
  normalizedNative: RisuContentSource;
  resolveAsset: (name: string) => string | undefined;
  editDisplayPlan: CompiledNativeRisuRegexEntry[];
  editTransPlan?: CompiledNativeRisuRegexEntry[];
  displayBackground: string;
  cbs: NativeRisuCbsEvaluator;
};

const COMPILED_RENDER_CONTEXT_MAX_ENTRIES = 2;
const compiledRenderContextCache = new Map<string, CompiledNativeRisuRenderContext>();
let nativeMarkdown: ReturnType<typeof createReadingMarkdown> | undefined;

function getNativeReadingMarkdown() {
  return (nativeMarkdown ??= createReadingMarkdown('native'));
}

function appendStringField(parts: string[], value: unknown) {
  parts.push(typeof value === 'string' ? value : '');
}

function appendProseFingerprint(parts: string[], value: unknown) {
  if (typeof value !== 'string') {
    parts.push('');
    return;
  }
  parts.push(
    value.length <= 128 ? value : `${value.length}:${value.slice(0, 32)}:${value.slice(-32)}`
  );
}

function compiledRenderContextKey(input: NativeRisuRenderInput, disableAssets: boolean): string {
  const { native, context } = input;
  const parts: string[] = [
    native.sourceHash ?? '',
    disableAssets ? '1' : '0',
    context.templateDefaultVariables ?? '',
    context.charName ?? '',
    context.userName ?? '',
    context.modelName ?? '',
    context.maxContext === undefined ? '' : String(context.maxContext),
    context.jailbreakToggle ? '1' : '0',
  ];
  appendProseFingerprint(parts, context.persona);
  appendProseFingerprint(parts, context.mainPrompt);
  appendProseFingerprint(parts, context.jailbreak);
  appendProseFingerprint(parts, context.globalNote);
  const card = native.card ?? {};
  appendStringField(parts, card.name);
  appendStringField(parts, card.nickname);
  appendProseFingerprint(parts, card.first_mes);
  appendProseFingerprint(parts, card.description);
  appendProseFingerprint(parts, card.personality);
  appendProseFingerprint(parts, card.scenario);
  appendProseFingerprint(parts, card.mes_example);
  if (Array.isArray(card.alternate_greetings)) {
    parts.push('AG', String(card.alternate_greetings.length));
    for (const greeting of card.alternate_greetings) appendProseFingerprint(parts, greeting);
  }
  const risuExt =
    card.extensions &&
    typeof card.extensions === 'object' &&
    !Array.isArray(card.extensions) &&
    (card.extensions as Record<string, unknown>).risuai &&
    typeof (card.extensions as Record<string, unknown>).risuai === 'object' &&
    !Array.isArray((card.extensions as Record<string, unknown>).risuai)
      ? ((card.extensions as Record<string, unknown>).risuai as Record<string, unknown>)
      : undefined;
  appendStringField(parts, risuExt?.backgroundHTML);
  appendStringField(parts, risuExt?.defaultVariables);
  appendStringField(parts, risuExt?.toggles);
  parts.push(risuExt?.lowLevelAccess === true ? '1' : '0');
  if (Array.isArray(card.assets)) {
    parts.push('CA', String(card.assets.length));
    for (const entry of card.assets) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const record = entry as Record<string, unknown>;
        appendStringField(parts, record.name);
        appendStringField(parts, record.uri);
        appendStringField(parts, record.ext);
      }
    }
  }
  const mod = native.module;
  if (mod) {
    parts.push('M');
    appendStringField(parts, mod.id);
    appendStringField(parts, mod.name);
    appendStringField(parts, mod.namespace);
    appendStringField(parts, mod.backgroundEmbedding);
    appendStringField(parts, mod.defaultVariables);
    appendStringField(parts, mod.customModuleToggle);
    parts.push(mod.lowLevelAccess === true ? '1' : '0');
  }
  const scripts = mod ? mod.regex : risuExt?.customScripts;
  if (Array.isArray(scripts)) {
    parts.push('R', String(scripts.length));
    for (const script of scripts) {
      if (script && typeof script === 'object' && !Array.isArray(script)) {
        const record = script as Record<string, unknown>;
        appendStringField(parts, record.type);
        appendStringField(parts, record.in);
        appendStringField(parts, record.out);
        appendStringField(parts, record.flag);
        parts.push(record.ableFlag ? '1' : '0');
      }
    }
  }
  const cardLore =
    card.character_book &&
    typeof card.character_book === 'object' &&
    !Array.isArray(card.character_book)
      ? (card.character_book as Record<string, unknown>).entries
      : undefined;
  const lore = mod?.lorebook != null ? mod.lorebook : cardLore;
  if (Array.isArray(lore)) {
    parts.push('L', String(lore.length));
    for (const entry of lore) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const record = entry as Record<string, unknown>;
        appendStringField(parts, record.key);
        appendProseFingerprint(parts, record.content);
        parts.push(record.enabled === false ? '0' : '1');
      }
    }
  }
  if (Array.isArray(native.assets)) {
    parts.push('A', String(native.assets.length));
    for (const asset of native.assets) {
      parts.push(asset.name, asset.uri, asset.imageId);
    }
  }
  if (context.modules) {
    parts.push('CM', String(context.modules.length));
    for (const item of context.modules) {
      appendStringField(parts, item.id);
      appendStringField(parts, item.name);
      appendStringField(parts, item.namespace);
      appendStringField(parts, item.backgroundEmbedding);
      parts.push(
        String(item.regex?.length ?? 0),
        String(item.lorebook?.length ?? 0),
        String(item.assets?.length ?? 0)
      );
    }
  }
  const urls = context.assetUrls;
  if (urls) {
    const keys = Object.keys(urls);
    parts.push('U', String(keys.length));
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      parts.push(k, urls[k]!);
    }
  }
  return parts.join('\0');
}

function getCompiledNativeRisuRenderContext(
  input: NativeRisuRenderInput,
  disableAssets: boolean
): CompiledNativeRisuRenderContext {
  const key = compiledRenderContextKey(input, disableAssets);
  const existing = compiledRenderContextCache.get(key);
  if (existing) {
    compiledRenderContextCache.delete(key);
    compiledRenderContextCache.set(key, existing);
    return existing;
  }
  const normalizedNative = normalizeRisuContentSource(input.native);
  const resolveAsset = createAssetResolver({
    native: normalizedNative,
    context: input.context,
  });
  const editDisplayPlan = compileNativeRisuRegexPlan(normalizedNative, 'editdisplay');
  const displayBackground = nativeRisuDisplayBackground(normalizedNative);
  const cbs = createNativeRisuCbs(
    {
      ...input.context,
      native: normalizedNative,
      variables: {},
      ...(disableAssets ? { disableAssets: true } : {}),
    },
    { normalizedNative }
  );
  const compiled: CompiledNativeRisuRenderContext = {
    normalizedNative,
    resolveAsset,
    editDisplayPlan,
    displayBackground,
    cbs,
  };
  if (compiledRenderContextCache.size >= COMPILED_RENDER_CONTEXT_MAX_ENTRIES) {
    const oldest = compiledRenderContextCache.keys().next().value;
    if (oldest !== undefined) compiledRenderContextCache.delete(oldest);
  }
  compiledRenderContextCache.set(key, compiled);
  return compiled;
}

export function renderNativeRisuMessageInWorker(
  input: NativeRisuRenderInput
): NativeRisuRenderResult {
  const disableAssets = input.disableAssets === true || input.context.disableAssets === true;
  const compiled = getCompiledNativeRisuRenderContext(input, disableAssets);
  const issues: string[] = [];
  let initialText = assets(input.text, compiled.resolveAsset, issues, disableAssets);
  const variables = { ...input.context.variables };
  compiled.cbs.rebind({
    variables,
    globalVariables: input.context.globalVariables,
    messages: input.context.messages,
    messageIndex: input.context.messageIndex,
    authorNote: input.context.authorNote,
    triggerId: input.context.triggerId,
    now: input.context.now,
    viewport: input.context.viewport,
    displaying: input.context.displaying,
    rmVar: input.context.rmVar,
    firstMessage: input.context.firstMessage,
  });
  let cbsIssueCursor = 0;
  const flushCbsIssues = () => {
    const cbsIssues = compiled.cbs.issues;
    while (cbsIssueCursor < cbsIssues.length) issues.push(cbsIssues[cbsIssueCursor++]!);
  };
  if (input.translation) {
    compiled.editTransPlan ??= compileNativeRisuRegexPlan(compiled.normalizedNative, 'edittrans');
    const trans = processNativeRisuTextWithPlan({
      text: initialText,
      mode: 'edittrans',
      cbs: compiled.cbs,
      plan: compiled.editTransPlan,
      issues,
    });
    flushCbsIssues();
    initialText = trans.text;
  }
  const processed = processNativeRisuTextWithPlan({
    text: initialText,
    mode: 'editdisplay',
    cbs: compiled.cbs,
    plan: compiled.editDisplayPlan,
    issues,
  });
  flushCbsIssues();
  let text = assets(processed.text, compiled.resolveAsset, issues, disableAssets);
  const background = assets(
    compiled.cbs.parse(compiled.displayBackground),
    compiled.resolveAsset,
    issues,
    disableAssets
  );
  flushCbsIssues();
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
    issues: [...new Set(issues.filter((name) => !assetNames.has(name)))],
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
