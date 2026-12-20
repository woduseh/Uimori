import {
  isLegacyRisuContent,
  NATIVE_MODULE_FORMAT,
  NATIVE_PERSONA_FORMAT,
  type NativeModuleContent,
  type NativePersonaContent,
} from '../../core/content-model.js';
import {
  readIllustrationAppearanceProfiles,
  type IllustrationAppearanceProfile,
} from '../../core/illustration-profiles.js';
import type {
  NativeContentDocument,
  NativeContentLoreActivationMode,
} from '../../core/native-content-document.js';
import { validateNativeModule, type NativeModule } from '../../core/native-module.js';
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
import { independentTextMedia } from '../chat/chat-media.js';
import { recordContentProfileEvents } from '../content-profile-events.js';
import { buildVersionMetadata } from '../db/version-summary.js';
import { nativeLoreDecoratorReport } from '../risu/risu-import-lore.js';
import type { Store } from '../store.js';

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

function extractEntryKeywords(entry: Record<string, unknown>, isModuleLorebook: boolean): string[] {
  if (!isModuleLorebook && Array.isArray(entry.keys)) {
    return entry.keys
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (typeof entry.key === 'string') {
    return splitCommaKeywords(entry.key);
  }
  if (Array.isArray(entry.keys)) {
    return entry.keys
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function convertRawLoreEntriesToDocuments(
  native: RisuContentSource
): NativeContentDocument[] | null {
  const isModuleLorebook = native.module?.lorebook != null;
  const rawList = isModuleLorebook
    ? native.module?.lorebook
    : object(native.card.character_book).entries;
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
    const keywords = extractEntryKeywords(entry, isModuleLorebook);
    const rawOrder = isModuleLorebook
      ? (entry.insertorder ?? entry.insertion_order)
      : (entry.insertion_order ?? entry.insertorder);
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

export type ConvertedNativeModuleModel = {
  format: typeof NATIVE_MODULE_FORMAT;
  kind: 'module';
  title: string;
  description: string;
  module: NativeModule;
};

export function tryConvertLegacyPackageToNativeContent(input: {
  kind: 'persona';
  title: string;
  description: string;
  pkg: RisuContent;
}): ConvertedNativePersonaModel | null;
export function tryConvertLegacyPackageToNativeContent(input: {
  kind: 'module';
  title: string;
  description: string;
  pkg: RisuContent;
}): ConvertedNativeModuleModel | null;
export function tryConvertLegacyPackageToNativeContent(input: {
  kind: 'persona' | 'module';
  title: string;
  description: string;
  pkg: RisuContent;
}): ConvertedNativePersonaModel | ConvertedNativeModuleModel | null;
export function tryConvertLegacyPackageToNativeContent(input: {
  kind: 'persona' | 'module';
  title: string;
  description: string;
  pkg: RisuContent;
}): ConvertedNativePersonaModel | ConvertedNativeModuleModel | null {
  const { kind, pkg } = input;
  const native = pkg.nativeRisu;
  if (!native) return null;

  const sources = nativeRisuSources(native);
  if (nativeRisuRegex(native).length > 0) return null;
  if (nativeRisuTriggers(native).length > 0) return null;
  if (sources.lowLevelAccess) return null;
  if (sources.backgrounds.some((bg) => bg.text.trim().length > 0)) return null;
  if (sources.defaultVariables.text.trim().length > 0) return null;
  if (sources.toggles.text.trim().length > 0) return null;
  if (pkg.variableDefaults && Object.keys(pkg.variableDefaults.values ?? {}).length > 0) {
    return null;
  }

  if (kind === 'module') {
    if (!sources.standalone) return null;
    if (native.assets.length > 0) return null;
  }

  const profileMd = kind === 'persona' ? string(native.card.description) || string(pkg.body) : '';
  if (kind === 'persona') {
    if (DYNAMIC_RISU_CBS_RE.test(profileMd)) return null;
    if (native.assets.length > 0 && CARD_IMAGE_MACRO_RE.test(profileMd)) return null;
  }

  const documents = convertRawLoreEntriesToDocuments(native);
  if (!documents) return null;
  if (
    kind === 'persona' &&
    native.assets.length > 0 &&
    documents.some((doc) => CARD_IMAGE_MACRO_RE.test(doc.textMd))
  ) {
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
    const title =
      input.title.trim() || pkg.title.trim() || (kind === 'persona' ? 'Persona' : 'Module');
    const description =
      input.description ||
      (kind === 'module' && sources.standalone ? string(native.module?.description) : '') ||
      pkg.description ||
      '';

    if (kind === 'persona') {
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
    }

    const validatedModule = validateNativeModule({
      version: 1,
      documents,
      ...(loreActivationMode ? { loreActivationMode } : {}),
      ...(portraitImageId ? { portraitImageId } : {}),
      images,
      ...(appearanceProfiles ? { appearanceProfiles } : {}),
      ...(translationGuide ? { translationGuide } : {}),
      ...(modules ? { modules } : {}),
    });
    return {
      format: NATIVE_MODULE_FORMAT,
      kind: 'module',
      title,
      description,
      module: validatedModule,
    };
  } catch {
    return null;
  }
}

export const LEGACY_NATIVE_CONTENT_MIGRATION_KEY = 'migration:native-persona-and-module:v1';

/**
 * Losslessly upgrades pure Uimori personas and Story UI / lore modules stored as `LegacyRisuContent`
 * (`versions.kind = 'content'`, `subkind IN ('persona', 'module')`, `format IS NULL`) to
 * `NativePersonaContent` (`native-persona-v1`) and `NativeModuleContent` (`native-module-v1`).
 *
 * Genuine `.risum` / Risu character packages carrying regex scripts, triggers, background HTML/CSS,
 * custom toggles, variables, positioned/selective lore, dynamic CBS logic, or Risu module assets
 * remain untouched as `LegacyRisuContent`.
 */
export function migrateLegacyNativeContents(store: Store): void {
  const alreadyMigrated = store.db
    .prepare('SELECT 1 FROM app_metadata WHERE key = ?')
    .get(LEGACY_NATIVE_CONTENT_MIGRATION_KEY);
  if (alreadyMigrated) return;

  const candidateRows = store.db
    .prepare(
      `SELECT v.id AS id, v.revision AS revision
       FROM versions v
       WHERE v.kind = 'content'
         AND v.subkind IN ('persona', 'module')
         AND json_extract(v.body, '$.format') IS NULL`
    )
    .all() as { id: string; revision: number }[];

  if (candidateRows.length === 0) {
    store.db
      .prepare('INSERT OR REPLACE INTO app_metadata(key, value) VALUES(?, ?)')
      .run(LEGACY_NATIVE_CONTENT_MIGRATION_KEY, '1');
    return;
  }

  const convertedEntries: {
    id: string;
    nextRevision: number;
    converted: ConvertedNativePersonaModel | ConvertedNativeModuleModel;
  }[] = [];

  for (const row of candidateRows) {
    let current: ReturnType<Store['product']['stored']>;
    try {
      current = store.product.stored('content', row.id);
    } catch {
      continue;
    }
    if (!isLegacyRisuContent(current) || !current.package?.nativeRisu) continue;
    if (current.kind !== 'persona' && current.kind !== 'module') continue;

    const converted = tryConvertLegacyPackageToNativeContent({
      kind: current.kind,
      title: current.title,
      description: current.description,
      pkg: current.package,
    });
    if (!converted) continue;

    convertedEntries.push({
      id: row.id,
      nextRevision: Number(row.revision) + 1,
      converted,
    });
  }

  if (convertedEntries.length === 0) {
    store.db
      .prepare('INSERT OR REPLACE INTO app_metadata(key, value) VALUES(?, ?)')
      .run(LEGACY_NATIVE_CONTENT_MIGRATION_KEY, '1');
    return;
  }

  store.transaction(() => {
    store.db
      .prepare('INSERT OR REPLACE INTO app_metadata(key, value) VALUES(?, ?)')
      .run(LEGACY_NATIVE_CONTENT_MIGRATION_KEY, '1');
    const upsertVersion = store.db.prepare(
      `INSERT INTO versions(kind, id, revision, body, title, subkind, summary_json)
       VALUES(?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(kind, id) DO UPDATE SET
         revision = excluded.revision,
         body = excluded.body,
         title = excluded.title,
         subkind = excluded.subkind,
         summary_json = excluded.summary_json`
    );

    for (const entry of convertedEntries) {
      let nextContent: NativePersonaContent | NativeModuleContent;
      if (entry.converted.format === NATIVE_PERSONA_FORMAT) {
        const promotedPersona: NativePersona = validateNativePersona({
          ...entry.converted.persona,
          profileMd: independentTextMedia(store, entry.converted.persona.profileMd),
          ...(entry.converted.persona.documents
            ? {
                documents: entry.converted.persona.documents.map((doc) => ({
                  ...doc,
                  textMd: independentTextMedia(store, doc.textMd),
                })),
              }
            : {}),
        });
        nextContent = {
          id: entry.id,
          revision: entry.nextRevision,
          format: NATIVE_PERSONA_FORMAT,
          kind: 'persona',
          title: entry.converted.title,
          description: entry.converted.description,
          persona: promotedPersona,
        };
      } else {
        const promotedModule: NativeModule = validateNativeModule({
          ...entry.converted.module,
          documents: entry.converted.module.documents.map((doc) => ({
            ...doc,
            textMd: independentTextMedia(store, doc.textMd),
          })),
        });
        nextContent = {
          id: entry.id,
          revision: entry.nextRevision,
          format: NATIVE_MODULE_FORMAT,
          kind: 'module',
          title: entry.converted.title,
          description: entry.converted.description,
          module: promotedModule,
        };
      }

      const meta = buildVersionMetadata(
        'content',
        nextContent as unknown as Record<string, unknown>
      );
      upsertVersion.run(
        'content',
        entry.id,
        entry.nextRevision,
        JSON.stringify(nextContent),
        meta.title,
        meta.subkind,
        meta.summaryJson
      );
      recordContentProfileEvents(store.db, 'content', entry.id);
    }

    store.invalidated('resources');
  });
}
