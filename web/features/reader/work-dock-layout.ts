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

export type StageDragMode = 'edge' | 'free';

export type StageDragAnchor = {
  edge: DockEdge;
  xRatio: number;
  yRatio: number;
  mode: StageDragMode;
};

type StoredStageDrags = Partial<Record<DockViewportMode, Record<string, StageDragAnchor>>>;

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

export function snapStageDragAnchor(
  left: number,
  top: number,
  bounds: DockSafeBounds,
  mode: StageDragMode = 'edge'
): StageDragAnchor {
  const clamped = clampDockCoords(left, top, bounds);
  const distLeft = clamped.left - bounds.minLeft;
  const distRight = bounds.maxLeft - clamped.left;
  const edge: DockEdge = distLeft < distRight ? 'left' : 'right';
  const spanX = bounds.maxLeft - bounds.minLeft;
  const spanY = bounds.maxTop - bounds.minTop;
  const xRatio =
    mode === 'free'
      ? spanX > 0
        ? Math.round(clamp((clamped.left - bounds.minLeft) / spanX, 0, 1) * 1000) / 1000
        : 1
      : edge === 'left'
        ? 0
        : 1;
  const yRatio =
    spanY > 0 ? Math.round(clamp((clamped.top - bounds.minTop) / spanY, 0, 1) * 1000) / 1000 : 1;
  return { edge, xRatio, yRatio, mode };
}

export function resolveStageDragCoords(
  anchor: StageDragAnchor,
  bounds: DockSafeBounds
): { left: number; top: number } {
  const spanX = bounds.maxLeft - bounds.minLeft;
  const spanY = bounds.maxTop - bounds.minTop;
  const left =
    anchor.mode === 'free'
      ? Math.round(bounds.minLeft + clamp(anchor.xRatio, 0, 1) * spanX)
      : anchor.edge === 'left'
        ? bounds.minLeft
        : bounds.maxLeft;
  const top = Math.round(bounds.minTop + clamp(anchor.yRatio, 0, 1) * spanY);
  return { left, top };
}

export function nudgeStageDragAnchor(
  anchor: StageDragAnchor,
  direction: 'up' | 'down' | 'left' | 'right',
  step = DOCK_KEYBOARD_STEP_RATIO
): StageDragAnchor {
  if (anchor.mode === 'free') {
    if (direction === 'left' || direction === 'right') {
      const nextX =
        Math.round(clamp(anchor.xRatio + (direction === 'left' ? -step : step), 0, 1) * 1000) /
        1000;
      return { ...anchor, xRatio: nextX, edge: nextX < 0.5 ? 'left' : 'right' };
    }
  } else {
    if (direction === 'left') return { ...anchor, edge: 'left', xRatio: 0 };
    if (direction === 'right') return { ...anchor, edge: 'right', xRatio: 1 };
  }
  const delta = direction === 'up' ? -step : step;
  const nextY = Math.round(clamp(anchor.yRatio + delta, 0, 1) * 1000) / 1000;
  return { ...anchor, yRatio: nextY };
}

function isValidStageDragAnchor(value: unknown): value is StageDragAnchor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  return (
    (raw.edge === 'left' || raw.edge === 'right') &&
    (raw.mode === 'edge' || raw.mode === 'free') &&
    typeof raw.xRatio === 'number' &&
    Number.isFinite(raw.xRatio) &&
    raw.xRatio >= 0 &&
    raw.xRatio <= 1 &&
    typeof raw.yRatio === 'number' &&
    Number.isFinite(raw.yRatio) &&
    raw.yRatio >= 0 &&
    raw.yRatio <= 1
  );
}

function readAllStageDrags(): StoredStageDrags {
  const parsed = readOptionalJson('local', storageKeys.workStageDrag, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const raw = parsed as Record<string, unknown>;
  const out: StoredStageDrags = {};
  for (const mode of ['desktop', 'mobile'] as const) {
    const bucket = raw[mode];
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
    const clean: Record<string, StageDragAnchor> = {};
    for (const [k, v] of Object.entries(bucket as Record<string, unknown>)) {
      if (isValidStageDragAnchor(v)) clean[k] = v;
    }
    if (Object.keys(clean).length > 0) out[mode] = clean;
  }
  return out;
}

export function readStageDragAnchor(mode: DockViewportMode, key: string): StageDragAnchor | null {
  return readAllStageDrags()[mode]?.[key] ?? null;
}

export function writeStageDragAnchor(
  mode: DockViewportMode,
  key: string,
  anchor: StageDragAnchor | null
): void {
  const all = readAllStageDrags();
  const bucket = { ...(all[mode] ?? {}) };
  if (anchor) {
    bucket[key] = anchor;
  } else {
    delete bucket[key];
  }
  if (Object.keys(bucket).length > 0) {
    all[mode] = bucket;
  } else {
    delete all[mode];
  }
  if (Object.keys(all).length === 0) {
    removeOptionalStorage('local', storageKeys.workStageDrag);
  } else {
    writeOptionalStorage('local', storageKeys.workStageDrag, JSON.stringify(all));
  }
}
