import { libraryEndpoints, type PackagePresentation } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';
import type { Job, Source } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { UiError } from '../../lib/ui-error.js';
import { useWindowViewport } from '../../ui/window-viewport.js';

export type { PackagePresentation };

type PresentationResult = {
  key: string;
  identity: string;
  sourceIdentity: string;
  refreshKey: string;
  data?: PackagePresentation;
  error?: string;
};

/**
 * Retains previous presentation data across in-flight queries when safe:
 * - Always retains when both scene identity AND presentation refreshKey match (e.g. viewport resize).
 * - Preserves `risu-html` Shadow DOM morphing across variable/button refreshes unless botAssets was turned off.
 * - Never retains `plain-text` (Native Work) visibility-gated images across refreshKey changes
 *   (e.g. secret reveal revocation or botAssets toggle).
 */
export function selectPackagePresentationPlaceholder<
  T extends Pick<PresentationResult, 'sourceIdentity' | 'refreshKey' | 'data'>,
>(prev: T | undefined, sourceIdentity: string, refreshKey: string): T | undefined {
  if (!prev || prev.sourceIdentity !== sourceIdentity) return undefined;
  if (prev.refreshKey === refreshKey) return prev;
  if (
    prev.data?.format === 'risu-html' &&
    (!refreshKey.endsWith(':0') || prev.refreshKey.endsWith(':0'))
  ) {
    return prev;
  }
  return undefined;
}

export function usePackagePresentation(
  source: Source,
  translation: Job | undefined,
  enabled: boolean,
  refreshKey: string
) {
  const queryClient = useQueryClient();
  const viewport = useWindowViewport(enabled);
  const sourceIdentity = `${source.chatId}:${source.id}`;
  const identity = `${sourceIdentity}:${source.hash}:${translation?.id ?? ''}:${translation?.revision ?? 0}:${translation?.status ?? ''}`;
  const key = `${identity}:${refreshKey}:${viewport?.width ?? ''}:${viewport?.height ?? ''}`;
  const queryKey = useMemo(() => queryKeys.packagePresentation(key), [key]);
  const query = useQuery<PresentationResult>({
    queryKey,
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: (current) => (current.state.data?.data?.volatile ? 0 : 30_000),
    placeholderData: (prev) =>
      selectPackagePresentationPlaceholder(prev, sourceIdentity, refreshKey),
    queryFn: async ({ signal }) => {
      try {
        const data = await callEndpoint(
          libraryEndpoints.readPackagePresentation,
          {
            id: source.chatId,
            sourceId: source.id,
            ...(viewport ? { viewportWidth: viewport.width, viewportHeight: viewport.height } : {}),
          },
          signal
        );
        if (data.sourceRevision !== source.id || data.sourceHash !== source.hash)
          throw new UiError('표시 결과의 원문 저장본이 달라요.');
        if (!['plain-text', 'risu-html'].includes(data.format))
          throw new UiError('지원하지 않는 표시 형식이에요.');
        if (
          data.translation &&
          (data.translationId !== translation?.id ||
            data.translationRevision !== (translation?.revision ?? 0))
        )
          throw new UiError('표시 결과의 번역 저장본이 달라요.');
        return { key, identity, sourceIdentity, refreshKey, data };
      } catch (error) {
        if (signal.aborted) throw error;
        return {
          key,
          identity,
          sourceIdentity,
          refreshKey,
          error: `표시 변환을 적용하지 못해 저장된 본문을 표시해요. ${toUiMessage(error)}`,
        };
      }
    },
  });
  const volatileKeyRef = useRef<readonly unknown[] | null>(null);
  volatileKeyRef.current = query.data?.data?.volatile
    ? queryKeys.packagePresentation(query.data.key)
    : null;
  useEffect(
    () => () => {
      if (volatileKeyRef.current)
        queryClient.removeQueries({ queryKey: volatileKeyRef.current, exact: true });
    },
    [queryClient]
  );
  const result = query.data;
  if (
    !enabled ||
    !result ||
    result.sourceIdentity !== sourceIdentity ||
    !selectPackagePresentationPlaceholder(result, sourceIdentity, refreshKey)
  )
    return;
  return { ...result, pending: result.key !== key || result.identity !== identity };
}
export function PackagePresentationIssues({ data }: { data?: PackagePresentation }) {
  if (!data) return null;
  const kinds = [
    ...new Set(
      data.issues.map((issue) =>
        issue.startsWith('native-image-tag-evaluation:')
          ? 'native-image-tag-evaluation'
          : issue.startsWith('native-image-tag-unavailable:')
            ? 'native-image-tag-unavailable'
            : issue
      )
    ),
  ];
  return (
    <>
      {kinds.map((kind) => (
        <p key={kind} role="status" className="muted package-presentation-issue">
          {kind === 'native-image-guidance-evaluation'
            ? '이미지 표시 규칙을 해석하지 못해 선택한 이미지 중 일부를 생략했어요.'
            : kind === 'native-image-tag-evaluation'
              ? '카드의 이미지 표시 규칙을 적용하지 못해 선택한 이미지 중 일부를 생략했어요.'
              : kind === 'native-image-tag-unavailable'
                ? '선택한 이미지를 카드의 이미지 표시 규칙과 연결하지 못해 생략했어요.'
                : kind}
        </p>
      ))}
    </>
  );
}
