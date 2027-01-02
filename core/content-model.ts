import {
  normalizeIllustrationAppearanceProfiles,
  type IllustrationAppearanceProfile,
} from './illustration-profiles.js';
import {
  NATIVE_MODULE_FORMAT,
  projectNativeModuleAttachmentPackage,
  type NativeModule,
  type NativeModuleFormat,
} from './native-module.js';
import {
  NATIVE_PERSONA_FORMAT,
  projectNativePersonaAttachmentPackage,
  type NativePersona,
  type NativePersonaFormat,
} from './native-persona.js';
import type { NativeWork } from './native-work.js';
import type { PackageModuleRef } from './package-features.js';
import type { PackageImage } from './package-images.js';
import type { ContentKind, ContentRef } from './product.js';
import type { AttachmentPackage, ContentRole, RisuContent } from './risu-content.js';
import type { TranslationGuide } from './translation-guide.js';

export const NATIVE_WORK_FORMAT = 'native-work-v1' as const;
export type NativeWorkFormat = typeof NATIVE_WORK_FORMAT;
export {
  NATIVE_PERSONA_FORMAT,
  type NativePersonaFormat,
  NATIVE_MODULE_FORMAT,
  type NativeModuleFormat,
};

export type LegacyRisuContent = ContentRef & {
  coverImage?: { url: string; title: string };
  format?: undefined;
  kind: ContentKind;
  title: string;
  description: string;
  text: string;
  loading: 'pinned' | 'discoverable';
  relatedIds: string[];
  package: RisuContent;
  hasPackage?: boolean;
};

export type NativeWorkContent = ContentRef & {
  coverImage?: { url: string; title: string };
  kind: 'bot';
  format: NativeWorkFormat;
  title: string;
  description: string;
  work: NativeWork;
  hasPackage?: undefined;
};

export type NativePersonaContent = ContentRef & {
  coverImage?: { url: string; title: string };
  kind: 'persona';
  format: NativePersonaFormat;
  title: string;
  description: string;
  persona: NativePersona;
  hasPackage?: undefined;
};

export type NativeModuleContent = ContentRef & {
  coverImage?: { url: string; title: string };
  kind: 'module';
  format: NativeModuleFormat;
  title: string;
  description: string;
  module: NativeModule;
  hasPackage?: undefined;
};

export type AnyNativeContent = NativeWorkContent | NativePersonaContent | NativeModuleContent;
export type LibraryContent = LegacyRisuContent | AnyNativeContent;

export function isNativeWorkContent<T extends { format?: unknown }>(
  value: T | null | undefined
): value is Extract<T, { format: NativeWorkFormat }>;
export function isNativeWorkContent(value: unknown): value is NativeWorkContent;
export function isNativeWorkContent(value: unknown): boolean {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value as { format?: unknown }).format === NATIVE_WORK_FORMAT
  );
}

export function isNativePersonaContent<T extends { format?: unknown }>(
  value: T | null | undefined
): value is Extract<T, { format: NativePersonaFormat }>;
export function isNativePersonaContent(value: unknown): value is NativePersonaContent;
export function isNativePersonaContent(value: unknown): boolean {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value as { format?: unknown }).format === NATIVE_PERSONA_FORMAT
  );
}

export function isNativeModuleContent<T extends { format?: unknown }>(
  value: T | null | undefined
): value is Extract<T, { format: NativeModuleFormat }>;
export function isNativeModuleContent(value: unknown): value is NativeModuleContent;
export function isNativeModuleContent(value: unknown): boolean {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value as { format?: unknown }).format === NATIVE_MODULE_FORMAT
  );
}

export function isAnyNativeContent<T extends { format?: unknown }>(
  value: T | null | undefined
): value is Extract<T, { format: NativeWorkFormat | NativePersonaFormat | NativeModuleFormat }>;
export function isAnyNativeContent(value: unknown): value is AnyNativeContent;
export function isAnyNativeContent(value: unknown): boolean {
  return (
    isNativeWorkContent(value) || isNativePersonaContent(value) || isNativeModuleContent(value)
  );
}

export function isLegacyRisuContent<T extends { format?: unknown }>(
  value: T | null | undefined
): value is Exclude<T, { format: NativeWorkFormat | NativePersonaFormat | NativeModuleFormat }>;
export function isLegacyRisuContent(value: unknown): value is LegacyRisuContent;
export function isLegacyRisuContent(value: unknown): boolean {
  return Boolean(
    value && typeof value === 'object' && (value as { format?: unknown }).format === undefined
  );
}

// A linked Risu card may still be in use after it has been hidden from the library.
export type ContentListItem =
  | LibraryContent
  | (Pick<
      LegacyRisuContent,
      'id' | 'revision' | 'kind' | 'format' | 'title' | 'description' | 'coverImage'
    > & {
      hasPackage: true;
      package?: undefined;
    });

// Library placement never changes attachment roles. Summaries omit the Risu package body.
export function canUseContentAs(content: ContentListItem, role: ContentRole): boolean {
  return isLegacyRisuContent(content)
    ? Boolean(content.package || content.hasPackage)
    : content.kind === role;
}

export type ContentImageSource =
  | ContentListItem
  | Omit<LegacyRisuContent, 'id' | 'revision' | 'coverImage' | 'hasPackage'>
  | Omit<NativeWorkContent, 'id' | 'revision' | 'coverImage' | 'hasPackage'>
  | Omit<NativePersonaContent, 'id' | 'revision' | 'coverImage' | 'hasPackage'>
  | Omit<NativeModuleContent, 'id' | 'revision' | 'coverImage' | 'hasPackage'>;

export function contentImages(content: ContentImageSource): PackageImage[] {
  if (isNativeWorkContent(content)) return content.work?.images ?? [];
  if (isNativePersonaContent(content)) return content.persona?.images ?? [];
  if (isNativeModuleContent(content)) return content.module?.images ?? [];
  return content.package?.images ?? [];
}

export function contentPortraitImageId(content: ContentImageSource): string | undefined {
  if (isNativeWorkContent(content)) return content.work?.portraitImageId;
  if (isNativePersonaContent(content)) return content.persona?.portraitImageId;
  if (isNativeModuleContent(content)) return content.module?.portraitImageId;
  return content.package?.portraitImageId;
}

export function contentModuleRefs(content: LibraryContent): PackageModuleRef[] {
  if (isNativeWorkContent(content)) return content.work?.modules ?? [];
  if (isNativePersonaContent(content)) return content.persona?.modules ?? [];
  if (isNativeModuleContent(content)) return content.module?.modules ?? [];
  return content.package?.modules ?? [];
}

export function contentExplicitTranslationGuide(
  content: LibraryContent
): TranslationGuide | undefined {
  if (isNativeWorkContent(content)) {
    const instructions = content.work.translationInstructionsMd ?? '';
    const terms = content.work.extraTranslationTerms ?? [];
    return instructions.trim() || terms.length > 0 ? { instructions, terms } : undefined;
  }
  if (isNativePersonaContent(content)) return content.persona.translationGuide;
  if (isNativeModuleContent(content)) return content.module.translationGuide;
  return undefined;
}

export function contentExplicitAppearanceProfiles(
  content: LibraryContent
): IllustrationAppearanceProfile[] | undefined {
  if (isNativePersonaContent(content)) {
    return content.persona.appearanceProfiles
      ? normalizeIllustrationAppearanceProfiles(content.persona.appearanceProfiles)
      : undefined;
  }
  if (isNativeModuleContent(content)) {
    return content.module.appearanceProfiles
      ? normalizeIllustrationAppearanceProfiles(content.module.appearanceProfiles)
      : undefined;
  }
  return undefined;
}

export function projectContentAttachmentPackage(
  content: LegacyRisuContent | NativePersonaContent | NativeModuleContent
): AttachmentPackage {
  if (isNativePersonaContent(content)) {
    return projectNativePersonaAttachmentPackage(content);
  }
  if (isNativeModuleContent(content)) {
    return projectNativeModuleAttachmentPackage(content);
  }
  return content.package;
}
