/**
 * @deprecated Legacy branch-scoped user notes (`chat_author_notes`) are scheduled for removal in v2.0.
 * Retain 1.x read/edit/retire and backup compatibility only; do not add new features or couplings.
 * Use `ChatProfile.authorNote` for chat-wide writing guidance and the narrative ledger for branch-scoped facts/epistemics/threads.
 */
import { validateSourceHistory, type SourceScope } from './source-history.js';

/** @deprecated Scheduled for removal in v2.0. */
export const USER_NOTES_GUIDANCE =
  'author-note records are direct author guidance overriding summaries (not automatic character knowledge); imported-memory records are background reference.';

/** @deprecated Scheduled for removal in v2.0. */
export type ImportedMemoryOrigin = { fileHash: string; entryId: string; title: string };
// chat_author_notes에는 사용자 메모(kind: 'author-note')와 가져온 기억을 저장하며, 작가 노트는 ChatProfile.authorNote에 둔다.
/** @deprecated Scheduled for removal in v2.0. Use `ChatProfile.authorNote` or the narrative ledger instead. */
export type UserNote = {
  id: string;
  chatId: string;
  atRevision: string | null;
  atHash: string | null;
  text: string;
  declaration: { author: string; text: string };
  retired?: true;
} & (
  | { kind: 'author-note'; origin?: never }
  | { kind: 'imported-memory'; origin: ImportedMemoryOrigin }
);

/** @deprecated Scheduled for removal in v2.0. */
export type UserNotesSnapshot = {
  canonHash: string;
  notes: UserNote[];
};
/** @deprecated Scheduled for removal in v2.0. */
export type UserNotesDetail = { notes: UserNote[]; notesRevision: number };

/** @deprecated Scheduled for removal in v2.0. */
export function modelUserNotes(notes: readonly UserNote[]) {
  return notes.map(({ declaration, ...note }) => ({
    ...note,
    ...(note.origin ? { origin: { ...note.origin } } : {}),
    declaration: { author: declaration.author },
  }));
}

/** @deprecated Scheduled for removal in v2.0. */
export function validateUserNote(value: unknown, scope: SourceScope): UserNote {
  const fail = (): never => {
    throw new Error('STORY_NOTE_INVALID');
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const note = value as UserNote;
  if (
    Object.keys(note).some(
      (key) =>
        ![
          'id',
          'chatId',
          'atRevision',
          'atHash',
          'text',
          'kind',
          'declaration',
          'retired',
          'origin',
        ].includes(key)
    ) ||
    !['author-note', 'imported-memory'].includes(note.kind) ||
    note.chatId !== scope.chatId ||
    typeof note.id !== 'string' ||
    !note.id.trim() ||
    typeof note.text !== 'string' ||
    (!note.retired && !note.text.trim()) ||
    note.text.length > 32000 ||
    (note.retired !== undefined && note.retired !== true)
  )
    return fail();
  if (note.kind === 'imported-memory') {
    const origin = note.origin;
    if (
      !origin ||
      typeof origin !== 'object' ||
      Array.isArray(origin) ||
      Object.keys(origin).some((key) => !['fileHash', 'entryId', 'title'].includes(key)) ||
      typeof origin.fileHash !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(origin.fileHash) ||
      typeof origin.entryId !== 'string' ||
      !origin.entryId.trim() ||
      origin.entryId.length > 200 ||
      typeof origin.title !== 'string' ||
      !origin.title.trim() ||
      origin.title.length > 200
    )
      return fail();
  } else if (note.origin !== undefined) return fail();
  if (
    !note.declaration ||
    Object.keys(note.declaration).some((key) => !['author', 'text'].includes(key)) ||
    typeof note.declaration.author !== 'string' ||
    !note.declaration.author.trim() ||
    note.declaration.author.length > 200 ||
    note.declaration.text !== note.text
  )
    return fail();
  const history = validateSourceHistory(scope);
  if (
    !(note.atRevision === null && note.atHash === null) &&
    !history.some((item) => item.revision === note.atRevision)
  )
    return fail();
  return structuredClone(note);
}
/** @deprecated Scheduled for removal in v2.0. */
export function visibleUserNotes(scope: SourceScope, notes: readonly UserNote[]) {
  validateSourceHistory(scope);
  return notes.flatMap((note) => {
    try {
      return [validateUserNote(note, scope)];
    } catch {
      return [];
    }
  });
}
