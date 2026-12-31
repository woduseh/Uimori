import { scanStoryUi } from '#story-ui/scan';
import { canRecoverMainJudgment, type MainJudgmentCandidate } from './main-judgment-recovery.js';
import {
  findCustomViewClose,
  incompleteLegacyUiStart,
  protectedProseRanges,
  rangeAt,
} from './story-ui-ranges.js';
import { stripIncompleteMarkupTail } from './translation-continuation.js';
import type { Run, RunSnapshot } from './types.js';

export const MIN_AUTO_PARTIAL_SALVAGE_CHARS = 40;

const TRAILING_INCOMPLETE_STORY_UI_FENCE = /(?:^|\n)```(?:uimori-ui?)[^\n]*$/u;
const TRAILING_NARRATIVE_WRITEBACK_RE = /\s*<narrative_writeback(?:\b[\s\S]*|$)/iu;

export function sanitizePartialStoryText(raw: string): string {
  let text = raw.replace(/\r\n?/gu, '\n');
  text = text.replace(TRAILING_NARRATIVE_WRITEBACK_RE, '');
  if (text.includes('<story-ui') || text.includes('<a2ui>') || text.includes('```uimori-ui')) {
    const segments = scanStoryUi(text, { streaming: true });
    const last = segments.at(-1);
    if (last?.kind === 'ui' && last.streaming) {
      text = text.slice(0, last.start);
    }
  }
  const legacyStart = incompleteLegacyUiStart(text);
  if (legacyStart >= 0) text = text.slice(0, legacyStart);
  const openCustomViewMatch = /<ui:([a-z][a-z0-9-]{0,31})\b(?:[^>"']|"[^"]*"|'[^']*')*>/giu;
  let excluded: ReturnType<typeof protectedProseRanges> | undefined;
  for (let m = openCustomViewMatch.exec(text); m; m = openCustomViewMatch.exec(text)) {
    if (m[0].endsWith('/>')) continue;
    excluded ??= protectedProseRanges(text);
    if (rangeAt(excluded, m.index)) continue;
    if (!findCustomViewClose(text, m[1]!, openCustomViewMatch.lastIndex, excluded, true)) {
      text = text.slice(0, m.index);
      break;
    }
  }
  text = text.replace(/<ui:[a-z0-9-]*(?:[^>"']|"[^"]*"|'[^']*')*(?:["'][^"']*)?$/iu, '');
  text = text.replace(TRAILING_INCOMPLETE_STORY_UI_FENCE, '');
  text = stripIncompleteMarkupTail(text);
  return text.trimEnd();
}

export function hasSubstantivePartialStoryText(raw: string | null | undefined): boolean {
  return (
    typeof raw === 'string' &&
    sanitizePartialStoryText(raw).trim().length >= MIN_AUTO_PARTIAL_SALVAGE_CHARS
  );
}

export function isJudgeRefusalRun(run: Pick<Run, 'status' | 'error'>): boolean {
  return run.status === 'refused' && run.error === 'MAIN_RESPONSE_REFUSED';
}

type RecoverableRun = MainJudgmentCandidate & {
  // Reader projections omit the full judgment snapshot and provide its eligibility instead.
  canRejudge?: boolean;
  snapshot?: Pick<RunSnapshot, 'invalidatedBySceneDeletion' | 'replacement'>;
};

export function canAcceptPartialRun(run: RecoverableRun): boolean {
  if (
    run.sourceRevision ||
    run.snapshot?.invalidatedBySceneDeletion ||
    typeof run.partialText !== 'string'
  )
    return false;
  if (run.status === 'failed' || run.status === 'interrupted')
    return !!run.partialText.trim() && (run.canRejudge ?? canRecoverMainJudgment(run));
  return (
    (run.status === 'refused' || run.status === 'partial' || run.status === 'cancelled') &&
    !(run.status === 'cancelled' && run.error?.includes('PROVIDER_UNCERTAIN')) &&
    sanitizePartialStoryText(run.partialText).length > 0
  );
}

export function canAcceptPartialRunAtHead(
  run: RecoverableRun & Pick<Run, 'parentRevision'>,
  head: {
    headRevision: string | null;
    headSourceHash?: string | null;
    hasActiveRun?: boolean;
  }
): boolean {
  if (!canAcceptPartialRun(run) || head.hasActiveRun) return false;
  const replacement = run.snapshot?.replacement;
  if (head.headRevision !== (replacement?.sourceRevision ?? run.parentRevision)) return false;
  if (
    replacement &&
    head.headSourceHash !== undefined &&
    head.headSourceHash !== replacement.sourceHash
  )
    return false;
  return true;
}
