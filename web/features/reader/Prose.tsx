import {
  memo,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type { AlignmentBlockInput } from '../../../core/anchor-alignment.js';
import {
  compileReadingMarkdown,
  type ReadingBlock,
  type ReadingImageAliases,
  type ReadingMediaSlot,
  type UnresolvedImagePolicy,
} from '../../../core/reading-markdown.js';
import {
  insertSlotAtPoint,
  resolveDomIllustrationSlots,
  type DomIllustrationTarget,
} from '../../lib/dom-anchor-resolver.js';
import { ReadingPreferencesContext } from './ReadingPreferencesContext.js';
import { computeClampedAnchorBounds } from './block-anchor-layout.js';
import type { ReadabilitySettings } from './reading-preferences.js';
import { createReadingDecorator } from './reading-dom.js';
import type { IllustrationSlotResolution } from './risu-message-surface.js';
import './prose.css';
export { PlainProse } from './PlainProse.js';
const emptyBlocks: readonly ReadingBlock[] = [];
const emptyAlignmentBlocks: readonly AlignmentBlockInput[] = [];
const emptyExcerptTargets: readonly DomIllustrationTarget[] = [];

function sameSlotResolution(a: IllustrationSlotResolution, b: IllustrationSlotResolution): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    const left = a[key];
    const right = b[key];
    if (!left || !right || left.status !== right.status) return false;
    if (left.status === 'failed' && right.status === 'failed' && left.reason !== right.reason)
      return false;
  }
  return true;
}

export const Prose = memo(function Prose({
  text,
  reading,
  allowedImageUrls,
  imageAliases,
  disableBotAssets = false,
  unresolvedImagePolicy,
  blocks = emptyBlocks,
  alignmentBlocks = emptyAlignmentBlocks,
  sourceId,
  compiled,
  afterBlock,
  excerptTargets = emptyExcerptTargets,
  renderExcerptCut,
  onExcerptResolution,
  pinMode = false,
  onPinSelect,
  storySlots,
  renderStorySlot,
  renderMediaSlot,
  workDialogue = false,
}: {
  text: string;
  reading?: ReadabilitySettings;
  allowedImageUrls?: readonly string[];
  imageAliases?: ReadingImageAliases;
  disableBotAssets?: boolean;
  unresolvedImagePolicy?: UnresolvedImagePolicy;
  blocks?: readonly ReadingBlock[];
  alignmentBlocks?: readonly AlignmentBlockInput[];
  sourceId?: string;
  compiled?: ReturnType<typeof compileReadingMarkdown>;
  afterBlock?: (anchor: string) => ReactNode;
  excerptTargets?: readonly DomIllustrationTarget[];
  renderExcerptCut?: (key: string) => ReactNode;
  onExcerptResolution?: (resolution: IllustrationSlotResolution) => void;
  pinMode?: boolean;
  onPinSelect?: (choice: { blockAnchor: string }) => void;
  storySlots?: readonly { id: string; start: number }[];
  renderStorySlot?: (id: string) => ReactNode;
  renderMediaSlot?: (slot: ReadingMediaSlot) => ReactNode;
  workDialogue?: boolean;
}) {
  const inherited = useContext(ReadingPreferencesContext);
  const settings = reading ?? inherited;
  const document = useMemo(
    () =>
      compiled ??
      compileReadingMarkdown(text, blocks, allowedImageUrls, storySlots, {
        imageAliases,
        disableBotAssets,
        ...(unresolvedImagePolicy ? { unresolvedImagePolicy } : {}),
      }),
    [
      text,
      blocks,
      allowedImageUrls,
      compiled,
      storySlots,
      imageAliases,
      disableBotAssets,
      unresolvedImagePolicy,
    ]
  );
  const innerHtml = useMemo(() => ({ __html: document.html }), [document.html]);
  const host = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const mounted = useRef<ReturnType<typeof createReadingDecorator> | null>(null);
  const [slots, setSlots] = useState<{ anchor: string; element: HTMLElement }[]>([]);
  const [uiSlots, setUiSlots] = useState<{ id: string; element: HTMLElement }[]>([]);
  const [mediaPortalSlots, setMediaPortalSlots] = useState<
    { slot: ReadingMediaSlot; element: HTMLElement }[]
  >([]);
  const [excerptSlots, setExcerptSlots] = useState<{ key: string; element: HTMLElement }[]>([]);
  const hasMediaRenderer = Boolean(renderMediaSlot);
  const lastExcerptResolution = useRef<IllustrationSlotResolution>({});
  const excerptKey = useMemo(() => JSON.stringify(excerptTargets), [excerptTargets]);
  useLayoutEffect(() => {
    if (!content.current) return;
    mounted.current = createReadingDecorator(content.current);
    const found = [...content.current.querySelectorAll<HTMLElement>('[data-prose-slot]')].map(
      (element) => ({ anchor: element.dataset.proseSlot!, element })
    );
    const foundUi = [...content.current.querySelectorAll<HTMLElement>('[data-story-ui-slot]')].map(
      (element) => ({ id: element.dataset.storyUiSlot!, element })
    );
    const slotsById = new Map((document.mediaSlots ?? []).map((slot) => [slot.id, slot]));
    const foundMedia: { slot: ReadingMediaSlot; element: HTMLElement }[] = [];
    if (hasMediaRenderer && slotsById.size > 0) {
      for (const element of content.current.querySelectorAll<HTMLElement>(
        '[data-native-media-slot]'
      )) {
        const slotId = element.dataset.nativeMediaSlot;
        const slot = slotId ? slotsById.get(slotId) : undefined;
        if (!slot) continue;
        if (element.dataset.portalReady !== '1') {
          for (const fallbackImg of element.querySelectorAll(':scope > img.prose-embedded-image')) {
            fallbackImg.remove();
          }
          element.dataset.portalReady = '1';
        }
        foundMedia.push({ slot, element });
      }
    }
    for (const marker of content.current.querySelectorAll<HTMLElement>(
      ':scope > p > [data-uimori-asset-removed]:only-child'
    )) {
      const parent = marker.parentElement;
      if (parent && parent.tagName === 'P') parent.dataset.assetRemovedOnly = 'true';
    }
    setSlots((current) => (found.length || current.length ? found : current));
    setUiSlots((current) => (foundUi.length || current.length ? foundUi : current));
    setMediaPortalSlots((current) => (foundMedia.length || current.length ? foundMedia : current));
    return () => {
      mounted.current?.clear();
      mounted.current = null;
    };
  }, [document, hasMediaRenderer]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Excerpt targets mount dynamic DOM slots inside the rendered prose.
  useLayoutEffect(() => {
    const prose = content.current;
    if (!prose) return;
    for (const stale of prose.querySelectorAll('[data-prose-excerpt-slot]')) stale.remove();
    if (!excerptTargets.length) {
      setExcerptSlots((current) => (current.length ? [] : current));
      if (Object.keys(lastExcerptResolution.current).length) {
        lastExcerptResolution.current = {};
        onExcerptResolution?.({});
      }
      return;
    }
    const resolved = resolveDomIllustrationSlots(prose, alignmentBlocks, excerptTargets);
    const nextResolution: IllustrationSlotResolution = {};
    const nextSlots: { key: string; element: HTMLElement }[] = [];
    const lastInsertedAt = new Map<Node, ChildNode>();
    for (const target of excerptTargets) {
      const outcome = resolved.get(target.key);
      if (outcome?.status === 'placed') {
        nextResolution[target.key] = { status: 'placed' };
        const div = globalThis.document.createElement('div');
        div.setAttribute('data-prose-excerpt-slot', target.key);
        const anchorNode: Node =
          outcome.insertion.kind === 'after-br' ? outcome.insertion.br : outcome.insertion.element;
        const prev = lastInsertedAt.get(anchorNode);
        if (prev) prev.after(div);
        else insertSlotAtPoint(outcome.insertion, div);
        lastInsertedAt.set(anchorNode, div);
        nextSlots.push({ key: target.key, element: div });
      } else {
        nextResolution[target.key] = {
          status: 'failed',
          reason: outcome?.status === 'failed' ? outcome.reason : 'not-in-dom',
        };
      }
    }
    setExcerptSlots(nextSlots);
    if (!sameSlotResolution(lastExcerptResolution.current, nextResolution)) {
      lastExcerptResolution.current = nextResolution;
      onExcerptResolution?.(nextResolution);
    }
  }, [document, excerptKey, alignmentBlocks, onExcerptResolution]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Content replacement and reading decoration change the DOM owned by this effect.
  useLayoutEffect(() => {
    mounted.current?.update(settings, { workDialogue });
  }, [document, settings, workDialogue]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Content replacement and reading decoration change the DOM owned by this effect.
  useLayoutEffect(() => {
    const root = host.current;
    const prose = content.current;
    if (!root || !prose || !blocks.length) return;
    const markers = [...root.querySelectorAll<HTMLElement>(':scope > [data-block-anchor]')];
    const leafNodes = [...prose.querySelectorAll<HTMLElement>('[data-prose-start]')]
      .filter((element) => !element.querySelector('[data-prose-start]'))
      .map((element) => ({
        element,
        start: Number(element.dataset.proseStart),
        end: Number(element.dataset.proseEnd),
      }));
    const lastBounds = markers.map(() => ({ top: Number.NaN, height: Number.NaN, hidden: false }));
    let scheduledFrame = 0;
    const update = () => {
      scheduledFrame = 0;
      const rootTop = root.getBoundingClientRect().top;
      const contentHeight = Math.max(0, prose.getBoundingClientRect().bottom - rootTop);
      const leaves = leafNodes.map((node) => ({
        start: node.start,
        end: node.end,
        rect: node.element.getBoundingClientRect(),
      }));
      let partIndex = 0;
      const inputs = blocks.map((block) => {
        while (partIndex < leaves.length && leaves[partIndex].end <= block.start) partIndex++;
        const matches: typeof leaves = [];
        let cursor = partIndex;
        while (cursor < leaves.length && leaves[cursor].start < block.end)
          matches.push(leaves[cursor++]);
        const following = leaves[cursor];
        if (matches.length) {
          return {
            top: Math.min(...matches.map((part) => part.rect.top)) - rootTop,
            bottom: Math.max(...matches.map((part) => part.rect.bottom)) - rootTop,
          };
        }
        if (following) {
          const top = following.rect.top - rootTop;
          return { top, bottom: top + 1 };
        }
        return null;
      });
      const bounds = computeClampedAnchorBounds(inputs, contentHeight, {
        collapseUnmatched: false,
      });
      for (let index = 0; index < bounds.length; index++) {
        const bound = bounds[index]!;
        const marker = markers[index];
        const prev = lastBounds[index];
        if (!marker || !prev) continue;
        if (bound.hidden) {
          if (!prev.hidden || prev.top !== 0 || prev.height !== 0) {
            marker.hidden = true;
            marker.style.top = '';
            marker.style.height = '';
            prev.hidden = true;
            prev.top = 0;
            prev.height = 0;
          }
        } else if (prev.hidden || prev.top !== bound.top || prev.height !== bound.height) {
          marker.hidden = false;
          marker.style.top = `${bound.top}px`;
          marker.style.height = `${bound.height}px`;
          prev.hidden = false;
          prev.top = bound.top;
          prev.height = bound.height;
        }
      }
    };
    const scheduleUpdate = () => {
      if (!scheduledFrame) scheduledFrame = requestAnimationFrame(update);
    };
    update();
    const observer = new ResizeObserver(scheduleUpdate);
    observer.observe(prose);
    for (const element of prose.querySelectorAll<HTMLElement>(
      'img, [data-prose-slot], [data-native-media-slot]'
    ))
      observer.observe(element);
    prose.addEventListener('load', scheduleUpdate, true);
    globalThis.document.fonts.addEventListener('loadingdone', scheduleUpdate);
    return () => {
      if (scheduledFrame) cancelAnimationFrame(scheduledFrame);
      observer.disconnect();
      prose.removeEventListener('load', scheduleUpdate, true);
      globalThis.document.fonts.removeEventListener('loadingdone', scheduleUpdate);
    };
  }, [document, blocks, settings]);
  return (
    <div className="reading-markdown" ref={host}>
      {blocks.map((block) => (
        <div
          key={block.anchor}
          className="reading-block-anchor"
          aria-hidden="true"
          data-block-anchor={block.anchor}
          id={sourceId ? `block-${sourceId}-${block.anchor}` : undefined}
        />
      ))}
      <div
        ref={content}
        className="reading-markdown-content"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: The compiler emits escaped text and validated reading HTML only.
        dangerouslySetInnerHTML={innerHtml}
      />
      {(afterBlock || pinMode) &&
        slots.map(({ anchor, element }) =>
          createPortal(
            <>
              {afterBlock?.(anchor)}
              {pinMode && (
                <button
                  type="button"
                  className="illustration-pin-target"
                  data-pin-anchor={anchor}
                  onClick={() => onPinSelect?.({ blockAnchor: anchor })}
                >
                  {'여기에 삽화 놓기'}
                </button>
              )}
            </>,
            element,
            anchor
          )
        )}
      {renderExcerptCut &&
        excerptSlots.map(({ key, element }) => createPortal(renderExcerptCut(key), element, key))}
      {renderStorySlot &&
        uiSlots.map(({ id, element }) => createPortal(renderStorySlot(id), element, id))}
      {renderMediaSlot &&
        mediaPortalSlots.map(({ slot, element }) =>
          createPortal(renderMediaSlot(slot), element, slot.id)
        )}
    </div>
  );
});
