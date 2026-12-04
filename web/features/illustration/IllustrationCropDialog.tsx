import { useEffect, useRef, useState } from 'react';
import {
  normalizeIllustrationCropRect,
  type IllustrationCropRect,
} from '../../../core/illustration-compiler.js';
import { Dialog } from '../../ui/Dialog.js';

type DragMode =
  | { kind: 'draw'; startX: number; startY: number }
  | { kind: 'move'; startX: number; startY: number; origin: IllustrationCropRect }
  | {
      kind: 'resize';
      corner: 'nw' | 'ne' | 'sw' | 'se';
      anchorX: number;
      anchorY: number;
    };

const MIN_CROP_SIZE = 0.05;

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
    if (target.dataset.cropHandle) return;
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

  const startResize = (
    corner: 'nw' | 'ne' | 'sw' | 'se',
    event: React.PointerEvent<HTMLSpanElement>
  ) => {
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
      const nextX = Math.max(0, Math.min(1 - drag.origin.w, drag.origin.x + dx));
      const nextY = Math.max(0, Math.min(1 - drag.origin.h, drag.origin.y + dy));
      setDraft(
        normalizeIllustrationCropRect({
          x: nextX,
          y: nextY,
          w: drag.origin.w,
          h: drag.origin.h,
        })
      );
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
              <span className="illustration-crop-grid" aria-hidden="true" />
              {(['nw', 'ne', 'sw', 'se'] as const).map((corner) => (
                <span
                  key={corner}
                  data-crop-handle={corner}
                  className={`illustration-crop-handle is-${corner}`}
                  onPointerDown={(event) => startResize(corner, event)}
                />
              ))}
            </div>
          )}
        </div>
      </div>
      <p className="illustration-crop-summary">
        {draft
          ? `선택 영역: 가로 ${Math.round(draft.w * 100)}% × 세로 ${Math.round(draft.h * 100)}% (원본 파일은 유지되며 전송 시에만 잘려요.)`
          : '원본 전체를 사용해요. 이미지 위를 드래그하거나 위 프리셋으로 얼굴이나 의상 영역만 지정할 수 있어요.'}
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
