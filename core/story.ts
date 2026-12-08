import type { AuthorNote } from './notes.js';

export type StorySnapshot = {
  canonHash: string;
  notes: AuthorNote[];
};
export type StoryDetail = { notes: AuthorNote[]; notesRevision: number };
