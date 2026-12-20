type Range = readonly [number, number];

function computeProtectedRanges(text: string): Range[] {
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

  const storyUiRe = /<(story-ui|a2ui)\b[^>]*>[\s\S]*?<\/\1\s*>/giu;
  for (let m = storyUiRe.exec(text); m; m = storyUiRe.exec(text)) {
    ranges.push([m.index, m.index + m[0].length]);
  }

  const blockRanges = [...ranges];
  const inBlock = (pos: number) => blockRanges.find(([s, e]) => pos >= s && pos < e);
  let pos = 0;
  while (pos < text.length) {
    const blk = inBlock(pos);
    if (blk) {
      pos = blk[1];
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
    const tickLen = pos - start;
    let scan = pos;
    while (scan < text.length) {
      if (inBlock(scan) || /^\r?\n[ \t]*\r?\n/u.test(text.slice(scan))) break;
      if (text[scan] !== '`') {
        scan++;
        continue;
      }
      const endStart = scan;
      while (text[scan] === '`') scan++;
      if (scan - endStart === tickLen) {
        ranges.push([start, scan]);
        pos = scan;
        break;
      }
    }
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return ranges;
}

export type NativeOpeningTemplateContext = {
  userName?: string;
};

const USER_TOKEN_RE = /\{\{\s*user\s*\}\}/gu;

/**
 * Lightweight fallback substitution for openings without a `renderOpening` script hook:
 * replaces only `{{user}}` outside fenced code blocks, inline code spans, and `<a2ui>` blocks.
 * Dynamic/conditional opening composition belongs in the work's `renderOpening(ctx)` script hook.
 */
export function renderNativeOpeningTemplate(
  textMd: string,
  ctx: NativeOpeningTemplateContext = {}
): string {
  if (!textMd || !USER_TOKEN_RE.test(textMd)) {
    USER_TOKEN_RE.lastIndex = 0;
    return textMd;
  }
  USER_TOKEN_RE.lastIndex = 0;
  const userName = ctx.userName ?? 'User';
  const protectedRanges = computeProtectedRanges(textMd);
  if (protectedRanges.length === 0) {
    return textMd.replace(USER_TOKEN_RE, () => userName);
  }

  let out = '';
  let cursor = 0;
  for (const [start, end] of protectedRanges) {
    if (start < cursor) continue;
    out += textMd.slice(cursor, start).replace(USER_TOKEN_RE, () => userName);
    out += textMd.slice(start, end);
    cursor = end;
  }
  out += textMd.slice(cursor).replace(USER_TOKEN_RE, () => userName);
  return out;
}
