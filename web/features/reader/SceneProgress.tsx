import { Bookmark, Image } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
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

function useSceneTrack(reader: RefObject<HTMLDivElement | null>, sourceId: string) {
  const [track, setTrack] = useState<SceneTrack | null>(null);
  const [fraction, setFraction] = useState(0);
  // Mount the track before the scene dialog paints so its controls stay in place.
  useLayoutEffect(() => {
    const node = reader.current;
    const source = document.getElementById('source-' + sourceId);
    if (!node || !source || !node.contains(source)) return;
    let frame = 0;
    let layout: SceneTrack | null = null;
    let resized = true;
    const update = () => {
      frame = 0;
      if (resized) {
        resized = false;
        layout = sceneTrack(node, source);
        setTrack(layout);
      }
      if (layout) setFraction(trackFraction(layout));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const measure = () => {
      resized = true;
      schedule();
    };
    const resize = new ResizeObserver(measure);
    resize.observe(node);
    if (node.firstElementChild) resize.observe(node.firstElementChild);
    resize.observe(source);
    for (const body of source.querySelectorAll('[slot="body"], .source-reading-content'))
      resize.observe(body);
    const changes = new MutationObserver(measure);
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
    update();
    return () => {
      node.removeEventListener('scroll', schedule, true);
      cancelAnimationFrame(frame);
      resize.disconnect();
      changes.disconnect();
    };
  }, [reader, sourceId]);
  return { track, fraction };
}

function percent(fraction: number) {
  return `${Math.round(fraction * 100)}%`;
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
  const { track, fraction } = useSceneTrack(reader, sourceId);
  const interactive = layout !== 'strip';
  const { data: bookmarks } = useBookmarks(chatId, !!track && interactive);
  const stops = useMemo(
    () => (track && interactive ? sceneStops(track, bookmarks ?? []) : []),
    [track, bookmarks, interactive]
  );
  const [hover, setHover] = useState<number | SceneStop | null>(null);
  const [width, setWidth] = useState(0);
  const rail = useRef<HTMLDivElement>(null);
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
  const vertical = layout === 'rail';
  const position = (f: number) => (vertical ? { top: `${f * 100}%` } : { left: `${f * 100}%` });
  const jump = (f: number) => {
    const outer = reader.current;
    if (outer && track.viewport !== outer) {
      const body = track.viewport.getBoundingClientRect();
      const bounds = outer.getBoundingClientRect();
      if (body.top < bounds.top) outer.scrollTop += body.top - bounds.top;
      else if (body.bottom > bounds.bottom) outer.scrollTop += body.bottom - bounds.bottom;
    }
    track.viewport.scrollTop = track.start + f * track.span;
  };
  const stop = typeof hover === 'object' ? hover : null;
  const preview = typeof hover === 'number' ? hover : (stop?.fraction ?? fraction);
  const line =
    hover !== null || layout === 'dialog' ? (stop?.label ?? sceneExcerpt(track, preview)) : '';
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
      {progressHost && createPortal(percent(fraction), progressHost)}
      <div className="scene-progress-track" aria-hidden="true">
        <span
          style={vertical ? { height: `${fraction * 100}%` } : { width: `${fraction * 100}%` }}
        />
      </div>
      {interactive && (
        <>
          <input
            type="range"
            min={0}
            max={100}
            step="any"
            value={fraction * 100}
            aria-label="장면 안에서 이동"
            aria-valuetext={percent(fraction)}
            aria-orientation={vertical ? 'vertical' : 'horizontal'}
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
          <span
            className="scene-progress-preview"
            aria-hidden="true"
            style={vertical ? position(preview) : undefined}
          >
            <strong>{percent(preview)}</strong>
            {vertical && stop?.thumbnail && <img src={stop.thumbnail} alt="" />}
            {line && <span>{line}</span>}
          </span>
        </>
      )}
    </div>
  );
}
