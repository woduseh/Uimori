import { libraryEndpoints } from '#contracts';
import { queryOptions } from '@tanstack/react-query';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import type { AttachmentSummary, ContentAttachment } from '../../../core/risu-content.js';

export type ResolvedPackages = {
  attachments: ContentAttachment[];
  packages: AttachmentSummary[];
  required: ContentAttachment[];
};

export function packageResolveKey(chatId: string, attachments: ContentAttachment[]): string {
  return `${chatId}/${JSON.stringify(attachments)}`;
}

export function readAttachmentSummaries(
  attachments: ContentAttachment[],
  signal?: AbortSignal
): Promise<ResolvedPackages> {
  return callEndpoint(
    libraryEndpoints.resolvePackages,
    { attachments, view: 'summary' },
    signal
  ) as Promise<ResolvedPackages>;
}

export function attachmentQuery(key: string, attachments: ContentAttachment[]) {
  return queryOptions({
    queryKey: queryKeys.packageResolve(key),
    queryFn: ({ signal }) => readAttachmentSummaries(attachments, signal),
    staleTime: Number.POSITIVE_INFINITY,
  });
}

export function findAttachmentPackage(
  packages: readonly AttachmentSummary[] | undefined,
  ref: Pick<ContentAttachment, 'id' | 'revision'>
): AttachmentSummary | undefined {
  if (!packages?.length) return undefined;
  return (
    packages.find((pkg) => pkg.id === ref.id && pkg.revision === ref.revision) ??
    packages.find((pkg) => pkg.id === ref.id)
  );
}
