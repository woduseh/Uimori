import { SOURCE_TEXT_MAX_CHARS } from './content-limits.js';
import {
  validateIllustrationAppearanceProfiles,
  type IllustrationAppearanceProfile,
} from './illustration-profiles.js';
import type { PackageImage } from './package-images.js';
import type { RisuLoreProjection } from './risu-content.js';
import {
  hasTranslationGuideContent,
  validateTranslationGuide,
  type TranslationGuide,
} from './translation-guide.js';
import { ValidationError } from './validation-error.js';

export const NATIVE_CONTENT_MAX_DOCUMENTS = 500;

export type NativeContentDocumentMode = 'always' | 'on-demand';
export type NativeContentLoreActivationMode = 'model' | 'discoverable' | 'risu-keyword';

export type NativeContentDocument = {
  id: string;
  title: string;
  mode: NativeContentDocumentMode;
  keywords?: string[];
  enabled?: boolean;
  order?: number;
  textMd: string;
};

const SAFE_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/u;
const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const DOC_MODES = new Set<string>(['always', 'on-demand']);
const LORE_ACTIVATION_MODES = new Set<string>(['model', 'discoverable', 'risu-keyword']);

export type NativeContentErrorCode = 'NATIVE_PERSONA_INVALID' | 'NATIVE_MODULE_INVALID';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
      Reflect.ownKeys(value).every((key) => typeof key === 'string')
  );
}

export function assertAllowedObjectKeys(
  value: unknown,
  allowed: readonly string[],
  label: string,
  errorCode: NativeContentErrorCode
): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new ValidationError(400, errorCode, `${label} must be a plain object.`);
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.includes(key)) {
      throw new ValidationError(
        400,
        errorCode,
        `${label} contains unknown field "${String(key)}".`
      );
    }
  }
  return value;
}

export function validateSafeContentId(
  value: unknown,
  label: string,
  errorCode: NativeContentErrorCode
): string {
  if (typeof value !== 'string' || !SAFE_ID_PATTERN.test(value) || FORBIDDEN_IDS.has(value)) {
    throw new ValidationError(
      400,
      errorCode,
      `${label} must be a safe ASCII identifier (1..64 chars).`
    );
  }
  return value;
}

export function validateLoreActivationMode(
  value: unknown,
  label: string,
  errorCode: NativeContentErrorCode
): NativeContentLoreActivationMode | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !LORE_ACTIVATION_MODES.has(value)) {
    throw new ValidationError(
      400,
      errorCode,
      `${label} must be "model", "discoverable", or "risu-keyword".`
    );
  }
  return value as NativeContentLoreActivationMode;
}

export function validateNativeContentDocuments(
  value: unknown,
  label: string,
  errorCode: NativeContentErrorCode
): NativeContentDocument[] {
  if (!Array.isArray(value)) {
    throw new ValidationError(400, errorCode, `${label} must be an array.`);
  }
  if (value.length > NATIVE_CONTENT_MAX_DOCUMENTS) {
    throw new ValidationError(
      400,
      errorCode,
      `${label} exceeds maximum count (${NATIVE_CONTENT_MAX_DOCUMENTS}).`
    );
  }
  const seenIds = new Set<string>();
  return value.map((item, idx) => {
    const prefix = `${label}[${idx}]`;
    const raw = assertAllowedObjectKeys(
      item,
      ['id', 'title', 'mode', 'keywords', 'enabled', 'order', 'textMd'],
      prefix,
      errorCode
    );
    const id = validateSafeContentId(raw.id, `${prefix}.id`, errorCode);
    if (seenIds.has(id)) {
      throw new ValidationError(400, errorCode, `${prefix}.id "${id}" is duplicated.`);
    }
    seenIds.add(id);

    if (typeof raw.title !== 'string') {
      throw new ValidationError(400, errorCode, `${prefix}.title must be a string.`);
    }
    const title = raw.title.replace(/\r\n?/gu, '\n').trim();
    if (!title || title.length > 200) {
      throw new ValidationError(400, errorCode, `${prefix}.title must be 1..200 chars.`);
    }

    if (typeof raw.mode !== 'string' || !DOC_MODES.has(raw.mode)) {
      throw new ValidationError(400, errorCode, `${prefix}.mode must be "always" or "on-demand".`);
    }
    const mode = raw.mode as NativeContentDocumentMode;

    let keywords: string[] | undefined;
    if (raw.keywords !== undefined) {
      if (!Array.isArray(raw.keywords) || raw.keywords.length > 100) {
        throw new ValidationError(
          400,
          errorCode,
          `${prefix}.keywords must be an array of up to 100 strings.`
        );
      }
      const cleaned: string[] = [];
      const seenKw = new Set<string>();
      for (const entry of raw.keywords) {
        if (typeof entry !== 'string') {
          throw new ValidationError(400, errorCode, `${prefix}.keywords entries must be strings.`);
        }
        const trimmed = entry.replace(/\r\n?/gu, ' ').trim();
        if (!trimmed) continue;
        if (trimmed.length > 200) {
          throw new ValidationError(
            400,
            errorCode,
            `${prefix}.keywords entries must be <= 200 chars.`
          );
        }
        if (!seenKw.has(trimmed)) {
          seenKw.add(trimmed);
          cleaned.push(trimmed);
        }
      }
      if (cleaned.length > 0) keywords = cleaned;
    }

    let enabled: boolean | undefined;
    if (raw.enabled !== undefined) {
      if (typeof raw.enabled !== 'boolean') {
        throw new ValidationError(400, errorCode, `${prefix}.enabled must be a boolean.`);
      }
      if (raw.enabled === false) enabled = false;
    }

    let order: number | undefined;
    if (raw.order !== undefined) {
      if (
        typeof raw.order !== 'number' ||
        !Number.isSafeInteger(raw.order) ||
        Math.abs(raw.order) > 1_000_000
      ) {
        throw new ValidationError(
          400,
          errorCode,
          `${prefix}.order must be an integer within -1000000..1000000.`
        );
      }
      order = raw.order;
    }

    if (typeof raw.textMd !== 'string' || raw.textMd.length > SOURCE_TEXT_MAX_CHARS) {
      throw new ValidationError(
        400,
        errorCode,
        `${prefix}.textMd must be a string (<= ${SOURCE_TEXT_MAX_CHARS} chars).`
      );
    }
    const textMd = raw.textMd.replace(/\r\n?/gu, '\n');

    return {
      id,
      title,
      mode,
      ...(keywords ? { keywords } : {}),
      ...(enabled === false ? { enabled: false } : {}),
      ...(order !== undefined ? { order } : {}),
      textMd,
    };
  });
}

export function validateOptionalContentTranslationGuide(
  value: unknown
): TranslationGuide | undefined {
  if (value === undefined) return undefined;
  const validated = validateTranslationGuide(value);
  return hasTranslationGuideContent(validated) ? validated : undefined;
}

export function validateOptionalContentAppearanceProfiles(
  value: unknown,
  images: readonly PackageImage[],
  errorCode: NativeContentErrorCode
): IllustrationAppearanceProfile[] | undefined {
  if (value === undefined) return undefined;
  const validated = validateIllustrationAppearanceProfiles(value);
  if (validated.length === 0) return undefined;
  const imageIds = new Set(images.map((img) => img.id));
  const imageTitles = new Set(images.map((img) => img.title));
  for (const profile of validated) {
    if (
      profile.referenceImageId !== undefined &&
      !imageIds.has(profile.referenceImageId) &&
      !imageTitles.has(profile.referenceImageId)
    ) {
      throw new ValidationError(
        400,
        errorCode,
        `appearanceProfiles "${profile.name}" references unknown image "${profile.referenceImageId}".`
      );
    }
    for (const slot of profile.outfits ?? []) {
      if (
        slot.referenceImageId !== undefined &&
        !imageIds.has(slot.referenceImageId) &&
        !imageTitles.has(slot.referenceImageId)
      ) {
        throw new ValidationError(
          400,
          errorCode,
          `appearanceProfiles "${profile.name}" outfit "${slot.id}" references unknown image "${slot.referenceImageId}".`
        );
      }
    }
  }
  return validated;
}

export function pruneAppearanceProfilesImageId(
  profiles: readonly IllustrationAppearanceProfile[] | undefined,
  imageId: string
): IllustrationAppearanceProfile[] | undefined {
  if (!profiles?.length) return undefined;
  return profiles.map((profile) => {
    const next: IllustrationAppearanceProfile = { ...profile };
    if (next.referenceImageId === imageId) {
      delete next.referenceImageId;
      delete next.referenceCrop;
    }
    if (next.outfits?.length) {
      next.outfits = next.outfits.map((slot) => {
        if (slot.referenceImageId !== imageId) return slot;
        const cleanedSlot = { ...slot };
        delete cleanedSlot.referenceImageId;
        if (!cleanedSlot.referenceRef) delete cleanedSlot.referenceCrop;
        return cleanedSlot;
      });
    }
    return next;
  });
}

export function projectNativeDocumentsToLore(
  documents: readonly NativeContentDocument[] | undefined,
  loreActivationMode: NativeContentLoreActivationMode | undefined
): {
  lore: RisuLoreProjection[];
  loreActivation?: { mode: NativeContentLoreActivationMode };
} {
  const lore: RisuLoreProjection[] = [];
  for (const doc of documents ?? []) {
    if (doc.enabled === false || !doc.textMd.trim()) continue;
    lore.push({
      id: doc.id,
      title: doc.title,
      description: (doc.keywords ?? []).join(', ').slice(0, 4000),
      text: doc.textMd,
      loading: doc.mode === 'always' ? 'pinned' : 'discoverable',
      ...(doc.order !== undefined
        ? { loreContext: { placement: 'background', order: doc.order } }
        : {}),
    });
  }
  return {
    lore,
    ...(lore.length > 0 ? { loreActivation: { mode: loreActivationMode ?? 'model' } } : {}),
  };
}
