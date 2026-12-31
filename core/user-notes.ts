import type { UserNote } from './notes.js';

export type UserNotesSnapshot = {
  canonHash: string;
  notes: UserNote[];
};
export type UserNotesDetail = { notes: UserNote[]; notesRevision: number };
