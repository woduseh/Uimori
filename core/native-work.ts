import {
  type NativeVisualDefinition,
  type NativeWorkPolicyInheritance,
  NATIVE_DOCUMENT_MODES,
  type NativeWorkDocument,
  type NativeWork,
  NATIVE_WORK_MAX_DOCUMENTS,
  NATIVE_WORK_MAX_CAST_IDS,
  NATIVE_WORK_MAX_TAGS,
} from './native-work-model.js';
import {
  fail,
  plainObject,
  validId,
  uniqueIdList,
  uniqueTagList,
  choice,
  workVisibility,
} from './native-work-validation.js';
import {
  defaultCreativePolicy,
  validateCreativePolicy,
  type CreativeMode,
} from './creative-policy.js';
import { SOURCE_TEXT_MAX_CHARS } from './content-limits.js';
import { validateNativeCustomViews } from './custom-views.js';
import { validatePackageModules, type PackageModuleRef } from './package-features.js';
import { validateNativeWorkAudio } from './native-work-audio.js';
import { validateWorkOpenings } from './native-work-openings.js';
import {
  validateNativeWorkFonts,
  validateNativeWorkPresentation,
} from './native-work-presentation.js';
import {
  validateNativeVisualDefinition as validateVisuals,
  validateWorkImages,
} from './native-work-visuals.js';
import {
  TRANSLATION_GUIDE_LIMITS,
  validateTranslationGuide,
  type TranslationGuideTerm,
} from './translation-guide.js';
import { ValidationError } from './validation-error.js';
import { validateWorkFields, type WorkField } from './work-fields.js';
import { validateNativeWorkScripts } from './work-script-types.js';

export * from './native-work-model.js';
export { isValidNativeWorkId } from './native-work-validation.js';
export {
  validateNativeOpeningCard,
  validateNativeOpeningStaging,
  resolveDefaultNativeOpeningId,
} from './native-work-openings.js';
export {
  validateNativeProseStyle,
  validateNativeStageStyle,
  validateNativeFigureStyle,
  validateNativeReaderPresentation,
  validateNativeWorkFonts,
  validateNativeWorkPresentation,
  toReaderWorkPresentation,
} from './native-work-presentation.js';
export {
  validateNativeWorkAudio,
  withNativeWorkAudioTracks,
  renderNativeWorkAudioGuide,
} from './native-work-audio.js';
export {
  isOpeningCoverImageAllowed,
  collectRestrictedVisualBlobHashes,
  findRestrictedVisualGuideBlobHashes,
} from './native-work-visuals.js';
export {
  remapNativeWorkEntityIds,
  pruneNativeWorkEntityId,
  pruneNativeWorkEpistemicId,
  pruneNativeWorkImageId,
  remapNativeWorkImageIds,
} from './native-work-references.js';

export const validateNativeVisualDefinition: (
  value: unknown,
  imageIds: ReadonlySet<string>
) => NativeVisualDefinition | undefined = validateVisuals;

export function validateNativeWorkPolicyInheritance(value: unknown): NativeWorkPolicyInheritance {
  const raw = plainObject(
    value,
    ['perspective', 'authorship', 'form', 'context'],
    'NATIVE_WORK_POLICY_INHERITANCE_FIELDS'
  );
  const out: NativeWorkPolicyInheritance = {};
  for (const key of ['perspective', 'authorship', 'form', 'context'] as const) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== 'boolean') fail('NATIVE_WORK_POLICY_INHERITANCE_VALUE');
      out[key] = raw[key];
    }
  }
  return out;
}

function validateDocuments(value: unknown): NativeWorkDocument[] | undefined {
  if (!Array.isArray(value) || value.length > NATIVE_WORK_MAX_DOCUMENTS) {
    fail('NATIVE_WORK_DOCUMENTS_LIMIT');
  }
  const documentIds = new Set<string>();
  const documents: NativeWorkDocument[] = value.map((item) => {
    const d = plainObject(
      item,
      ['id', 'title', 'summary', 'tags', 'entityIds', 'visibility', 'mode', 'textMd'],
      'NATIVE_WORK_DOCUMENT_FIELDS'
    );
    const id = validId(d.id, 'NATIVE_WORK_DOCUMENT_ID');
    if (documentIds.has(id)) fail('NATIVE_WORK_DOCUMENT_DUPLICATE_ID');
    documentIds.add(id);
    if (typeof d.title !== 'string' || !d.title.trim() || d.title.length > 200) {
      fail('NATIVE_WORK_DOCUMENT_TITLE');
    }
    if (typeof d.textMd !== 'string' || d.textMd.length > SOURCE_TEXT_MAX_CHARS) {
      fail('NATIVE_WORK_DOCUMENT_TEXT');
    }
    let summary: string | undefined;
    if (d.summary !== undefined) {
      if (typeof d.summary !== 'string') fail('NATIVE_WORK_DOCUMENT_SUMMARY');
      const trimmedSummary = d.summary.trim();
      if (trimmedSummary.length > 500) fail('NATIVE_WORK_DOCUMENT_SUMMARY');
      if (trimmedSummary.length > 0) summary = trimmedSummary;
    }
    const tags =
      d.tags !== undefined
        ? uniqueTagList(d.tags, NATIVE_WORK_MAX_TAGS, 'NATIVE_WORK_DOCUMENT_TAGS', 80)
        : undefined;
    const entityIds =
      d.entityIds !== undefined
        ? uniqueIdList(d.entityIds, NATIVE_WORK_MAX_CAST_IDS, 'NATIVE_WORK_DOCUMENT_ENTITIES')
        : undefined;
    const visibility =
      d.visibility !== undefined
        ? workVisibility(d.visibility, 'NATIVE_WORK_DOCUMENT_VISIBILITY')
        : undefined;
    const mode =
      d.mode !== undefined
        ? choice(d.mode, NATIVE_DOCUMENT_MODES, 'NATIVE_WORK_DOCUMENT_MODE')
        : undefined;
    return {
      id,
      title: d.title.trim(),
      ...(summary !== undefined ? { summary } : {}),
      ...(tags && tags.length > 0 ? { tags } : {}),
      ...(entityIds && entityIds.length > 0 ? { entityIds } : {}),
      ...(visibility !== undefined ? { visibility } : {}),
      ...(mode !== undefined ? { mode } : {}),
      textMd: d.textMd,
    };
  });
  return documents.length ? documents : undefined;
}

export function validateNativeWork(value: unknown): NativeWork {
  const raw = plainObject(
    value,
    [
      'premiseMd',
      'worldMd',
      'defaultPolicy',
      'policyInheritance',
      'openings',
      'defaultOpeningId',
      'documents',
      'controls',
      'presentation',
      'visuals',
      'fonts',
      'audio',
      'views',
      'scripts',
      'defaultCastIds',
      'defaultLocationId',
      'protagonistIds',
      'images',
      'portraitImageId',
      'modules',
      'translationInstructionsMd',
      'extraTranslationTerms',
    ],
    'NATIVE_WORK_FIELDS'
  );
  if (typeof raw.premiseMd !== 'string' || raw.premiseMd.length > SOURCE_TEXT_MAX_CHARS)
    fail('NATIVE_WORK_PREMISE');
  if (typeof raw.worldMd !== 'string' || raw.worldMd.length > SOURCE_TEXT_MAX_CHARS)
    fail('NATIVE_WORK_WORLD');

  const defaultPolicy = validateCreativePolicy(raw.defaultPolicy);
  const policyInheritance =
    raw.policyInheritance !== undefined
      ? validateNativeWorkPolicyInheritance(raw.policyInheritance)
      : undefined;
  const { openings, defaultOpeningId } = validateWorkOpenings(raw.openings, raw.defaultOpeningId);
  const documents = raw.documents !== undefined ? validateDocuments(raw.documents) : undefined;

  let controls: WorkField[] | undefined;
  if (raw.controls !== undefined) {
    const validatedControls = validateWorkFields(raw.controls, {
      errorCode: 'NATIVE_WORK_INVALID',
    });
    if (validatedControls.length > 0) controls = validatedControls;
  }

  const presentation =
    raw.presentation !== undefined ? validateNativeWorkPresentation(raw.presentation) : undefined;
  const fonts = raw.fonts !== undefined ? validateNativeWorkFonts(raw.fonts) : undefined;
  const audio = raw.audio !== undefined ? validateNativeWorkAudio(raw.audio) : undefined;
  const views = raw.views !== undefined ? validateNativeCustomViews(raw.views) : undefined;
  const scripts = raw.scripts !== undefined ? validateNativeWorkScripts(raw.scripts) : undefined;

  const defaultCastIds = uniqueIdList(
    raw.defaultCastIds,
    NATIVE_WORK_MAX_CAST_IDS,
    'NATIVE_WORK_DEFAULT_CAST'
  );
  const protagonistIds = uniqueIdList(
    raw.protagonistIds,
    NATIVE_WORK_MAX_CAST_IDS,
    'NATIVE_WORK_PROTAGONISTS'
  );
  const defaultLocationId =
    raw.defaultLocationId !== undefined
      ? validId(raw.defaultLocationId, 'NATIVE_WORK_DEFAULT_LOCATION')
      : undefined;

  const { images, visuals, portraitImageId } = validateWorkImages(raw, openings);

  let modules: PackageModuleRef[] | undefined;
  if (raw.modules !== undefined) {
    try {
      const validatedModules = validatePackageModules(raw.modules);
      if (validatedModules.length > 0) modules = validatedModules;
    } catch (error) {
      fail(`NATIVE_WORK_MODULES_INVALID: ${(error as Error).message}`);
    }
  }

  let translationInstructionsMd: string | undefined;
  if (raw.translationInstructionsMd !== undefined) {
    if (
      typeof raw.translationInstructionsMd !== 'string' ||
      raw.translationInstructionsMd.length > TRANSLATION_GUIDE_LIMITS.instructions
    ) {
      fail('NATIVE_WORK_TRANSLATION_INSTRUCTIONS');
    }
    translationInstructionsMd = raw.translationInstructionsMd;
  }

  let extraTranslationTerms: TranslationGuideTerm[] | undefined;
  if (raw.extraTranslationTerms !== undefined) {
    try {
      extraTranslationTerms = validateTranslationGuide({
        instructions: '',
        terms: raw.extraTranslationTerms,
      }).terms;
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      fail('NATIVE_WORK_TRANSLATION_TERMS');
    }
  }

  return {
    premiseMd: raw.premiseMd,
    worldMd: raw.worldMd,
    defaultPolicy,
    ...(policyInheritance && Object.keys(policyInheritance).length > 0
      ? { policyInheritance }
      : {}),
    openings,
    ...(defaultOpeningId !== undefined ? { defaultOpeningId } : {}),
    ...(documents ? { documents } : {}),
    ...(controls ? { controls } : {}),
    ...(presentation ? { presentation } : {}),
    ...(visuals ? { visuals } : {}),
    ...(fonts ? { fonts } : {}),
    ...(audio ? { audio } : {}),
    ...(views && views.length > 0 ? { views } : {}),
    ...(scripts ? { scripts } : {}),
    defaultCastIds,
    ...(defaultLocationId !== undefined ? { defaultLocationId } : {}),
    protagonistIds,
    images,
    ...(portraitImageId !== undefined ? { portraitImageId } : {}),
    ...(modules ? { modules } : {}),
    ...(translationInstructionsMd !== undefined ? { translationInstructionsMd } : {}),
    ...(extraTranslationTerms !== undefined ? { extraTranslationTerms } : {}),
  };
}

export function createEmptyNativeWork(mode: CreativeMode = 'novel'): NativeWork {
  return {
    premiseMd: '',
    worldMd: '',
    defaultPolicy: defaultCreativePolicy(mode),
    openings: [],
    defaultCastIds: [],
    protagonistIds: [],
    images: [],
  };
}

export function usesNativeWorkV9Fields(work: Pick<NativeWork, 'modules'>): boolean {
  return Boolean(work.modules && work.modules.length > 0);
}

export function usesNativeWorkV7Fields(
  work: Pick<NativeWork, 'scripts' | 'views' | 'openings'>
): boolean {
  if (work.scripts !== undefined && work.scripts.modules.length > 0) return true;
  if (work.views?.some((view) => view.placement === 'stage' || view.frameless !== undefined)) {
    return true;
  }
  if (work.openings.some((opening) => opening.hidden === true)) {
    return true;
  }
  return false;
}

export function usesNativeWorkV6Fields(
  work: Pick<NativeWork, 'presentation' | 'fonts' | 'audio' | 'views'>
): boolean {
  if (work.fonts !== undefined && work.fonts.length > 0) return true;
  if (work.views !== undefined && work.views.length > 0) return true;
  if (work.presentation?.css !== undefined) return true;
  if (
    work.audio !== undefined &&
    Boolean(
      work.audio.guideMd ||
        work.audio.tracks?.length ||
        (work.audio.themes && Object.keys(work.audio.themes).length > 0)
    )
  ) {
    return true;
  }
  return false;
}

export function usesNativeWorkV5Fields(
  work: Pick<NativeWork, 'openings' | 'documents' | 'presentation' | 'visuals'>
): boolean {
  if (work.documents !== undefined && work.documents.length > 0) return true;
  if (work.visuals !== undefined && Object.keys(work.visuals).length > 0) return true;
  const reader = work.presentation?.reader;
  if (reader?.prose !== undefined || reader?.stage !== undefined || reader?.figure !== undefined) {
    return true;
  }
  return work.openings.some((opening) => opening.visualPresetId !== undefined);
}

export function usesNativeWorkV4Fields(
  work: Pick<NativeWork, 'openings' | 'defaultOpeningId' | 'controls' | 'presentation'>
): boolean {
  if (work.defaultOpeningId !== undefined) return true;
  if (work.controls && work.controls.length > 0) return true;
  if (work.presentation !== undefined) return true;
  return work.openings.some(
    (opening) => opening.card !== undefined && Object.keys(opening.card).length > 0
  );
}
