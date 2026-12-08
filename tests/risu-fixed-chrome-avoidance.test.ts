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
    const rect: RectBox = {
      top: 844 - 84 - 48,
      bottom: 844 - 84,
      left: 390 - 14 - 48,
      right: 390 - 14,
      width: 48,
      height: 48,
    };

    const shift = computeFixedChromeShift({ rect, viewport, chrome });
    expect(shift.dx).toBe(0);
    expect(shift.dy).toBe(-(128 + FIXED_CHROME_GAP_PX - 84));
    const moved = shiftedRect(rect, shift);
    expect(moved.bottom).toBeLessThanOrEqual(viewport.height - chrome.bottom - FIXED_CHROME_GAP_PX);

    // Once shifted into the safe region, a second pass on the shifted rect asks for zero further movement.
    expect(computeFixedChromeShift({ rect: moved, viewport, chrome })).toEqual({ dx: 0, dy: 0 });

    // When the activity row disappears and composer shrinks below the FAB, natural rect needs no shift.
    expect(
      computeFixedChromeShift({
        rect,
        viewport,
        chrome: { top: 56, right: 0, bottom: 72, left: 0 },
      })
    ).toEqual({ dx: 0, dy: 0 });
  });

  test('pushes an external top-fixed button bar below header and top banners', () => {
    const viewport = { width: 1280, height: 800 };
    const chrome: WorkspaceChromeInsets = { top: 108, right: 0, bottom: 80, left: 248 };
    const rect: RectBox = {
      top: 40,
      bottom: 200,
      left: 1280 - 20 - 50,
      right: 1280 - 20,
      width: 50,
      height: 160,
    };

    const shift = computeFixedChromeShift({ rect, viewport, chrome });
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
    const rightShift = computeFixedChromeShift({ rect: rightFab, viewport, chrome });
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
    const leftShift = computeFixedChromeShift({ rect: leftFab, viewport, chrome });
    expect(leftShift.dy).toBe(0);
    expect(shiftedRect(leftFab, leftShift).left).toBe(chrome.left + FIXED_CHROME_GAP_PX);
  });

  test('leaves large modals, sheets, and fullscreen backdrops untouched', () => {
    const viewport = { width: 390, height: 844 };
    const chrome: WorkspaceChromeInsets = { top: 108, right: 0, bottom: 132, left: 0 };

    const backdrop: RectBox = { top: 0, left: 0, right: 390, bottom: 844, width: 390, height: 844 };
    expect(computeFixedChromeShift({ rect: backdrop, viewport, chrome })).toEqual({ dx: 0, dy: 0 });

    const mobileSheet: RectBox = {
      top: 258,
      left: 8,
      right: 382,
      bottom: 758,
      width: 374,
      height: 500,
    };
    expect(computeFixedChromeShift({ rect: mobileSheet, viewport, chrome })).toEqual({
      dx: 0,
      dy: 0,
    });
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

    expect(computeFixedChromeShift({ rect: topRightFab, viewport, chrome })).toEqual({
      dx: 0,
      dy: 0,
    });
  });

  test('converges in a single step and stays clamped inside available safe bounds across many geometries', () => {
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
          const shift = computeFixedChromeShift({ rect, viewport, chrome });
          const moved = shiftedRect(rect, shift);
          expect(computeFixedChromeShift({ rect: moved, viewport, chrome })).toEqual({
            dx: 0,
            dy: 0,
          });
          if (shift.dy > 0) {
            expect(moved.bottom).toBeLessThanOrEqual(
              viewport.height - chrome.bottom - FIXED_CHROME_GAP_PX
            );
          }
          if (shift.dy < 0) {
            expect(moved.top).toBeGreaterThanOrEqual(chrome.top + FIXED_CHROME_GAP_PX);
          }
        }
      }
    }
  });

  test('nudges a top-chrome-pushed mobile HUD clear of scene header tools without double-shifting chrome-aware controls', () => {
    const viewport = { width: 390, height: 844 };
    const chrome: WorkspaceChromeInsets = { top: 56, right: 0, bottom: 84, left: 0 };
    const sceneTools: RectBox = {
      top: 80,
      bottom: 116,
      left: 284,
      right: 370,
      width: 86,
      height: 36,
    };
    const hud: RectBox = {
      top: 12,
      bottom: 40,
      left: 332,
      right: 378,
      width: 46,
      height: 28,
    };

    const shift = computeFixedChromeShift({
      rect: hud,
      viewport,
      chrome,
      avoidRects: [sceneTools],
    });
    const moved = shiftedRect(hud, shift);
    expect(moved.top).toBe(sceneTools.bottom + FIXED_CHROME_GAP_PX);
    expect(moved.top).toBeGreaterThanOrEqual(sceneTools.bottom + FIXED_CHROME_GAP_PX);
    expect(
      computeFixedChromeShift({ rect: moved, viewport, chrome, avoidRects: [sceneTools] })
    ).toEqual({ dx: 0, dy: 0 });

    const chromeAwareFab: RectBox = {
      top: 68,
      bottom: 112,
      left: 330,
      right: 374,
      width: 44,
      height: 44,
    };
    expect(
      computeFixedChromeShift({
        rect: chromeAwareFab,
        viewport,
        chrome,
        avoidRects: [sceneTools],
      })
    ).toEqual({ dx: 0, dy: 0 });
  });
});
