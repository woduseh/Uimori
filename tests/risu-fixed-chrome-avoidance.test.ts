import { describe, expect, test } from 'vitest';
import {
  FIXED_CHROME_GAP_PX,
  computeFixedChromeShift,
  type FixedChromeShift,
  type RectBox,
} from '../web/features/reader/risu-fixed-chrome-avoidance.js';
import type { WorkspaceChromeInsets } from '../web/features/workspace/chrome-insets.js';

function shiftedRect(rect: RectBox, shift: FixedChromeShift): RectBox {
  return {
    top: rect.top + shift.dy,
    bottom: rect.bottom + shift.dy,
    left: rect.left + shift.dx,
    right: rect.right + shift.dx,
    width: rect.width,
    height: rect.height,
  };
}

describe('computeFixedChromeShift', () => {
  test('pushes a mobile bottom-fixed FAB above an expanded composer dock', () => {
    const viewport = { width: 390, height: 844 };
    const chrome: WorkspaceChromeInsets = { top: 56, right: 0, bottom: 128, left: 0 };
    // bottom: 84px, right: 14px, 48x48 FAB
    const rect: RectBox = {
      top: 844 - 84 - 48,
      bottom: 844 - 84,
      left: 390 - 14 - 48,
      right: 390 - 14,
      width: 48,
      height: 48,
    };

    const shift = computeFixedChromeShift({
      rect,
      applied: { dx: 0, dy: 0 },
      viewport,
      chrome,
    });

    expect(shift.dx).toBe(0);
    expect(shift.dy).toBe(-(128 + FIXED_CHROME_GAP_PX - 84));
    const moved = shiftedRect(rect, shift);
    expect(moved.bottom).toBeLessThanOrEqual(viewport.height - chrome.bottom - FIXED_CHROME_GAP_PX);

    // Re-running with the shifted rect and applied shift must converge to the exact same shift.
    const repeat = computeFixedChromeShift({
      rect: moved,
      applied: shift,
      viewport,
      chrome,
    });
    expect(repeat).toEqual(shift);

    // Once the activity row disappears and composer shrinks below the FAB, shift resets to 0.
    const idleShift = computeFixedChromeShift({
      rect: moved,
      applied: shift,
      viewport,
      chrome: { top: 56, right: 0, bottom: 72, left: 0 },
    });
    expect(idleShift).toEqual({ dx: 0, dy: 0 });
  });

  test('pushes an external top-fixed button bar below header and top banners', () => {
    const viewport = { width: 1280, height: 800 };
    const chrome: WorkspaceChromeInsets = { top: 108, right: 0, bottom: 80, left: 248 };
    // External bot fixed button bar at top: 40px, right: 20px (50x160)
    const rect: RectBox = {
      top: 40,
      bottom: 200,
      left: 1280 - 20 - 50,
      right: 1280 - 20,
      width: 50,
      height: 160,
    };

    const shift = computeFixedChromeShift({
      rect,
      applied: { dx: 0, dy: 0 },
      viewport,
      chrome,
    });

    expect(shift).toEqual({ dx: 0, dy: 108 + FIXED_CHROME_GAP_PX - 40 });
    expect(shiftedRect(rect, shift).top).toBe(108 + FIXED_CHROME_GAP_PX);
  });

  test('shifts a right-fixed button clear of a docked side panel and left-fixed clear of sidebar', () => {
    const viewport = { width: 1440, height: 900 };
    const chrome: WorkspaceChromeInsets = { top: 56, right: 380, bottom: 80, left: 248 };

    const rightFab: RectBox = {
      top: 72,
      bottom: 120,
      left: 1440 - 16 - 48,
      right: 1440 - 16,
      width: 48,
      height: 48,
    };
    const rightShift = computeFixedChromeShift({
      rect: rightFab,
      applied: { dx: 0, dy: 0 },
      viewport,
      chrome,
    });
    expect(rightShift.dy).toBe(0);
    expect(shiftedRect(rightFab, rightShift).right).toBe(
      viewport.width - chrome.right - FIXED_CHROME_GAP_PX
    );

    const leftFab: RectBox = {
      top: 72,
      bottom: 120,
      left: 16,
      right: 64,
      width: 48,
      height: 48,
    };
    const leftShift = computeFixedChromeShift({
      rect: leftFab,
      applied: { dx: 0, dy: 0 },
      viewport,
      chrome,
    });
    expect(leftShift.dy).toBe(0);
    expect(shiftedRect(leftFab, leftShift).left).toBe(chrome.left + FIXED_CHROME_GAP_PX);
  });

  test('leaves large modals, sheets, and fullscreen backdrops untouched', () => {
    const viewport = { width: 390, height: 844 };
    const chrome: WorkspaceChromeInsets = { top: 108, right: 0, bottom: 132, left: 0 };

    const backdrop: RectBox = { top: 0, left: 0, right: 390, bottom: 844, width: 390, height: 844 };
    expect(
      computeFixedChromeShift({ rect: backdrop, applied: { dx: 0, dy: 0 }, viewport, chrome })
    ).toEqual({ dx: 0, dy: 0 });

    const mobileSheet: RectBox = {
      top: 258,
      left: 8,
      right: 382,
      bottom: 758,
      width: 374,
      height: 500,
    };
    expect(
      computeFixedChromeShift({ rect: mobileSheet, applied: { dx: 0, dy: 0 }, viewport, chrome })
    ).toEqual({ dx: 0, dy: 0 });
  });

  test('leaves controls already inside the safe area untouched (e.g. using --uimori-chrome-*)', () => {
    const viewport = { width: 390, height: 844 };
    const chrome: WorkspaceChromeInsets = { top: 108, right: 0, bottom: 132, left: 0 };
    const topRightFab: RectBox = {
      top: 120,
      bottom: 168,
      left: 326,
      right: 374,
      width: 48,
      height: 48,
    };

    expect(
      computeFixedChromeShift({ rect: topRightFab, applied: { dx: 0, dy: 0 }, viewport, chrome })
    ).toEqual({ dx: 0, dy: 0 });
  });

  test('is idempotent and stays clamped inside available safe bounds across many geometries', () => {
    const viewports = [
      { width: 390, height: 844 },
      { width: 1280, height: 800 },
    ];
    const chromes: WorkspaceChromeInsets[] = [
      { top: 56, right: 0, bottom: 78, left: 0 },
      { top: 112, right: 0, bottom: 160, left: 0 },
      { top: 64, right: 380, bottom: 96, left: 248 },
    ];
    const boxes: RectBox[] = [
      { top: 10, bottom: 58, left: 326, right: 374, width: 48, height: 48 },
      { top: 712, bottom: 760, left: 326, right: 374, width: 48, height: 48 },
      { top: 40, bottom: 200, left: 1210, right: 1260, width: 50, height: 160 },
      { top: 80, bottom: 128, left: 16, right: 64, width: 48, height: 48 },
      { top: 300, bottom: 348, left: 160, right: 208, width: 48, height: 48 },
    ];

    for (const viewport of viewports) {
      for (const chrome of chromes) {
        for (const rect of boxes) {
          const first = computeFixedChromeShift({
            rect,
            applied: { dx: 0, dy: 0 },
            viewport,
            chrome,
          });
          const moved = shiftedRect(rect, first);
          const second = computeFixedChromeShift({
            rect: moved,
            applied: first,
            viewport,
            chrome,
          });
          expect(second).toEqual(first);

          if (first.dy > 0) {
            expect(moved.bottom).toBeLessThanOrEqual(
              viewport.height - chrome.bottom - FIXED_CHROME_GAP_PX
            );
          }
          if (first.dy < 0) {
            expect(moved.top).toBeGreaterThanOrEqual(chrome.top + FIXED_CHROME_GAP_PX);
          }
        }
      }
    }
  });
});
