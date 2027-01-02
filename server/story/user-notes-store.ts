import { randomUUID } from 'node:crypto';
import {
  validateUserNote,
  visibleUserNotes,
  type UserNote,
  type UserNotesDetail,
  type UserNotesSnapshot,
} from '../../core/user-notes.js';
import { sourceHash, type SourceScope } from '../../core/source-history.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import {
  captureSceneCheckpointInTransaction,
  readSceneCheckpoint,
  resolveEffectiveSceneCheckpoint,
  ROOT_SCENE_CHECKPOINT_ID,
  writeSceneCheckpointRow,
} from '../chat/scene-tree.js';
import type { RunSnapshot } from '../../core/types.js';
import type { Store } from '../store.js';
import { AppError } from '../app-errors.js';

type Row = Record<string, any>;
const notesHash = (notes: UserNote[]) =>
  sourceHash(JSON.stringify(notes.toSorted((a, b) => a.id.localeCompare(b.id))));

/**
 * @deprecated Scheduled for removal in v2.0. Retained in 1.x for existing chats, checkpoints, and `.chat.uimori` backups only.
 * Do not add new features on top of `chat_author_notes`; use `ChatProfile.authorNote` or `NarrativeLedgerStore` instead.
 */
export class UserNotesStore {
  readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }
  get db() {
    return this.store.db;
  }
  prepare(snapshot: RunSnapshot): UserNotesSnapshot | undefined {
    this.store.chat(snapshot.chatId);
    const scope = { chatId: snapshot.chatId, history: snapshot.history },
      notes = this.entries(scope);
    return notes.length
      ? {
          canonHash: notesHash(notes),
          notes,
        }
      : undefined;
  }
  prepareRunInTransaction(snapshot: RunSnapshot): RunSnapshot {
    const story = this.prepare(snapshot);
    return story ? { ...snapshot, story } : snapshot;
  }
  detail(chatId: string): UserNotesDetail {
    const { headRevision } = this.store.chat(chatId);
    const saved = this.storedNotes(chatId);
    if (!saved.notes.length) return saved;
    return {
      notes: this.entries(this.scope(chatId, headRevision), saved.notes),
      notesRevision: saved.notesRevision,
    };
  }
  scope(chatId: string, headRevision: string | null): SourceScope {
    this.store.chat(chatId);
    const history = this.store.history(headRevision);
    if (history.length > 0) {
      const outside = this.store
        .stmt(
          'SELECT 1 FROM sources WHERE id IN (SELECT value FROM json_each(?)) AND chat_id != ? LIMIT 1'
        )
        .get(JSON.stringify(history.map((item) => item.revision)), chatId);
      if (outside) throw new HttpError(400, 'Note source outside chat');
    }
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
  private storedNotes(chatId: string): UserNotesDetail {
    const row = this.store
      .stmt('SELECT revision, notes FROM chat_author_notes WHERE chat_id=?')
      .get(chatId) as Row | undefined;
    if (!row) return { notes: [], notesRevision: 0 };
    const parsed = JSON.parse(String(row.notes));
    return {
      notes: Array.isArray(parsed) ? (parsed as UserNote[]) : [],
      notesRevision: Number(row.revision),
    };
  }
  entries(scope: SourceScope, notes = this.storedNotes(scope.chatId).notes): UserNote[] {
    return notes.length ? visibleUserNotes(scope, notes).filter((note) => !note.retired) : [];
  }
  branchEntries(scope: SourceScope, currentHead: string | null): UserNote[] {
    const target = scope.history.at(-1)?.revision ?? null;
    if (target === currentHead) return this.entries(scope);
    let saved = readSceneCheckpoint(
      this.store,
      scope.chatId,
      target ?? ROOT_SCENE_CHECKPOINT_ID
    )?.authorNotes;
    if (saved === undefined && target !== null) {
      saved = resolveEffectiveSceneCheckpoint(this.store, scope.chatId, target).checkpoint
        .authorNotes;
    }
    if (saved === undefined) return this.entries(scope);
    const notes: UserNote[] = saved ? JSON.parse(saved.notes) : [];
    return this.entries(scope, notes);
  }

  private inactiveAnchor(scope: SourceScope, noteId: string): string | undefined {
    // An ID-only edit can still target a note written off-head. Look it up at its
    // original anchor, never in an old snapshot of a note already edited or retired here.
    const row = this.db
      .prepare(
        `SELECT c.checkpoint_id AS id FROM scene_checkpoints c
       JOIN json_each(json_extract(c.body, '$.authorNotes.notes')) n
       WHERE c.chat_id=? AND json_extract(n.value, '$.id')=?
         AND json_extract(n.value, '$.atRevision')=c.checkpoint_id LIMIT 1`
      )
      .get(scope.chatId, noteId);
    if (typeof row?.id !== 'string' || scope.history.some((item) => item.revision === row.id))
      return;
    return row.id;
  }

  // Checkpoints contain independent snapshots. Apply only the anchored change, never
  // copy the current branch's other notes or overwrite versions edited on a sibling.
  private patchBranch(
    chatId: string,
    anchor: string | null,
    head: string | null,
    revision: number,
    updatedAt: string,
    patch: (notes: UserNote[]) => UserNote[]
  ) {
    const ids = this.db
      .prepare(
        `WITH RECURSIVE scenes AS MATERIALIZED (
          SELECT id, parent_revision FROM sources WHERE chat_id=?
        ), branch(id) AS (
          SELECT ?
          UNION
          SELECT s.id FROM scenes s JOIN branch b ON s.parent_revision IS b.id
        ) SELECT id FROM branch`
      )
      .all(chatId, anchor) as { id: string | null }[];
    for (const { id } of ids) {
      if (id === head) continue;
      const key = id ?? ROOT_SCENE_CHECKPOINT_ID;
      const checkpoint = readSceneCheckpoint(this.store, chatId, key);
      // A sparse descendant already inherits the patched snapshot from its parent.
      if (checkpoint?.authorNotes === undefined && id !== anchor) continue;
      const saved = checkpoint?.authorNotes;
      const notes: UserNote[] =
        saved === undefined
          ? this.branchEntries(this.scope(chatId, id), head)
          : saved
            ? JSON.parse(saved.notes)
            : [];
      const next = patch(notes);
      if (next === notes) continue;
      writeSceneCheckpointRow(this.store, chatId, key, {
        ...checkpoint,
        authorNotes: { revision, notes: JSON.stringify(next), updatedAt },
        capturedAt: updatedAt,
      });
    }
  }
  canonHash(scope: SourceScope): string {
    return notesHash(this.entries(scope));
  }
  write(chatId: string, value: unknown): { note: UserNote; revision: number } {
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
    const expectedRevision =
      body.expectedRevision === undefined
        ? undefined
        : number(body.expectedRevision, 'notes revision', 0);
    if (body.idempotencyKey !== undefined) text(body.idempotencyKey, 'request key', 120);
    if (body.retired !== undefined && body.retired !== true)
      throw new HttpError(400, 'Invalid note retirement');
    const content = body.retired ? '' : text(body.text, 'note text', 32000);
    const author = text(body.author, 'note author', 200);
    const replacesId =
      body.replacesId === undefined ? undefined : text(body.replacesId, 'note ID', 100);
    const hasExplicitAtRevision =
      Object.hasOwn(body, 'atRevision') && body.atRevision !== undefined;
    const requestedAnchor = hasExplicitAtRevision
      ? body.atRevision === null
        ? null
        : text(body.atRevision, 'note anchor revision', 100)
      : undefined;
    if (body.retired && !replacesId) throw new HttpError(400, 'Retirement requires a note');
    return this.store.transaction(() => {
      const currentRevision = this.revision(chatId);
      if (expectedRevision !== undefined && currentRevision !== expectedRevision)
        throw new AppError(409, 'REVISION_CONFLICT');
      const chat = this.store.chat(chatId);
      if (
        body.expectedHeadRevision !== undefined &&
        body.expectedHeadRevision !== chat.headRevision
      )
        throw new AppError(409, 'REVISION_CONFLICT');
      const scope = this.scope(chatId, chat.headRevision);
      const anchor = scope.history.at(-1);
      const existing = this.storedNotes(chatId).notes;
      const explicitAtRevision =
        requestedAnchor === undefined && replacesId && !existing.some((n) => n.id === replacesId)
          ? this.inactiveAnchor(scope, replacesId)
          : requestedAnchor;
      let atRevision: string | null = null;
      let atHash: string | null = null;
      let validationScope = scope;
      if (explicitAtRevision !== undefined) {
        if (explicitAtRevision === null) {
          validationScope = { chatId, history: [] };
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
      }
      const previousNote = replacesId
        ? (explicitAtRevision === undefined
            ? existing
            : this.branchEntries(validationScope, chat.headRevision)
          ).find((note) => note.id === replacesId && !note.retired)
        : undefined;
      if (replacesId && !previousNote)
        throw new HttpError(409, 'Note no longer available in this chat');
      if (explicitAtRevision === undefined) {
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
      let note: UserNote;
      try {
        note = validateUserNote(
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
      const patch = (notes: UserNote[]) => {
        if (!replacesId) return [...notes, note];
        if (!notes.some((item) => item.id === replacesId)) return notes;
        return body.retired
          ? notes.filter((item) => item.id !== replacesId)
          : notes.map((item) => (item.id === replacesId ? note : item));
      };
      const result = { note, revision: currentRevision + 1 };
      const updatedAt = new Date().toISOString();
      if (explicitAtRevision !== undefined) {
        this.patchBranch(
          chatId,
          explicitAtRevision,
          chat.headRevision,
          result.revision,
          updatedAt,
          patch
        );
      }
      const appliesToHead =
        explicitAtRevision == null ||
        scope.history.some((item) => item.revision === explicitAtRevision);
      const nextNotes = appliesToHead ? patch(existing) : existing;
      this.db
        .prepare(
          `INSERT INTO chat_author_notes(chat_id,revision,notes,updated_at) VALUES(?,?,?,?)
           ON CONFLICT(chat_id) DO UPDATE SET revision=excluded.revision,notes=excluded.notes,updated_at=excluded.updated_at`
        )
        .run(chatId, result.revision, JSON.stringify(nextNotes), updatedAt);
      if (appliesToHead) {
        captureSceneCheckpointInTransaction(
          this.store,
          chatId,
          chat.headRevision ?? ROOT_SCENE_CHECKPOINT_ID
        );
      }
      this.store.event(chatId, 'context.notes.updated', note.id);
      return result;
    });
  }
}
