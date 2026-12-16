import type { ContentKind, ContentRef } from './product.js';
import type { RisuContent } from './risu-content.js';
import type { NativeWork } from './native-work.js';
import type { PackageImage } from './package-images.js';

export const NATIVE_WORK_FORMAT = 'native-work-v1' as const;
export type NativeWorkFormat = typeof NATIVE_WORK_FORMAT;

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

export type LibraryContent = LegacyRisuContent | NativeWorkContent;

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

export function isLegacyRisuContent<T extends { format?: unknown }>(
  value: T | null | undefined
): value is Exclude<T, { format: NativeWorkFormat }>;
export function isLegacyRisuContent(value: unknown): value is LegacyRisuContent;
export function isLegacyRisuContent(value: unknown): boolean {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value as { format?: unknown }).format !== NATIVE_WORK_FORMAT
  );
}

export function contentImages(content: LibraryContent): PackageImage[] {
  return isNativeWorkContent(content)
    ? (content.work?.images ?? [])
    : (content.package?.images ?? []);
}

export function contentPortraitImageId(content: LibraryContent): string | undefined {
  return isNativeWorkContent(content)
    ? content.work?.portraitImageId
    : content.package?.portraitImageId;
}
