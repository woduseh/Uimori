import { Bookmark, Image } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { useBookmarks } from './Bookmarks.js';
import {
  groupSceneStops,
  sceneExcerpt,
  sceneStops,
  sceneTrack,
  trackFraction,
  type SceneStop,
  type SceneTrack,
} from './scene-progress.js';
import './scene-progress.css';

function percent(fraction: number) {
  return `${Math.round(fraction * 100)}%`;
}

function sameSceneTrack(a: SceneTrack | null, b: SceneTrack | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.source === b.source &&
    a.viewport === b.viewport &&
    Math.abs(a.start - b.start) < 0.5 &&
    Math.abs(a.span - b.span) < 0.5
  );
}

const TRACK_MUTATION_SELECTOR =
  '[data-illustration-id], [data-block-anchor], [data-uimori-body-scroll], .illustration-preview-trigger';

function mutationAffectsTrack(records: MutationRecord[]): boolean {
  for (const record of records) {
    if (record.type === 'attributes') return true;
    for (const list of [record.addedNodes, record.removedNodes]) {
      for (const item of list) {
        if (!(item instanceof Element)) continue;
        if (item.matches(TRACK_MUTATION_SELECTOR) || item.querySelector(TRACK_MUTATION_SELECTOR))
          return true;
      }
    }
  }
  return false;
}

export function SceneProgress({
  reader,
  sourceId,
  chatId,
  layout,
  height,
  progressHost,
  onDone,
}: {
  reader: RefObject<HTMLDivElement | null>;
  sourceId: string;
  chatId: string;
  layout: 'rail' | 'strip' | 'dialog';
  height: number;
  progressHost: HTMLSpanElement | null;
  onDone: () => void;
}) {
  const [track, setTrack] = useState<SceneTrack | null>(null);
  const [dialogFraction, setDialogFraction] = useState(0);
  const fractionRef = useRef(0);
  const lastPercentRef = useRef(-1);
  const fillRef = useRef<HTMLSpanElement>(null);
  const dotRef = useRef<HTMLSpanElement>(null);
  const rangeRef = useRef<HTMLInputElement>(null);
  const rail = useRef<HTMLDivElement>(null);
  const vertical = layout === 'rail';

  const applyRangeValue = useCallback((f: number) => {
    const input = rangeRef.current;
    if (!input) return;
    const nextValue = String(f * 100);
    if (input.value !== nextValue) input.value = nextValue;
    const label = percent(f);
    if (input.getAttribute('aria-valuetext') !== label) {
      input.setAttribute('aria-valuetext', label);
    }
  }, []);

  const applyVisualFraction = useCallback(
    (f: number, syncRange = false) => {
      fractionRef.current = f;
      const fill = fillRef.current;
      if (fill) {
        fill.style.transform = vertical ? `scaleY(${f})` : `scaleX(${f})`;
      }
      const dot = dotRef.current;
      if (dot) {
        if (vertical) {
          dot.style.transform = `translate(50%, calc(${f * height}px - 50%))`;
        } else {
          dot.style.left = `${f * 100}%`;
        }
      }
      const pct = Math.round(f * 100);
      if (progressHost && pct !== lastPercentRef.current) {
        lastPercentRef.current = pct;
        progressHost.textContent = `${pct}%`;
      }
      if (syncRange) applyRangeValue(f);
      if (layout === 'dialog') {
        setDialogFraction((prev) => (Math.abs(prev - f) < 0.0005 ? prev : f));
      }
    },
    [vertical, height, progressHost, applyRangeValue, layout]
  );

  // Mount the track before the scene dialog paints so its controls stay in place.
  useLayoutEffect(() => {
    const node = reader.current;
    const source = document.getElementById('source-' + sourceId);
    if (!node || !source || !node.contains(source)) return;
    let frame = 0;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let currentTrack: SceneTrack | null = null;
    let resized = true;
    let forceTrackRefresh = true;
    const supportsScrollEnd = 'onscrollend' in globalThis;
    const syncSlider = () => {
      clearTimeout(settleTimer);
      settleTimer = undefined;
      applyRangeValue(fractionRef.current);
    };
    const update = (syncRange = false) => {
      frame = 0;
      if (resized) {
        resized = false;
        const nextTrack = sceneTrack(node, source);
        const force = forceTrackRefresh;
        forceTrackRefresh = false;
        currentTrack = nextTrack;
        setTrack((previous) =>
          !force && sameSceneTrack(previous, nextTrack) ? previous : nextTrack
        );
      }
      if (currentTrack) {
        applyVisualFraction(trackFraction(currentTrack), syncRange);
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(() => update(false));
      if (!supportsScrollEnd) {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(syncSlider, 120);
      }
    };
    const measure = (force = false) => {
      resized = true;
      if (force) forceTrackRefresh = true;
      if (!frame) frame = requestAnimationFrame(() => update(true));
    };
    const resize = new ResizeObserver(() => measure(false));
    resize.observe(node);
    if (node.firstElementChild) resize.observe(node.firstElementChild);
    resize.observe(source);
    for (const body of source.querySelectorAll('[slot="body"], .source-reading-content'))
      resize.observe(body);
    const changes = new MutationObserver((records) => {
      if (mutationAffectsTrack(records)) measure(true);
    });
    changes.observe(source, {
      subtree: true,
      childList: true,
      attributeFilter: [
        'data-representation',
        'data-content-hash',
        'data-uimori-body-scroll',
        'hidden',
        'open',
      ],
    });
    node.addEventListener('scroll', schedule, { passive: true, capture: true });
    if (supportsScrollEnd) {
      node.addEventListener('scrollend', syncSlider, { passive: true, capture: true });
    }
    update(true);
    return () => {
      node.removeEventListener('scroll', schedule, true);
      if (supportsScrollEnd) node.removeEventListener('scrollend', syncSlider, true);
      cancelAnimationFrame(frame);
      clearTimeout(settleTimer);
      resize.disconnect();
      changes.disconnect();
    };
  }, [reader, sourceId, applyVisualFraction, applyRangeValue]);

  useLayoutEffect(() => {
    if (!track) return;
    lastPercentRef.current = -1;
    applyVisualFraction(trackFraction(track), true);
  }, [track, applyVisualFraction]);

  useEffect(
    () => () => {
      if (progressHost) progressHost.textContent = '';
    },
    [progressHost]
  );

  const interactive = layout !== 'strip';
  const { data: bookmarks } = useBookmarks(chatId, !!track && interactive);
  const stops = useMemo(
    () => (track && interactive ? sceneStops(track, bookmarks ?? []) : []),
    [track, bookmarks, interactive]
  );
  const [hover, setHover] = useState<number | SceneStop | null>(null);
  const [width, setWidth] = useState(0);
  const measureWidth = layout === 'dialog' && !!stops.length;
  useEffect(() => {
    const node = rail.current;
    if (!node || !measureWidth) return;
    const resize = new ResizeObserver(() => setWidth(node.clientWidth));
    resize.observe(node);
    return () => resize.disconnect();
  }, [measureWidth]);
  const groups = useMemo(
    () => groupSceneStops(stops, height || width, layout === 'dialog' ? 44 : 24),
    [stops, height, width, layout]
  );
  if (!track) return null;
  const position = (f: number) => (vertical ? { top: `${f * 100}%` } : { left: `${f * 100}%` });
  const jump = (f: number) => {
    const clamped = Math.max(0, Math.min(1, f));
    const outer = reader.current;
    if (outer && track.viewport !== outer) {
      const body = track.viewport.getBoundingClientRect();
      const bounds = outer.getBoundingClientRect();
      if (body.top < bounds.top) outer.scrollTop += body.top - bounds.top;
      else if (body.bottom > bounds.bottom) outer.scrollTop += body.bottom - bounds.bottom;
    }
    track.viewport.scrollTop = track.start + clamped * track.span;
    applyVisualFraction(clamped, true);
  };
  const stop = typeof hover === 'object' ? hover : null;
  const showPreview = hover !== null || layout === 'dialog';
  const preview =
    typeof hover === 'number'
      ? hover
      : (stop?.fraction ?? (layout === 'dialog' ? dialogFraction : fractionRef.current));
  const line = showPreview ? (stop?.label ?? sceneExcerpt(track, preview)) : '';
  const stopButton = (mark: SceneStop, grouped: boolean) => (
    <button
      type="button"
      key={mark.id}
      aria-label={
        mark.bookmark
          ? mark.label
          : `${mark.illustrationNumber}번째 삽화, ${percent(mark.fraction)}, ${mark.label}`
      }
      onPointerEnter={() => setHover(mark)}
      onPointerLeave={() => setHover(null)}
      onFocus={() => setHover(mark)}
      onBlur={() => setHover(null)}
      onClick={() => {
        jump(mark.fraction);
        if (!vertical) onDone();
      }}
    >
      {mark.bookmark ? (
        <Bookmark size={12} aria-hidden="true" />
      ) : grouped && mark.thumbnail ? (
        <img src={mark.thumbnail} alt="" width={40} height={40} loading="lazy" decoding="async" />
      ) : (
        <Image size={12} aria-hidden="true" />
      )}
      {grouped && (
        <>
          <span>{mark.label}</span>
          <small>{percent(mark.fraction)}</small>
        </>
      )}
    </button>
  );
  return (
    <div
      ref={rail}
      className={`scene-progress scene-progress-${layout}`}
      style={vertical ? { height } : undefined}
    >
      <div className="scene-progress-track" aria-hidden="true">
        <span ref={fillRef} className="scene-progress-fill" />
        {interactive && <span ref={dotRef} className="scene-progress-dot" />}
      </div>
      {interactive && (
        <>
          <input
            ref={rangeRef}
            type="range"
            min={0}
            max={100}
            step="any"
            defaultValue={fractionRef.current * 100}
            aria-label="장면 안에서 이동"
            aria-valuetext={percent(fractionRef.current)}
            aria-orientation={vertical ? 'vertical' : 'horizontal'}
            onFocus={() => applyRangeValue(fractionRef.current)}
            onPointerEnter={() => applyRangeValue(fractionRef.current)}
            onChange={(e) => jump(e.currentTarget.valueAsNumber / 100)}
            onKeyDown={(e) => {
              if (e.key === 'Home' || e.key === 'End') {
                e.preventDefault();
                jump(e.key === 'Home' ? 0 : 1);
              }
              if (e.key === 'Enter') onDone();
              setHover(null);
            }}
            onPointerMove={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              const amount = vertical
                ? (e.clientY - rect.top) / rect.height
                : (e.clientX - rect.left) / rect.width;
              setHover(Math.max(0, Math.min(1, amount)));
            }}
            onPointerLeave={() => setHover(null)}
          />
          {groups.map(({ center, marks }) => (
            <div
              className="scene-progress-stop"
              key={marks[0].id}
              style={vertical ? { top: center } : { left: center }}
            >
              {marks.length === 1 ? (
                stopButton(marks[0], false)
              ) : (
                <ActionMenu
                  label={`가까운 위치 ${marks.length}개`}
                  summary={<span className="scene-progress-count">{marks.length}</span>}
                  align="start"
                >
                  {marks.map((mark) => stopButton(mark, true))}
                </ActionMenu>
              )}
            </div>
          ))}
          {showPreview && (
            <span
              className="scene-progress-preview"
              aria-hidden="true"
              style={vertical ? position(preview) : undefined}
            >
              <strong>{percent(preview)}</strong>
              {vertical && stop?.thumbnail && <img src={stop.thumbnail} alt="" />}
              {line && <span>{line}</span>}
            </span>
          )}
        </>
      )}
    </div>
  );
}
