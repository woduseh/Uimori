import { useMemo, useRef } from 'react';
import {
  advanceStoryUiScanCursor,
  hasStoryUiMarkup,
  scanStoryUi,
  type ScanStoryUiOptions,
  type StoryUiScanCursor,
  type StoryUiSegment,
} from '#story-ui/scan';

export const hasStoryUi = hasStoryUiMarkup;

export function parseStoryUiSync(text: string, options?: ScanStoryUiOptions): StoryUiSegment[] {
  return scanStoryUi(text, options);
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
  const cursorRef = useRef<StoryUiScanCursor | null>(null);
  const previousRef = useRef<StoryUiSegment[] | null>(null);
  return useMemo(() => {
    const nextCursor = advanceStoryUiScanCursor(cursorRef.current, text, { streaming });
    cursorRef.current = nextCursor;
    const next = nextCursor.segments as StoryUiSegment[];
    const reconciled = reconcileStoryUiSegments(previousRef.current, next) ?? next;
    previousRef.current = reconciled;
    return reconciled;
  }, [text, streaming]);
}
