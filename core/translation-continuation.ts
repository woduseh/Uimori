export type PartialTrimBoundary = 'paragraph' | 'line' | 'sentence' | 'marker' | 'raw';

export type TrimmedPartialTranslation = {
  text: string;
  cutAt: PartialTrimBoundary;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function stripIncompleteStoryUiMarkerTail(
  input: string,
  markerPrefix: string
): { text: string; cut: boolean } {
  const escaped = escapeRegExp(markerPrefix);
  const openRe = new RegExp(`<(${escaped}_\\d+)>`, 'gu');
  let cutIndex: number | null = null;
  for (const match of input.matchAll(openRe)) {
    const tag = match[1]!;
    const start = match.index!;
    const closeTag = `</${tag}>`;
    if (input.indexOf(closeTag, start + match[0].length) < 0) {
      cutIndex = start;
      break;
    }
  }
  let text = cutIndex !== null ? input.slice(0, cutIndex) : input;
  let cut = cutIndex !== null;

  const lastLt = text.lastIndexOf('<');
  if (lastLt >= 0 && text.indexOf('>', lastLt) < 0) {
    const tail = text.slice(lastLt);
    const minLen = tail.startsWith('</') ? 3 : 2;
    const prefixes = [`<${markerPrefix}_`, `</${markerPrefix}_`];
    const matchesMarker =
      tail.length >= minLen &&
      prefixes.some((prefix) =>
        tail.length <= prefix.length
          ? prefix.startsWith(tail)
          : tail.startsWith(prefix) && /^\d+$/u.test(tail.slice(prefix.length))
      );
    if (matchesMarker) {
      text = text.slice(0, lastLt);
      cut = true;
    }
  }
  return { text, cut };
}

export function stripIncompleteMarkupTail(input: string): string {
  let text = input;
  const lastRuby = text.lastIndexOf('<ruby>');
  if (lastRuby >= 0 && text.indexOf('</ruby>', lastRuby) < 0) {
    text = text.slice(0, lastRuby);
  }
  const lastComment = text.lastIndexOf('<!--');
  if (lastComment >= 0 && text.indexOf('-->', lastComment) < 0) {
    text = text.slice(0, lastComment);
  }
  const lastCbs = text.lastIndexOf('{{');
  if (lastCbs >= 0 && text.length - lastCbs <= 160 && text.indexOf('}}', lastCbs) < 0) {
    text = text.slice(0, lastCbs);
  }
  const lastLt = text.lastIndexOf('<');
  if (lastLt >= 0 && text.length - lastLt <= 120 && text.indexOf('>', lastLt) < 0) {
    const tail = text.slice(lastLt);
    if (/^<\/?(?:[A-Za-z_][^>]*)?$/u.test(tail)) {
      text = text.slice(0, lastLt);
    }
  }
  if (text.length > 0) {
    const lastCode = text.charCodeAt(text.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      text = text.slice(0, -1);
    }
  }
  return text;
}

function protectedSpans(text: string, markerPrefix?: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  if (markerPrefix) {
    const escaped = escapeRegExp(markerPrefix);
    const markerRe = new RegExp(`<(${escaped}_\\d+)>[\\s\\S]*?</\\1>`, 'gu');
    for (const match of text.matchAll(markerRe)) {
      spans.push([match.index!, match.index! + match[0].length]);
    }
  }
  for (const match of text.matchAll(/<ruby>[\s\S]*?<\/ruby>/gu)) {
    spans.push([match.index!, match.index! + match[0].length]);
  }
  for (const match of text.matchAll(/<\/?[A-Za-z_][^>]{0,200}>/gu)) {
    spans.push([match.index!, match.index! + match[0].length]);
  }
  return spans;
}

function isInsideProtectedSpan(
  pos: number,
  spans: ReadonlyArray<readonly [number, number]>
): boolean {
  return spans.some(([start, end]) => pos > start && pos < end);
}

function lastSafeIndexOf(
  text: string,
  needle: string,
  minIndex: number,
  spans: ReadonlyArray<readonly [number, number]>
): number {
  let pos = text.lastIndexOf(needle);
  while (pos >= minIndex) {
    if (!isInsideProtectedSpan(pos, spans)) return pos;
    pos = text.lastIndexOf(needle, pos - 1);
  }
  return -1;
}

export function trimPartialTranslationForContinuation(
  rawPartial: string,
  markerPrefix?: string
): TrimmedPartialTranslation {
  let text = rawPartial.replace(/\r\n?/gu, '\n');
  let cutMarker = false;
  if (markerPrefix) {
    const stripped = stripIncompleteStoryUiMarkerTail(text, markerPrefix);
    text = stripped.text;
    cutMarker = stripped.cut;
  }
  text = stripIncompleteMarkupTail(text);
  const trimmed = text.trimEnd();
  if (!trimmed) return { text: '', cutAt: cutMarker ? 'marker' : 'raw' };
  if (cutMarker) return { text: trimmed, cutAt: 'marker' };
  if (markerPrefix && new RegExp(`</${escapeRegExp(markerPrefix)}_\\d+>$`, 'u').test(trimmed)) {
    return { text: trimmed, cutAt: 'marker' };
  }

  if (/\n\n$/u.test(text)) return { text: trimmed, cutAt: 'paragraph' };
  if (/[.!?。…]["”’』」)]*$/u.test(trimmed)) return { text: trimmed, cutAt: 'sentence' };

  const spans = protectedSpans(trimmed, markerPrefix);
  const minKeep = Math.floor(trimmed.length * 0.5);
  const paragraphWindowStart = Math.max(minKeep, trimmed.length - 500);
  const lastParagraph = lastSafeIndexOf(trimmed, '\n\n', paragraphWindowStart, spans);
  if (lastParagraph >= paragraphWindowStart) {
    return { text: trimmed.slice(0, lastParagraph).trimEnd(), cutAt: 'paragraph' };
  }

  const lineWindowStart = Math.max(minKeep, trimmed.length - 400);
  const lastLine = lastSafeIndexOf(trimmed, '\n', lineWindowStart, spans);
  if (lastLine >= lineWindowStart) {
    return { text: trimmed.slice(0, lastLine).trimEnd(), cutAt: 'line' };
  }

  const sentenceWindowStart = Math.max(minKeep, trimmed.length - 300);
  const tailSlice = trimmed.slice(sentenceWindowStart);
  let lastSentenceEnd = -1;
  for (const match of tailSlice.matchAll(/[.!?。…]["”’』」)]*(?=\s|$)/gu)) {
    const absEnd = sentenceWindowStart + match.index! + match[0].length;
    if (!isInsideProtectedSpan(absEnd, spans)) {
      lastSentenceEnd = absEnd;
    }
  }
  let lastMarkerEnd = -1;
  if (markerPrefix) {
    const escaped = escapeRegExp(markerPrefix);
    const closeRe = new RegExp(`</${escaped}_\\d+>`, 'gu');
    for (const match of trimmed.matchAll(closeRe)) {
      const absEnd = match.index! + match[0].length;
      if (absEnd >= paragraphWindowStart) lastMarkerEnd = absEnd;
    }
  }
  if (lastMarkerEnd >= minKeep && lastMarkerEnd > lastSentenceEnd) {
    return { text: trimmed.slice(0, lastMarkerEnd).trimEnd(), cutAt: 'marker' };
  }
  if (lastSentenceEnd >= minKeep) {
    const cutText = trimmed.slice(0, lastSentenceEnd).trimEnd();
    if (cutText.length >= minKeep) return { text: cutText, cutAt: 'sentence' };
  }

  return { text: trimmed, cutAt: 'raw' };
}

export function buildTranslationContinuationInstruction(
  markerPrefix?: string,
  mode: 'prompt' | 'json' = 'prompt'
): string {
  const lines =
    mode === 'json'
      ? [
          'Your previous translation of `source.text` was interrupted before reaching the end. The already-translated prefix is supplied in `source.partialTranslation`.',
          'Continue translating `source.text` immediately from the exact point where `source.partialTranslation` stops, through the very end of `source.text`.',
          'Output ONLY the remaining untranslated continuation in natural Korean. Do not repeat any text already present in `source.partialTranslation`, and do not add commentary, notes, or wrappers.',
        ]
      : [
          'Your previous translation of `<Sample_Text>` was interrupted before reaching the end.',
          'Continue translating `<Sample_Text>` immediately from the exact point where your previous assistant message stopped, through the very end of `<Sample_Text>`.',
          'Output ONLY the remaining untranslated continuation in natural Korean. Do not repeat any text already present in your previous assistant message, and do not add commentary, notes, or wrappers.',
        ];
  if (markerPrefix) {
    lines.push(
      `For every remaining ${markerPrefix} tag in the untranslated portion of ${mode === 'json' ? '`source.text`' : '<Sample_Text>'}, preserve the exact <${markerPrefix}_N>[...]</${markerPrefix}_N> tag and JSON string array format in order.`
    );
  }
  return lines.join('\n');
}

function findOverlapLength(prefix: string, continuation: string): number {
  const maxCheck = Math.min(prefix.length, continuation.length, 600);
  const minOverlap = 12;
  for (let len = maxCheck; len >= minOverlap; len--) {
    if (!prefix.endsWith(continuation.slice(0, len))) continue;
    if (len >= 24 || len === prefix.length) return len;
    const before = prefix[prefix.length - len - 1] ?? '';
    if (/[\s\n.,!?;:"'()[\]{}“”‘’「」『』]/u.test(before)) return len;
  }
  return 0;
}

export function mergeTranslationContinuation(
  prefix: string,
  continuation: string,
  cutAt: PartialTrimBoundary = 'raw'
): string {
  const cleanPrefix = prefix.replace(/\r\n?/gu, '\n').trimEnd();
  const normalizedContinuation = continuation.replace(/\r\n?/gu, '\n');
  if (!cleanPrefix) return normalizedContinuation.trim();
  if (!normalizedContinuation.trim()) return cleanPrefix;

  const trimmedStart = normalizedContinuation.replace(/^[ \t\n]+/u, '');
  const overlap = findOverlapLength(cleanPrefix, trimmedStart);
  if (overlap > 0) {
    const rest = trimmedStart.slice(overlap);
    if (!rest.trim()) return cleanPrefix;
    if (
      cutAt === 'sentence' &&
      /[.!?。…]["”’』」)]*$/u.test(cleanPrefix) &&
      !/^[\s\n.,!?;:)\]}”’」』]/u.test(rest)
    )
      return `${cleanPrefix} ${rest}`;
    return `${cleanPrefix}${rest}`;
  }

  if (/^\n\s*\n/u.test(normalizedContinuation)) return `${cleanPrefix}\n\n${trimmedStart}`;
  if (/^\n/u.test(normalizedContinuation)) return `${cleanPrefix}\n${trimmedStart}`;
  if (cutAt === 'paragraph' || cutAt === 'marker') return `${cleanPrefix}\n\n${trimmedStart}`;
  if (cutAt === 'line') return `${cleanPrefix}\n${trimmedStart}`;
  if (cutAt === 'sentence') return `${cleanPrefix} ${trimmedStart}`;
  if (/[A-Za-z0-9]$/u.test(cleanPrefix) && /^[A-Za-z0-9]/u.test(normalizedContinuation)) {
    return `${cleanPrefix} ${normalizedContinuation}`;
  }
  return `${cleanPrefix}${normalizedContinuation}`;
}
