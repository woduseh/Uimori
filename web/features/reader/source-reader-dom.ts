import type { Job, Source } from '../../../core/types.js';
import type { ReaderRevisionTarget } from './ReaderSelectionTools.js';
import { readOptionalStorage } from '../../lib/optional-storage.js';
import { selectedReaderText } from './reader-dom.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { readerLocation, themeBodyScroll } from '../settings/theme-body-scroll.js';
import { type ReaderMode, translationEditRevision } from './scene-text-draft.js';

export type AnchorPosition = {
  anchors: string[];
  index: number;
  indexRatio: number;
  scrollRatio: number;
  top: number;
  height: number;
  scrollport: HTMLElement;
  count: number;
};

export type EditorOrigin = {
  button: HTMLElement;
  scrollport: HTMLElement;
  offset: number;
  body?: HTMLElement;
  bodyTop?: number;
};

export const translationPlaceholderMessages: Partial<Record<Job['status'] | 'refused', string>> = {
  failed: '한국어 번역을 완료하지 못했어요.',
  refused: '한국어 번역이 거절됐어요.',
  cancelled: '한국어 번역을 취소했어요.',
  interrupted: '한국어 번역이 중단됐어요.',
  partial: '한국어 번역이 일부만 생성됐어요.',
};

export function preferredMode(hasTranslation: boolean): ReaderMode {
  if (!hasTranslation) return 'original';
  return readOptionalStorage('local', storageKeys.readingLanguage) === 'original'
    ? 'original'
    : 'translation';
}

export function initialMode(sourceId: string, hasTranslation: boolean): ReaderMode {
  if (!hasTranslation) return 'original';
  try {
    const saved = sessionStorage.getItem(storageKeys.readerMode(sourceId));
    if (saved === 'original' || saved === 'translation') return saved;
  } catch {
    return 'translation';
  }
  return preferredMode(true);
}

export function currentAnchor(container: HTMLElement | null): AnchorPosition | undefined {
  const outer = container?.closest<HTMLElement>('[data-reader-scrollport], .reader-scrollport');
  if (!container || !outer) return;
  const containerRect = container.getBoundingClientRect();
  if (!themeBodyScroll(container)) {
    const viewport = outer.getBoundingClientRect();
    const elements = [...container.querySelectorAll<HTMLElement>('[data-block-anchor]')];
    const index = elements.findIndex((element) => {
      if (element.offsetParent === null) return false;
      const rect = element.getBoundingClientRect();
      return rect.bottom > viewport.top && rect.top < viewport.bottom;
    });
    const nearest = elements[index];
    const bounds = nearest?.getBoundingClientRect();
    const scrollRatio =
      containerRect.height > 1
        ? Math.min(1, Math.max(0, (viewport.top - containerRect.top) / containerRect.height))
        : 0;
    return bounds
      ? {
          anchors: nearest.dataset.blockAnchor!.split(' '),
          index,
          indexRatio: elements.length > 1 ? index / (elements.length - 1) : 0,
          scrollRatio,
          count: elements.length,
          top: bounds.top,
          height: bounds.height,
          scrollport: outer,
        }
      : {
          anchors: [],
          index: 0,
          indexRatio: scrollRatio,
          scrollRatio,
          count: elements.length,
          top: viewport.top,
          height: 0,
          scrollport: outer,
        };
  }
  const location = readerLocation(outer, container);
  const elements = [...container.querySelectorAll('[data-block-anchor]')];
  const scrollport = location?.scrollport ?? outer;
  const scrollRatio =
    scrollport.scrollHeight > scrollport.clientHeight
      ? scrollport.scrollTop / (scrollport.scrollHeight - scrollport.clientHeight)
      : 0;
  const index = location?.block ? elements.indexOf(location.block) : -1;
  const bounds = location?.block?.getBoundingClientRect();
  return location?.block && bounds
    ? {
        anchors: location.block.dataset.blockAnchor!.split(' '),
        index,
        indexRatio: elements.length > 1 && index >= 0 ? index / (elements.length - 1) : scrollRatio,
        scrollRatio,
        count: elements.length,
        top: bounds.top,
        height: bounds.height,
        scrollport,
      }
    : undefined;
}

export function restoreScrollAnchor(container: HTMLElement | null, previous: AnchorPosition) {
  const elements = [...(container?.querySelectorAll<HTMLElement>('[data-block-anchor]') ?? [])];
  const target =
    elements.find((element) =>
      element.dataset.blockAnchor?.split(' ').some((anchor) => previous.anchors.includes(anchor))
    ) ??
    (elements.length === previous.count
      ? elements[previous.index]
      : elements.length > 0
        ? elements[
            Math.min(
              elements.length - 1,
              Math.max(0, Math.round(previous.indexRatio * (elements.length - 1)))
            )
          ]
        : undefined);
  if (target) {
    const bounds = target.getBoundingClientRect();
    const top = previous.scrollport.getBoundingClientRect().top;
    const clipped = top - previous.top;
    // A fixed pixel offset can skip the whole paragraph when the other
    // language is much shorter. Keep the same share of that paragraph in view.
    const targetTop =
      clipped >= bounds.height && previous.height > 0
        ? top - bounds.height * Math.min(1, clipped / previous.height)
        : previous.top;
    previous.scrollport.scrollTop += bounds.top - targetTop;
    return { index: elements.indexOf(target), top: targetTop };
  } else if (container && previous.scrollRatio > 0) {
    const rect = container.getBoundingClientRect();
    const viewport = previous.scrollport.getBoundingClientRect();
    const desiredTop = rect.top + rect.height * previous.scrollRatio;
    previous.scrollport.scrollTop += desiredTop - viewport.top;
  }
}

export function selectionInside(node: HTMLElement) {
  return !!selectedReaderText(node);
}

export function deriveSceneJobs({
  source,
  jobs,
  translation,
}: {
  source: Source;
  jobs: Job[];
  translation?: Job;
}) {
  const displayJobs = jobs.filter(
    (job) =>
      job.sourceHash === source.hash &&
      (job.kind !== 'translation' || job.id === translation?.id) &&
      job.kind !== 'status'
  );
  return { displayJobs };
}

export function buildRevisionTarget({
  source,
  mode,
  translation,
  displayTranslation,
  validTranslation,
}: {
  source: Source;
  mode: ReaderMode;
  translation?: Job;
  displayTranslation?: Job;
  validTranslation?: Job['result'] | null;
}): ReaderRevisionTarget | null {
  const sourceVersion = `${source.hash}:${source.editRevision ?? 0}`;
  const shownTranslationHash = displayTranslation?.translationLayout?.textHash;
  if (mode === 'original') {
    return {
      representation: 'original',
      text: source.text,
      request: {
        target: 'source',
        expectedSourceHash: source.hash,
        expectedRevision: source.editRevision ?? 0,
      },
      parts: { source: sourceVersion, translation: '' },
    };
  }
  if (typeof validTranslation?.text === 'string' && shownTranslationHash) {
    return {
      representation: 'translation',
      text: validTranslation.text,
      originalText: source.text,
      request: {
        target: 'translation',
        expectedSourceHash: source.hash,
        expectedRevision: translationEditRevision(source, translation),
        expectedTextHash: shownTranslationHash,
      },
      parts: {
        source: sourceVersion,
        translation: `${translationEditRevision(source, translation)}:${shownTranslationHash}`,
      },
    };
  }
  return null;
}
