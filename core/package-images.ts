import { RISU_ASSET_MAX } from './risu-limits.js';
import type { ProfileSnapshot, Asset } from './product.js';

export const PACKAGE_IMAGE_MIMES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/avif',
  'image/gif',
] as const;
export type PackageImage = {
  id: string;
  title: string;
  description: string;
  blobHash: string;
  mime: (typeof PACKAGE_IMAGE_MIMES)[number];
  allowedUse: 'profile' | 'inline' | 'both';
};
export const PACKAGE_IMAGE_THUMBNAIL_WIDTH = 256;
export const PACKAGE_IMAGE_BANNER_WIDTH = 512;
export const PACKAGE_IMAGE_THUMBNAIL_WIDTHS = [
  PACKAGE_IMAGE_THUMBNAIL_WIDTH,
  PACKAGE_IMAGE_BANNER_WIDTH,
] as const;
export type PackageImageThumbnailWidth = (typeof PACKAGE_IMAGE_THUMBNAIL_WIDTHS)[number];
const storedImageUrl = /^\/api\/package-image-blobs\/[a-f0-9]{64}$/u;
export function packageImageBlobUrl(hash: string): string {
  return `/api/package-image-blobs/${hash}`;
}
export function packageImageThumbnailUrl(
  url: string,
  width: PackageImageThumbnailWidth = PACKAGE_IMAGE_THUMBNAIL_WIDTH
): string {
  return storedImageUrl.test(url) ? `${url}?w=${width}` : url;
}
const identifier = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/u;
export function validatePackageImages(value: unknown): PackageImage[] {
  if (!Array.isArray(value) || value.length > RISU_ASSET_MAX)
    throw new Error('PACKAGE_IMAGE_LIST_LIMIT');
  const ids = new Set<string>();
  for (const item of value) {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      Object.keys(item).some(
        (key) => !['id', 'title', 'description', 'blobHash', 'mime', 'allowedUse'].includes(key)
      )
    )
      throw new Error('PACKAGE_IMAGE_FIELDS');
    const image = item as PackageImage;
    if (
      typeof image.id !== 'string' ||
      !identifier.test(image.id) ||
      ids.has(image.id) ||
      typeof image.title !== 'string' ||
      !image.title.trim() ||
      image.title.length > 200 ||
      typeof image.description !== 'string' ||
      image.description.length > 2000 ||
      typeof image.blobHash !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(image.blobHash) ||
      !PACKAGE_IMAGE_MIMES.includes(image.mime) ||
      !['profile', 'inline', 'both'].includes(image.allowedUse)
    )
      throw new Error('PACKAGE_IMAGE_INVALID');
    ids.add(image.id);
  }
  return structuredClone(value);
}

export function packageImages(
  profile: Pick<ProfileSnapshot, 'chatId' | 'packages' | 'packageAttachments' | 'nativeWork'>
): Asset[] {
  return (profile.packageAttachments ?? []).flatMap((attachment) => {
    if (
      profile.nativeWork &&
      profile.nativeWork.id === attachment.id &&
      profile.nativeWork.revision === attachment.revision
    ) {
      const work = profile.nativeWork;
      return validatePackageImages(work.work.images).map((image) => ({
        id: `package:${work.id}:${attachment.role}:${image.id}`,
        chatId: profile.chatId,
        revision: work.revision,
        title: image.title,
        description: image.description,
        hash: image.blobHash,
        mime: image.mime,
        actor: '',
        outfit: '',
        location: '',
        allowedUse: image.allowedUse,
        url: `/api/package-image-blobs/${image.blobHash}`,
        packageOwner: {
          id: work.id,
          revision: work.revision,
          role: attachment.role,
          title: work.title,
          imageId: image.id,
        },
      }));
    }
    const pkg = profile.packages?.find(
      (item) => item.id === attachment.id && item.revision === attachment.revision
    );
    if (!pkg) throw new Error('PACKAGE_IMAGE_REVISION_MISSING');
    return validatePackageImages(pkg.images ?? []).map((image) => ({
      id: `package:${pkg.id}:${attachment.role}:${image.id}`,
      chatId: profile.chatId,
      revision: pkg.revision,
      title: image.title,
      description: image.description,
      hash: image.blobHash,
      mime: image.mime,
      actor: '',
      outfit: '',
      location: '',
      allowedUse: image.allowedUse,
      url: `/api/package-image-blobs/${image.blobHash}`,
      packageOwner: {
        id: pkg.id,
        revision: pkg.revision,
        role: attachment.role,
        title: pkg.title,
        imageId: image.id,
      },
    }));
  });
}
