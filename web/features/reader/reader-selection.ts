import { validRevisionRange } from '../../../core/selection-revision.js';
import { readerContains } from './reader-dom.js';
import { getVisualViewportBounds } from '../../lib/visual-viewport.js';
import { THEME_BODY_SCROLL_SELECTOR } from '../settings/theme-body-scroll.js';

export type TextRange = { start: number; end: number };
export type SelectionContext = {
  prefix?: string;
  suffix?: string;
  ratio?: number;
};

function lineFeeds(text: string) {
  if (!text.includes('\r')) return { text, offsets: null };
  let normalized = '';
  const offsets: number[] = [];
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '\r' && text[index + 1] === '\n') continue;
    offsets.push(index);
    normalized += text[index] === '\r' ? '\n' : text[index];
  }
  offsets.push(text.length);
  return { text: normalized, offsets };
}

function normalizeForMatch(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function commonSuffixScore(a: string, b: string): number {
  const left = normalizeForMatch(a);
  const right = normalizeForMatch(b);
  let score = 0;
  for (let i = 1; i <= Math.min(left.length, right.length, 64); i++) {
    if (left[left.length - i] === right[right.length - i]) score++;
    else break;
  }
  return score;
}

function commonPrefixScore(a: string, b: string): number {
  const left = normalizeForMatch(a);
  const right = normalizeForMatch(b);
  let score = 0;
  for (let i = 0; i < Math.min(left.length, right.length, 64); i++) {
    if (left[i] === right[i]) score++;
    else break;
  }
  return score;
}

function stripMarkupWithOffsets(text: string): { plain: string; offsets: number[] } {
  let plain = '';
  const offsets: number[] = [];
  let i = 0;
  let prevSpace = false;
  const pushChar = (ch: string, origIndex: number) => {
    const isSpace = /\s/u.test(ch);
    if (isSpace) {
      if (prevSpace || !plain.length) return;
      prevSpace = true;
      plain += ' ';
      offsets.push(origIndex);
      return;
    }
    prevSpace = false;
    plain += ch;
    offsets.push(origIndex);
  };
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '<') {
      const tag = /^<\/?[A-Za-z][^>\n]*>/u.exec(text.slice(i));
      if (tag) {
        i += tag[0].length;
        continue;
      }
    }
    if (ch === '*' || ch === '_' || ch === '~' || ch === '`') {
      let run = 1;
      while (i + run < text.length && text[i + run] === ch && run < 3) run++;
      const prev = i > 0 ? text[i - 1] : '';
      const next = text[i + run] ?? '';
      const isUnderscoreWord = ch === '_' && /\w/u.test(prev) && /\w/u.test(next);
      if (!isUnderscoreWord) {
        i += run;
        continue;
      }
    }
    pushChar(ch, i);
    i++;
  }
  while (plain.endsWith(' ')) {
    plain = plain.slice(0, -1);
    offsets.pop();
  }
  return { plain, offsets };
}

function pickBestCandidate(
  stored: string,
  candidates: TextRange[],
  context?: SelectionContext
): TextRange | null {
  if (!candidates.length) return null;
  if (candidates.length === 1) return candidates[0]!;
  if (!context) return null;
  const prefix = context.prefix ?? '';
  const suffix = context.suffix ?? '';
  const ratio = context.ratio;
  let best: TextRange | null = null;
  let bestScore = -1;
  let tied = false;
  for (const candidate of candidates) {
    const before = stored.slice(Math.max(0, candidate.start - 96), candidate.start);
    const after = stored.slice(candidate.end, Math.min(stored.length, candidate.end + 96));
    const beforePlain = stripMarkupWithOffsets(before).plain;
    const afterPlain = stripMarkupWithOffsets(after).plain;
    const contextScore =
      Math.max(commonSuffixScore(before, prefix), commonSuffixScore(beforePlain, prefix)) +
      Math.max(commonPrefixScore(after, suffix), commonPrefixScore(afterPlain, suffix));
    const posRatio = stored.length > 0 ? candidate.start / stored.length : 0;
    const ratioScore = ratio !== undefined ? Math.max(0, 1 - Math.abs(posRatio - ratio)) * 4 : 0;
    const score = contextScore * 10 + ratioScore;
    if (score > bestScore + 1e-6) {
      bestScore = score;
      best = candidate;
      tied = false;
    } else if (Math.abs(score - bestScore) <= 1e-6) {
      tied = true;
    }
  }
  return best && !tied ? best : null;
}

export function resolveSelectionRange(
  stored: string,
  selected: string,
  context?: SelectionContext
): TextRange | null {
  const needle = lineFeeds(selected.trim()).text;
  if (!needle) return null;
  const haystack = lineFeeds(stored);
  const toOriginal = (start: number, end: number): TextRange =>
    haystack.offsets
      ? { start: haystack.offsets[start]!, end: haystack.offsets[end - 1]! + 1 }
      : { start, end };
  const exactMatches: TextRange[] = [];
  let cursor = 0;
  while (cursor <= haystack.text.length - needle.length) {
    const found = haystack.text.indexOf(needle, cursor);
    if (found < 0) break;
    const candidate = toOriginal(found, found + needle.length);
    if (validRevisionRange(stored, candidate.start, candidate.end)) exactMatches.push(candidate);
    cursor = found + 1;
  }
  if (exactMatches.length === 1) return exactMatches[0]!;
  if (exactMatches.length > 1) return pickBestCandidate(stored, exactMatches, context);

  const normalizedNeedle = normalizeForMatch(needle);
  if (!normalizedNeedle) return null;
  const stripped = stripMarkupWithOffsets(stored);
  if (!stripped.plain) return null;
  const strippedMatches: TextRange[] = [];
  cursor = 0;
  while (cursor <= stripped.plain.length - normalizedNeedle.length) {
    const found = stripped.plain.indexOf(normalizedNeedle, cursor);
    if (found < 0) break;
    let start = stripped.offsets[found]!;
    let end = stripped.offsets[found + normalizedNeedle.length - 1]! + 1;
    for (const marker of ['***', '**', '~~', '__', '*', '_', '`']) {
      if (
        start >= marker.length &&
        stored.slice(start - marker.length, start) === marker &&
        stored.slice(end, end + marker.length) === marker
      ) {
        start -= marker.length;
        end += marker.length;
        continue;
      }
      const inside = stored.slice(start, end);
      const count = inside.split(marker).length - 1;
      if (count % 2 === 1) {
        if (start >= marker.length && stored.slice(start - marker.length, start) === marker) {
          start -= marker.length;
        } else if (stored.slice(end, end + marker.length) === marker) {
          end += marker.length;
        }
      }
    }
    if (validRevisionRange(stored, start, end)) strippedMatches.push({ start, end });
    cursor = found + 1;
  }
  return pickBestCandidate(stored, strippedMatches, context);
}

const EXCLUDED =
  'input, textarea, select, button, [contenteditable]:not([contenteditable="false"]), dialog';

function closestComposed(node: Node, selector: string, boundary: HTMLElement) {
  let current: Node | null = node;
  while (current && current !== boundary) {
    const element: Element | null = current instanceof Element ? current : current.parentElement;
    const match = element?.closest(selector);
    if (match) return readerContains(boundary, match) ? match : null;
    const root: Node = (element ?? current).getRootNode();
    current = root instanceof ShadowRoot ? root.host : null;
  }
  return null;
}

export type SceneSelection = {
  range: Range;
  text: string;
  inStoryUi: boolean;
  context: SelectionContext;
};

function selectionContextFromRange(
  range: Range,
  body: HTMLElement,
  selectedText: string
): SelectionContext {
  try {
    const root = range.startContainer.getRootNode();
    const scope = root instanceof ShadowRoot ? root : body;
    const beforeRange = document.createRange();
    beforeRange.selectNodeContents(scope);
    beforeRange.setEnd(range.startContainer, range.startOffset);
    const beforeText = beforeRange.toString();
    const afterRange = document.createRange();
    afterRange.selectNodeContents(scope);
    afterRange.setStart(range.endContainer, range.endOffset);
    const afterText = afterRange.toString();
    const total = beforeText.length + selectedText.length + afterText.length;
    return {
      prefix: beforeText.slice(-80),
      suffix: afterText.slice(0, 80),
      ...(total > 0 ? { ratio: beforeText.length / total } : {}),
    };
  } catch {
    return {};
  }
}

export function sceneSelection(body: HTMLElement): SceneSelection | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  if (!readerContains(body, selection.anchorNode)) return null;
  const shadowRoots = [...body.querySelectorAll('.risu-message-surface')]
    .map((host) => host.shadowRoot)
    .filter((root): root is ShadowRoot => root !== null);
  const [composed] = selection.getComposedRanges({ shadowRoots });
  if (!composed || composed.collapsed) return null;
  const { startContainer, endContainer } = composed;
  if (
    !readerContains(body, startContainer) ||
    !readerContains(body, endContainer) ||
    closestComposed(startContainer, EXCLUDED, body) ||
    closestComposed(endContainer, EXCLUDED, body)
  )
    return null;
  const sameRoot = startContainer.getRootNode() === endContainer.getRootNode();
  const range = document.createRange();
  if (sameRoot) {
    range.setStart(startContainer, composed.startOffset);
    range.setEnd(endContainer, composed.endOffset);
  } else {
    range.setStart(startContainer, composed.startOffset);
    range.setEnd(
      startContainer,
      startContainer.nodeType === Node.TEXT_NODE
        ? (startContainer.textContent?.length ?? composed.startOffset)
        : startContainer.childNodes.length
    );
  }
  const text = selection.toString();
  if (!text.trim()) return null;
  const inStoryUi =
    !sameRoot ||
    Boolean(
      closestComposed(startContainer, '.story-ui-block', body) ||
        closestComposed(endContainer, '.story-ui-block', body)
    );
  const context = sameRoot ? selectionContextFromRange(range, body, text) : {};
  return { range, text, inStoryUi, context };
}

export function visibleArea(element: HTMLElement): DOMRect {
  const viewport = getVisualViewportBounds(element.ownerDocument?.defaultView);
  let top = viewport.top;
  let left = viewport.left;
  let bottom = viewport.bottom;
  let right = viewport.right;
  for (const clip of [
    element.closest<HTMLElement>('[data-reader-scrollport], .reader-scrollport'),
    element.closest<HTMLElement>(THEME_BODY_SCROLL_SELECTOR),
  ]) {
    if (!clip) continue;
    const rect = clip.getBoundingClientRect();
    top = Math.max(top, rect.top);
    left = Math.max(left, rect.left);
    bottom = Math.min(bottom, rect.bottom);
    right = Math.min(right, rect.right);
  }
  return new DOMRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
}

const GAP = 8;

export function placeBeside(
  range: Range,
  area: DOMRect,
  size: { width: number; height: number },
  prefer: 'above' | 'below'
): { top: number; left: number } | null {
  const rects = [...range.getClientRects()].filter(
    (rect) => rect.width > 0 && rect.bottom > area.top && rect.top < area.bottom
  );
  if (!rects.length) return null;
  const first = rects[0];
  const last = rects[rects.length - 1];
  const left = (anchor: DOMRect) =>
    Math.round(
      Math.min(
        Math.max(anchor.left + anchor.width / 2 - size.width / 2, area.left + GAP),
        area.right - size.width - GAP
      )
    );
  const above =
    first.top - size.height - GAP >= area.top
      ? { top: Math.round(first.top - size.height - GAP), left: left(first) }
      : null;
  const below =
    last.bottom + size.height + GAP <= area.bottom
      ? { top: Math.round(last.bottom + GAP), left: left(last) }
      : null;
  if (above || below) return prefer === 'above' ? (above ?? below) : (below ?? above);
  if (area.height < size.height + GAP * 2 || area.width < size.width + GAP * 2) return null;
  return {
    top: Math.round(prefer === 'above' ? area.top + GAP : area.bottom - size.height - GAP),
    left: left(prefer === 'above' ? first : last),
  };
}

const TOUCH_HANDLE = 32;

export function placeDocked(
  range: Range,
  area: DOMRect,
  size: { width: number; height: number }
): { top: number; left: number } | null {
  const rects = [...range.getClientRects()].filter(
    (rect) => rect.width > 0 && rect.bottom > area.top && rect.top < area.bottom
  );
  if (!rects.length) return null;
  if (area.height < size.height + GAP * 2 || area.width < size.width + GAP * 2) return null;
  const bottom = area.bottom - size.height - GAP;
  const top = area.top + GAP;
  const clearBelow = rects[rects.length - 1].bottom + TOUCH_HANDLE <= bottom;
  const clearAbove = rects[0].top >= top + size.height + GAP;
  return {
    top: Math.round(clearBelow || !clearAbove ? bottom : top),
    left: Math.round(area.left + (area.width - size.width) / 2),
  };
}
