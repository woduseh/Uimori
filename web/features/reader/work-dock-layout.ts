import type {
  CustomViewDockCornerPosition,
  NativeCustomViewDockConfig,
} from '../../../core/custom-views.js';
import {
  readOptionalJson,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import { storageKeys } from '../../lib/storage-keys.js';

export type DockEdge = 'left' | 'right';
export type DockViewportMode = 'desktop' | 'mobile';

export type DockSnapAnchor = {
  edge: DockEdge;
  /** Normalized vertical ratio within safe stage bounds (`0` = top, `1` = bottom). */
  yRatio: number;
};

export type StoredDockAnchors = Partial<Record<DockViewportMode, DockSnapAnchor>>;

export type DockSafeBounds = {
  minLeft: number;
  maxLeft: number;
  minTop: number;
  maxTop: number;
};

export const DOCK_DRAG_THRESHOLD_PX = 6;
export const DOCK_KEYBOARD_STEP_RATIO = 0.1;

function clamp(value: number, min: number, max: number): number {
  if (max <= min) return min;
  return Math.min(max, Math.max(min, value));
}

export function resolveDockCornerPosition(
  dock: NativeCustomViewDockConfig | undefined,
  isCompact: boolean
): CustomViewDockCornerPosition {
  if (isCompact && dock?.mobilePosition) return dock.mobilePosition;
  if (dock?.position === 'auto') return isCompact ? 'bottom-right' : 'top-right';
  return dock?.position ?? 'bottom-right';
}

export function defaultCornerToAnchor(corner: CustomViewDockCornerPosition): DockSnapAnchor {
  switch (corner) {
    case 'top-right':
      return { edge: 'right', yRatio: 0 };
    case 'top-left':
      return { edge: 'left', yRatio: 0 };
    case 'bottom-left':
      return { edge: 'left', yRatio: 1 };
    case 'bottom-right':
    default:
      return { edge: 'right', yRatio: 1 };
  }
}

export function computeDockSafeBounds(params: {
  stageWidth: number;
  stageHeight: number;
  fabWidth: number;
  fabHeight: number;
  insetX: number;
  insetY: number;
  leftClearance?: number;
  topClearance?: number;
}): DockSafeBounds {
  const insetX = Math.max(0, params.insetX);
  const insetY = Math.max(0, params.insetY);
  const minLeft = Math.max(insetX, Math.ceil(params.leftClearance ?? 0) + insetX);
  const minTop = Math.max(insetY, Math.ceil(params.topClearance ?? 0) + insetY);
  const maxLeft = Math.max(minLeft, Math.floor(params.stageWidth - params.fabWidth - insetX));
  const maxTop = Math.max(minTop, Math.floor(params.stageHeight - params.fabHeight - insetY));
  return { minLeft, maxLeft, minTop, maxTop };
}

export function clampDockCoords(
  left: number,
  top: number,
  bounds: DockSafeBounds
): { left: number; top: number } {
  return {
    left: Math.round(clamp(left, bounds.minLeft, bounds.maxLeft)),
    top: Math.round(clamp(top, bounds.minTop, bounds.maxTop)),
  };
}

export function snapDockAnchor(left: number, top: number, bounds: DockSafeBounds): DockSnapAnchor {
  const clamped = clampDockCoords(left, top, bounds);
  const distLeft = clamped.left - bounds.minLeft;
  const distRight = bounds.maxLeft - clamped.left;
  const edge: DockEdge = distLeft < distRight ? 'left' : 'right';
  const spanY = bounds.maxTop - bounds.minTop;
  const rawRatio = spanY > 0 ? (clamped.top - bounds.minTop) / spanY : 1;
  const yRatio = Math.round(clamp(rawRatio, 0, 1) * 1000) / 1000;
  return { edge, yRatio };
}

export function resolveAnchorCoords(
  anchor: DockSnapAnchor,
  bounds: DockSafeBounds
): { left: number; top: number } {
  const left = anchor.edge === 'left' ? bounds.minLeft : bounds.maxLeft;
  const spanY = bounds.maxTop - bounds.minTop;
  const top = Math.round(bounds.minTop + clamp(anchor.yRatio, 0, 1) * spanY);
  return { left, top };
}

export function nudgeDockAnchor(
  anchor: DockSnapAnchor,
  direction: 'up' | 'down' | 'left' | 'right',
  step = DOCK_KEYBOARD_STEP_RATIO
): DockSnapAnchor {
  if (direction === 'left') return { edge: 'left', yRatio: anchor.yRatio };
  if (direction === 'right') return { edge: 'right', yRatio: anchor.yRatio };
  const delta = direction === 'up' ? -step : step;
  const nextRatio = Math.round(clamp(anchor.yRatio + delta, 0, 1) * 1000) / 1000;
  return { edge: anchor.edge, yRatio: nextRatio };
}

function isValidAnchor(value: unknown): value is DockSnapAnchor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  return (
    (raw.edge === 'left' || raw.edge === 'right') &&
    typeof raw.yRatio === 'number' &&
    Number.isFinite(raw.yRatio) &&
    raw.yRatio >= 0 &&
    raw.yRatio <= 1
  );
}

export function readStoredDockAnchors(): StoredDockAnchors {
  const parsed = readOptionalJson('local', storageKeys.workDockAnchor, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const raw = parsed as Record<string, unknown>;
  const out: StoredDockAnchors = {};
  if (isValidAnchor(raw.desktop)) out.desktop = raw.desktop;
  if (isValidAnchor(raw.mobile)) out.mobile = raw.mobile;
  return out;
}

export function writeStoredDockAnchor(
  mode: DockViewportMode,
  anchor: DockSnapAnchor | null
): StoredDockAnchors {
  const next = readStoredDockAnchors();
  if (anchor) {
    next[mode] = anchor;
  } else {
    delete next[mode];
  }
  if (Object.keys(next).length === 0) {
    removeOptionalStorage('local', storageKeys.workDockAnchor);
  } else {
    writeOptionalStorage('local', storageKeys.workDockAnchor, JSON.stringify(next));
  }
  return next;
}
