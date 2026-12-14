import {
  illustrationProfilesValue,
  validateIllustrationAppearanceProfiles,
} from './illustration-profiles.js';
import { RISU_ASSET_MAX } from './risu-limits.js';
import { ValidationError } from './validation-error.js';
import { translationGuideValue, validateTranslationGuide } from './translation-guide.js';
import {
  stripDeprecatedRisuCardFields,
  stripDeprecatedRisuModuleFields,
} from './risu-deprecated-fields.js';

export type RisuContentSource = {
  version: 1;
  card: Record<string, unknown>;
  module?: Record<string, unknown>;
  assets: { name: string; uri: string; imageId: string }[];
  sourceHash: string;
};
export type NativeRisuRegex = Record<string, unknown> & {
  in: string;
  out: string;
  type: string;
  flag?: string;
  ableFlag?: boolean;
};
export type NativeRisuLorePosition = {
  mode: 'lore' | 'depth' | 'reverse_depth';
  depth: number;
  role: 'system' | 'user' | 'assistant';
  order: number;
};
export function normalizeRisuContentSource(native: RisuContentSource): RisuContentSource {
  const result = structuredClone(native);
  stripDeprecatedRisuCardFields(result.card);
  if (result.module) stripDeprecatedRisuModuleFields(result.module);
  return result;
}
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const records = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.filter((item) => item && typeof item === 'object' && !Array.isArray(item))
    : [];
export const nativeRisuExtension = (native: RisuContentSource) =>
  object(object(native.card.extensions).risuai);
const string = (value: unknown) => (typeof value === 'string' ? value : '');
export type NativeRisuTextSource = { field: string; path: string; text: string };
export function nativeRisuSources(native: RisuContentSource) {
  const module = native.module;
  const standalone = !Object.keys(native.card).length && !!module;
  const extension = nativeRisuExtension(native);
  const base = '/card/extensions/risuai';
  const cardToggles = string(extension.toggles);
  const hasModuleToggles =
    typeof module?.customModuleToggle === 'string' && module.customModuleToggle.length > 0;
  const moduleToggles = standalone || (!cardToggles && hasModuleToggles);
  return {
    standalone,
    root: standalone ? '/module' : '/card',
    // RisuAI embedded module precedence: an explicit lorebook (including empty []) replaces card lore rather than merging.
    lore:
      module?.lorebook != null
        ? { path: '/module/lorebook', entries: module.lorebook }
        : {
            path: '/card/character_book/entries',
            entries: object(native.card.character_book).entries,
          },
    regex: module
      ? { path: '/module/regex', entries: module.regex }
      : { path: `${base}/customScripts`, entries: extension.customScripts },
    triggers: module
      ? { path: '/module/trigger', entries: module.trigger }
      : { path: `${base}/triggerscript`, entries: extension.triggerscript },
    lowLevelAccess: (Object.keys(native.card).length ? extension : module)?.lowLevelAccess === true,
    backgrounds: [
      ...(standalone
        ? []
        : [
            {
              field: 'backgroundHTML',
              path: `${base}/backgroundHTML`,
              text: string(extension.backgroundHTML),
            },
          ]),
      ...(module
        ? [
            {
              field: 'backgroundEmbedding',
              path: '/module/backgroundEmbedding',
              text: string(module.backgroundEmbedding),
            },
          ]
        : []),
    ] satisfies NativeRisuTextSource[],
    defaultVariables: (standalone
      ? {
          field: 'defaultVariables',
          path: '/module/defaultVariables',
          text: string(module.defaultVariables),
        }
      : {
          field: 'defaultVariables',
          path: `${base}/defaultVariables`,
          text: string(extension.defaultVariables),
        }) satisfies NativeRisuTextSource,
    toggles: (moduleToggles
      ? {
          field: 'customModuleToggle',
          path: '/module/customModuleToggle',
          text: string(module?.customModuleToggle),
        }
      : {
          field: 'toggles',
          path: `${base}/toggles`,
          text: string(extension.toggles),
        }) satisfies NativeRisuTextSource,
  };
}
export function nativeRisuRegexEntries(
  native: RisuContentSource
): { script: NativeRisuRegex; index: number }[] {
  const raw = nativeRisuSources(native).regex.entries;
  return (Array.isArray(raw) ? raw : []).flatMap((item, index) =>
    item &&
    typeof item === 'object' &&
    !Array.isArray(item) &&
    typeof item.in === 'string' &&
    typeof item.out === 'string' &&
    typeof item.type === 'string'
      ? [{ script: item as NativeRisuRegex, index }]
      : []
  );
}
export function nativeRisuRegex(native: RisuContentSource): NativeRisuRegex[] {
  return nativeRisuRegexEntries(native).map((entry) => entry.script);
}
export function nativeRisuTriggers(native: RisuContentSource): Record<string, unknown>[] {
  const { triggers, lowLevelAccess } = nativeRisuSources(native);
  return records(triggers.entries).map((trigger) => ({ ...trigger, lowLevelAccess }));
}
export function nativeRisuLore(native: RisuContentSource): Record<string, unknown>[] {
  return records(nativeRisuSources(native).lore.entries);
}
export function nativeRisuBackground(native: RisuContentSource): string {
  return string(nativeRisuExtension(native).backgroundHTML);
}
export function nativeRisuModuleBackground(native: RisuContentSource): string {
  return string(native.module?.backgroundEmbedding);
}
export function joinRisuModuleBackgrounds(backgrounds: readonly string[]): string {
  return backgrounds.filter(Boolean).join('\n\n');
}
export function nativeRisuDisplayBackground(native: RisuContentSource): string {
  const character = nativeRisuBackground(native);
  const modules = nativeRisuModuleBackground(native);
  return modules ? `${character}\n\n${modules}\n` : character;
}
export function nativeRisuAssetNameResolver(native: RisuContentSource) {
  const byUri = new Map<unknown, Map<unknown, Record<string, unknown>>>();
  for (const entry of records(native.card.assets)) {
    let names = byUri.get(entry.uri);
    if (!names) byUri.set(entry.uri, (names = new Map()));
    if (!names.has(entry.name)) names.set(entry.name, entry);
  }
  return (asset: RisuContentSource['assets'][number]) =>
    assetNames(asset, byUri.get(asset.uri)?.get(asset.name));
}
export function nativeRisuAssetNames(
  native: RisuContentSource,
  asset: RisuContentSource['assets'][number]
): string[] {
  const original = records(native.card.assets).find(
    (entry) => entry.uri === asset.uri && entry.name === asset.name
  );
  return assetNames(asset, original);
}
const CARD_IMAGE_BRIDGE_RE = /\{\{\s*(?:raw|path|source|img|image|asset|emotion|bg)::/iu;

export function nativePackageUsesCardImageSyntax(native: RisuContentSource): boolean {
  return nativeRisuRegex(native).some(
    (script) =>
      (script.type === 'editdisplay' || script.type === 'editoutput') &&
      CARD_IMAGE_BRIDGE_RE.test(script.out)
  );
}

export function nativeIconImageIds(native: RisuContentSource): Set<string> {
  const iconKeys = new Set<string>();
  for (const entry of records(native.card.assets)) {
    if (entry.type === 'icon' && typeof entry.uri === 'string') {
      iconKeys.add(`${entry.uri}\0${typeof entry.name === 'string' ? entry.name : ''}`);
    }
  }
  const ids = new Set<string>();
  if (!iconKeys.size) return ids;
  for (const asset of native.assets) {
    if (iconKeys.has(`${asset.uri}\0${asset.name}`)) ids.add(asset.imageId);
  }
  return ids;
}
function assetNames(
  asset: RisuContentSource['assets'][number],
  original: Record<string, unknown> | undefined
): string[] {
  const extension =
    typeof original?.ext === 'string' && /^[a-z0-9]{1,12}$/iu.test(original.ext)
      ? original.ext
      : '';
  return [
    ...new Set([
      asset.name,
      asset.uri,
      ...(extension && !asset.name.toLowerCase().endsWith(`.${extension.toLowerCase()}`)
        ? [`${asset.name}.${extension}`]
        : []),
    ]),
  ];
}
const nativeLimit = () =>
  new ValidationError(
    400,
    'PACKAGE_NATIVE_RISU_LIMIT',
    'nativeRisu: at most 1000000 values, 100 levels of nesting and 32 MiB.'
  );
export function assertRisuContentSource(value: unknown): asserts value is RisuContentSource {
  const source = object(value);
  if (
    source.version !== 1 ||
    Object.keys(source).some(
      (key) => !['version', 'card', 'module', 'assets', 'sourceHash'].includes(key)
    ) ||
    !source.card ||
    typeof source.card !== 'object' ||
    Array.isArray(source.card) ||
    (source.module !== undefined &&
      (!source.module || typeof source.module !== 'object' || Array.isArray(source.module))) ||
    typeof source.sourceHash !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(source.sourceHash) ||
    !Array.isArray(source.assets) ||
    source.assets.length > RISU_ASSET_MAX
  )
    throw new ValidationError(
      400,
      'PACKAGE_NATIVE_RISU_INVALID',
      `nativeRisu: expected version 1, a card object, an optional module object, a 64-character hex sourceHash and at most ${RISU_ASSET_MAX} assets.`
    );
  for (const document of [source.card, source.module]) {
    if (!document) continue;
    const guide = translationGuideValue(document as Record<string, unknown>);
    if (guide !== undefined) validateTranslationGuide(guide);
    const profiles = illustrationProfilesValue(document as Record<string, unknown>);
    if (profiles !== undefined) validateIllustrationAppearanceProfiles(profiles);
  }
  for (const asset of source.assets) {
    const a = object(asset);
    if (
      Object.keys(a).some((key) => !['name', 'uri', 'imageId'].includes(key)) ||
      typeof a.name !== 'string' ||
      a.name.length > 4000 ||
      typeof a.uri !== 'string' ||
      a.uri.length > 16_384 ||
      typeof a.imageId !== 'string' ||
      !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/u.test(a.imageId)
    )
      throw new ValidationError(
        400,
        'PACKAGE_NATIVE_RISU_ASSET',
        'nativeRisu.assets: each asset holds only name, uri and imageId within their limits.'
      );
  }
  const pending: { value: unknown; depth: number }[] = [{ value: source, depth: 0 }];
  let count = 0;
  while (pending.length) {
    const next = pending.pop()!;
    if (++count > 1_000_000 || next.depth > 100) throw nativeLimit();
    if (next.value === null || ['string', 'boolean'].includes(typeof next.value)) continue;
    if (typeof next.value === 'number' && Number.isFinite(next.value)) continue;
    if (typeof next.value !== 'object')
      throw new ValidationError(
        400,
        'PACKAGE_NATIVE_RISU_JSON',
        'nativeRisu: only null, strings, booleans, finite numbers, arrays and objects are allowed.'
      );
    for (const item of Object.values(next.value))
      pending.push({ value: item, depth: next.depth + 1 });
  }
  if (new TextEncoder().encode(JSON.stringify(source)).byteLength > 32 * 1024 * 1024)
    throw nativeLimit();
}

export function validateRisuContentSource(value: unknown): RisuContentSource {
  assertRisuContentSource(value);
  return structuredClone(value);
}
