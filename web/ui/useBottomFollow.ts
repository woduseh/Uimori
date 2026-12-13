import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';

const pinnedTolerance = 8;
const resumeDistance = 40;
const awayDistance = 96;
const minOverflowForAway = 48;

export type ScrollMark = { top: number; height: number };
export type ScrollSample = ScrollMark & { clientHeight: number };

export function followAfterScroll(
  following: boolean,
  last: ScrollMark,
  now: ScrollSample
): boolean | null {
  if (now.clientHeight === 0) return null;
  const distanceFromBottom = now.height - now.top - now.clientHeight;
  const movedUp = now.top < last.top - 1;
  const movedDown = now.top > last.top + 1;
  if (movedUp && (now.height >= last.height || distanceFromBottom > pinnedTolerance)) {
    return false;
  }
  if (distanceFromBottom <= pinnedTolerance) return true;
  if (movedDown && distanceFromBottom < resumeDistance) return true;
  return following;
}

export function isAwayFromBottom(now: ScrollSample): boolean {
  if (now.clientHeight === 0) return false;
  const maxScroll = now.height - now.clientHeight;
  if (maxScroll <= minOverflowForAway) return false;
  return maxScroll - now.top > awayDistance;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function useBottomFollow(
  scroller: RefObject<HTMLElement | null>,
  content: RefObject<HTMLElement | null>,
  enabled: boolean,
  initial: boolean,
  options?: { trackAway?: boolean }
) {
  const trackAway = options?.trackAway ?? false;
  const following = useRef(initial);
  const last = useRef<ScrollMark>({ top: 0, height: 0 });
  const [away, setAway] = useState(false);

  const sync = useCallback(() => {
    if (!trackAway) return;
    const node = scroller.current;
    if (!node) {
      setAway(false);
      return;
    }
    setAway(
      isAwayFromBottom({
        top: node.scrollTop,
        height: node.scrollHeight,
        clientHeight: node.clientHeight,
      })
    );
  }, [scroller, trackAway]);

  const place = useCallback(
    (top: number) => {
      const node = scroller.current;
      if (!node) return;
      node.scrollTop = top;
      last.current = { top: node.scrollTop, height: node.scrollHeight };
      sync();
    },
    [scroller, sync]
  );

  const scrollToEnd = useCallback(() => {
    const node = scroller.current;
    if (node) place(node.scrollHeight);
  }, [scroller, place]);

  const onScroll = useCallback(() => {
    const node = scroller.current;
    if (!node) return false;
    const now = {
      top: node.scrollTop,
      height: node.scrollHeight,
      clientHeight: node.clientHeight,
    };
    const next = followAfterScroll(following.current, last.current, now);
    if (next === null) return false;
    following.current = next;
    last.current = { top: now.top, height: now.height };
    if (trackAway) setAway(isAwayFromBottom(now));
    return true;
  }, [scroller, trackAway]);

  const follow = useCallback(
    (behavior: ScrollBehavior = 'auto') => {
      following.current = true;
      const node = scroller.current;
      if (!node) return;
      if (behavior === 'smooth' && !prefersReducedMotion() && typeof node.scrollTo === 'function') {
        last.current = { top: node.scrollTop, height: node.scrollHeight };
        if (trackAway) setAway(false);
        node.scrollTo({ top: node.scrollHeight, behavior: 'smooth' });
        return;
      }
      place(node.scrollHeight);
    },
    [scroller, place, trackAway]
  );

  useEffect(() => {
    const node = content.current;
    if ((!enabled && !trackAway) || !node) return;
    const observer = new ResizeObserver(() => {
      if (enabled && following.current) {
        scrollToEnd();
      } else if (trackAway) {
        sync();
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled, trackAway, content, scrollToEnd, sync]);

  useEffect(() => {
    if (!trackAway) {
      setAway(false);
      return;
    }
    const node = scroller.current;
    if (!node) return;
    const observer = new ResizeObserver(() => sync());
    observer.observe(node);
    sync();
    return () => observer.disconnect();
  }, [trackAway, scroller, sync]);

  return useMemo(
    () => ({ following, away, onScroll, follow, place, sync }),
    [away, onScroll, follow, place, sync]
  );
}
