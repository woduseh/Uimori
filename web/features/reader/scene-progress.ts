import type { Bookmark } from '../../../core/reading-state.js';
import { themeBodyScroll } from '../settings/theme-body-scroll.js';
import { readerParagraphAt } from './reader-dom.js';

export type SceneTrack = {
  source: HTMLElement;
  viewport: HTMLElement;
  start: number;
  span: number;
};

export type SceneStop = {
  id: string;
  label: string;
  fraction: number;
  thumbnail?: string;
  illustrationNumber?: number;
  bookmark?: Bookmark;
};

export function groupSceneStops(stops: SceneStop[], length: number, size = 24) {
  const groups: { center: number; marks: SceneStop[] }[] = [];
  for (const stop of stops) {
    const center = Math.max(
      size / 2,
      Math.min(length - size / 2, Math.round(stop.fraction * length))
    );
    const previous = groups.at(-1);
    if (previous && center - previous.center < size) previous.marks.push(stop);
    else groups.push({ center, marks: [stop] });
  }
  return groups;
}

export function sceneTrack(reader: HTMLElement, source: HTMLElement): SceneTrack | null {
  const body = themeBodyScroll(source);
  if (body && body.scrollHeight > body.clientHeight) {
    return { source, viewport: body, start: 0, span: body.scrollHeight - body.clientHeight };
  }
  const rect = source.getBoundingClientRect();
  const start = reader.scrollTop + rect.top - reader.getBoundingClientRect().top;
  const span = rect.height - reader.clientHeight;
  return span > 1 ? { source, viewport: reader, start, span } : null;
}

export function trackFraction(track: SceneTrack, top = track.viewport.scrollTop) {
  return Math.max(0, Math.min(1, (top - track.start) / track.span));
}

export function sceneStops(track: SceneTrack, bookmarks: Bookmark[]): SceneStop[] {
  const { source, viewport } = track;
  const origin = viewport.scrollTop - viewport.getBoundingClientRect().top;
  const result: SceneStop[] = [];
  for (const bookmark of bookmarks) {
    const { target } = bookmark;
    if (
      target.sourceId !== source.dataset.sourceId ||
      target.representation !== source.dataset.representation ||
      (target.contentHash && target.contentHash !== source.dataset.contentHash)
    )
      continue;
    const anchor = target.blockAnchor
      ? source.querySelector<HTMLElement>(
          `[data-block-anchor~="${CSS.escape(target.blockAnchor)}"]`
        )
      : source;
    if (!anchor || !anchor.getClientRects().length) continue;
    const rect = anchor.getBoundingClientRect();
    result.push({
      id: 'bookmark-' + bookmark.id,
      label: `책갈피 ${bookmark.title}`,
      fraction: trackFraction(
        track,
        origin + rect.top + rect.height * (target.offsetRatio ?? 0) - 12
      ),
      bookmark,
    });
  }
  let illustrationNumber = 0;
  for (const cut of source.querySelectorAll<HTMLElement>('[data-illustration-id]')) {
    if (!cut.getClientRects().length) continue;
    const image = cut.querySelector<HTMLImageElement>('.illustration-preview-trigger img');
    if (!image && !cut.classList.contains('is-collapsed')) continue;
    result.push({
      id: 'image-' + cut.dataset.illustrationId,
      illustrationNumber: ++illustrationNumber,
      label: image?.alt || cut.querySelector('.illustration-title')?.textContent || '삽화',
      fraction: trackFraction(track, origin + cut.getBoundingClientRect().top - 12),
      // Reuse a loaded cut, but never fetch its full-size original for a navigation preview.
      thumbnail: image?.naturalWidth ? image.currentSrc : image?.dataset.thumbnailSrc,
    });
  }
  return result.sort((a, b) => a.fraction - b.fraction);
}

export function sceneExcerpt(track: SceneTrack, fraction: number) {
  const { source, viewport, start, span } = track;
  const y =
    viewport.getBoundingClientRect().top + start + span * fraction - viewport.scrollTop + 12;
  return readerParagraphAt(source, y)?.innerText.slice(0, 120) ?? '';
}
