import {
  memo,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { AlignmentBlockInput, AlignmentHints } from '../../../core/anchor-alignment.js';
import type { DomIllustrationTarget } from '../../lib/dom-anchor-resolver.js';
import { ReadingPreferencesContext } from './ReadingPreferencesContext.js';
import type { ReadabilitySettings } from './reading-preferences.js';
import { prepareRisuMessage } from './risu-message.js';
import {
  mountRisuMessageSurface,
  type IllustrationSlotResolution,
  type RisuAction,
  type RisuActionState,
} from './risu-message-surface.js';

function sameResolution(a: IllustrationSlotResolution, b: IllustrationSlotResolution): boolean {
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

const emptyBlocks: readonly AlignmentBlockInput[] = [];
const emptyTargets: readonly DomIllustrationTarget[] = [];

export const RisuMessageSurface = memo(function RisuMessageSurface({
  html,
  css = '',
  blocks = emptyBlocks,
  sourceId,
  displayHints,
  onAction,
  disabled = false,
  revisionKey = '',
  controlKey = revisionKey,
  reading,
  illustrationTargets = emptyTargets,
  renderIllustration,
  onIllustrationResolution,
  pinMode = false,
  onPinSelect,
  renderStoryUi,
  themeCss,
}: {
  html: string;
  css?: string;
  blocks?: readonly AlignmentBlockInput[];
  sourceId?: string;
  displayHints?: AlignmentHints;
  onAction: RisuAction;
  disabled?: boolean;
  revisionKey?: string;
  controlKey?: string;
  reading?: ReadabilitySettings;
  illustrationTargets?: readonly DomIllustrationTarget[];
  renderIllustration?: (key: string) => ReactNode;
  onIllustrationResolution?: (resolution: IllustrationSlotResolution, html: string) => void;
  pinMode?: boolean;
  onPinSelect?: (choice: { boundaryIndex: number; endExcerpt: string }) => void;
  renderStoryUi?: (index: number) => ReactNode;
  themeCss?: string;
}) {
  const inheritedReading = useContext(ReadingPreferencesContext);
  const settings = reading ?? inheritedReading;
  const prepared = useMemo(() => prepareRisuMessage(html, css), [html, css]);
  const wrapper = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const mounted = useRef<{
    prepared: ReturnType<typeof prepareRisuMessage>;
    view: ReturnType<typeof mountRisuMessageSurface>;
    controlKey: string;
    reading?: ReadabilitySettings;
    lastTargetsKey?: string;
  } | null>(null);
  const [state, setState] = useState<RisuActionState>({
    busy: false,
    issue: null,
  });
  const [resolution, setResolution] = useState<IllustrationSlotResolution>({});
  const lastResolutionRef = useRef<IllustrationSlotResolution>({});
  const [matchedBlockAnchors, setMatchedBlockAnchors] = useState<boolean>(false);

  const targetsKey = useMemo(
    () =>
      JSON.stringify([
        blocks.map((block) => block.anchor),
        illustrationTargets,
        displayHints?.charName ?? '',
        displayHints?.userName ?? '',
      ]),
    [blocks, illustrationTargets, displayHints?.charName, displayHints?.userName]
  );

  useLayoutEffect(() => {
    if (!host.current) return;
    if (!mounted.current) {
      mounted.current = {
        prepared,
        controlKey,
        view: mountRisuMessageSurface(host.current, prepared, setState),
      };
    }
    const current = mounted.current;
    const messageChanged = current.prepared !== prepared || current.controlKey !== controlKey;
    if (messageChanged) {
      current.view.updateMessage(prepared, !!controlKey && current.controlKey === controlKey);
      current.prepared = prepared;
      current.reading = undefined;
      current.lastTargetsKey = undefined;
    }
    current.controlKey = controlKey;
    current.view.updateAction({ action: onAction, disabled, revision: revisionKey });
    if (current.reading !== settings) {
      current.view.updateReading(settings);
      current.reading = settings;
    }
    if (messageChanged || current.lastTargetsKey !== targetsKey) {
      current.lastTargetsKey = targetsKey;
      const next = current.view.resolveIllustrations(blocks, illustrationTargets, displayHints);
      if (!sameResolution(lastResolutionRef.current, next) || messageChanged) {
        lastResolutionRef.current = next;
        setResolution(next);
        onIllustrationResolution?.(next, html);
      }
    }
    current.view.setPinMode(pinMode, onPinSelect);
    current.view.updateThemeCss(themeCss);
  }, [
    prepared,
    html,
    blocks,
    illustrationTargets,
    targetsKey,
    displayHints,
    onAction,
    disabled,
    revisionKey,
    controlKey,
    settings,
    onIllustrationResolution,
    pinMode,
    onPinSelect,
    themeCss,
  ]);

  // Synchronize light-DOM reading block anchors for paragraph-level scroll, bookmark, and mode-switch tracking.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Content and settings changes affect block geometry inside Shadow DOM.
  useLayoutEffect(() => {
    const rootEl = wrapper.current;
    const view = mounted.current?.view;
    if (!rootEl || !view || !blocks.length) {
      setMatchedBlockAnchors(false);
      return;
    }
    const blockMap = view.measureBlocks(blocks, displayHints);
    if (!blockMap.size) {
      setMatchedBlockAnchors(false);
      return;
    }
    setMatchedBlockAnchors(true);
    const markers = [...rootEl.querySelectorAll<HTMLElement>(':scope > .reading-block-anchor')];
    const lastBounds = markers.map(() => ({ top: Number.NaN, height: Number.NaN }));
    let scheduledFrame = 0;

    const update = () => {
      scheduledFrame = 0;
      const rootTop = rootEl.getBoundingClientRect().top;
      let previousEnd = 0;
      for (let index = 0; index < blocks.length; index++) {
        const block = blocks[index]!;
        const mapped = blockMap.get(block.anchor);
        let start = previousEnd;
        let end = previousEnd + 1;
        if (mapped && mapped.startElement.isConnected && mapped.endElement.isConnected) {
          const startRect = mapped.startElement.getBoundingClientRect();
          const endRect = mapped.endElement.getBoundingClientRect();
          if (startRect.height > 0 || endRect.height > 0) {
            start = Math.max(previousEnd, Math.min(startRect.top, endRect.top) - rootTop);
            end = Math.max(start + 1, Math.max(startRect.bottom, endRect.bottom) - rootTop);
          }
        }
        const height = end - start;
        const marker = markers[index];
        const prev = lastBounds[index];
        if (marker && prev && (prev.top !== start || prev.height !== height)) {
          marker.style.top = `${start}px`;
          marker.style.height = `${height}px`;
          prev.top = start;
          prev.height = height;
        }
        previousEnd = end;
      }
    };

    const scheduleUpdate = () => {
      if (!scheduledFrame) scheduledFrame = requestAnimationFrame(update);
    };

    update();
    const observer = new ResizeObserver(scheduleUpdate);
    observer.observe(view.content);
    view.content.addEventListener('load', scheduleUpdate, true);
    globalThis.document.fonts.addEventListener('loadingdone', scheduleUpdate);
    return () => {
      if (scheduledFrame) cancelAnimationFrame(scheduledFrame);
      observer.disconnect();
      view.content.removeEventListener('load', scheduleUpdate, true);
      globalThis.document.fonts.removeEventListener('loadingdone', scheduleUpdate);
    };
  }, [prepared, blocks, displayHints, settings, resolution]);

  useLayoutEffect(
    () => () => {
      mounted.current?.view.destroy();
      mounted.current = null;
    },
    []
  );

  return (
    <div
      ref={wrapper}
      className="risu-message"
      aria-busy={state.busy}
      data-block-anchor={
        !matchedBlockAnchors && blocks.length
          ? blocks.map((block) => block.anchor).join(' ')
          : undefined
      }
    >
      {blocks.length > 0 &&
        blocks.map((block) => (
          <div
            key={block.anchor}
            className="reading-block-anchor"
            aria-hidden="true"
            data-block-anchor={matchedBlockAnchors ? block.anchor : undefined}
            id={matchedBlockAnchors && sourceId ? `block-${sourceId}-${block.anchor}` : undefined}
          />
        ))}
      {state.issue && <p role="alert">{state.issue}</p>}
      <div ref={host} className="risu-message-surface">
        {renderStoryUi &&
          prepared.storyUiSlots.map((index) => (
            <div key={`story-ui-${index}`} slot={`story-ui-${index}`}>
              {renderStoryUi(index)}
            </div>
          ))}
        {renderIllustration &&
          illustrationTargets
            .filter((target) => resolution[target.key]?.status === 'placed')
            .map((target) => {
              const node = renderIllustration(target.key);
              return node ? (
                <div
                  key={target.key}
                  slot={`illustration-${target.key}`}
                  className="illustration-slot"
                >
                  {node}
                </div>
              ) : null;
            })}
      </div>
    </div>
  );
});
