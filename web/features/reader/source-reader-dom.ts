import type { ImageTarget, Job, Source } from '../../../core/types.js';
import type { ReaderRevisionTarget } from './ReaderSelectionTools.js';
import { readOptionalStorage } from '../../lib/optional-storage.js';
import { selectedReaderText } from './reader-dom.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { readerLocation, themeBodyScroll } from '../settings/theme-body-scroll.js';
import { type ReaderMode, translationEditRevision } from './SceneTextEditor.js';

export type AnchorPosition = {
  anchors: string[];
  index: number;
  indexRatio: number;
  scrollRatio: number;
  top: number;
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

export const translationPlaceholderMessages: Partial<Record<Job['status'], string>> = {
  failed: '한국어 번역을 완료하지 못했어요.',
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
      const rect = element.getBoundingClientRect();
      return rect.bottom > viewport.top && rect.top < viewport.bottom;
    });
    const nearest = elements[index];
    const scrollRatio =
      containerRect.height > 1
        ? Math.min(1, Math.max(0, (viewport.top - containerRect.top) / containerRect.height))
        : 0;
    return nearest
      ? {
          anchors: nearest.dataset.blockAnchor!.split(' '),
          index,
          indexRatio: elements.length > 1 ? index / (elements.length - 1) : 0,
          scrollRatio,
          count: elements.length,
          top: nearest.getBoundingClientRect().top,
          scrollport: outer,
        }
      : {
          anchors: [],
          index: 0,
          indexRatio: scrollRatio,
          scrollRatio,
          count: elements.length,
          top: viewport.top,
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
  return location?.block
    ? {
        anchors: location.block.dataset.blockAnchor!.split(' '),
        index,
        indexRatio: elements.length > 1 && index >= 0 ? index / (elements.length - 1) : scrollRatio,
        scrollRatio,
        count: elements.length,
        top: location.block.getBoundingClientRect().top,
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
    previous.scrollport.scrollTop += target.getBoundingClientRect().top - previous.top;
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
  mode,
  translation,
  displayTranslation,
  validTranslation,
  imageOwner,
}: {
  source: Source;
  jobs: Job[];
  mode: ReaderMode;
  translation?: Job;
  displayTranslation?: Job;
  validTranslation?: Job['result'] | null;
  imageOwner: boolean;
}) {
  const imageTarget: ImageTarget | undefined =
    mode === 'original'
      ? { mode: 'original', textHash: source.hash }
      : validTranslation && displayTranslation?.translationLayout
        ? {
            mode: 'translation',
            textHash: displayTranslation.translationLayout.textHash,
            translationJobId: displayTranslation.id,
            translationRevision: displayTranslation.revision ?? 1,
          }
        : undefined;
  const matchesImageTarget = (target?: ImageTarget) =>
    !!imageTarget &&
    !!target &&
    target.mode === imageTarget.mode &&
    target.textHash === imageTarget.textHash &&
    (target.mode === 'original' ||
      (imageTarget.mode === 'translation' &&
        target.translationJobId === imageTarget.translationJobId &&
        target.translationRevision === imageTarget.translationRevision));
  const latestImageJob = jobs
    .filter(
      (job) =>
        job.kind === 'image' &&
        job.sourceRevision === source.id &&
        (job.imageTarget?.mode ?? 'original') === mode
    )
    .sort((a, b) => (b.revision ?? 1) - (a.revision ?? 1))[0];
  const displayJobs = jobs.filter(
    (job) =>
      job.sourceHash === source.hash &&
      (job.kind !== 'translation' || job.id === translation?.id) &&
      job.kind !== 'status' &&
      (job.kind !== 'image' ||
        (job.id === latestImageJob?.id && matchesImageTarget(job.imageTarget)))
  );
  const image =
    latestImageJob && matchesImageTarget(latestImageJob.imageTarget) ? latestImageJob : undefined;
  const annotations =
    imageOwner &&
    image?.status === 'completed' &&
    image.result?.sourceRevision === source.id &&
    image.result.sourceHash === source.hash &&
    matchesImageTarget(image.result.imageTarget)
      ? (image.result.annotations ?? [])
      : [];
  return { imageTarget, latestImageJob, displayJobs, image, annotations };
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
