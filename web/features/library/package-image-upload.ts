import { toUiMessage } from '../../lib/api-errors.js';
import { UiError } from '../../lib/ui-error.js';

import { RISU_ASSET_MAX } from '../../../core/risu-limits.js';
import { PACKAGE_IMAGE_MIMES, type PackageImage } from '../../../core/package-images.js';
import { libraryEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';

export const maxPackageImages = RISU_ASSET_MAX;

export function remainingPackageImages(existingCount: number) {
  return Math.max(0, maxPackageImages - existingCount);
}

export type PackageImageBatchResult = {
  uploaded: PackageImage[];
  failed: { name: string; reason: string }[];
  skippedLimit: number;
};

export async function uploadPackageImageBatch({
  files,
  existingCount,
  signal,
  allowedUse,
}: {
  files: readonly File[];
  existingCount: number;
  signal: AbortSignal;
  allowedUse: PackageImage['allowedUse'];
}): Promise<PackageImageBatchResult> {
  const remaining = remainingPackageImages(existingCount);
  const candidates = files.slice(0, remaining);
  const skippedLimit = Math.max(0, files.length - candidates.length);
  const uploaded: PackageImage[] = [];
  const failed: { name: string; reason: string }[] = [];
  for (const file of candidates) {
    if (signal.aborted) break;
    try {
      uploaded.push(await uploadPackageImage(file, signal, allowedUse));
    } catch (caught) {
      if (signal.aborted) break;
      failed.push({
        name: file.name || '이미지',
        reason: toUiMessage(caught, '업로드하지 못했어요.'),
      });
    }
  }
  return { uploaded, failed, skippedLimit };
}

export function formatPackageImageBatchIssue(result: PackageImageBatchResult): string | null {
  const parts: string[] = [];
  if (result.skippedLimit > 0) {
    parts.push(
      `최대 ${maxPackageImages.toLocaleString('ko-KR')}개 한도를 초과한 ${result.skippedLimit}개 파일은 건너뛰었어요.`
    );
  }
  if (result.failed.length > 0) {
    const sample = result.failed
      .slice(0, 3)
      .map((item) => `${item.name} (${item.reason})`)
      .join(', ');
    const more = result.failed.length > 3 ? ` 외 ${result.failed.length - 3}건` : '';
    parts.push(`업로드 실패 ${result.failed.length}건: ${sample}${more}`);
  }
  return parts.length ? parts.join(' ') : null;
}

export async function uploadPackageImage(
  file: File,
  signal: AbortSignal,
  allowedUse: PackageImage['allowedUse']
): Promise<PackageImage> {
  if (
    !PACKAGE_IMAGE_MIMES.includes(file.type as PackageImage['mime']) ||
    file.size > 64 * 1024 * 1024 ||
    file.size === 0
  )
    throw new UiError('64MiB 이하 PNG, JPEG, WebP, AVIF 또는 GIF가 필요해요.');
  signal.throwIfAborted();
  const bytes = new Uint8Array(await file.arrayBuffer());
  signal.throwIfAborted();
  let binary = '';
  for (let start = 0; start < bytes.length; start += 32_768)
    binary += String.fromCharCode(...bytes.subarray(start, start + 32_768));
  const result = await callEndpoint(
    libraryEndpoints.uploadPackageImage,
    { base64: btoa(binary) },
    signal
  );
  signal.throwIfAborted();
  if (!/^[a-f0-9]{64}$/u.test(result.hash) || result.mime !== 'image/webp')
    throw new UiError('이미지 응답을 확인할 수 없어요.');
  return {
    id: crypto.randomUUID(),
    title:
      file.name
        .replace(/\.[^.]+$/u, '')
        .trim()
        .slice(0, 200) || '이미지',
    description: '',
    blobHash: result.hash,
    mime: result.mime,
    allowedUse,
  };
}
