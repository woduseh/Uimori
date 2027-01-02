import { HelperToolError } from '../app-errors.js';
import { fields, record, text } from '../request-validation.js';
import type { Store } from '../store.js';

export function readHelperUserNotes(store: Store, chatId: string, value: unknown = {}) {
  const args = record(value);
  fields(args, ['atSourceId']);
  const chat = store.chat(chatId);
  let notesHeadRevision: string | null = chat.headRevision;
  if (args.atSourceId !== undefined) {
    if (args.atSourceId === null) {
      notesHeadRevision = null;
    } else {
      const sid = text(args.atSourceId, 'atSourceId', 100);
      let owned = false;
      try {
        owned = store.sourceMetadata(sid).chatId === chatId;
      } catch {
        owned = false;
      }
      if (!owned) {
        throw new HelperToolError(
          404,
          'SCENE_NOT_IN_CHAT',
          'Find the scene id with chat_manage action=read or story_edit action=branch_tree.'
        );
      }
      notesHeadRevision = sid;
    }
  }
  const target = args.atSourceId !== undefined ? { atSourceId: notesHeadRevision } : {};
  if (notesHeadRevision === chat.headRevision)
    return { headRevision: chat.headRevision, ...target, ...store.userNotes.detail(chatId) };
  return {
    headRevision: chat.headRevision,
    notesRevision: store.userNotes.revision(chatId),
    ...target,
    notes: store.userNotes.branchEntries(
      {
        chatId,
        history: store.history(notesHeadRevision),
      },
      chat.headRevision
    ),
  };
}
