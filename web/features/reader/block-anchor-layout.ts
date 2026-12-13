export type AnchorBoundsInput = {
  top: number;
  bottom: number;
} | null;

export type ClampedAnchorBounds = {
  top: number;
  height: number;
  hidden: boolean;
};

function maxAnchorBottom(contentHeight: number): number {
  if (!Number.isFinite(contentHeight) || contentHeight <= 0) return 0;
  return contentHeight >= 1 ? Math.floor(contentHeight) : contentHeight;
}

export function computeClampedAnchorBounds(
  inputs: readonly AnchorBoundsInput[],
  contentHeight: number,
  options: { collapseUnmatched?: boolean } = {}
): ClampedAnchorBounds[] {
  const maxBottom = maxAnchorBottom(contentHeight);
  const collapseUnmatched = options.collapseUnmatched ?? true;
  const result: ClampedAnchorBounds[] = [];
  let previousEnd = 0;

  for (const input of inputs) {
    if (maxBottom <= 0) {
      result.push({ top: 0, height: 0, hidden: true });
      continue;
    }

    if (!input) {
      if (collapseUnmatched) {
        result.push({ top: 0, height: 0, hidden: true });
        continue;
      }
      const minSlice = Math.min(1, maxBottom);
      const start = Math.min(previousEnd, maxBottom);
      const remaining = maxBottom - start;
      const top = remaining > 0 ? start : maxBottom - minSlice;
      const height = remaining > 0 ? Math.min(1, remaining) : minSlice;
      previousEnd = Math.min(maxBottom, top + height);
      result.push({ top, height, hidden: false });
      continue;
    }

    const rawTop = input.top;
    const rawBottom = input.bottom;
    if (
      !Number.isFinite(rawTop) ||
      !Number.isFinite(rawBottom) ||
      rawBottom <= 0 ||
      rawTop >= contentHeight
    ) {
      result.push({ top: 0, height: 0, hidden: true });
      continue;
    }

    const clampedTop = Math.max(0, Math.min(maxBottom, rawTop));
    const clampedBottom = Math.max(clampedTop, Math.min(maxBottom, rawBottom));
    const minSlice = Math.min(1, maxBottom);
    let start = Math.max(previousEnd, clampedTop);
    let end: number;
    if (start >= maxBottom) {
      start = maxBottom - minSlice;
      end = maxBottom;
    } else {
      end = Math.min(maxBottom, Math.max(start + Math.min(1, maxBottom - start), clampedBottom));
    }
    previousEnd = end;
    result.push({ top: start, height: end - start, hidden: false });
  }

  return result;
}
