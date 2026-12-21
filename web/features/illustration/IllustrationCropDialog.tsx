import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  normalizeIllustrationCropRect,
  type IllustrationCropRect,
} from '../../../core/illustration-compiler.js';
import { Dialog } from '../../ui/Dialog.js';
import { IconButton } from '../../ui/IconButton.js';
import {
  BackIcon,
  CropIcon,
  DownIcon,
  ForwardIcon,
  NarrowIcon,
  ShorterIcon,
  TallerIcon,
  UpIcon,
  WidenIcon,
} from '../../ui/ui-icons.js';

type DragMode =
  | { kind: 'draw'; startX: number; startY: number }
  | { kind: 'move'; startX: number; startY: number; origin: IllustrationCropRect }
  | {
      kind: 'resize';
      corner: CropCorner;
      anchorX: number;
      anchorY: number;
    };

export type CropCorner = 'nw' | 'ne' | 'sw' | 'se';

export const MIN_CROP_SIZE = 0.05;
export const CROP_STEP = 0.05;
export const CROP_FINE_STEP = 0.01;
export const DEFAULT_CUSTOM_CROP: IllustrationCropRect = { x: 0.15, y: 0.15, w: 0.7, h: 0.7 };

const CORNER_LABELS: Record<CropCorner, string> = {
  nw: '왼쪽 위 모서리 크기 조절',
  ne: '오른쪽 위 모서리 크기 조절',
  sw: '왼쪽 아래 모서리 크기 조절',
  se: '오른쪽 아래 모서리 크기 조절',
};

const CROP_PRESETS: { label: string; rect: IllustrationCropRect | null }[] = [
  { label: '전체', rect: null },
  { label: '얼굴과 상반신', rect: { x: 0.2, y: 0.04, w: 0.6, h: 0.45 } },
  { label: '전신 중앙', rect: { x: 0.15, y: 0.05, w: 0.7, h: 0.9 } },
  { label: '의상 중심', rect: { x: 0.15, y: 0.22, w: 0.7, h: 0.68 } },
];

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function rectFromPoints(x1: number, y1: number, x2: number, y2: number): IllustrationCropRect {
  const left = Math.min(x1, x2);
  const top = Math.min(y1, y2);
  const right = Math.max(x1, x2);
  const bottom = Math.max(y1, y2);
  return normalizeIllustrationCropRect({
    x: left,
    y: top,
    w: Math.max(MIN_CROP_SIZE, right - left),
    h: Math.max(MIN_CROP_SIZE, bottom - top),
  });
}

export function moveCropRect(
  rect: IllustrationCropRect,
  dx: number,
  dy: number
): IllustrationCropRect {
  const nextX = Math.max(0, Math.min(1 - rect.w, rect.x + dx));
  const nextY = Math.max(0, Math.min(1 - rect.h, rect.y + dy));
  return normalizeIllustrationCropRect({ x: nextX, y: nextY, w: rect.w, h: rect.h });
}

export function resizeCropRect(
  rect: IllustrationCropRect,
  dw: number,
  dh: number
): IllustrationCropRect {
  const nextW = Math.max(MIN_CROP_SIZE, Math.min(1, rect.w + dw));
  const nextH = Math.max(MIN_CROP_SIZE, Math.min(1, rect.h + dh));
  const nextX = Math.max(0, Math.min(1 - nextW, rect.x));
  const nextY = Math.max(0, Math.min(1 - nextH, rect.y));
  return normalizeIllustrationCropRect({ x: nextX, y: nextY, w: nextW, h: nextH });
}

export function resizeCropCorner(
  rect: IllustrationCropRect,
  corner: CropCorner,
  dx: number,
  dy: number
): IllustrationCropRect {
  let left = rect.x;
  let top = rect.y;
  let right = rect.x + rect.w;
  let bottom = rect.y + rect.h;
  if (corner === 'nw' || corner === 'sw') {
    left = Math.max(0, Math.min(right - MIN_CROP_SIZE, left + dx));
  } else {
    right = Math.min(1, Math.max(left + MIN_CROP_SIZE, right + dx));
  }
  if (corner === 'nw' || corner === 'ne') {
    top = Math.max(0, Math.min(bottom - MIN_CROP_SIZE, top + dy));
  } else {
    bottom = Math.min(1, Math.max(top + MIN_CROP_SIZE, bottom + dy));
  }
  return normalizeIllustrationCropRect({
    x: left,
    y: top,
    w: Math.max(MIN_CROP_SIZE, right - left),
    h: Math.max(MIN_CROP_SIZE, bottom - top),
  });
}

function arrowDelta(key: string, shiftKey: boolean): { dx: number; dy: number } | null {
  const step = shiftKey ? CROP_FINE_STEP : CROP_STEP;
  if (key === 'ArrowLeft') return { dx: -step, dy: 0 };
  if (key === 'ArrowRight') return { dx: step, dy: 0 };
  if (key === 'ArrowUp') return { dx: 0, dy: -step };
  if (key === 'ArrowDown') return { dx: 0, dy: step };
  return null;
}

export function IllustrationCropDialog({
  open,
  imageUrl,
  imageTitle,
  initialCrop,
  onApply,
  onClose,
}: {
  open: boolean;
  imageUrl: string;
  imageTitle: string;
  initialCrop?: IllustrationCropRect;
  onApply: (crop: IllustrationCropRect | undefined) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<IllustrationCropRect | null>(initialCrop ?? null);
  const frameRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragMode | null>(null);

  useEffect(() => {
    if (open) setDraft(initialCrop ?? null);
  }, [open, initialCrop]);

  const relativePoint = (clientX: number, clientY: number) => {
    const rect = frameRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    return {
      x: clamp01((clientX - rect.left) / rect.width),
      y: clamp01((clientY - rect.top) / rect.height),
    };
  };

  const handleStagePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    const target = event.target as HTMLElement;
    if (target.closest('[data-crop-handle]')) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = relativePoint(event.clientX, event.clientY);
    if (
      draft &&
      point.x >= draft.x &&
      point.x <= draft.x + draft.w &&
      point.y >= draft.y &&
      point.y <= draft.y + draft.h
    ) {
      dragRef.current = { kind: 'move', startX: point.x, startY: point.y, origin: draft };
      return;
    }
    dragRef.current = { kind: 'draw', startX: point.x, startY: point.y };
  };

  const startResize = (corner: CropCorner, event: React.PointerEvent<HTMLButtonElement>) => {
    if (!draft) return;
    event.preventDefault();
    event.stopPropagation();
    frameRef.current?.setPointerCapture(event.pointerId);
    const anchorX = corner === 'nw' || corner === 'sw' ? draft.x + draft.w : draft.x;
    const anchorY = corner === 'nw' || corner === 'ne' ? draft.y + draft.h : draft.y;
    dragRef.current = { kind: 'resize', corner, anchorX, anchorY };
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const point = relativePoint(event.clientX, event.clientY);
    if (drag.kind === 'draw') {
      if (Math.abs(point.x - drag.startX) < 0.015 && Math.abs(point.y - drag.startY) < 0.015)
        return;
      setDraft(rectFromPoints(drag.startX, drag.startY, point.x, point.y));
      return;
    }
    if (drag.kind === 'move') {
      const dx = point.x - drag.startX;
      const dy = point.y - drag.startY;
      setDraft(moveCropRect(drag.origin, dx, dy));
      return;
    }
    setDraft(rectFromPoints(drag.anchorX, drag.anchorY, point.x, point.y));
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleSelectionKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!draft) return;
    const delta = arrowDelta(event.key, event.shiftKey);
    if (!delta) return;
    event.preventDefault();
    event.stopPropagation();
    setDraft(moveCropRect(draft, delta.dx, delta.dy));
  };

  const handleCornerKeyDown = (corner: CropCorner, event: KeyboardEvent<HTMLButtonElement>) => {
    if (!draft) return;
    const delta = arrowDelta(event.key, event.shiftKey);
    if (!delta) return;
    event.preventDefault();
    event.stopPropagation();
    setDraft(resizeCropCorner(draft, corner, delta.dx, delta.dy));
  };

  const canMoveUp = !!draft && draft.y > 0.0001;
  const canMoveDown = !!draft && draft.y + draft.h < 0.9999;
  const canMoveLeft = !!draft && draft.x > 0.0001;
  const canMoveRight = !!draft && draft.x + draft.w < 0.9999;
  const canWiden = !!draft && draft.w < 0.9999;
  const canNarrow = !!draft && draft.w > MIN_CROP_SIZE + 0.0001;
  const canTaller = !!draft && draft.h < 0.9999;
  const canShorter = !!draft && draft.h > MIN_CROP_SIZE + 0.0001;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={`${imageTitle || '참고 이미지'} 영역 크롭`}
      className="illustration-crop-dialog"
    >
      <div className="illustration-crop-presets" role="group" aria-label={'빠른 크롭 영역'}>
        {CROP_PRESETS.map((preset) => {
          const active =
            preset.rect === null
              ? draft === null
              : draft !== null &&
                Math.abs(draft.x - preset.rect.x) < 0.005 &&
                Math.abs(draft.y - preset.rect.y) < 0.005 &&
                Math.abs(draft.w - preset.rect.w) < 0.005 &&
                Math.abs(draft.h - preset.rect.h) < 0.005;
          return (
            <button
              key={preset.label}
              type="button"
              className={active ? 'primary' : 'secondary'}
              aria-pressed={active}
              onClick={() =>
                setDraft(preset.rect ? normalizeIllustrationCropRect(preset.rect) : null)
              }
            >
              {preset.label}
            </button>
          );
        })}
      </div>
      <div className="illustration-crop-stage">
        <div
          ref={frameRef}
          className="illustration-crop-frame"
          data-testid="illustration-crop-frame"
          onPointerDown={handleStagePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
        >
          <img src={imageUrl} alt={imageTitle} draggable={false} />
          {draft && (
            <div
              className="illustration-crop-selection"
              data-testid="illustration-crop-selection"
              style={{
                left: `${draft.x * 100}%`,
                top: `${draft.y * 100}%`,
                width: `${draft.w * 100}%`,
                height: `${draft.h * 100}%`,
              }}
            >
              <button
                type="button"
                className="illustration-crop-move-surface"
                aria-label={'크롭 영역 이동 (방향키 5%, Shift+방향키 1%)'}
                onKeyDown={handleSelectionKeyDown}
              >
                <span className="illustration-crop-grid" aria-hidden="true" />
              </button>
              {(['nw', 'ne', 'sw', 'se'] as const).map((corner) => (
                <button
                  key={corner}
                  type="button"
                  data-crop-handle={corner}
                  aria-label={`${CORNER_LABELS[corner]} (방향키 5%, Shift+방향키 1%)`}
                  className={`illustration-crop-handle is-${corner}`}
                  onPointerDown={(event) => startResize(corner, event)}
                  onKeyDown={(event) => handleCornerKeyDown(corner, event)}
                />
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="illustration-crop-controls" role="group" aria-label={'크롭 영역 조절'}>
        {draft ? (
          <>
            <div className="illustration-crop-control-group" role="group" aria-label={'위치 이동'}>
              <span className="illustration-crop-control-label">{'이동'}</span>
              <IconButton
                label={'위로 이동'}
                icon={UpIcon}
                size={16}
                className="secondary illustration-crop-step"
                disabled={!canMoveUp}
                onClick={() =>
                  setDraft((current) => (current ? moveCropRect(current, 0, -CROP_STEP) : null))
                }
              />
              <IconButton
                label={'아래로 이동'}
                icon={DownIcon}
                size={16}
                className="secondary illustration-crop-step"
                disabled={!canMoveDown}
                onClick={() =>
                  setDraft((current) => (current ? moveCropRect(current, 0, CROP_STEP) : null))
                }
              />
              <IconButton
                label={'왼쪽으로 이동'}
                icon={BackIcon}
                size={16}
                className="secondary illustration-crop-step"
                disabled={!canMoveLeft}
                onClick={() =>
                  setDraft((current) => (current ? moveCropRect(current, -CROP_STEP, 0) : null))
                }
              />
              <IconButton
                label={'오른쪽으로 이동'}
                icon={ForwardIcon}
                size={16}
                className="secondary illustration-crop-step"
                disabled={!canMoveRight}
                onClick={() =>
                  setDraft((current) => (current ? moveCropRect(current, CROP_STEP, 0) : null))
                }
              />
            </div>
            <div className="illustration-crop-control-group" role="group" aria-label={'크기 조절'}>
              <span className="illustration-crop-control-label">{'크기'}</span>
              <IconButton
                label={'가로 넓히기'}
                icon={WidenIcon}
                size={16}
                className="secondary illustration-crop-step"
                disabled={!canWiden}
                onClick={() =>
                  setDraft((current) => (current ? resizeCropRect(current, CROP_STEP, 0) : null))
                }
              />
              <IconButton
                label={'가로 좁히기'}
                icon={NarrowIcon}
                size={16}
                className="secondary illustration-crop-step"
                disabled={!canNarrow}
                onClick={() =>
                  setDraft((current) => (current ? resizeCropRect(current, -CROP_STEP, 0) : null))
                }
              />
              <IconButton
                label={'세로 늘리기'}
                icon={TallerIcon}
                size={16}
                className="secondary illustration-crop-step"
                disabled={!canTaller}
                onClick={() =>
                  setDraft((current) => (current ? resizeCropRect(current, 0, CROP_STEP) : null))
                }
              />
              <IconButton
                label={'세로 줄이기'}
                icon={ShorterIcon}
                size={16}
                className="secondary illustration-crop-step"
                disabled={!canShorter}
                onClick={() =>
                  setDraft((current) => (current ? resizeCropRect(current, 0, -CROP_STEP) : null))
                }
              />
            </div>
          </>
        ) : (
          <button
            type="button"
            className="secondary illustration-crop-start"
            onClick={() => setDraft(normalizeIllustrationCropRect(DEFAULT_CUSTOM_CROP))}
          >
            <CropIcon size={16} aria-hidden="true" />
            {'사용자 지정 영역 시작'}
          </button>
        )}
      </div>
      <p className="illustration-crop-summary" role="status" aria-live="polite">
        {draft
          ? `선택 영역: 가로 ${Math.round(draft.w * 100)}% × 세로 ${Math.round(draft.h * 100)}% (위치 ${Math.round(draft.x * 100)}%, ${Math.round(draft.y * 100)}%, 원본 파일은 유지되며 전송 시에만 잘려요.)`
          : '원본 전체를 사용해요. 이미지 위를 드래그하거나 프리셋이나 사용자 지정 영역 시작 버튼으로 영역을 지정할 수 있어요.'}
      </p>
      <div className="form-actions">
        {draft && (
          <button type="button" className="secondary" onClick={() => setDraft(null)}>
            {'크롭 해제'}
          </button>
        )}
        <button type="button" className="secondary" onClick={onClose}>
          {'닫기'}
        </button>
        <button
          type="button"
          className="primary"
          onClick={() => {
            onApply(draft ? normalizeIllustrationCropRect(draft) : undefined);
            onClose();
          }}
        >
          {'영역 적용'}
        </button>
      </div>
    </Dialog>
  );
}
