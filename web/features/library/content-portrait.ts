import {
  contentImages,
  contentPortraitImageId,
  isLegacyRisuContent,
  isNativeModuleContent,
  isNativePersonaContent,
  isNativeWorkContent,
  type ContentListItem,
} from '../../../core/product.js';
import type { RisuContent } from '../../../core/risu-content.js';

export function contentPortraitUrl(content?: ContentListItem | null): string {
  if (!content) return '';
  const bodyMissing = isNativeWorkContent(content)
    ? !content.work
    : isNativePersonaContent(content)
      ? !content.persona
      : isNativeModuleContent(content)
        ? !content.module
        : isLegacyRisuContent(content)
          ? !content.package
          : true;
  if (bodyMissing) return content.coverImage?.url ?? '';
  const portraitId = contentPortraitImageId(content);
  const portrait = contentImages(content).find(
    (image) => image.id === portraitId && image.allowedUse !== 'inline'
  );
  return portrait ? `/api/package-image-blobs/${portrait.blobHash}` : '';
}

export function withPortraitImage(value: RisuContent, imageId: string) {
  const selected = value.images?.find((image) => image.id === imageId);
  if (!selected) return null;
  return {
    value: {
      ...value,
      portraitImageId: selected.id,
      images: value.images?.map((image) =>
        image.id === selected.id && image.allowedUse === 'inline'
          ? { ...image, allowedUse: 'both' as const }
          : image
      ),
    },
    widenedUse: selected.allowedUse === 'inline',
  };
}
