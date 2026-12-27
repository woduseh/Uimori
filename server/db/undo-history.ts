import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import {
  compressAgainstNewer,
  migrateWorkFrame,
  encodeUndoModel,
  encodeWorkHistory,
  parseUndoModel,
  UNDO_BLOCK_SIZE,
  UndoFrame,
} from './undo-codec.ts';

export const RESOURCE_UNDO_STACK_LIMIT = 25;
export type StoredUndo = { seq: number; savedRevision: number; model: UndoFrame | string };

// Newest first. Only decoded frames of the current block can stay reachable.
export function* readUndoRows(rows: Iterable<Record<string, SQLOutputValue>>) {
  let newer: UndoFrame | undefined;
  for (const { seq, model } of rows) {
    newer = model instanceof Uint8Array ? new UndoFrame(model, newer) : undefined;
    yield { seq: Number(seq), model: newer ?? String(model) };
  }
}

export function readUndoTop(db: DatabaseSync, kind: string, id: string): StoredUndo | undefined {
  const row = db
    .prepare(
      'SELECT seq,saved_revision,model FROM resource_undo_entries WHERE kind=? AND id=? ORDER BY seq DESC LIMIT 1'
    )
    .get(kind, id);
  if (!row) return;
  return {
    seq: Number(row.seq),
    savedRevision: Number(row.saved_revision),
    model: row.model instanceof Uint8Array ? new UndoFrame(row.model) : String(row.model),
  };
}

export function appendUndo(
  db: DatabaseSync,
  kind: string,
  id: string,
  savedRevision: number,
  payload: unknown
) {
  const dropped: unknown[] = [];
  const top = db
    .prepare(
      'SELECT seq,saved_revision FROM resource_undo_entries WHERE kind=? AND id=? ORDER BY seq DESC LIMIT 1'
    )
    .get(kind, id);
  let seq = Number(top?.seq ?? 0) + 1;
  if (top && Number(top.saved_revision) !== savedRevision - 1) {
    const rows = db.prepare(
      'SELECT seq,model FROM resource_undo_entries WHERE kind=? AND id=? ORDER BY seq DESC'
    );
    for (const { model } of readUndoRows(rows.iterate(kind, id)))
      dropped.push(parseUndoModel(model));
    db.prepare('DELETE FROM resource_undo_entries WHERE kind=? AND id=?').run(kind, id);
    seq = 1;
  }
  const json = JSON.stringify(payload);
  const { encoded, bytes } =
    kind === 'content'
      ? encodeWorkHistory(json)
      : { encoded: encodeUndoModel(json), bytes: undefined };
  if (bytes && seq > 1 && (seq - 1) % UNDO_BLOCK_SIZE !== 0) {
    const previous = readUndoTop(db, kind, id);
    if (previous?.model instanceof UndoFrame) {
      const smaller = compressAgainstNewer(
        previous.seq,
        previous.model.bytes,
        previous.model.encoded.length,
        bytes
      );
      if (smaller)
        db.prepare('UPDATE resource_undo_entries SET model=? WHERE kind=? AND id=? AND seq=?').run(
          smaller,
          kind,
          id,
          previous.seq
        );
    }
  }
  db.prepare(
    'INSERT INTO resource_undo_entries(kind,id,seq,saved_revision,model) VALUES(?,?,?,?,?)'
  ).run(kind, id, seq, savedRevision, encoded);
  // Locate the expiry boundary by count, even for older stacks with gaps.
  const expired = db
    .prepare(
      'SELECT seq FROM resource_undo_entries WHERE kind=? AND id=? ORDER BY seq DESC LIMIT 1 OFFSET ?'
    )
    .get(kind, id, RESOURCE_UNDO_STACK_LIMIT);
  if (expired) {
    const end = Number(expired.seq);
    const anchor = Math.ceil(end / UNDO_BLOCK_SIZE) * UNDO_BLOCK_SIZE;
    const tail = db.prepare(
      'SELECT seq,model FROM resource_undo_entries WHERE kind=? AND id=? AND seq<=? ORDER BY seq DESC'
    );
    for (const row of readUndoRows(tail.iterate(kind, id, anchor))) {
      if (row.seq <= end) dropped.push(parseUndoModel(row.model));
    }
    db.prepare('DELETE FROM resource_undo_entries WHERE kind=? AND id=? AND seq<=?').run(
      kind,
      id,
      end
    );
  }
  return dropped;
}

export function removeUndoTop(
  db: DatabaseSync,
  kind: string,
  id: string,
  savedRevision: number,
  top: StoredUndo
) {
  // Promote the next entry in the same transaction. Its exact original
  // bytes are also the dictionary for the next older entry, so never reserialize.
  db.prepare('DELETE FROM resource_undo_entries WHERE kind=? AND id=? AND seq=?').run(
    kind,
    id,
    top.seq
  );
  const next = db
    .prepare(
      'SELECT seq,model FROM resource_undo_entries WHERE kind=? AND id=? ORDER BY seq DESC LIMIT 1'
    )
    .get(kind, id);
  if (!next) return;
  const frame =
    next.model instanceof Uint8Array
      ? new UndoFrame(next.model, top.model instanceof UndoFrame ? top.model : undefined)
      : null;
  if (frame?.relative) {
    db.prepare(
      'UPDATE resource_undo_entries SET saved_revision=?,model=? WHERE kind=? AND id=? AND seq=?'
    ).run(savedRevision, frame.standalone(), kind, id, next.seq);
  } else {
    db.prepare(
      'UPDATE resource_undo_entries SET saved_revision=? WHERE kind=? AND id=? AND seq=?'
    ).run(savedRevision, kind, id, next.seq);
  }
}

export function migrateWorkHistory(db: DatabaseSync) {
  // Do not load all manuscripts or mutate a cursor as it scans the table.
  const keys = db
    .prepare("SELECT id,seq FROM resource_undo_entries WHERE kind='content' ORDER BY id,seq DESC")
    .all();
  const read = db.prepare(
    "SELECT model FROM resource_undo_entries WHERE kind='content' AND id=? AND seq=?"
  );
  const replace = db.prepare(
    "UPDATE resource_undo_entries SET model=? WHERE kind='content' AND id=? AND seq=?"
  );
  let newer: UndoFrame | undefined;
  let lastId: SQLOutputValue | undefined;
  let lastSeq = 0;
  for (const { id, seq } of keys) {
    if (id !== lastId || lastSeq !== Number(seq) + 1) newer = undefined;
    lastId = id;
    lastSeq = Number(seq);
    const value = read.get(id, seq)?.model;
    newer = typeof value === 'string' ? migrateWorkFrame(lastSeq, value, newer) : undefined;
    if (newer) replace.run(newer.encoded, id, seq);
  }
}
