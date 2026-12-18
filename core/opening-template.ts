import { expandMustacheTemplate, type CustomViewRenderContext } from './custom-views.js';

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

  // Also protect <a2ui>...</a2ui> Story UI blocks so expressions inside them stay untouched.
  const a2uiRe = /<a2ui\b[^>]*>[\s\S]*?<\/a2ui>/giu;
  for (let m = a2uiRe.exec(text); m; m = a2uiRe.exec(text)) {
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
  workControls?: Readonly<Record<string, unknown>> | null;
  workState?: Readonly<Record<string, unknown>> | null;
  meta?: CustomViewRenderContext['meta'];
  extraVars?: Readonly<Record<string, unknown>>;
};

const OPENING_TEMPLATE_TOKEN_RE =
  /\{\{(?!\s*(?:img|bgm|sfx)::)\s*(?:#if\b|#unless\b|#each\b|else\b|\/(?:if|unless|each)\b|user\b|controls\.|state\.|meta\.)/u;

const KNOWN_OPENING_EXPR_RE =
  /^(?:#if\b|#unless\b|#each\b|else(?:\s+if\b)?|\/(?:if|unless|each)$|user$|controls\.[A-Za-z0-9_.-]+$|state\.[A-Za-z0-9_.-]+$|meta\.[A-Za-z0-9_.-]+$|this(?:\.[A-Za-z0-9_.-]+)?$|\.\.\/[A-Za-z0-9_./-]+$|@(?:index|number|first|last|key)$)/u;

/**
 * Expands lightweight opening template constructs (`{{user}}`, `{{controls.*}}`, `{{state.*}}`,
 * `{{meta.*}}`, and nested `{{#if}}`/`{{#unless}}`/`{{#each}}`) into clean markdown prose
 * while preserving `{{img::...}}`, `{{bgm::...}}`, `{{sfx::...}}`, unknown/Risu CBS tokens
 * (such as `{{char}}` or `{{getvar::...}}`), `<a2ui>` blocks, `<ui:tag>`, and code spans.
 */
export function renderNativeOpeningTemplate(
  textMd: string,
  ctx: NativeOpeningTemplateContext = {}
): string {
  if (!textMd || !textMd.includes('{{') || !OPENING_TEMPLATE_TOKEN_RE.test(textMd)) {
    return textMd;
  }

  const protectedRanges = computeProtectedRanges(textMd);
  const renderCtx: CustomViewRenderContext = {
    workControls: ctx.workControls ?? null,
    workState: ctx.workState ?? null,
    meta: {
      ...ctx.meta,
      userName: ctx.userName ?? ctx.meta?.userName ?? 'User',
    },
    ...(ctx.extraVars ? { extraVars: ctx.extraVars } : {}),
  };

  // 1. Mask code blocks/spans and <a2ui> blocks so template logic never touches them.
  const placeholders: { token: string; raw: string }[] = [];
  let masked = '';
  let cursor = 0;
  for (const [start, end] of protectedRanges) {
    if (start < cursor) continue;
    masked += textMd.slice(cursor, start);
    const token = `\uE000OPEN_RAW_${placeholders.length}\uE001`;
    placeholders.push({ token, raw: textMd.slice(start, end) });
    masked += token;
    cursor = end;
  }
  masked += textMd.slice(cursor);

  // 2. Mask unknown/Risu CBS mustache tokens (e.g. {{char}}, {{getvar::gold}}) so they stay literal.
  masked = masked.replace(/\{\{([^{}]+)\}\}/gu, (full, inner: string) => {
    const trimmed = inner.trim();
    if (/^(?:img|bgm|sfx)::/iu.test(trimmed)) return full;
    if (KNOWN_OPENING_EXPR_RE.test(trimmed)) return full;
    if (ctx.extraVars && Object.hasOwn(ctx.extraVars, trimmed)) return full;
    const token = `\uE000OPEN_RAW_${placeholders.length}\uE001`;
    placeholders.push({ token, raw: full });
    return token;
  });

  let expanded = expandMustacheTemplate(masked, renderCtx, {
    escapeHtml: false,
    preserveMediaTokens: true,
  });
  for (const { token, raw } of placeholders) {
    expanded = expanded.replaceAll(token, raw);
  }
  return expanded;
}
