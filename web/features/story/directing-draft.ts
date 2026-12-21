import {
  EPISTEMIC_HOLDER_STATES,
  type EpistemicHolderState,
} from '../../../core/narrative-entities.js';
import type { AuthorNote, ImportedMemoryOrigin } from '../../../core/notes.js';
import type { WorkValues } from '../../../core/work-fields.js';
import { draftValue } from '../../lib/draft-recovery.js';
import { tryParseJson } from '../../lib/json.js';
import {
  removePersistentDraft,
  storageKeys,
  writePersistentDraft,
} from '../../lib/storage-keys.js';

export type DirectingDraftSection = 'author-note' | 'memory-notes' | 'work-controls' | 'narrative';

export type DirectingAuthorNoteDraft = {
  text: string;
  baseText: string;
};

export type DirectingMemoryNoteDraftItem = {
  originalId: string | null;
  revision: number;
  headRevision: string | null;
  initialText: string;
  text: string;
  author: string;
  kind: AuthorNote['kind'];
  origin?: ImportedMemoryOrigin;
};

export type DirectingMemoryNotesDraft = {
  draft: DirectingMemoryNoteDraftItem | null;
  retiring: DirectingMemoryNoteDraftItem | null;
};

export type DirectingWorkControlsDraft = {
  values: WorkValues;
  baseValues: WorkValues;
};

export type DirectingNarrativeDraft = {
  fact: {
    claimId: string;
    text: string;
  } | null;
  epistemic: {
    key: string;
    originalState: EpistemicHolderState;
    state: EpistemicHolderState;
    perceived: string;
    perceivedTouched: boolean;
  } | null;
  thread: {
    claimId: string;
    resolutionText: string;
  } | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isEpistemicHolderState(value: unknown): value is EpistemicHolderState {
  return (
    typeof value === 'string' && EPISTEMIC_HOLDER_STATES.includes(value as EpistemicHolderState)
  );
}

function parseMemoryNoteDraftItem(value: unknown): DirectingMemoryNoteDraftItem | null {
  if (!isRecord(value)) return null;
  if (
    (value.originalId !== null && typeof value.originalId !== 'string') ||
    typeof value.revision !== 'number' ||
    !Number.isFinite(value.revision) ||
    (value.headRevision !== null && typeof value.headRevision !== 'string') ||
    typeof value.initialText !== 'string' ||
    typeof value.text !== 'string' ||
    typeof value.author !== 'string' ||
    (value.kind !== 'author-note' && value.kind !== 'imported-memory')
  ) {
    return null;
  }
  const item: DirectingMemoryNoteDraftItem = {
    originalId: value.originalId,
    revision: value.revision,
    headRevision: value.headRevision,
    initialText: value.initialText,
    text: value.text,
    author: value.author,
    kind: value.kind,
  };
  if (isRecord(value.origin) && typeof value.origin.title === 'string') {
    item.origin = value.origin as ImportedMemoryOrigin;
  }
  return item;
}

export function directingDraftKey(chatId: string, section: DirectingDraftSection): string {
  return storageKeys.directingDraft(chatId, section);
}

export function readDirectingAuthorNoteDraft(chatId: string): DirectingAuthorNoteDraft | null {
  if (!chatId) return null;
  const parsed = tryParseJson(draftValue(directingDraftKey(chatId, 'author-note')), null);
  if (!isRecord(parsed) || parsed.chatId !== chatId) return null;
  if (typeof parsed.text !== 'string' || typeof parsed.baseText !== 'string') return null;
  return { text: parsed.text, baseText: parsed.baseText };
}

export function writeDirectingAuthorNoteDraft(chatId: string, draft: DirectingAuthorNoteDraft) {
  if (!chatId) return;
  writePersistentDraft(
    directingDraftKey(chatId, 'author-note'),
    JSON.stringify({ chatId, ...draft })
  );
}

export function clearDirectingAuthorNoteDraft(chatId: string) {
  if (!chatId) return;
  removePersistentDraft(directingDraftKey(chatId, 'author-note'));
}

export function readDirectingMemoryNotesDraft(chatId: string): DirectingMemoryNotesDraft | null {
  if (!chatId) return null;
  const parsed = tryParseJson(draftValue(directingDraftKey(chatId, 'memory-notes')), null);
  if (!isRecord(parsed) || parsed.chatId !== chatId) return null;
  const draft = parseMemoryNoteDraftItem(parsed.draft);
  const retiring = parseMemoryNoteDraftItem(parsed.retiring);
  if (!draft && !retiring) return null;
  return { draft, retiring };
}

export function writeDirectingMemoryNotesDraft(chatId: string, value: DirectingMemoryNotesDraft) {
  if (!chatId) return;
  if (!value.draft && !value.retiring) {
    clearDirectingMemoryNotesDraft(chatId);
    return;
  }
  writePersistentDraft(
    directingDraftKey(chatId, 'memory-notes'),
    JSON.stringify({ chatId, ...value })
  );
}

export function clearDirectingMemoryNotesDraft(chatId: string) {
  if (!chatId) return;
  removePersistentDraft(directingDraftKey(chatId, 'memory-notes'));
}

export function readDirectingWorkControlsDraft(chatId: string): DirectingWorkControlsDraft | null {
  if (!chatId) return null;
  const parsed = tryParseJson(draftValue(directingDraftKey(chatId, 'work-controls')), null);
  if (!isRecord(parsed) || parsed.chatId !== chatId) return null;
  if (!isRecord(parsed.values) || !isRecord(parsed.baseValues)) return null;
  return {
    values: structuredClone(parsed.values) as WorkValues,
    baseValues: structuredClone(parsed.baseValues) as WorkValues,
  };
}

export function writeDirectingWorkControlsDraft(chatId: string, draft: DirectingWorkControlsDraft) {
  if (!chatId) return;
  writePersistentDraft(
    directingDraftKey(chatId, 'work-controls'),
    JSON.stringify({ chatId, ...draft })
  );
}

export function clearDirectingWorkControlsDraft(chatId: string) {
  if (!chatId) return;
  removePersistentDraft(directingDraftKey(chatId, 'work-controls'));
}

export function readDirectingNarrativeDraft(chatId: string): DirectingNarrativeDraft | null {
  if (!chatId) return null;
  const parsed = tryParseJson(draftValue(directingDraftKey(chatId, 'narrative')), null);
  if (!isRecord(parsed) || parsed.chatId !== chatId) return null;

  const rawFact = parsed.fact;
  const fact =
    isRecord(rawFact) &&
    typeof rawFact.claimId === 'string' &&
    rawFact.claimId.length > 0 &&
    typeof rawFact.text === 'string'
      ? { claimId: rawFact.claimId, text: rawFact.text }
      : null;

  const rawEp = parsed.epistemic;
  const epistemic =
    isRecord(rawEp) &&
    typeof rawEp.key === 'string' &&
    rawEp.key.length > 0 &&
    isEpistemicHolderState(rawEp.originalState) &&
    isEpistemicHolderState(rawEp.state) &&
    typeof rawEp.perceived === 'string' &&
    typeof rawEp.perceivedTouched === 'boolean'
      ? {
          key: rawEp.key,
          originalState: rawEp.originalState,
          state: rawEp.state,
          perceived: rawEp.perceived,
          perceivedTouched: rawEp.perceivedTouched,
        }
      : null;

  const rawThread = parsed.thread;
  const thread =
    isRecord(rawThread) &&
    typeof rawThread.claimId === 'string' &&
    rawThread.claimId.length > 0 &&
    typeof rawThread.resolutionText === 'string'
      ? { claimId: rawThread.claimId, resolutionText: rawThread.resolutionText }
      : null;

  if (!fact && !epistemic && !thread) return null;
  return { fact, epistemic, thread };
}

export function writeDirectingNarrativeDraft(chatId: string, draft: DirectingNarrativeDraft) {
  if (!chatId) return;
  if (!draft.fact && !draft.epistemic && !draft.thread) {
    clearDirectingNarrativeDraft(chatId);
    return;
  }
  writePersistentDraft(
    directingDraftKey(chatId, 'narrative'),
    JSON.stringify({ chatId, ...draft })
  );
}

export function clearDirectingNarrativeDraft(chatId: string) {
  if (!chatId) return;
  removePersistentDraft(directingDraftKey(chatId, 'narrative'));
}

export function firstRestoredDirectingSection(
  chatId: string,
  hasWorkControls: boolean
): 'notes' | 'work' | 'narrative' | null {
  if (!chatId) return null;
  if (readDirectingAuthorNoteDraft(chatId) || readDirectingMemoryNotesDraft(chatId)) {
    return 'notes';
  }
  if (hasWorkControls && readDirectingWorkControlsDraft(chatId)) {
    return 'work';
  }
  if (readDirectingNarrativeDraft(chatId)) {
    return 'narrative';
  }
  return null;
}
