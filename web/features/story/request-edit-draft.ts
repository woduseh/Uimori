import type { Source } from '../../../core/types.js';
import { draftValue } from '../../lib/draft-recovery.js';
import { tryParseJson } from '../../lib/json.js';
import {
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import {
  removePersistentDraft,
  storageKeys,
  writePersistentDraft,
} from '../../lib/storage-keys.js';

export type RequestDraft = { text: string; expectedRevision: number | null };

export function requestEditDraft(runId: string, source?: Source) {
  const sessionKey = source
    ? storageKeys.requestContextEdit(runId)
    : storageKeys.requestEdit(runId);
  const key = source && storageKeys.textDraft(source.id, 'request');
  return {
    key,
    read(request: string): RequestDraft {
      if (key && source) {
        const saved = tryParseJson(draftValue(key), null) as
          | (Partial<RequestDraft> & { chatId?: string })
          | null;
        if (
          saved?.chatId === source.chatId &&
          typeof saved.text === 'string' &&
          (saved.expectedRevision === null ||
            (typeof saved.expectedRevision === 'number' &&
              Number.isSafeInteger(saved.expectedRevision) &&
              saved.expectedRevision >= 0))
        )
          return { text: saved.text, expectedRevision: saved.expectedRevision };
      }
      const previous = readOptionalStorage('session', sessionKey);
      // A legacy plain-text draft has no trustworthy editing revision.
      return {
        text: previous ?? request,
        expectedRevision:
          previous !== null && previous !== request ? null : (source?.sceneContext?.revision ?? 0),
      };
    },
    write(value: RequestDraft) {
      if (!source || !key) return writeOptionalStorage('session', sessionKey, value.text);
      writePersistentDraft(key, JSON.stringify({ ...value, chatId: source.chatId }));
      return true;
    },
    clear() {
      if (key) removePersistentDraft(key);
      removeOptionalStorage('session', sessionKey);
    },
  };
}
