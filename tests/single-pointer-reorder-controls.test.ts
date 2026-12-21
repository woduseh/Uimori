import { describe, expect, test } from 'vitest';
import {
  CROP_FINE_STEP,
  CROP_STEP,
  DEFAULT_CUSTOM_CROP,
  MIN_CROP_SIZE,
  moveCropRect,
  resizeCropCorner,
  resizeCropRect,
} from '../web/features/illustration/IllustrationCropDialog.js';
import { computeBeforeFolderId } from '../web/features/library/LibraryFolders.js';
import { SIDE_PANEL_KEY_STEP } from '../web/ui/side-panel.js';
import { SIDE_PANEL_BUTTON_STEP, stepSidePanelWidth } from '../web/ui/SidePanelResizer.js';
import { reorderIndex, reorderStepForKey } from '../web/ui/useReorderableList.js';

describe('SidePanelResizer single-pointer step math', () => {
  test('steps by 3x keyboard step (48px) and clamps within bounds', () => {
    expect(SIDE_PANEL_BUTTON_STEP).toBe(SIDE_PANEL_KEY_STEP * 3);
    expect(SIDE_PANEL_BUTTON_STEP).toBe(48);
    expect(stepSidePanelWidth(400, SIDE_PANEL_BUTTON_STEP, 360, 600)).toBe(448);
    expect(stepSidePanelWidth(400, -SIDE_PANEL_BUTTON_STEP, 360, 600)).toBe(360);
    expect(stepSidePanelWidth(580, SIDE_PANEL_BUTTON_STEP, 360, 600)).toBe(600);
    expect(stepSidePanelWidth(360, -SIDE_PANEL_BUTTON_STEP, 360, 600)).toBe(360);
  });
});

describe('useReorderableList axis keyboard mapping', () => {
  test('maps ArrowUp/ArrowDown on vertical axis and ArrowLeft/ArrowRight on horizontal axis', () => {
    expect(reorderStepForKey('ArrowUp', 'vertical')).toBe(-1);
    expect(reorderStepForKey('ArrowDown', 'vertical')).toBe(1);
    expect(reorderStepForKey('ArrowLeft', 'vertical')).toBeNull();
    expect(reorderStepForKey('ArrowRight', 'vertical')).toBeNull();

    expect(reorderStepForKey('ArrowLeft', 'horizontal')).toBe(-1);
    expect(reorderStepForKey('ArrowRight', 'horizontal')).toBe(1);
    expect(reorderStepForKey('ArrowUp', 'horizontal')).toBeNull();
    expect(reorderStepForKey('ArrowDown', 'horizontal')).toBeNull();
  });

  test('preserves reorderIndex calculation', () => {
    expect(reorderIndex(0, 2, 'after')).toBe(2);
    expect(reorderIndex(2, 0, 'before')).toBe(0);
  });
});

describe('LibraryFolders computeBeforeFolderId', () => {
  const folders = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

  test('computes beforeFolderId for stepping earlier and later', () => {
    expect(computeBeforeFolderId(folders, 'b', 'a', 'before')).toBe('a');
    expect(computeBeforeFolderId(folders, 'b', 'c', 'after')).toBeNull();
    expect(computeBeforeFolderId(folders, 'a', 'b', 'after')).toBe('c');
    expect(computeBeforeFolderId(folders, 'c', 'b', 'before')).toBe('b');
  });

  test('returns undefined for invalid or self-target moves', () => {
    expect(computeBeforeFolderId(folders, 'a', 'a', 'before')).toBeUndefined();
    expect(computeBeforeFolderId(folders, 'a', 'missing', 'before')).toBeUndefined();
  });
});

describe('IllustrationCropDialog single-pointer and keyboard crop helpers', () => {
  test('moves crop rect within [0, 1] without changing dimensions', () => {
    const moved = moveCropRect(DEFAULT_CUSTOM_CROP, CROP_STEP, -CROP_STEP);
    expect(moved).toEqual({ x: 0.2, y: 0.1, w: 0.7, h: 0.7 });

    const clampedTopLeft = moveCropRect(
      { x: 0.02, y: 0.02, w: 0.5, h: 0.5 },
      -CROP_STEP,
      -CROP_STEP
    );
    expect(clampedTopLeft).toEqual({ x: 0, y: 0, w: 0.5, h: 0.5 });

    const clampedBottomRight = moveCropRect(
      { x: 0.48, y: 0.48, w: 0.5, h: 0.5 },
      CROP_STEP,
      CROP_STEP
    );
    expect(clampedBottomRight).toEqual({ x: 0.5, y: 0.5, w: 0.5, h: 0.5 });
  });

  test('resizes crop rect within [MIN_CROP_SIZE, 1] and shifts origin if needed to widen', () => {
    const widenedAtEdge = resizeCropRect({ x: 0.5, y: 0.5, w: 0.5, h: 0.5 }, CROP_STEP, CROP_STEP);
    expect(widenedAtEdge).toEqual({ x: 0.45, y: 0.45, w: 0.55, h: 0.55 });

    const shrunkToMin = resizeCropRect(
      { x: 0.2, y: 0.2, w: 0.06, h: 0.06 },
      -CROP_STEP,
      -CROP_STEP
    );
    expect(shrunkToMin).toEqual({ x: 0.2, y: 0.2, w: MIN_CROP_SIZE, h: MIN_CROP_SIZE });
  });

  test('resizes individual corners with normal and fine (Shift) steps while honoring MIN_CROP_SIZE', () => {
    const rect = { x: 0.2, y: 0.2, w: 0.4, h: 0.4 };
    expect(resizeCropCorner(rect, 'nw', -CROP_FINE_STEP, -CROP_FINE_STEP)).toEqual({
      x: 0.19,
      y: 0.19,
      w: 0.41,
      h: 0.41,
    });
    expect(resizeCropCorner(rect, 'se', CROP_STEP, -CROP_STEP)).toEqual({
      x: 0.2,
      y: 0.2,
      w: 0.45,
      h: 0.35,
    });
    expect(resizeCropCorner({ x: 0.2, y: 0.2, w: 0.06, h: 0.06 }, 'nw', 0.2, 0.2)).toEqual({
      x: 0.21,
      y: 0.21,
      w: MIN_CROP_SIZE,
      h: MIN_CROP_SIZE,
    });
  });
});
