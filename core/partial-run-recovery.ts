import { scanStoryUi, type StoryUiMessage } from '#story-ui/scan';
import { stripIncompleteMarkupTail } from './translation-continuation.js';
import type { Run, RunSnapshot } from './types.js';

const neverCompiled = (_value: unknown): _value is StoryUiMessage[] => false;

export function sanitizePartialStoryText(raw: string): string {
  let text = raw.replace(/\r\n?/gu, '\n');
  if (text.includes('<a2ui>') || text.includes('```uimori-ui')) {
    const segments = scanStoryUi(text, neverCompiled);
    const pending = segments.at(-1);
    if (pending?.kind === 'pending') {
      text = text.slice(0, pending.start);
    }
  }
  text = stripIncompleteMarkupTail(text);
  return text.trimEnd();
}

export function canAcceptPartialRun(
  run: Pick<Run, 'status' | 'sourceRevision' | 'partialText'> & {
    snapshot?: Pick<RunSnapshot, 'invalidatedBySceneDeletion'>;
  }
): boolean {
  return (
    (run.status === 'refused' || run.status === 'partial') &&
    !run.sourceRevision &&
    !run.snapshot?.invalidatedBySceneDeletion &&
    typeof run.partialText === 'string' &&
    sanitizePartialStoryText(run.partialText).length > 0
  );
}
