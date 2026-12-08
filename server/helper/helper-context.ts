import { HttpError, fields, record } from '../request-validation.js';
import type { Store } from '../store.js';

const CONTEXT_SECTIONS = ['summary', 'notes', 'storyGuide'] as const;

export function readHelperChatContext(store: Store, chatId: string, value: unknown = {}) {
  const args = record(value);
  fields(args, ['sections', 'includeCompacted']);
  if (
    args.sections !== undefined &&
    (!Array.isArray(args.sections) ||
      !args.sections.length ||
      args.sections.some((section) => !CONTEXT_SECTIONS.includes(section)))
  )
    throw new HttpError(400, `Invalid sections: use ${CONTEXT_SECTIONS.join(', ')}`);
  if (args.includeCompacted !== undefined && typeof args.includeCompacted !== 'boolean')
    throw new HttpError(400, 'Invalid includeCompacted');
  const sections = new Set<string>(args.sections ?? CONTEXT_SECTIONS);
  const current = store.context.current(chatId),
    checkpoint = current.checkpoint;
  const { revision, config, cards } = store.storyGuide.get(chatId);
  const brief = sections.has('storyGuide') ? store.storyGuide.detail(chatId).brief : null;
  return {
    ...(sections.has('storyGuide') ? { storyGuide: { revision, config, cards, brief } } : {}),
    scopeKey: current.scopeKey,
    activeRevision: current.activeRevision,
    notesRevision: current.notesRevision,
    headRevision: current.headRevision,
    ...(sections.has('summary')
      ? {
          checkpoint: checkpoint
            ? {
                id: checkpoint.id,
                revision: checkpoint.revision,
                hash: checkpoint.hash,
                origin: checkpoint.origin,
                plan: {
                  summary: checkpoint.plan.summary,
                  dependencyKey: checkpoint.plan.dependencyKey,
                  compactedScenes: checkpoint.plan.compacted.length,
                  ...(args.includeCompacted === true
                    ? { compacted: checkpoint.plan.compacted }
                    : {}),
                  recentSourceRevisions: checkpoint.plan.recentSourceRevisions,
                },
              }
            : null,
          usable: current.usable,
          invalidReason: current.invalidReason,
        }
      : {}),
    ...(sections.has('notes')
      ? {
          notes: store.story.notes.entries({
            chatId,
            history: store.history(current.headRevision),
          }),
        }
      : {}),
  };
}
