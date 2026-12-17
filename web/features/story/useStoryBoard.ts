import { storyEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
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
  return sources.some((source) => /"pin"\s*:\s*"|\/_uimori\/pin\b/u.test(source.text));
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
  options: { botAssets?: boolean; workRevision?: number } = {}
) {
  const enabled = !!chatId && (storyUi || hasStoryBoardPins(sources));
  const revision = buildStoryBoardPinsRevision(storyUi, sources, jobs, options);

  const query = useQuery<StoryBoardPin[]>({
    queryKey: queryKeys.storyBoardPins(chatId, at, revision),
    queryFn: async ({ signal }) => {
      const response = (await callEndpoint(
        storyEndpoints.readStoryUiPins,
        { chatId, ...(at ? { at } : {}) },
        signal
      )) as unknown as { pins: StoryBoardPin[] };
      return response.pins;
    },
    enabled,
  });

  const pins = enabled ? (query.data ?? EMPTY_PINS) : EMPTY_PINS;
  const loading = enabled && query.isFetching;
  const error = enabled && query.error ? toUiMessage(query.error) : null;
  return useMemo(() => ({ pins, loading, error }), [pins, loading, error]);
}
