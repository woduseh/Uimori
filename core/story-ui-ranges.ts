type Range = readonly [start: number, end: number];

/** Finds the end index (`>`) of an opening tag starting at `start` (`<`), respecting quotes and `{...}`. */
export function findTagClose(input: string, start: number): number {
  const n = input.length;
  let i = start + 1;
  let quote: '"' | "'" | null = null;
  let braceDepth = 0;
  while (i < n) {
    const ch = input[i]!;
    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{') {
      braceDepth++;
    } else if (ch === '}' && braceDepth > 0) {
      braceDepth--;
    } else if (ch === '>' && braceDepth === 0) {
      return i;
    }
    i++;
  }
  return -1;
}

// Collect inline spans only between fences. A stored v2 block is opaque to inline
// Markdown even when the Story UI reader needs to see its opening fence.
function addInlineRanges(text: string, from: number, to: number, ranges: Range[]) {
  let pos = from;
  while (pos < to) {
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
    let scan = pos;
    while (scan < to) {
      if (
        (text[scan] === '\n' || text[scan] === '\r') &&
        /^\r?\n[ \t]*\r?\n/u.test(text.slice(scan))
      )
        break;
      if (text[scan] !== '`') {
        scan++;
        continue;
      }
      const tick = scan;
      while (text[scan] === '`') scan++;
      if (scan - tick === pos - start) {
        ranges.push([start, scan]);
        pos = scan;
        break;
      }
    }
  }
}

export function markdownCodeRanges(text: string, includeStored = true): Range[] {
  if (!text.includes('`') && !text.includes('~~~')) return [];
  const ranges: Range[] = [];
  const lines = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gmu;
  let opening: { start: number; marker: string; stored: boolean } | undefined;
  let from = 0;
  for (let match = lines.exec(text); match; match = lines.exec(text)) {
    const marker = match[1]!;
    const rest = match[2]!;
    if (!opening) {
      if (marker[0] === '`' && rest.includes('`')) continue;
      addInlineRanges(text, from, match.index, ranges);
      opening = {
        start: match.index,
        marker,
        stored: marker === '```' && rest.trim() === 'uimori-ui',
      };
    } else if (
      marker[0] === opening.marker[0] &&
      marker.length >= opening.marker.length &&
      !rest.trim()
    ) {
      if (includeStored || !opening.stored) ranges.push([opening.start, lines.lastIndex]);
      from = lines.lastIndex;
      opening = undefined;
    }
  }
  if (!opening) addInlineRanges(text, from, text.length, ranges);
  else if (includeStored || !opening.stored) ranges.push([opening.start, text.length]);
  return ranges;
}

export function rangeAt(ranges: readonly Range[], pos: number): Range | undefined {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const range = ranges[mid]!;
    if (pos < range[0]) hi = mid - 1;
    else if (pos >= range[1]) lo = mid + 1;
    else return range;
  }
  return undefined;
}

type UiTag = 'story-ui' | 'a2ui' | 'uimori-ui';

export function storyUiTagEnd(text: string, start: number, tag: UiTag) {
  const gt = findTagClose(text, start);
  if (gt < 0) return { end: text.length, closed: false };
  if (text[gt - 1] === '/') return { end: gt + 1, closed: true };
  const close = new RegExp('</' + tag + '\\s*>', 'giu');
  close.lastIndex = gt + 1;
  return close.test(text)
    ? { end: close.lastIndex, closed: true }
    : { end: text.length, closed: false };
}

function rawStoryUiRanges(text: string, code: readonly Range[]) {
  const tags = /<(story-ui|a2ui|uimori-ui)(?=[\s/>])/giu;
  const blocks: { tag: UiTag; start: number; end: number; closed: boolean }[] = [];
  for (let match = tags.exec(text); match; match = tags.exec(text)) {
    const start = match.index;
    const sample = rangeAt(code, start);
    if (sample) {
      tags.lastIndex = sample[1];
      continue;
    }
    const tag = match[1]!.toLowerCase() as UiTag;
    const block = storyUiTagEnd(text, start, tag);
    blocks.push({ tag, start, ...block });
    tags.lastIndex = block.end;
  }
  return blocks;
}

export function incompleteLegacyUiStart(text: string): number {
  if (!/<uimori-ui(?=[\s/>])/iu.test(text)) return -1;
  const last = rawStoryUiRanges(text, markdownCodeRanges(text)).at(-1);
  return last?.tag === 'uimori-ui' && !last.closed ? last.start : -1;
}

// The reader and partial-draft recovery must agree about nested tags and
// literal examples of the closing tag. Only recovery accepts mixed case.
export function findCustomViewClose(
  text: string,
  tag: string,
  from: number,
  excluded: readonly Range[],
  ignoreCase = false
): { start: number; end: number } | null {
  const token = new RegExp(
    `<ui:${tag}(?=[\\s/>])(?:[^>"']|"[^"]*"|'[^']*')*?(/?)>|</ui:${tag}\\s*>`,
    ignoreCase ? 'giu' : 'gu'
  );
  token.lastIndex = from;
  let depth = 1;
  for (let match = token.exec(text); match; match = token.exec(text)) {
    const sample = rangeAt(excluded, match.index);
    if (sample) {
      token.lastIndex = sample[1];
      continue;
    }
    if (match[0].startsWith('</')) {
      depth--;
      if (!depth) return { start: match.index, end: token.lastIndex };
    } else if (match[1] !== '/') {
      depth++;
    }
  }
  return null;
}

// Alignment and excerpts can be computed for a single paragraph cut out of a
// longer scene. Only remove whole blocks there, never the rest of a partial one.
export function withoutStoryUiBlocks(text: string): string {
  const raw = text.replace(/```uimori-ui\s*\r?\n[\s\S]*?\r?\n```(?=\r?\n|$)/gu, ' ');
  if (!/<(?:story-ui|a2ui)(?=[\s/>])/iu.test(raw)) return raw;
  let out = '';
  let cursor = 0;
  for (const block of rawStoryUiRanges(raw, markdownCodeRanges(raw))) {
    if (!block.closed || block.tag === 'uimori-ui') continue;
    out += raw.slice(cursor, block.start) + ' ';
    cursor = block.end;
  }
  return out + raw.slice(cursor);
}

// Custom views and native media must not interpret code examples or nested UI.
// Opening substitution historically only protects completed story-ui/a2ui tags.
export function protectedProseRanges(text: string, mode: 'prose' | 'opening' = 'prose'): Range[] {
  const code = markdownCodeRanges(text);
  const blocks = rawStoryUiRanges(text, code);
  if (!blocks.length) return code;
  const ranges: Range[] = [...code];
  for (const { tag, start, end, closed } of blocks) {
    if (mode === 'opening' && (!closed || tag === 'uimori-ui')) continue;
    ranges.push([start, end]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Range[] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (!last || last[1] < range[0]) merged.push(range);
    else if (last[1] < range[1]) merged[merged.length - 1] = [last[0], range[1]];
  }
  return merged;
}
