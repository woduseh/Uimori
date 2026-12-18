import { randomUUID } from 'node:crypto';
import { validateAuthorNote, visibleAuthorNotes, type AuthorNote } from '../../core/notes.js';
import { sourceHash, type SourceScope } from '../../core/source-history.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import {
  captureSceneCheckpointInTransaction,
  ROOT_SCENE_CHECKPOINT_ID,
} from '../chat/scene-tree.js';
import type { Store } from '../store.js';
import { AppError } from '../app-errors.js';

type Row = Record<string, any>;
export class StoryNotes {
  readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }
  get db() {
    return this.store.db;
  }
  scope(chatId: string, headRevision: string | null): SourceScope {
    this.store.chat(chatId);
    const history = this.store.history(headRevision);
    if (history.some((item) => this.store.sourceMetadata(item.revision).chatId !== chatId))
      throw new HttpError(400, 'Note source outside chat');
    return { chatId, history };
  }
  revision(chatId: string): number {
    this.store.chat(chatId);
    return Number(
      (
        this.db.prepare('SELECT revision FROM chat_author_notes WHERE chat_id=?').get(chatId) as
          | Row
          | undefined
      )?.revision ?? 0
    );
  }
  private storedNotes(chatId: string): AuthorNote[] {
    const row = this.db
      .prepare('SELECT notes FROM chat_author_notes WHERE chat_id=?')
      .get(chatId) as Row | undefined;
    if (!row) return [];
    const parsed = JSON.parse(String(row.notes));
    return Array.isArray(parsed) ? (parsed as AuthorNote[]) : [];
  }
  entries(scope: SourceScope): AuthorNote[] {
    return visibleAuthorNotes(scope, this.storedNotes(scope.chatId)).filter(
      (note) => !note.retired
    );
  }
  canonHash(scope: SourceScope): string {
    return sourceHash(JSON.stringify(this.entries(scope).sort((a, b) => a.id.localeCompare(b.id))));
  }
  write(chatId: string, value: unknown): { note: AuthorNote; revision: number } {
    const body = record(value);
    fields(body, [
      'text',
      'author',
      'expectedRevision',
      'idempotencyKey',
      'replacesId',
      'retired',
      'expectedHeadRevision',
      'atRevision',
      'kind',
      'origin',
    ]);
    const expectedRevision = number(body.expectedRevision, 'notes revision', 0);
    if (body.idempotencyKey !== undefined) text(body.idempotencyKey, 'request key', 120);
    if (body.retired !== undefined && body.retired !== true)
      throw new HttpError(400, 'Invalid note retirement');
    const content = body.retired ? '' : text(body.text, 'note text', 32000);
    const author = text(body.author, 'note author', 200);
    const replacesId =
      body.replacesId === undefined ? undefined : text(body.replacesId, 'note ID', 100);
    const hasExplicitAtRevision =
      Object.hasOwn(body, 'atRevision') && body.atRevision !== undefined;
    const explicitAtRevision = hasExplicitAtRevision
      ? body.atRevision === null
        ? null
        : text(body.atRevision, 'note anchor revision', 100)
      : undefined;
    if (body.retired && !replacesId) throw new HttpError(400, 'Retirement requires a note');
    return this.store.transaction(() => {
      if (this.revision(chatId) !== expectedRevision) throw new AppError(409, 'REVISION_CONFLICT');
      const chat = this.store.chat(chatId);
      if (body.expectedHeadRevision !== chat.headRevision)
        throw new AppError(409, 'REVISION_CONFLICT');
      const scope = this.scope(chatId, chat.headRevision);
      const previousNote = replacesId
        ? (this.entries(scope).find((note) => note.id === replacesId) ??
          this.storedNotes(chatId).find((note) => note.id === replacesId && !note.retired))
        : undefined;
      if (replacesId && !previousNote)
        throw new HttpError(409, 'Note no longer available in this chat');
      const anchor = scope.history.at(-1);
      let atRevision: string | null;
      let atHash: string | null;
      let validationScope = scope;
      if (explicitAtRevision !== undefined && !body.retired) {
        if (explicitAtRevision === null) {
          atRevision = null;
          atHash = null;
        } else {
          let targetMeta: { chatId: string };
          try {
            targetMeta = this.store.sourceMetadata(explicitAtRevision);
          } catch {
            throw new HttpError(404, 'Anchor scene not found in this chat');
          }
          if (targetMeta.chatId !== chatId) {
            throw new HttpError(400, 'Note source outside chat');
          }
          const targetSource = this.store.source(explicitAtRevision);
          atRevision = targetSource.id;
          atHash = targetSource.hash;
          validationScope = this.scope(chatId, targetSource.id);
        }
      } else {
        atRevision =
          previousNote && !body.retired ? previousNote.atRevision : (anchor?.revision ?? null);
        atHash =
          previousNote && !body.retired
            ? previousNote.atHash
            : anchor
              ? sourceHash(anchor.text)
              : null;
        if (atRevision && !scope.history.some((item) => item.revision === atRevision)) {
          validationScope = this.scope(chatId, atRevision);
        }
      }
      let note: AuthorNote;
      try {
        note = validateAuthorNote(
          {
            id: randomUUID(),
            chatId,
            atRevision,
            atHash,
            kind: body.kind === undefined ? 'author-note' : body.kind,
            ...(body.origin !== undefined ? { origin: body.origin } : {}),
            text: content,
            declaration: { author, text: content },
            ...(body.retired ? { retired: true } : {}),
          },
          validationScope
        );
      } catch {
        throw new HttpError(400, 'Invalid note kind or origin');
      }
      const existing = this.storedNotes(chatId);
      const nextNotes = replacesId
        ? body.retired
          ? existing.filter((item) => item.id !== replacesId)
          : existing.map((item) => (item.id === replacesId ? note : item))
        : [...existing, note];
      const result = { note, revision: expectedRevision + 1 };
      this.db
        .prepare(
          `INSERT INTO chat_author_notes(chat_id,revision,notes,updated_at) VALUES(?,?,?,?)
           ON CONFLICT(chat_id) DO UPDATE SET revision=excluded.revision,notes=excluded.notes,updated_at=excluded.updated_at`
        )
        .run(chatId, result.revision, JSON.stringify(nextNotes), new Date().toISOString());
      captureSceneCheckpointInTransaction(
        this.store,
        chatId,
        chat.headRevision ?? ROOT_SCENE_CHECKPOINT_ID
      );
      this.store.event(chatId, 'context.notes.updated', note.id);
      return result;
    });
  }
}
