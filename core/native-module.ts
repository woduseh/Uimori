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

export const NATIVE_MODULE_FORMAT = 'native-module-v1' as const;
export type NativeModuleFormat = typeof NATIVE_MODULE_FORMAT;

export type NativeModule = {
  version: 1;
  documents: NativeContentDocument[];
  loreActivationMode?: NativeContentLoreActivationMode;
  images: PackageImage[];
  portraitImageId?: string;
  appearanceProfiles?: IllustrationAppearanceProfile[];
  translationGuide?: TranslationGuide;
  modules?: PackageModuleRef[];
};

export function createEmptyNativeModule(): NativeModule {
  return {
    version: 1,
    documents: [],
    images: [],
  };
}

export function validateNativeModule(value: unknown): NativeModule {
  const raw = assertAllowedObjectKeys(
    value,
    [
      'version',
      'documents',
      'loreActivationMode',
      'images',
      'portraitImageId',
      'appearanceProfiles',
      'translationGuide',
      'modules',
    ],
    'module',
    'NATIVE_MODULE_INVALID'
  );
  if (raw.version !== 1) {
    throw new ValidationError(400, 'NATIVE_MODULE_INVALID', 'module.version must be 1.');
  }
  const documents = validateNativeContentDocuments(
    raw.documents ?? [],
    'module.documents',
    'NATIVE_MODULE_INVALID'
  );

  let images: PackageImage[];
  try {
    images = validatePackageImages(raw.images ?? []);
  } catch (error) {
    throw new ValidationError(
      400,
      'NATIVE_MODULE_INVALID',
      `module.images invalid: ${(error as Error).message}`
    );
  }

  let portraitImageId: string | undefined;
  if (raw.portraitImageId !== undefined) {
    portraitImageId = validateSafeContentId(
      raw.portraitImageId,
      'module.portraitImageId',
      'NATIVE_MODULE_INVALID'
    );
    const portraitImg = images.find((img) => img.id === portraitImageId);
    if (!portraitImg || portraitImg.allowedUse === 'inline') {
      throw new ValidationError(
        400,
        'NATIVE_MODULE_INVALID',
        'module.portraitImageId must reference a non-inline image in module.images.'
      );
    }
  }

  const loreActivationMode = validateLoreActivationMode(
    raw.loreActivationMode,
    'module.loreActivationMode',
    'NATIVE_MODULE_INVALID'
  );
  const appearanceProfiles = validateOptionalContentAppearanceProfiles(
    raw.appearanceProfiles,
    images,
    'NATIVE_MODULE_INVALID'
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
        'NATIVE_MODULE_INVALID',
        `module.modules invalid: ${(error as Error).message}`
      );
    }
  }

  return {
    version: 1,
    documents,
    ...(loreActivationMode ? { loreActivationMode } : {}),
    images,
    ...(portraitImageId ? { portraitImageId } : {}),
    ...(appearanceProfiles ? { appearanceProfiles } : {}),
    ...(translationGuide ? { translationGuide } : {}),
    ...(modules ? { modules } : {}),
  };
}

export function pruneNativeModuleImageId(mod: NativeModule, imageId: string): NativeModule {
  const next: NativeModule = {
    ...mod,
    images: mod.images.filter((img) => img.id !== imageId),
  };
  if (next.portraitImageId === imageId) {
    delete next.portraitImageId;
  }
  const prunedProfiles = pruneAppearanceProfilesImageId(next.appearanceProfiles, imageId);
  if (prunedProfiles?.length) next.appearanceProfiles = prunedProfiles;
  else delete next.appearanceProfiles;
  return next;
}

export function projectNativeModuleAttachmentPackage(content: {
  id: string;
  revision: number;
  title: string;
  description: string;
  module: NativeModule;
}): AttachmentPackage {
  const { lore, loreActivation } = projectNativeDocumentsToLore(
    content.module.documents,
    content.module.loreActivationMode
  );
  return {
    version: 2,
    id: content.id,
    revision: content.revision,
    title: content.title,
    description: content.description,
    images: structuredClone(content.module.images),
    ...(content.module.portraitImageId ? { portraitImageId: content.module.portraitImageId } : {}),
    ...(content.module.modules?.length ? { modules: structuredClone(content.module.modules) } : {}),
    lore,
    ...(loreActivation ? { loreActivation } : {}),
  };
}
