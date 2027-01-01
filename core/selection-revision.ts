import { REVISION_CONTEXTS, type RevisionContext, type SelectionRevisionResult } from '#contracts';

export { REVISION_CONTEXTS, type RevisionContext, type SelectionRevisionResult };
export const NEARBY_CONTEXT_CHARS = 3000;

const splitsPair = (text: string, index: number) =>
  index > 0 &&
  index < text.length &&
  /[\uD800-\uDBFF]/u.test(text[index - 1]) &&
  /[\uDC00-\uDFFF]/u.test(text[index]);

export function validRevisionRange(text: string, start: number, end: number): boolean {
  return (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= 0 &&
    end > start &&
    end <= text.length &&
    !splitsPair(text, start) &&
    !splitsPair(text, end) &&
    Boolean(text.slice(start, end).trim())
  );
}

function nearbyBefore(text: string): string {
  if (text.length <= NEARBY_CONTEXT_CHARS) return text;
  const cut = text.length - NEARBY_CONTEXT_CHARS;
  const line = text.indexOf('\n', cut);
  if (line >= 0 && line < cut + NEARBY_CONTEXT_CHARS / 2)
    return text.slice(line + 1).replace(/^[\r\n]+/u, '');
  return text.slice(splitsPair(text, cut) ? cut + 1 : cut);
}

function nearbyAfter(text: string): string {
  if (text.length <= NEARBY_CONTEXT_CHARS) return text;
  const line = text.lastIndexOf('\n', NEARBY_CONTEXT_CHARS);
  if (line > NEARBY_CONTEXT_CHARS / 2) return text.slice(0, line).replace(/[\r\n]+$/u, '');
  return text.slice(
    0,
    splitsPair(text, NEARBY_CONTEXT_CHARS) ? NEARBY_CONTEXT_CHARS - 1 : NEARBY_CONTEXT_CHARS
  );
}

export function surroundingDraft(
  draft: string,
  start: number,
  end: number,
  context: RevisionContext
): { before: string; after: string; excerpt?: true } {
  const before = draft.slice(0, start);
  const after = draft.slice(end);
  if (context === 'scene') return { before, after };
  const near = { before: nearbyBefore(before), after: nearbyAfter(after) };
  return near.before === before && near.after === after ? near : { ...near, excerpt: true };
}

/** @deprecated Selection AI revision (`reviseSelection`) is scheduled for removal in v2.0. */
export const SELECTION_REVISION_CONTRACT =
  'Revise only the selected passage according to revisionInstruction and return the replacement text alone (no commentary or wrappers). Keep character names, meaning, viewpoint, tense, register, and markup consistent unless asked otherwise; use surrounding text only as context.';
