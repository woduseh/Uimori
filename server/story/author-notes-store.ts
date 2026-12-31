import type { Store } from '../store.js';
import type { UserNotesSnapshot, UserNotesDetail } from '../../core/user-notes.js';
import type { RunSnapshot } from '../../core/types.js';
import { StoryNotes } from './story-notes.js';

export class AuthorNotesStore {
  readonly notes: StoryNotes;
  readonly store: Store;
  constructor(store: Store) {
    this.store = store;
    this.notes = new StoryNotes(store);
  }
  get db() {
    return this.store.db;
  }
  prepare(snapshot: RunSnapshot): UserNotesSnapshot | undefined {
    this.store.chat(snapshot.chatId);
    const scope = { chatId: snapshot.chatId, history: snapshot.history },
      notes = this.notes.entries(scope);
    return notes.length
      ? {
          canonHash: this.notes.canonHash(scope),
          notes,
        }
      : undefined;
  }
  prepareRunInTransaction(snapshot: RunSnapshot): RunSnapshot {
    const story = this.prepare(snapshot);
    return story ? { ...snapshot, story } : snapshot;
  }
  detail(chatId: string): UserNotesDetail {
    const scope = this.notes.scope(chatId, this.store.chat(chatId).headRevision);
    return {
      notes: this.notes.entries(scope),
      notesRevision: this.notes.revision(chatId),
    };
  }
}
