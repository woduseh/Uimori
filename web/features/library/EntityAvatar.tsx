import { useMemo } from 'react';
import type { NarrativeEntity, NarrativeEntityKind } from '../../../core/narrative-entities.js';
import {
  packageImageBlobUrl,
  packageImageThumbnailUrl,
  type PackageImage,
} from '../../../core/package-images.js';

function resolveEntityImage(
  entity: Pick<NarrativeEntity, 'projection'> | null | undefined,
  imagesById: ReadonlyMap<string, PackageImage>
): PackageImage | null {
  if (!entity?.projection) return null;
  const refId = entity.projection.illustration?.referenceImageId;
  if (refId) {
    const refImage = imagesById.get(refId);
    if (refImage) return refImage;
  }
  const aliases = entity.projection.storyUi?.assetAliases;
  if (aliases?.length) {
    for (const entry of aliases) {
      const aliasImage = imagesById.get(entry.imageId);
      if (aliasImage) return aliasImage;
    }
  }
  return null;
}

function monogramFor(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '?';
  const first = [...trimmed][0] ?? '?';
  return first.toLocaleUpperCase();
}

export function EntityAvatar({
  entity,
  name,
  kind = 'character',
  images,
  imagesById,
  size = 'md',
}: {
  entity?: Pick<NarrativeEntity, 'name' | 'kind' | 'projection'> | null;
  name?: string;
  kind?: NarrativeEntityKind;
  images?: readonly PackageImage[];
  imagesById?: ReadonlyMap<string, PackageImage>;
  size?: 'sm' | 'md';
}) {
  const resolvedMap = useMemo(() => {
    if (imagesById) return imagesById;
    return new Map((images ?? []).map((img) => [img.id, img]));
  }, [images, imagesById]);

  const resolvedName = entity?.name ?? name ?? '';
  const resolvedKind = entity?.kind ?? kind;
  const image = resolveEntityImage(entity, resolvedMap);

  return (
    <span
      className={`studio-entity-avatar studio-entity-avatar-${size}`}
      data-kind={resolvedKind}
      aria-hidden="true"
    >
      {image ? (
        <img
          src={packageImageThumbnailUrl(packageImageBlobUrl(image.blobHash))}
          alt=""
          loading="lazy"
        />
      ) : (
        <span className="studio-entity-monogram">{monogramFor(resolvedName)}</span>
      )}
    </span>
  );
}
