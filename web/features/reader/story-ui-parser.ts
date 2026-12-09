import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { type StoryUiSegment, untaggedStoryUiSegments } from '#story-ui/scan';

type Parse = (text: string) => StoryUiSegment[];
let parse: Parse | undefined;
let loading = false;
const listeners = new Set<() => void>();

function loadParser() {
  if (loading) return;
  loading = true;
  void import('#story-ui').then(
    (module) => {
      parse = module.parseStoryUi;
      for (const listener of listeners) listener();
    },
    () => {
      loading = false;
    }
  );
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
const currentParser = () => parse;

export const hasStoryUi = (text: string) => untaggedStoryUiSegments(text) === null;

export function useStoryUiParser(needed: boolean): Parse | undefined {
  const parser = useSyncExternalStore(subscribe, currentParser, currentParser);
  useEffect(() => {
    if (needed && !parser) loadParser();
  }, [needed, parser]);
  return parser;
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
        ? prior.expression === segment.expression &&
          prior.messages === segment.messages &&
          prior.imageUrls === segment.imageUrls &&
          prior.surfaceId === segment.surfaceId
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

export function useStoryUiSegments(text: string): StoryUiSegment[] | null {
  const needsParser = hasStoryUi(text);
  const parser = useStoryUiParser(needsParser);
  const previousRef = useRef<StoryUiSegment[] | null>(null);
  return useMemo(() => {
    const next = needsParser ? (parser ? parser(text) : null) : untaggedStoryUiSegments(text);
    const reconciled = reconcileStoryUiSegments(previousRef.current, next);
    previousRef.current = reconciled;
    return reconciled;
  }, [needsParser, parser, text]);
}
