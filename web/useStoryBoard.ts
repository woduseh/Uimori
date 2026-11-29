import { useEffect, useState } from 'react';
import type { StoryUiSegment } from '../core/story-ui-scan.js';
import type { Job, Source } from '../core/types.js';
import { api } from './api.js';
import { toUiMessage } from './api-errors.js';

type UiSegment = Extract<StoryUiSegment, { kind: 'ui' }>;

export type StoryBoardPin = {
  slot: string;
  sourceId: string;
  original: UiSegment;
  translated?: UiSegment;
};

export function hasStoryBoardPins(sources: readonly Source[]) {
  return sources.some((source) => source.text.includes('"pin":"'));
}

export function useStoryBoard(
  chatId: string,
  at: string | undefined,
  storyUi: boolean,
  sources: readonly Source[],
  jobs: readonly Job[] = []
) {
  const [result, setResult] = useState<{ chatId: string; pins: StoryBoardPin[] }>({
    chatId: '',
    pins: [],
  });
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const enabled = !!chatId && (storyUi || hasStoryBoardPins(sources));
  const revision = [
    ...sources.map((source) => source.hash),
    ...jobs
      .filter((job) => job.kind === 'translation' && job.status === 'completed')
      .map((job) => job.id),
  ].join(',');
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision changes when a scene or its translation does, which changes the pinned blocks.
  useEffect(() => {
    if (!enabled) {
      setResult({ chatId, pins: [] });
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void api<{ pins: StoryBoardPin[] }>(
      `/chats/${encodeURIComponent(chatId)}/story-ui/pins${at ? `?at=${encodeURIComponent(at)}` : ''}`,
      undefined,
      'GET',
      controller.signal
    )
      .then((response) => setResult({ chatId, pins: response.pins }))
      .catch((cause) => {
        if (!controller.signal.aborted) setError(toUiMessage(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [enabled, chatId, at, revision]);
  const pins = result.chatId === chatId ? result.pins : [];
  return { enabled, available: pins.length > 0, pins, loading, error };
}
