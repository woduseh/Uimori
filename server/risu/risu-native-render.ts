import { createReadingMarkdown } from '../../core/reading-markdown.js';
import {
  nativeRisuAssetNameResolver,
  nativeRisuDisplayBackground,
  nativeRisuRegex,
  type RisuContentSource,
} from '../../core/risu-native.js';
import { createNativeRisuCbs, type NativeRisuCbsContext } from './risu-native-cbs.js';
import { runNativeRisuWorker } from './risu-native-worker.js';

export type NativeRisuRenderInput = {
  native: RisuContentSource;
  text: string;
  context: Omit<NativeRisuCbsContext, 'native' | 'random'>;
  timeoutMs?: number;
  illustrationBlocks?: { anchor: string; end: number }[];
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
    resolved.set(name, closest);
    return closest;
  };
}

function assets(text: string, resolve: (name: string) => string | undefined, issues: string[]) {
  return text.replace(NATIVE_RISU_ASSET_TAG, (tag, rawType: string, name: string) => {
    const type = rawType.toLowerCase();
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
  const role =
    input.mode === 'editinput' ? 'user' : input.mode === 'editoutput' ? 'assistant' : undefined;
  const issues: string[] = [];
  const steps: NativeRisuTextStep[] = [];
  let traced = 0;
  let stepsTruncated = false;
  const record = (script: number | null, before: string, after: string) => {
    if (!input.trace || before === after) return;
    traced += before.length + after.length;
    if (traced > TRACE_MAX_CHARS) stepsTruncated = true;
    else steps.push({ script, before, after });
  };
  let text = cbs.parse(input.text, role);
  record(null, input.text, text);
  for (const { script, index, actions, flags, moving, replacement } of nativeRisuRegexPlan(
    input.native,
    input.mode
  )) {
    if (!script.in) continue;
    const before = text;
    try {
      const pattern = actions.includes('cbs') ? cbs.parse(script.in, role) : script.in;
      const regex = new RegExp(pattern, flags);
      if (moving) {
        const found = regex.exec(text);
        if (found) {
          const moved = found[0].replace(
            new RegExp(pattern, flags),
            replacement.replace(/^@@move_(?:top|bottom)\s*/u, '')
          );
          text = text.replace(regex, '');
          text =
            replacement.startsWith('@@move_top') || actions.includes('move_top')
              ? `${moved}\n${text}`
              : `${text}\n${moved}`;
        }
      } else if (replacement.startsWith('@@')) {
        if (/^@@(?:emo|inject)\b/iu.test(replacement)) {
          const stripped = replacement.replace(/^@@(?:emo|inject)[^\n]*\n?/iu, '');
          if (stripped) text = text.replace(regex, stripped);
        } else {
          issues.push(`regex-command:${index}`);
        }
      } else text = text.replace(regex, replacement);
      if (text.length > 2_000_000) throw new Error('RISU_NATIVE_TEXT_LIMIT');
      text = cbs.parse(text, role);
    } catch (error) {
      if (error instanceof Error && /LIMIT|TIMEOUT/u.test(error.message)) throw error;
      issues.push(`regex:${index}`);
    }
    record(index, before, text);
  }
  return {
    text,
    variables: context.variables,
    issues: [...new Set([...issues, ...cbs.issues])],
    ...(input.trace ? { steps, ...(stepsTruncated ? { stepsTruncated } : {}) } : {}),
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

export function renderNativeRisuMessageInWorker(
  input: NativeRisuRenderInput
): NativeRisuRenderResult {
  const issues: string[] = [];
  const resolveAsset = createAssetResolver(input);
  const processed = processNativeRisuTextInWorker({
    ...input,
    text: assets(input.text, resolveAsset, issues),
    mode: 'editdisplay',
  });
  issues.push(...processed.issues);
  const cbs = createNativeRisuCbs({
    ...input.context,
    native: input.native,
    variables: processed.variables,
  });
  let text = assets(processed.text, resolveAsset, issues);
  const background = assets(
    cbs.parse(nativeRisuDisplayBackground(input.native)),
    resolveAsset,
    issues
  );
  const styles: string[] = [];
  const beforeStyles = text;
  const styleOffsets: { start: number; end: number; delta: number }[] = [];
  let styleDelta = 0;
  text = text.replace(
    /<style\b[^>]*>([\s\S]*?)<\/style\s*>/giu,
    (_tag, css: string, offset: number) => {
      styles.push(css);
      const replacement = `\n\n<risu-style data-index="${styles.length - 1}"></risu-style>\n\n`;
      const start = offset + styleDelta;
      const delta = replacement.length - _tag.length;
      styleOffsets.push({ start, end: start + replacement.length, delta });
      styleDelta += delta;
      return replacement;
    }
  );
  const md = createReadingMarkdown('native');
  const environment = {};
  const tokens = md.parse(text, environment);
  if (beforeStyles === input.text && input.illustrationBlocks?.length) {
    const lines = text.match(/.*(?:\r\n|\n|\r|$)/g)?.filter(Boolean) ?? [];
    const offsets = [0];
    for (const line of lines) offsets.push(offsets.at(-1)! + line.length);
    const byEnd = new Map(input.illustrationBlocks.map((block) => [block.end, block.anchor]));
    const boundaries = new Map<string, (typeof tokens)[number]>();
    const stack: (typeof tokens)[number][] = [];
    const supported = new Set([
      'paragraph_open',
      'heading_open',
      'blockquote_open',
      'bullet_list_open',
      'ordered_list_open',
      'table_open',
      'fence',
      'hr',
    ]);
    for (const token of tokens) {
      if (token.nesting === 1) {
        stack.push(token);
        continue;
      }
      const opening = token.nesting === -1 ? stack.pop() : token;
      if (!opening?.map || !supported.has(opening.type)) continue;
      let endLine = opening.map[1];
      while (endLine > opening.map[0] && !lines[endLine - 1]?.trim()) endLine--;
      const lastLine = lines[endLine - 1] ?? '';
      const end = offsets[endLine] - (lastLine.match(/(?:\r\n|\n|\r)$/)?.[0].length ?? 0);
      let sourceEnd: number | null = end;
      for (const style of styleOffsets) {
        if (end >= style.end) sourceEnd -= style.delta;
        else if (end > style.start) {
          sourceEnd = null;
          break;
        } else break;
      }
      const anchor = sourceEnd === null ? undefined : byEnd.get(sourceEnd);
      if (anchor) boundaries.set(anchor, opening);
    }
    for (const [anchor, token] of boundaries) {
      token.attrSet('data-uimori-illustration-after', anchor);
    }
  }
  let html = md.renderer.render(tokens, md.options, environment);
  html = html.replace(
    /<risu-style data-index="(\d+)"><\/risu-style>/gu,
    (_tag, index: string) =>
      `<style>${styles[Number(index)]!.replace(/<\/(?=style)/giu, '<\\/')}</style>`
  );
  html = `${background}<div class="risu-chat risu-chat-text">${html}</div>`;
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
