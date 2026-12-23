export const THEME_BODY_SCROLL_SELECTOR = '[data-uimori-body-scroll][slot="body"]';

export function themeBodyScroll(element: HTMLElement | null): HTMLElement | null {
  if (!element) return null;
  return (
    element.closest<HTMLElement>(THEME_BODY_SCROLL_SELECTOR) ??
    element.querySelector<HTMLElement>(THEME_BODY_SCROLL_SELECTOR)
  );
}

export function readingScrollport(element: HTMLElement | null): HTMLElement | null {
  let current = element;
  while (current) {
    const scrollport = current.closest<HTMLElement>(
      `${THEME_BODY_SCROLL_SELECTOR}, [data-reader-scrollport], .reader-scrollport, .helper-messages`
    );
    if (scrollport) return scrollport;
    const root = current.getRootNode();
    current = root instanceof ShadowRoot ? (root.host as HTMLElement) : null;
  }
  return null;
}

export function readerViewport(reader: HTMLElement, article?: HTMLElement) {
  const outer = reader.getBoundingClientRect();
  const threshold = outer.top + 12;
  if (article) {
    const body = themeBodyScroll(article);
    const rect = (body ?? article).getBoundingClientRect();
    const matched = rect.bottom > threshold && (!body || rect.top < outer.bottom);
    if (!matched) {
      const articleBottom = body ? article.getBoundingClientRect().bottom : rect.bottom;
      if (articleBottom <= outer.top) return null;
    }
    const scrollport = body ?? reader;
    const viewport = body ? rect : outer;
    const clippedBody =
      scrollport !== reader && (viewport.bottom <= outer.top || viewport.top >= outer.bottom);
    const top = (clippedBody ? viewport.top : Math.max(outer.top, viewport.top)) + 12;
    return { source: article, scrollport, top };
  }

  const scenes = reader.querySelectorAll<HTMLElement>('[data-source-id][data-representation]');
  if (!scenes.length) return null;

  let low = 0;
  let high = scenes.length;
  let fallback = false;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const item = scenes[mid];
    if (item.offsetParent === null) {
      fallback = true;
      break;
    }
    if (item.getBoundingClientRect().bottom <= threshold) low = mid + 1;
    else high = mid;
  }

  if (!fallback) {
    const candidate = scenes[low];
    if (!candidate) return null;
    const body = themeBodyScroll(candidate);
    if (!body) {
      return { source: candidate, scrollport: reader, top: outer.top + 12 };
    }
    const viewport = body.getBoundingClientRect();
    if (viewport.bottom > threshold && viewport.top < outer.bottom) {
      return {
        source: candidate,
        scrollport: body,
        top: Math.max(outer.top, viewport.top) + 12,
      };
    }
    fallback = true;
  }

  for (const item of scenes) {
    const body = themeBodyScroll(item);
    const rect = (body ?? item).getBoundingClientRect();
    if (rect.bottom > threshold && (!body || rect.top < outer.bottom)) {
      const scrollport = body ?? reader;
      const viewport = body ? rect : outer;
      return { source: item, scrollport, top: Math.max(outer.top, viewport.top) + 12 };
    }
  }
  return null;
}

export function readerLocation(reader: HTMLElement, article?: HTMLElement) {
  const viewport = readerViewport(reader, article);
  return viewport && { ...viewport, block: firstReadingBlock(viewport.source, viewport.top) };
}

export function localReadingBlock(
  reader: HTMLElement,
  location: ReturnType<typeof readerLocation>
) {
  if (location?.block || reader.querySelector(THEME_BODY_SCROLL_SELECTOR)) return location?.block;
  return firstReadingBlock(reader, reader.getBoundingClientRect().top + 12, true);
}

export function firstReadingBlock(scope: HTMLElement, top: number, ordered = false) {
  const blocks = scope.querySelectorAll<HTMLElement>('[data-block-anchor]');
  const markers = blocks[0]?.parentElement;
  if (
    ordered ||
    (markers?.classList.contains('reading-markdown') &&
      blocks[blocks.length - 1]?.parentElement === markers)
  ) {
    let low = 0;
    let high = blocks.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (blocks[mid].offsetParent === null) break;
      if (blocks[mid].getBoundingClientRect().bottom <= top) low = mid + 1;
      else high = mid;
    }
    if (low === high) return blocks[low] as HTMLElement | undefined;
  }
  for (const item of blocks) {
    if (item.offsetParent !== null && item.getBoundingClientRect().bottom > top) return item;
  }
}
