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
import { computeClampedAnchorBounds } from './block-anchor-layout.js';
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

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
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
  const [matchedAnchors, setMatchedAnchors] = useState<readonly string[]>([]);
  const blockMapRef = useRef<Map<string, { startElement: HTMLElement; endElement: HTMLElement }>>(
    new Map()
  );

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
    current.view.updateThemeCss(themeCss);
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
    const view = mounted.current?.view;
    if (!view || !blocks.length) {
      blockMapRef.current = new Map();
      setMatchedAnchors((current) => (current.length ? [] : current));
      return;
    }
    const blockMap = view.measureBlocks(blocks, displayHints);
    blockMapRef.current = blockMap;
    const nextAnchors = blockMap.size
      ? blocks.filter((block) => blockMap.has(block.anchor)).map((block) => block.anchor)
      : [];
    setMatchedAnchors((current) => (sameStringList(current, nextAnchors) ? current : nextAnchors));
  }, [prepared, blocks, displayHints, settings, resolution]);

  // Keep positioned anchors strictly inside the rendered shadow host so collapsed or shorter views never leave phantom scroll space.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Shadow DOM geometry depends on content, display hints, settings, and inline illustrations.
  useLayoutEffect(() => {
    const rootEl = wrapper.current;
    const hostEl = host.current;
    const view = mounted.current?.view;
    if (!rootEl || !hostEl || !view || !matchedAnchors.length) return;
    const markers = [...rootEl.querySelectorAll<HTMLElement>(':scope > .reading-block-anchor')];
    const lastBounds = markers.map(() => ({
      top: Number.NaN,
      height: Number.NaN,
      hidden: false,
    }));
    let scheduledFrame = 0;

    const update = () => {
      scheduledFrame = 0;
      const rootTop = rootEl.getBoundingClientRect().top;
      const contentHeight = Math.max(0, hostEl.getBoundingClientRect().bottom - rootTop);
      const blockMap = blockMapRef.current;
      const inputs = matchedAnchors.map((anchor) => {
        const mapped = blockMap.get(anchor);
        if (!mapped || !mapped.startElement.isConnected || !mapped.endElement.isConnected)
          return null;
        const startRect = mapped.startElement.getBoundingClientRect();
        const endRect = mapped.endElement.getBoundingClientRect();
        if (startRect.height <= 0 && endRect.height <= 0) return null;
        return {
          top: Math.min(startRect.top, endRect.top) - rootTop,
          bottom: Math.max(startRect.bottom, endRect.bottom) - rootTop,
        };
      });
      const bounds = computeClampedAnchorBounds(inputs, contentHeight, {
        collapseUnmatched: true,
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
    observer.observe(view.content);
    observer.observe(hostEl);
    view.content.addEventListener('load', scheduleUpdate, true);
    globalThis.document.fonts.addEventListener('loadingdone', scheduleUpdate);
    return () => {
      if (scheduledFrame) cancelAnimationFrame(scheduledFrame);
      observer.disconnect();
      view.content.removeEventListener('load', scheduleUpdate, true);
      globalThis.document.fonts.removeEventListener('loadingdone', scheduleUpdate);
    };
  }, [matchedAnchors, prepared, blocks, displayHints, settings, resolution]);

  useLayoutEffect(
    () => () => {
      mounted.current?.view.destroy();
      mounted.current = null;
    },
    []
  );

  const hasMatchedBlockAnchors = matchedAnchors.length > 0;

  return (
    <div
      ref={wrapper}
      className="risu-message"
      aria-busy={state.busy}
      data-block-anchor={
        !hasMatchedBlockAnchors && blocks.length
          ? blocks.map((block) => block.anchor).join(' ')
          : undefined
      }
    >
      {hasMatchedBlockAnchors &&
        matchedAnchors.map((anchor) => (
          <div
            key={anchor}
            className="reading-block-anchor"
            aria-hidden="true"
            data-block-anchor={anchor}
            id={sourceId ? `block-${sourceId}-${anchor}` : undefined}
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
