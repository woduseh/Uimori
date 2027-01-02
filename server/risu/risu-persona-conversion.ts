import { NATIVE_PERSONA_FORMAT } from '../../core/content-model.js';
import {
  readIllustrationAppearanceProfiles,
  type IllustrationAppearanceProfile,
} from '../../core/illustration-profiles.js';
import type {
  NativeContentDocument,
  NativeContentLoreActivationMode,
} from '../../core/native-content-document.js';
import { validateNativePersona, type NativePersona } from '../../core/native-persona.js';
import type { RisuContent } from '../../core/risu-content.js';
import {
  nativeRisuRegex,
  nativeRisuSources,
  nativeRisuTriggers,
  type RisuContentSource,
} from '../../core/risu-native.js';
import {
  hasTranslationGuideContent,
  readNativeTranslationGuide,
  validateTranslationGuide,
} from '../../core/translation-guide.js';
import { nativeLoreDecoratorReport } from './risu-import-lore.js';

const DYNAMIC_RISU_CBS_RE =
  /\{\{\s*(?:#|\/|(?:getvar|setvar|addvar|getglobalvar|settempvar|gettempvar|calc|roll|random|pick|asset|raw|path|source|emotion|bg)\s*::)/iu;

const CARD_IMAGE_MACRO_RE = /\{\{\s*(?:img|image)\s*::/iu;

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const string = (value: unknown): string => (typeof value === 'string' ? value : '');

function splitCommaKeywords(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function extractEntryKeywords(entry: Record<string, unknown>): string[] {
  if (Array.isArray(entry.keys)) {
    return entry.keys
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (typeof entry.key === 'string') {
    return splitCommaKeywords(entry.key);
  }
  return [];
}

function convertRawLoreEntriesToDocuments(
  native: RisuContentSource
): NativeContentDocument[] | null {
  const rawList = object(native.card.character_book).entries;
  if (rawList === undefined || rawList === null) return [];
  if (!Array.isArray(rawList)) return null;

  const documents: NativeContentDocument[] = [];
  for (const [index, item] of rawList.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const entry = item as Record<string, unknown>;
    if (entry.mode === 'folder') return null;
    if (
      entry.selective === true ||
      entry.use_regex === true ||
      entry.useRegex === true ||
      object(entry.extensions).risu_selective === true
    ) {
      return null;
    }

    const rawContent = string(entry.content);
    if (DYNAMIC_RISU_CBS_RE.test(rawContent)) return null;

    const report = nativeLoreDecoratorReport(rawContent);
    if (
      report.positioned ||
      report.notices.length > 0 ||
      report.parsed.unknown.length > 0 ||
      report.inlineDirective ||
      report.parsed.decorators.dont_activate
    ) {
      return null;
    }

    const textMd = report.parsed.body;
    const enabled = entry.enabled !== false;
    if (!textMd.trim() && enabled) continue;

    const title = (string(entry.name) || string(entry.comment) || `문서 ${index + 1}`)
      .trim()
      .slice(0, 200);
    const always =
      entry.alwaysActive === true ||
      entry.constant === true ||
      Boolean(report.parsed.decorators.activate);
    const keywords = extractEntryKeywords(entry);
    const rawOrder = entry.insertion_order ?? entry.insertorder;
    const order =
      typeof rawOrder === 'number' &&
      Number.isFinite(rawOrder) &&
      Math.abs(Math.trunc(rawOrder)) <= 1_000_000
        ? Math.trunc(rawOrder)
        : undefined;

    documents.push({
      id: `lore-${index}`,
      title: title || `문서 ${index + 1}`,
      mode: always ? 'always' : 'on-demand',
      ...(keywords.length > 0 ? { keywords } : {}),
      ...(!enabled ? { enabled: false } : {}),
      ...(order !== undefined ? { order } : {}),
      textMd,
    });
  }

  return documents;
}

function resolveAppearanceProfilesForNative(
  native: RisuContentSource,
  validImageIds: ReadonlySet<string>
): IllustrationAppearanceProfile[] | undefined {
  const cardProfiles = readIllustrationAppearanceProfiles(native.card);
  const rawProfiles =
    cardProfiles.length > 0
      ? cardProfiles
      : native.module
        ? readIllustrationAppearanceProfiles(native.module)
        : [];
  if (!rawProfiles.length) return undefined;

  const assetNameToImageId = new Map<string, string>();
  for (const asset of native.assets) {
    if (validImageIds.has(asset.imageId) && asset.name.trim()) {
      assetNameToImageId.set(asset.name.trim(), asset.imageId);
    }
  }

  const resolveRef = (ref: string | undefined): string | undefined => {
    if (!ref) return undefined;
    if (validImageIds.has(ref)) return ref;
    const byName = assetNameToImageId.get(ref.trim());
    return byName && validImageIds.has(byName) ? byName : undefined;
  };

  return rawProfiles.map((profile) => {
    const resolvedRef = resolveRef(profile.referenceImageId);
    const nextOutfits = profile.outfits?.map((outfit) => {
      const resolvedOutfitRef = resolveRef(outfit.referenceImageId);
      const { referenceImageId: _prev, ...restOutfit } = outfit;
      return {
        ...restOutfit,
        ...(resolvedOutfitRef ? { referenceImageId: resolvedOutfitRef } : {}),
      };
    });
    const { referenceImageId: _prevProfileRef, outfits: _prevOutfits, ...restProfile } = profile;
    return {
      ...restProfile,
      ...(resolvedRef ? { referenceImageId: resolvedRef } : {}),
      ...(nextOutfits ? { outfits: nextOutfits } : {}),
    };
  });
}

export type ConvertedNativePersonaModel = {
  format: typeof NATIVE_PERSONA_FORMAT;
  kind: 'persona';
  title: string;
  description: string;
  persona: NativePersona;
};

// A character used in the persona slot can still have authored card-only text.
// Keep the Risu document if conversion would discard it or turn it into instructions.
function hasCharacterText(card: RisuContentSource['card']) {
  return [
    'personality',
    'scenario',
    'first_mes',
    'mes_example',
    'system_prompt',
    'post_history_instructions',
    'nickname',
    'alternate_greetings',
    'group_only_greetings',
  ].some((key) => {
    const value = card[key];
    return Array.isArray(value)
      ? value.some((entry) => string(entry).trim())
      : !!string(value).trim();
  });
}

export function tryConvertRisuPersonaToNative(input: {
  title: string;
  description: string;
  pkg: RisuContent;
}): ConvertedNativePersonaModel | null {
  const { pkg } = input;
  const native = pkg.nativeRisu;
  if (!native || hasCharacterText(native.card)) return null;

  const sources = nativeRisuSources(native);
  if (nativeRisuRegex(native).length > 0) return null;
  if (nativeRisuTriggers(native).length > 0) return null;
  if (sources.lowLevelAccess) return null;
  if (sources.backgrounds.some((bg) => bg.text.trim().length > 0)) return null;
  if (sources.defaultVariables.text.trim().length > 0) return null;
  if (sources.toggles.text.trim().length > 0) return null;
  // Native personas cannot carry the original extension, including disabled or unknown forms.
  if (Object.hasOwn(object(object(native.card.extensions).risuai), 'onboarding')) return null;
  if (pkg.variableDefaults && Object.keys(pkg.variableDefaults.values ?? {}).length > 0) {
    return null;
  }

  const profileMd = string(native.card.description) || string(pkg.body);
  if (DYNAMIC_RISU_CBS_RE.test(profileMd)) return null;
  if (native.assets.length > 0 && CARD_IMAGE_MACRO_RE.test(profileMd)) return null;

  const documents = convertRawLoreEntriesToDocuments(native);
  if (!documents) return null;
  if (native.assets.length > 0 && documents.some((doc) => CARD_IMAGE_MACRO_RE.test(doc.textMd))) {
    return null;
  }

  const images = structuredClone(pkg.images ?? []);
  const validImageIds = new Set(images.map((img) => img.id));
  const portraitImageId =
    pkg.portraitImageId && validImageIds.has(pkg.portraitImageId) ? pkg.portraitImageId : undefined;

  const rawMode = pkg.loreActivation?.mode;
  const loreActivationMode: NativeContentLoreActivationMode | undefined =
    rawMode === 'model' || rawMode === 'discoverable' || rawMode === 'risu-keyword'
      ? rawMode
      : documents.length > 0
        ? 'model'
        : undefined;

  try {
    const appearanceProfiles = resolveAppearanceProfilesForNative(native, validImageIds);
    const rawGuide = readNativeTranslationGuide(native);
    const translationGuide = hasTranslationGuideContent(rawGuide)
      ? validateTranslationGuide(rawGuide)
      : undefined;
    const modules =
      pkg.modules && pkg.modules.length > 0 ? structuredClone(pkg.modules) : undefined;
    const title = input.title.trim() || pkg.title.trim() || 'Persona';
    const description = input.description || pkg.description || '';

    const validatedPersona = validateNativePersona({
      version: 1,
      profileMd,
      documents,
      ...(loreActivationMode ? { loreActivationMode } : {}),
      ...(portraitImageId ? { portraitImageId } : {}),
      images,
      ...(appearanceProfiles ? { appearanceProfiles } : {}),
      ...(translationGuide ? { translationGuide } : {}),
      ...(modules ? { modules } : {}),
    });
    return {
      format: NATIVE_PERSONA_FORMAT,
      kind: 'persona',
      title,
      description,
      persona: validatedPersona,
    };
  } catch {
    return null;
  }
}
