import { storyEndpoints } from '#contracts';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { StoryUiSegment } from '#story-ui/scan';
import type { Job, Source } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';

type UiSegment = Extract<StoryUiSegment, { kind: 'ui' }>;

export type StoryBoardPin = {
  slot: string;
  sourceId: string | null;
  starter?: true;
  original: UiSegment;
  translated?: UiSegment;
};

function hasStoryBoardPins(sources: readonly Source[]) {
  return sources.some((source) => /\bpin\s*=/iu.test(source.text));
}

const EMPTY_PINS: StoryBoardPin[] = [];

export function buildStoryBoardPinsRevision(
  storyUi: boolean,
  sources: readonly Source[],
  jobs: readonly Job[] = [],
  options: { botAssets?: boolean; workRevision?: number } = {}
): string {
  return [
    storyUi ? '1' : '0',
    options.botAssets === false ? '0' : '1',
    options.workRevision === undefined ? '' : String(options.workRevision),
    ...sources.map((source) => source.hash),
    ...jobs
      .filter((job) => job.kind === 'translation' && job.status === 'completed')
      .map((job) => job.id),
  ].join(',');
}

export function useStoryBoard(
  chatId: string,
  at: string | undefined,
  storyUi: boolean,
  sources: readonly Source[],
  jobs: readonly Job[] = [],
  options: { botAssets?: boolean; workRevision?: number; headRevision?: string | null } = {}
) {
  const queryClient = useQueryClient();
  const enabled = !!chatId && (storyUi || hasStoryBoardPins(sources));
  const revision = buildStoryBoardPinsRevision(storyUi, sources, jobs, options);
  const effectiveAt = at && at === options.headRevision ? undefined : at;
  const cachedHeadPins =
    enabled && effectiveAt !== undefined
      ? queryClient.getQueryData<StoryBoardPin[]>(
          queryKeys.storyBoardPins(chatId, undefined, revision)
        )
      : undefined;
  const knownEmptyBranch = cachedHeadPins !== undefined && cachedHeadPins.length === 0;

  const query = useQuery<StoryBoardPin[]>({
    queryKey: queryKeys.storyBoardPins(chatId, effectiveAt, revision),
    queryFn: async ({ signal }) => {
      const response = (await callEndpoint(
        storyEndpoints.readStoryUiPins,
        { chatId, ...(effectiveAt ? { at: effectiveAt } : {}) },
        signal
      )) as unknown as { pins: StoryBoardPin[] };
      return response.pins;
    },
    enabled: enabled && !knownEmptyBranch,
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[1] === chatId ? keepPreviousData(previousData) : undefined,
  });

  const pins = enabled && !knownEmptyBranch ? (query.data ?? EMPTY_PINS) : EMPTY_PINS;
  const loading = enabled && !knownEmptyBranch && query.isPending;
  const error = enabled && !knownEmptyBranch && query.error ? toUiMessage(query.error) : null;
  return useMemo(() => ({ pins, loading, error }), [pins, loading, error]);
}
