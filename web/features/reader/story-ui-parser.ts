import { useMemo, useRef } from 'react';
import {
  hasStoryUiMarkup,
  scanStoryUi,
  type ScanStoryUiOptions,
  type StoryUiSegment,
  untaggedStoryUiSegments,
} from '#story-ui/scan';

export const hasStoryUi = hasStoryUiMarkup;

export function parseStoryUiSync(text: string, options?: ScanStoryUiOptions): StoryUiSegment[] {
  return scanStoryUi(text, options);
}

export function useStoryUiParser(_needed: boolean): typeof parseStoryUiSync {
  return parseStoryUiSync;
}

export function reconcileStoryUiSegments(
  previous: StoryUiSegment[] | null,
  next: StoryUiSegment[] | null
): StoryUiSegment[] | null {
  if (!next || !previous || previous.length === 0) return next;
  const byId = new Map<string, StoryUiSegment>();
  for (const segment of previous) byId.set(segment.id, segment);
  let unchanged = next.length === previous.length;
  const reconciled = next.map((segment, index) => {
    const prior = byId.get(segment.id);
    if (
      prior &&
      prior.kind === segment.kind &&
      prior.start === segment.start &&
      prior.end === segment.end &&
      (segment.kind === 'ui' && prior.kind === 'ui'
        ? prior.markup === segment.markup &&
          prior.imageUrls === segment.imageUrls &&
          prior.streaming === segment.streaming
        : segment.kind !== 'ui' && prior.kind !== 'ui' && prior.text === segment.text)
    ) {
      if (previous[index] !== prior) unchanged = false;
      return prior;
    }
    unchanged = false;
    return segment;
  });
  return unchanged ? previous : reconciled;
}

export function useStoryUiSegments(text: string, streaming = false): StoryUiSegment[] {
  const previousRef = useRef<StoryUiSegment[] | null>(null);
  return useMemo(() => {
    const next = hasStoryUi(text)
      ? scanStoryUi(text, { streaming })
      : (untaggedStoryUiSegments(text) ?? []);
    const reconciled = reconcileStoryUiSegments(previousRef.current, next) ?? next;
    previousRef.current = reconciled;
    return reconciled;
  }, [text, streaming]);
}
