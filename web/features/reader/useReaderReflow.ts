import { useLayoutEffect, type RefObject } from 'react';
import {
  firstReadingBlock,
  readerViewport,
  THEME_BODY_SCROLL_SELECTOR,
} from '../settings/theme-body-scroll.js';
import { readerParagraphAt } from './reader-dom.js';

function capture(reader: HTMLElement) {
  const location = readerViewport(reader);
  if (!location) return null;
  const { source, scrollport, top } = location;
  const block = readerParagraphAt(source, top) ?? firstReadingBlock(source, top);
  if (!block) return null;
  const offset = block.getBoundingClientRect().top - scrollport.getBoundingClientRect().top;
  const atEnd = scrollport.scrollHeight - scrollport.clientHeight - scrollport.scrollTop <= 1;
  return { block, scrollport, offset, atEnd };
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
    let position = capture(node);
    const remember = () => {
      if (column.clientWidth === width) position = capture(node);
    };
    const scroll = (event: Event) => {
      if (
        event.target === node ||
        (event.target instanceof HTMLElement && event.target.matches(THEME_BODY_SCROLL_SELECTOR))
      )
        remember();
    };
    const resize = new ResizeObserver(() => {
      if (column.clientWidth === width) return;
      width = column.clientWidth;
      if (!width || !position) return;
      const { block, scrollport, offset, atEnd } = position;
      if (!scrollport.scrollTop || !block.getClientRects().length) return;
      if (atEnd) scrollport.scrollTop = scrollport.scrollHeight;
      else
        scrollport.scrollTop +=
          block.getBoundingClientRect().top - scrollport.getBoundingClientRect().top - offset;
    });
    resize.observe(column);
    node.addEventListener('scroll', scroll, { passive: true, capture: true });
    return () => {
      node.removeEventListener('scroll', scroll, true);
      resize.disconnect();
    };
  }, [reader, content, active]);
}
