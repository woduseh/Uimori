import { useLayoutEffect, type RefObject } from 'react';
import {
  firstReadingBlock,
  readerViewport,
  THEME_BODY_SCROLL_SELECTOR,
} from '../settings/theme-body-scroll.js';
import { readerParagraphAt } from './reader-dom.js';

const SCROLL_CAPTURE_DELAY_MS = 150;

export function captureReaderAnchor(
  reader: HTMLElement,
  article?: HTMLElement,
  options?: { viewportRelative?: boolean }
) {
  const location = readerViewport(reader, article);
  if (!location) return null;
  const { source, scrollport, top } = location;
  const block = readerParagraphAt(source, top) ?? firstReadingBlock(source, top);
  if (!block) return null;
  const viewportRelative = options?.viewportRelative === true && scrollport === reader;
  const offset = viewportRelative
    ? block.getBoundingClientRect().top
    : block.getBoundingClientRect().top - scrollport.getBoundingClientRect().top;
  const atEnd = scrollport.scrollHeight - scrollport.clientHeight - scrollport.scrollTop <= 1;
  return () => {
    if (!block.isConnected || !scrollport.scrollTop || !block.getClientRects().length) return;
    if (atEnd) scrollport.scrollTop = scrollport.scrollHeight;
    else if (viewportRelative) scrollport.scrollTop += block.getBoundingClientRect().top - offset;
    else
      scrollport.scrollTop +=
        block.getBoundingClientRect().top - scrollport.getBoundingClientRect().top - offset;
  };
}

export function useReaderReflow(
  reader: RefObject<HTMLDivElement | null>,
  content: RefObject<HTMLElement | null>,
  active: boolean
) {
  useLayoutEffect(() => {
    const node = reader.current;
    const column = content.current;
    if (!active || !node || !column) return;
    let width = column.clientWidth;
    let restore = captureReaderAnchor(node);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pendingArticle: HTMLElement | undefined;
    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const remember = (article?: HTMLElement) => {
      clearTimer();
      pendingArticle = undefined;
      if (column.clientWidth === width) {
        restore = captureReaderAnchor(
          node,
          article && node.contains(article) ? article : undefined
        );
      }
    };
    const scrollTargetArticle = (event: Event): { matched: boolean; article?: HTMLElement } => {
      const target = event.target;
      if (target === node) return { matched: true };
      if (target instanceof HTMLElement && target.matches(THEME_BODY_SCROLL_SELECTOR)) {
        return {
          matched: true,
          article:
            target.closest<HTMLElement>('[data-source-id][data-representation]') ?? undefined,
        };
      }
      return { matched: false };
    };
    const scroll = (event: Event) => {
      const { matched, article } = scrollTargetArticle(event);
      if (!matched) return;
      pendingArticle = article;
      clearTimer();
      timer = setTimeout(() => {
        remember(pendingArticle);
      }, SCROLL_CAPTURE_DELAY_MS);
    };
    const scrollEnd = (event: Event) => {
      const { matched, article } = scrollTargetArticle(event);
      if (!matched) return;
      remember(article);
    };
    const resize = new ResizeObserver(() => {
      if (column.clientWidth === width) return;
      clearTimer();
      pendingArticle = undefined;
      width = column.clientWidth;
      if (width) restore?.();
    });
    resize.observe(column);
    node.addEventListener('scroll', scroll, { passive: true, capture: true });
    node.addEventListener('scrollend', scrollEnd, { passive: true, capture: true });
    return () => {
      clearTimer();
      node.removeEventListener('scroll', scroll, true);
      node.removeEventListener('scrollend', scrollEnd, true);
      resize.disconnect();
    };
  }, [reader, content, active]);
}
