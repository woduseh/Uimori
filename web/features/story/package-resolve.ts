import type { AttachmentPackage, ContentAttachment } from '../../../core/risu-content.js';

export type ResolvedPackages = {
  attachments: ContentAttachment[];
  packages: AttachmentPackage[];
  required: ContentAttachment[];
};

export function packageResolveKey(chatId: string, attachments: ContentAttachment[]): string {
  return `${chatId}/${JSON.stringify(attachments)}`;
}

export function findAttachmentPackage(
  packages: readonly AttachmentPackage[] | undefined,
  ref: Pick<ContentAttachment, 'id' | 'revision'>
): AttachmentPackage | undefined {
  if (!packages?.length) return undefined;
  return (
    packages.find((pkg) => pkg.id === ref.id && pkg.revision === ref.revision) ??
    packages.find((pkg) => pkg.id === ref.id)
  );
}
