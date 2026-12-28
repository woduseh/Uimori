import { SOURCE_TEXT_MAX_CHARS } from './content-limits.js';
import type { IllustrationAppearanceProfile } from './illustration-profiles.js';
import {
  assertAllowedObjectKeys,
  projectNativeDocumentsToLore,
  pruneAppearanceProfilesImageId,
  validateLoreActivationMode,
  validateNativeContentDocuments,
  validateOptionalContentAppearanceProfiles,
  validateOptionalContentTranslationGuide,
  validateSafeContentId,
  type NativeContentDocument,
  type NativeContentLoreActivationMode,
} from './native-content-document.js';
import { validatePackageModules, type PackageModuleRef } from './package-features.js';
import { validatePackageImages, type PackageImage } from './package-images.js';
import type { AttachmentPackage } from './risu-content.js';
import type { TranslationGuide } from './translation-guide.js';
import { ValidationError } from './validation-error.js';

export const NATIVE_PERSONA_FORMAT = 'native-persona-v1' as const;
export const NATIVE_PERSONA_NOTE_MAX_CHARS = 4_000;
export type NativePersonaFormat = typeof NATIVE_PERSONA_FORMAT;

export type NativePersona = {
  version: 1;
  profileMd: string;
  /** Library-only label. Never project this into a writing or translation request. */
  note?: string;
  documents?: NativeContentDocument[];
  loreActivationMode?: NativeContentLoreActivationMode;
  images: PackageImage[];
  portraitImageId?: string;
  appearanceProfiles?: IllustrationAppearanceProfile[];
  translationGuide?: TranslationGuide;
  modules?: PackageModuleRef[];
};

export function createEmptyNativePersona(): NativePersona {
  return {
    version: 1,
    profileMd: '',
    images: [],
  };
}

export function validateNativePersona(value: unknown): NativePersona {
  const raw = assertAllowedObjectKeys(
    value,
    [
      'version',
      'profileMd',
      'note',
      'documents',
      'loreActivationMode',
      'images',
      'portraitImageId',
      'appearanceProfiles',
      'translationGuide',
      'modules',
    ],
    'persona',
    'NATIVE_PERSONA_INVALID'
  );
  if (raw.version !== 1) {
    throw new ValidationError(400, 'NATIVE_PERSONA_INVALID', 'persona.version must be 1.');
  }
  if (typeof raw.profileMd !== 'string' || raw.profileMd.length > SOURCE_TEXT_MAX_CHARS) {
    throw new ValidationError(
      400,
      'NATIVE_PERSONA_INVALID',
      `persona.profileMd must be a string (<= ${SOURCE_TEXT_MAX_CHARS} chars).`
    );
  }
  const profileMd = raw.profileMd.replace(/\r\n?/gu, '\n');
  if (
    raw.note !== undefined &&
    (typeof raw.note !== 'string' || raw.note.length > NATIVE_PERSONA_NOTE_MAX_CHARS)
  ) {
    throw new ValidationError(
      400,
      'NATIVE_PERSONA_INVALID',
      `persona.note must be a string (<= ${NATIVE_PERSONA_NOTE_MAX_CHARS} chars).`
    );
  }

  let images: PackageImage[];
  try {
    images = validatePackageImages(raw.images ?? []);
  } catch (error) {
    throw new ValidationError(
      400,
      'NATIVE_PERSONA_INVALID',
      `persona.images invalid: ${(error as Error).message}`
    );
  }

  let portraitImageId: string | undefined;
  if (raw.portraitImageId !== undefined) {
    portraitImageId = validateSafeContentId(
      raw.portraitImageId,
      'persona.portraitImageId',
      'NATIVE_PERSONA_INVALID'
    );
    const portraitImg = images.find((img) => img.id === portraitImageId);
    if (!portraitImg || portraitImg.allowedUse === 'inline') {
      throw new ValidationError(
        400,
        'NATIVE_PERSONA_INVALID',
        'persona.portraitImageId must reference a non-inline image in persona.images.'
      );
    }
  }

  const documents =
    raw.documents !== undefined
      ? validateNativeContentDocuments(raw.documents, 'persona.documents', 'NATIVE_PERSONA_INVALID')
      : undefined;
  const loreActivationMode = validateLoreActivationMode(
    raw.loreActivationMode,
    'persona.loreActivationMode',
    'NATIVE_PERSONA_INVALID'
  );
  const appearanceProfiles = validateOptionalContentAppearanceProfiles(
    raw.appearanceProfiles,
    images,
    'NATIVE_PERSONA_INVALID'
  );
  const translationGuide = validateOptionalContentTranslationGuide(raw.translationGuide);

  let modules: PackageModuleRef[] | undefined;
  if (raw.modules !== undefined) {
    try {
      const validatedModules = validatePackageModules(raw.modules);
      if (validatedModules.length > 0) modules = validatedModules;
    } catch (error) {
      throw new ValidationError(
        400,
        'NATIVE_PERSONA_INVALID',
        `persona.modules invalid: ${(error as Error).message}`
      );
    }
  }

  return {
    version: 1,
    profileMd,
    ...(raw.note ? { note: raw.note } : {}),
    ...(documents && documents.length > 0 ? { documents } : {}),
    ...(loreActivationMode ? { loreActivationMode } : {}),
    images,
    ...(portraitImageId ? { portraitImageId } : {}),
    ...(appearanceProfiles ? { appearanceProfiles } : {}),
    ...(translationGuide ? { translationGuide } : {}),
    ...(modules ? { modules } : {}),
  };
}

export function pruneNativePersonaImageId(persona: NativePersona, imageId: string): NativePersona {
  const next: NativePersona = {
    ...persona,
    images: persona.images.filter((img) => img.id !== imageId),
  };
  if (next.portraitImageId === imageId) {
    delete next.portraitImageId;
  }
  const prunedProfiles = pruneAppearanceProfilesImageId(next.appearanceProfiles, imageId);
  if (prunedProfiles?.length) next.appearanceProfiles = prunedProfiles;
  else delete next.appearanceProfiles;
  return next;
}

export function projectNativePersonaAttachmentPackage(content: {
  id: string;
  revision: number;
  title: string;
  description: string;
  persona: NativePersona;
}): AttachmentPackage {
  const { lore, loreActivation } = projectNativeDocumentsToLore(
    content.persona.documents,
    content.persona.loreActivationMode
  );
  return {
    version: 2,
    id: content.id,
    revision: content.revision,
    title: content.title,
    description: content.description,
    body: content.persona.profileMd,
    images: structuredClone(content.persona.images),
    ...(content.persona.portraitImageId
      ? { portraitImageId: content.persona.portraitImageId }
      : {}),
    ...(content.persona.modules?.length
      ? { modules: structuredClone(content.persona.modules) }
      : {}),
    lore,
    ...(loreActivation ? { loreActivation } : {}),
  };
}
