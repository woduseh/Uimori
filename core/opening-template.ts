import { protectedProseRanges } from './story-ui-ranges.js';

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
  const protectedRanges = protectedProseRanges(textMd, 'opening');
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
