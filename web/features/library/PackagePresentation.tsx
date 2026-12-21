import { libraryEndpoints, type PackagePresentation, type ViewportDependency } from '#contracts';
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { Job, Source } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { apiErrorMessage, toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { UiError } from '../../lib/ui-error.js';
import {
  getWindowViewportSnapshot,
  MOBILE_VIEWPORT_MAX_WIDTH,
  useWindowViewport,
  type WindowViewport,
} from '../../ui/window-viewport.js';

export type { PackagePresentation };

type PresentationResult = {
  key: string;
  identity: string;
  sourceIdentity: string;
  refreshKey: string;
  data?: PackagePresentation;
  error?: string;
  batchSeededAt?: number;
};

export type PackagePresentationBatchItem = {
  source: Source;
  translation: Job | undefined;
  refreshKey: string;
};

const DEPENDENCY_RANK: Record<ViewportDependency, number> = {
  none: 0,
  mobile: 1,
  exact: 2,
};
const MAX_LEARNED_DEPS = 512;
const BATCH_CHUNK_SIZE = 50;
const EMPTY_PENDING_SOURCES: ReadonlySet<string> = new Set();

const learnedViewportDependencies = new Map<string, ViewportDependency>();

function getLearnedViewportDependency(sourceIdentity: string): ViewportDependency {
  return learnedViewportDependencies.get(sourceIdentity) ?? 'none';
}

function setLearnedViewportDependency(
  sourceIdentity: string,
  dependency: ViewportDependency
): boolean {
  const prev = learnedViewportDependencies.get(sourceIdentity);
  learnedViewportDependencies.delete(sourceIdentity);
  learnedViewportDependencies.set(sourceIdentity, dependency);
  if (learnedViewportDependencies.size > MAX_LEARNED_DEPS) {
    const oldest = learnedViewportDependencies.keys().next().value;
    if (oldest !== undefined) learnedViewportDependencies.delete(oldest);
  }
  return prev !== dependency;
}

export function presentationViewportKeySuffix(
  dependency: ViewportDependency,
  viewport: WindowViewport | null
): string {
  if (dependency === 'none') return '';
  if (dependency === 'mobile') {
    if (!viewport) return ':m:none';
    return viewport.width <= MOBILE_VIEWPORT_MAX_WIDTH ? ':m:1' : ':m:0';
  }
  return viewport ? `:e:${viewport.width}x${viewport.height}` : ':e:none';
}

function computePresentationKeys(
  source: Source,
  translation: Job | undefined,
  refreshKey: string,
  dependency: ViewportDependency,
  viewport: WindowViewport | null
) {
  const sourceIdentity = `${source.chatId}:${source.id}`;
  const identity = `${sourceIdentity}:${source.hash}:${translation?.id ?? ''}:${translation?.revision ?? 0}:${translation?.status ?? ''}`;
  const baseKey = `${identity}:${refreshKey}`;
  const key = `${baseKey}${presentationViewportKeySuffix(dependency, viewport)}`;
  return { sourceIdentity, identity, baseKey, key };
}

function validatePresentationData(
  data: PackagePresentation,
  source: Source,
  translation: Job | undefined
): void {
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
}

function seedPresentationEntry(
  queryClient: QueryClient,
  item: PackagePresentationBatchItem,
  data: PackagePresentation,
  fetchedViewport: WindowViewport | null,
  batchSeededAt?: number
): boolean {
  const dependency: ViewportDependency = data.viewportDependency ?? 'none';
  const keys = computePresentationKeys(
    item.source,
    item.translation,
    item.refreshKey,
    dependency,
    fetchedViewport
  );
  const changed = setLearnedViewportDependency(keys.sourceIdentity, dependency);
  const entry: PresentationResult = {
    key: keys.key,
    identity: keys.identity,
    sourceIdentity: keys.sourceIdentity,
    refreshKey: item.refreshKey,
    data,
    ...(batchSeededAt !== undefined ? { batchSeededAt } : {}),
  };
  queryClient.setQueryData(queryKeys.packagePresentation(keys.key), entry);
  return changed;
}

const PackagePresentationBatchContext = createContext<ReadonlySet<string>>(EMPTY_PENDING_SOURCES);
export const PackagePresentationBatchProvider = PackagePresentationBatchContext.Provider;

/**
 * Coordinates page-level batch presentation loading for all `hasPackages` scenes on a reader page.
 * Fires a single POST batch request when 2+ scenes are missing from the query cache, seeding
 * individual scene query entries so per-scene `usePackagePresentation` hooks resolve together
 * without an N+1 GET waterfall. Single-scene refreshes (edits, translations, native actions)
 * continue to flow through `GET /api/chats/:id/sources/:sourceId/presentation`.
 */
export function usePackagePresentationBatch(
  chatId: string | undefined,
  items: readonly PackagePresentationBatchItem[]
): ReadonlySet<string> {
  const queryClient = useQueryClient();
  const [depVersion, setDepVersion] = useState(0);

  let maxDep: ViewportDependency = 'none';
  for (const item of items) {
    const dep = getLearnedViewportDependency(`${item.source.chatId}:${item.source.id}`);
    if (DEPENDENCY_RANK[dep] > DEPENDENCY_RANK[maxDep]) maxDep = dep;
  }

  const subscribedViewport = useWindowViewport(items.length > 0 ? maxDep : false);
  const effectiveViewport = maxDep === 'none' ? getWindowViewportSnapshot() : subscribedViewport;

  const missingEntries = useMemo(() => {
    void depVersion;
    if (!chatId || items.length < 2) return [];
    const missing: Array<{
      item: PackagePresentationBatchItem;
      key: string;
      identity: string;
      sourceIdentity: string;
    }> = [];
    for (const item of items) {
      const sourceIdentity = `${item.source.chatId}:${item.source.id}`;
      const dep = getLearnedViewportDependency(sourceIdentity);
      const keys = computePresentationKeys(
        item.source,
        item.translation,
        item.refreshKey,
        dep,
        dep === 'none' ? null : effectiveViewport
      );
      const existing = queryClient.getQueryData<PresentationResult>(
        queryKeys.packagePresentation(keys.key)
      );
      if (!existing) {
        missing.push({
          item,
          key: keys.key,
          identity: keys.identity,
          sourceIdentity: keys.sourceIdentity,
        });
      }
    }
    return missing.length >= 2 ? missing : [];
  }, [chatId, items, effectiveViewport, queryClient, depVersion]);

  const batchSignature = useMemo(
    () => missingEntries.map((entry) => entry.key).join('\0'),
    [missingEntries]
  );

  const batchEnabled = Boolean(chatId && missingEntries.length >= 2);
  const batchQuery = useQuery<boolean>({
    queryKey: ['package-presentation-batch', chatId ?? '', batchSignature],
    enabled: batchEnabled,
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const viewport =
        maxDep === 'none' ? getWindowViewportSnapshot() : (subscribedViewport ?? effectiveViewport);
      let depChanged = false;
      for (let offset = 0; offset < missingEntries.length; offset += BATCH_CHUNK_SIZE) {
        const chunk = missingEntries.slice(offset, offset + BATCH_CHUNK_SIZE);
        try {
          const response = await callEndpoint(
            libraryEndpoints.readPackagePresentations,
            {
              id: chatId!,
              sourceIds: chunk.map((entry) => entry.item.source.id),
              ...(viewport
                ? { viewportWidth: viewport.width, viewportHeight: viewport.height }
                : {}),
            },
            signal
          );
          const seededAt = Date.now();
          for (const entry of chunk) {
            const itemError = response.errors?.[entry.item.source.id];
            if (itemError) {
              const detail = apiErrorMessage(
                { code: itemError.code, error: itemError.error },
                itemError.status
              ).uiMessage;
              queryClient.setQueryData<PresentationResult>(
                queryKeys.packagePresentation(entry.key),
                {
                  key: entry.key,
                  identity: entry.identity,
                  sourceIdentity: entry.sourceIdentity,
                  refreshKey: entry.item.refreshKey,
                  error: `표시 변환을 적용하지 못해 저장된 본문을 표시해요. ${detail}`,
                }
              );
              continue;
            }
            const data = response.presentations[entry.item.source.id];
            try {
              if (!data) throw new UiError('표시 결과를 찾지 못했어요.');
              validatePresentationData(data, entry.item.source, entry.item.translation);
              if (seedPresentationEntry(queryClient, entry.item, data, viewport, seededAt)) {
                depChanged = true;
              }
            } catch (error) {
              queryClient.setQueryData<PresentationResult>(
                queryKeys.packagePresentation(entry.key),
                {
                  key: entry.key,
                  identity: entry.identity,
                  sourceIdentity: entry.sourceIdentity,
                  refreshKey: entry.item.refreshKey,
                  error: `표시 변환을 적용하지 못해 저장된 본문을 표시해요. ${toUiMessage(error)}`,
                }
              );
            }
          }
        } catch (error) {
          if (signal.aborted) throw error;
          const message = `표시 변환을 적용하지 못해 저장된 본문을 표시해요. ${toUiMessage(error)}`;
          for (const entry of chunk) {
            queryClient.setQueryData<PresentationResult>(queryKeys.packagePresentation(entry.key), {
              key: entry.key,
              identity: entry.identity,
              sourceIdentity: entry.sourceIdentity,
              refreshKey: entry.item.refreshKey,
              error: message,
            });
          }
        }
      }
      if (depChanged) setDepVersion((version) => version + 1);
      return true;
    },
  });

  return useMemo(() => {
    if (!batchEnabled || !batchQuery.isPending) return EMPTY_PENDING_SOURCES;
    return new Set(missingEntries.map((entry) => entry.item.source.id));
  }, [batchEnabled, batchQuery.isPending, missingEntries]);
}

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
  const pendingBatchSources = useContext(PackagePresentationBatchContext);
  const sourceIdentity = `${source.chatId}:${source.id}`;
  const [, setDepTick] = useState(0);
  const dependency = getLearnedViewportDependency(sourceIdentity);
  const subscribedViewport = useWindowViewport(enabled ? dependency : false);
  const { identity, key } = computePresentationKeys(
    source,
    translation,
    refreshKey,
    dependency,
    dependency === 'none' ? null : subscribedViewport
  );
  const queryKey = useMemo(() => queryKeys.packagePresentation(key), [key]);
  const batchPending = pendingBatchSources.has(source.id);
  const query = useQuery<PresentationResult>({
    queryKey,
    enabled: enabled && !batchPending,
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: (current) => {
      const result = current.state.data;
      if (!result?.data?.volatile) return 30_000;
      if (result.batchSeededAt !== undefined && Date.now() - result.batchSeededAt < 2_000)
        return 2_000;
      return 0;
    },
    placeholderData: (prev) =>
      selectPackagePresentationPlaceholder(prev, sourceIdentity, refreshKey),
    queryFn: async ({ signal }) => {
      try {
        const requestViewport =
          dependency === 'none' ? getWindowViewportSnapshot() : subscribedViewport;
        const data = await callEndpoint(
          libraryEndpoints.readPackagePresentation,
          {
            id: source.chatId,
            sourceId: source.id,
            ...(requestViewport
              ? { viewportWidth: requestViewport.width, viewportHeight: requestViewport.height }
              : {}),
          },
          signal
        );
        validatePresentationData(data, source, translation);
        const nextDep: ViewportDependency = data.viewportDependency ?? 'none';
        const depChanged = setLearnedViewportDependency(sourceIdentity, nextDep);
        if (depChanged) {
          seedPresentationEntry(
            queryClient,
            { source, translation, refreshKey },
            data,
            requestViewport,
            data.volatile ? Date.now() : undefined
          );
          setDepTick((tick) => tick + 1);
        }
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
