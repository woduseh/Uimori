export const NATIVE_MEDIA_TOKEN_KINDS = ['image', 'bgm', 'sfx'] as const;
export type NativeMediaTokenKind = (typeof NATIVE_MEDIA_TOKEN_KINDS)[number];

export type NativeMediaToken = {
  kind: NativeMediaTokenKind;
  raw: string;
  alias: string;
  start: number;
  end: number;
  ordinal: number;
  standalone: boolean;
};

type Range = readonly [number, number];

const MEDIA_TOKEN_RE = /\{\{\s*(img|bgm|sfx)::([^{}\r\n]+)\}\}/giu;
const STREAMING_INCOMPLETE_MEDIA_TAIL_RE =
  /\{\{\s*(?:i(?:m(?:g(?::(?::[^{}\r\n]*\}?)?)?)?)?|b(?:g(?:m(?::(?::[^{}\r\n]*\}?)?)?)?)?|s(?:f(?:x(?::(?::[^{}\r\n]*\}?)?)?)?)?)?$/iu;

function fencedCodeRanges(text: string): Range[] {
  const ranges: Range[] = [];
  const lines = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gmu;
  let opening: { start: number; marker: string } | undefined;
  for (let match = lines.exec(text); match; match = lines.exec(text)) {
    if (!opening) {
      if (match[1]![0] === '`' && match[2]!.includes('`')) continue;
      opening = { start: match.index, marker: match[1]! };
    } else if (
      match[1]![0] === opening.marker[0] &&
      match[1]!.length >= opening.marker.length &&
      !match[2]!.trim()
    ) {
      ranges.push([opening.start, lines.lastIndex]);
      opening = undefined;
    }
  }
  if (opening) ranges.push([opening.start, text.length]);
  return ranges;
}

function inlineCodeRanges(text: string, fences: readonly Range[]): Range[] {
  const ranges: Range[] = [];
  const inFence = (pos: number) => fences.find(([start, end]) => pos >= start && pos < end);
  let pos = 0;
  while (pos < text.length) {
    const fence = inFence(pos);
    if (fence) {
      pos = fence[1];
      continue;
    }
    if (text[pos] === '\\') {
      pos += 2;
      continue;
    }
    if (text[pos] !== '`') {
      pos++;
      continue;
    }
    const start = pos;
    while (text[pos] === '`') pos++;
    const length = pos - start;
    let scan = pos;
    let closed = false;
    while (scan < text.length) {
      if (inFence(scan) || /^\r?\n[ \t]*\r?\n/u.test(text.slice(scan))) break;
      if (text[scan] !== '`') {
        scan++;
        continue;
      }
      const endStart = scan;
      while (text[scan] === '`') scan++;
      if (scan - endStart === length) {
        ranges.push([start, scan]);
        pos = scan;
        closed = true;
        break;
      }
    }
    if (!closed) {
      // Unclosed backtick run in prose: do not skip remaining text
    }
  }
  return ranges;
}

function storyUiTagRanges(text: string, codeRanges: readonly Range[]): Range[] {
  const ranges: Range[] = [];
  const inCode = (pos: number) => codeRanges.some(([start, end]) => pos >= start && pos < end);
  const openRe = /<(story-ui|a2ui|uimori-ui)\b[^>]*>/giu;
  let cursor = 0;
  while (cursor < text.length) {
    openRe.lastIndex = cursor;
    const match = openRe.exec(text);
    if (!match) break;
    const start = match.index;
    if (inCode(start)) {
      cursor = start + match[0].length;
      continue;
    }
    const tag = match[1]!.toLowerCase();
    const closeRe = new RegExp(`</${tag}\\s*>`, 'giu');
    closeRe.lastIndex = start + match[0].length;
    const closeMatch = closeRe.exec(text);
    const end = closeMatch ? closeMatch.index + closeMatch[0].length : text.length;
    ranges.push([start, end]);
    cursor = end;
  }
  return ranges;
}

function mergeRanges(ranges: readonly Range[]): Range[] {
  if (ranges.length <= 1) return [...ranges];
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [[sorted[0]![0], sorted[0]![1]]];
  for (let i = 1; i < sorted.length; i++) {
    const [start, end] = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (start <= last[1]) {
      if (end > last[1]) last[1] = end;
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

function computeExcludedRanges(text: string): Range[] {
  const fences = fencedCodeRanges(text);
  const inline = inlineCodeRanges(text, fences);
  const codeRanges = mergeRanges([...fences, ...inline]);
  const uiRanges = storyUiTagRanges(text, codeRanges);
  return mergeRanges([...codeRanges, ...uiRanges]);
}

function isInsideRanges(pos: number, ranges: readonly Range[]): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [start, end] = ranges[mid]!;
    if (pos < start) hi = mid - 1;
    else if (pos >= end) lo = mid + 1;
    else return true;
  }
  return false;
}

function isStandaloneMediaParagraph(text: string, start: number, end: number): boolean {
  // Check characters on the same line before `start`
  let lineStart = start;
  while (lineStart > 0 && text[lineStart - 1] !== '\n' && text[lineStart - 1] !== '\r') {
    lineStart--;
  }
  if (text.slice(lineStart, start).trim().length > 0) return false;

  // Check characters on the same line after `end`
  let lineEnd = end;
  while (lineEnd < text.length && text[lineEnd] !== '\n' && text[lineEnd] !== '\r') {
    lineEnd++;
  }
  if (text.slice(end, lineEnd).trim().length > 0) return false;

  // Check that previous line (if any) is blank
  if (lineStart > 0) {
    let prevEnd = lineStart;
    if (text[prevEnd - 1] === '\n') prevEnd--;
    if (prevEnd > 0 && text[prevEnd - 1] === '\r') prevEnd--;
    let prevStart = prevEnd;
    while (prevStart > 0 && text[prevStart - 1] !== '\n' && text[prevStart - 1] !== '\r') {
      prevStart--;
    }
    if (text.slice(prevStart, prevEnd).trim().length > 0) return false;
  }

  // Check that next line (if any) is blank
  if (lineEnd < text.length) {
    let nextStart = lineEnd;
    if (text[nextStart] === '\r') nextStart++;
    if (text[nextStart] === '\n') nextStart++;
    if (nextStart < text.length) {
      let nextEnd = nextStart;
      while (nextEnd < text.length && text[nextEnd] !== '\n' && text[nextEnd] !== '\r') {
        nextEnd++;
      }
      if (text.slice(nextStart, nextEnd).trim().length > 0) return false;
    }
  }

  return true;
}

export function extractNativeMediaTokens(
  text: string,
  options?: { kinds?: readonly NativeMediaTokenKind[] }
): NativeMediaToken[] {
  if (!text || !text.includes('{{')) return [];
  const kindFilter = options?.kinds ? new Set(options.kinds) : undefined;
  const excluded = computeExcludedRanges(text);
  const tokens: NativeMediaToken[] = [];
  const re = new RegExp(MEDIA_TOKEN_RE.source, MEDIA_TOKEN_RE.flags);
  for (let match = re.exec(text); match; match = re.exec(text)) {
    const start = match.index;
    const raw = match[0]!;
    const end = start + raw.length;
    if (isInsideRanges(start, excluded)) continue;
    const rawTag = match[1]!.toLowerCase();
    const kind: NativeMediaTokenKind =
      rawTag === 'bgm' ? 'bgm' : rawTag === 'sfx' ? 'sfx' : 'image';
    if (kindFilter && !kindFilter.has(kind)) continue;
    const alias = match[2]!.trim();
    if (!alias) continue;
    tokens.push({
      kind,
      raw,
      alias,
      start,
      end,
      ordinal: tokens.length,
      standalone: isStandaloneMediaParagraph(text, start, end),
    });
  }
  return tokens;
}

export function hasCompleteNativeMediaToken(text: string): boolean {
  return extractNativeMediaTokens(text).length > 0;
}

export function stripNativeMediaTokens(text: string): string {
  const tokens = extractNativeMediaTokens(text);
  if (tokens.length === 0) return text;

  const parts: string[] = [];
  let cursor = 0;
  for (const token of tokens) {
    let before = text.slice(cursor, token.start);
    let nextCursor = token.end;

    if (token.standalone) {
      // Remove the entire standalone paragraph cleanly without leaving extra blank lines
      before = before.replace(/[ \t]*$/u, '');
      const after = text.slice(nextCursor);
      const trailingMatch = /^[ \t]*(?:\r?\n[ \t]*)+/u.exec(after);
      if (before.endsWith('\n') && trailingMatch) {
        nextCursor += trailingMatch[0].length;
        // Preserve a paragraph separator if prose existed both before and after
        if (before.trim().length > 0 && text.slice(nextCursor).trim().length > 0) {
          before = before.replace(/(?:\r?\n[ \t]*)+$/u, '\n\n');
        } else {
          before = before.replace(/(?:\r?\n[ \t]*)+$/u, '');
        }
      } else if (trailingMatch && before.trim().length === 0) {
        nextCursor += trailingMatch[0].length;
      } else if (before.endsWith('\n')) {
        before = before.replace(/(?:\r?\n[ \t]*)+$/u, '');
      }
    } else {
      // Inline token: avoid leaving double spaces or trailing space before punctuation/EOL
      const charBefore = before.at(-1);
      const charAfter = text[nextCursor];
      if (charBefore === ' ' && charAfter === ' ') {
        nextCursor += 1;
      } else if (
        charBefore === ' ' &&
        (charAfter === undefined || charAfter === '\n' || charAfter === '\r')
      ) {
        before = before.replace(/[ \t]+$/u, '');
      } else if (
        (charBefore === undefined || charBefore === '\n' || charBefore === '\r') &&
        charAfter === ' '
      ) {
        nextCursor += 1;
      }
    }

    parts.push(before);
    cursor = nextCursor;
  }
  parts.push(text.slice(cursor));
  return parts.join('').replace(/\n{3,}/gu, '\n\n');
}

function endsInsideOpenCodeOrStoryUi(text: string): boolean {
  const fences = fencedCodeRanges(text);
  if (fences.some(([, end]) => end === text.length)) {
    // Check if the last fence was actually unclosed
    const lines = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gmu;
    let openFence: string | undefined;
    for (let match = lines.exec(text); match; match = lines.exec(text)) {
      if (!openFence) {
        if (match[1]![0] === '`' && match[2]!.includes('`')) continue;
        openFence = match[1]!;
      } else if (
        match[1]![0] === openFence[0] &&
        match[1]!.length >= openFence.length &&
        !match[2]!.trim()
      ) {
        openFence = undefined;
      }
    }
    if (openFence) return true;
  }

  // Check unclosed inline backtick on the current trailing paragraph
  const lastParagraphStart = Math.max(0, text.lastIndexOf('\n\n'));
  const tailPara = text.slice(lastParagraphStart);
  let pos = 0;
  let openTickLen = 0;
  while (pos < tailPara.length) {
    if (tailPara[pos] === '\\') {
      pos += 2;
      continue;
    }
    if (tailPara[pos] !== '`') {
      pos++;
      continue;
    }
    const start = pos;
    while (tailPara[pos] === '`') pos++;
    const len = pos - start;
    if (openTickLen === 0) openTickLen = len;
    else if (len === openTickLen) openTickLen = 0;
  }
  if (openTickLen > 0) return true;

  const lower = text.toLowerCase();
  const lastStoryUiOpen = lower.lastIndexOf('<story-ui');
  const lastStoryUiClose = lower.lastIndexOf('</story-ui>');
  if (lastStoryUiOpen > lastStoryUiClose) return true;

  const lastA2uiOpen = lower.lastIndexOf('<a2ui>');
  const lastA2uiClose = lower.lastIndexOf('</a2ui>');
  if (lastA2uiOpen > lastA2uiClose) return true;

  return false;
}

export function stripIncompleteStreamingMediaTail(text: string): string {
  if (!text || !text.includes('{{')) return text;
  if (endsInsideOpenCodeOrStoryUi(text)) return text;
  const match = STREAMING_INCOMPLETE_MEDIA_TAIL_RE.exec(text);
  if (!match) return text;
  // Ensure there isn't a closed `}}` inside the matched tail (regex already forbids `}`, except 1 trailing `}`)
  return text.slice(0, match.index);
}
