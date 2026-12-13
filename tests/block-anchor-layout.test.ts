import { describe, expect, it } from 'vitest';
import { computeClampedAnchorBounds } from '../web/features/reader/block-anchor-layout.js';

describe('computeClampedAnchorBounds', () => {
  it('hides unmatched blocks without shifting later blocks or overflowing content height', () => {
    const inputs = [
      ...Array.from({ length: 40 }, () => null),
      { top: 12, bottom: 56 },
      { top: 64, bottom: 120 },
      ...Array.from({ length: 260 }, () => null),
    ];
    const bounds = computeClampedAnchorBounds(inputs, 180.7, { collapseUnmatched: true });

    expect(bounds).toHaveLength(302);
    expect(bounds.slice(0, 40).every((item) => item.hidden)).toBe(true);
    expect(bounds[40]).toEqual({ top: 12, height: 44, hidden: false });
    expect(bounds[41]).toEqual({ top: 64, height: 56, hidden: false });
    expect(bounds.slice(42).every((item) => item.hidden)).toBe(true);
    for (const item of bounds) {
      expect(item.top).toBeGreaterThanOrEqual(0);
      expect(item.top + item.height).toBeLessThanOrEqual(180);
    }
  });

  it('clamps matched blocks and trailing prose anchors strictly inside subpixel content height', () => {
    const inputs = [
      { top: -10, bottom: 30 },
      { top: 190, bottom: 260 },
      { top: 202.2, bottom: 202.6 },
      ...Array.from({ length: 150 }, () => null),
    ];
    const bounds = computeClampedAnchorBounds(inputs, 202.7, { collapseUnmatched: false });

    expect(bounds[0]).toEqual({ top: 0, height: 30, hidden: false });
    expect(bounds[1]).toEqual({ top: 190, height: 12, hidden: false });
    expect(bounds[2]).toEqual({ top: 201, height: 1, hidden: false });
    for (const item of bounds) {
      expect(item.hidden).toBe(false);
      expect(item.top).toBeGreaterThanOrEqual(0);
      expect(item.height).toBeGreaterThan(0);
      expect(item.top + item.height).toBeLessThanOrEqual(202);
    }
  });

  it('hides all anchors when content height is zero or inputs lie completely outside bounds', () => {
    expect(computeClampedAnchorBounds([{ top: 0, bottom: 40 }], 0)).toEqual([
      { top: 0, height: 0, hidden: true },
    ]);
    expect(
      computeClampedAnchorBounds(
        [
          { top: -40, bottom: 0 },
          { top: 200, bottom: 260 },
        ],
        150
      )
    ).toEqual([
      { top: 0, height: 0, hidden: true },
      { top: 0, height: 0, hidden: true },
    ]);
  });
});
