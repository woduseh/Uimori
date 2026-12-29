import { protectedProseRanges, rangeAt } from './story-ui-ranges.js';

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

const MEDIA_TOKEN_RE = /\{\{\s*(img|bgm|sfx)::([^{}\r\n]+)\}\}/giu;
const STREAMING_INCOMPLETE_MEDIA_TAIL_RE =
  /\{\{\s*(?:i(?:m(?:g(?::(?::[^{}\r\n]*\}?)?)?)?)?|b(?:g(?:m(?::(?::[^{}\r\n]*\}?)?)?)?)?|s(?:f(?:x(?::(?::[^{}\r\n]*\}?)?)?)?)?)?$/iu;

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
  const excluded = protectedProseRanges(text);
  const tokens: NativeMediaToken[] = [];
  const re = new RegExp(MEDIA_TOKEN_RE.source, MEDIA_TOKEN_RE.flags);
  for (let match = re.exec(text); match; match = re.exec(text)) {
    const start = match.index;
    const raw = match[0]!;
    const end = start + raw.length;
    if (rangeAt(excluded, start)) continue;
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

function endsInsideOpenInlineCode(text: string): boolean {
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
  return openTickLen > 0;
}

export function stripIncompleteStreamingMediaTail(text: string): string {
  if (!text || !text.includes('{{')) return text;
  const match = STREAMING_INCOMPLETE_MEDIA_TAIL_RE.exec(text);
  if (!match) return text;
  if (rangeAt(protectedProseRanges(text), match.index) || endsInsideOpenInlineCode(text))
    return text;
  // Ensure there isn't a closed `}}` inside the matched tail (regex already forbids `}`, except 1 trailing `}`)
  return text.slice(0, match.index);
}
