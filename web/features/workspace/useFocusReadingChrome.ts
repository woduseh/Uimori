import { useEffect } from 'react';
import { THEME_BODY_SCROLL_SELECTOR } from '../settings/theme-body-scroll.js';
import type { StoryState } from '../story/useStory.js';

export function useFocusReadingChrome(
  reader: StoryState['reader'],
  viewKey: StoryState['viewKey'],
  enabled: boolean
) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: Switching a chat or page resets the auto-hide threshold.
  useEffect(() => {
    const node = reader.current;
    if (!enabled || !node) return;
    const workspace = node.closest('.story-workspace');
    const state = { target: node as HTMLElement, lastTop: node.scrollTop, delta: 0, hidden: false };
    const setFocusChromeHidden = (hidden: boolean) => {
      state.hidden = hidden;
      if (hidden) workspace?.setAttribute('data-focus-chrome-hidden', 'true');
      else workspace?.removeAttribute('data-focus-chrome-hidden');
    };
    const onFocusScroll = (event: Event) => {
      const target = event.target;
      if (
        !(target instanceof HTMLElement) ||
        (target !== node && !target.matches(THEME_BODY_SCROLL_SELECTOR))
      ) {
        return;
      }
      const maxTop = Math.max(0, target.scrollHeight - target.clientHeight);
      if (maxTop <= 48) return;
      const top = Math.max(0, Math.min(target.scrollTop, maxTop));
      if (state.target !== target) {
        state.target = target;
        state.lastTop = top;
        state.delta = 0;
        if (top > 56 && maxTop - top > 24) setFocusChromeHidden(true);
        return;
      }
      const diff = top - state.lastTop;
      state.lastTop = top;
      if (top <= 24 || maxTop - top <= 24) {
        state.delta = 0;
        if (state.hidden) setFocusChromeHidden(false);
        return;
      }
      if (diff === 0) return;
      if ((diff > 0 && state.delta < 0) || (diff < 0 && state.delta > 0)) state.delta = 0;
      state.delta += diff;
      if (!state.hidden && state.delta >= 40 && top > 56) {
        state.delta = 0;
        setFocusChromeHidden(true);
      } else if (state.hidden && state.delta <= -18) {
        state.delta = 0;
        setFocusChromeHidden(false);
      }
    };
    const onClick = (event: MouseEvent) => {
      if (!state.hidden) return;
      if (window.getSelection()?.toString()) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('button, a, input, textarea, select, summary, [role="button"]')) return;
      state.delta = 0;
      setFocusChromeHidden(false);
    };
    node.addEventListener('scroll', onFocusScroll, { passive: true, capture: true });
    node.addEventListener('click', onClick);
    return () => {
      node.removeEventListener('scroll', onFocusScroll, true);
      node.removeEventListener('click', onClick);
      setFocusChromeHidden(false);
    };
  }, [reader, viewKey, enabled]);
}
