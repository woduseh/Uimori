import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ChatCopyState } from '../../core/chat-backup.js';
import { extractContinuitySummary } from '../../core/illustration-compiler.js';
import type { NovelAICharacterPrompt } from '../../core/novelai-settings.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import { captureSceneCheckpointInTransaction } from '../chat/scene-tree.js';
import type { Store } from '../store.js';
import { HelperToolError } from '../app-errors.js';

type RangeNote = { id: string; text: string; sourceIds: string[] };
type AutoContinuityState = {
  sourceId: string;
  summary: string;
  updatedAt: string;
};
type State = { revision: number; notes: RangeNote[]; autoState?: AutoContinuityState };
const noteMax = 8000;

function load(store: Store, chatId: string): State {
  const row = store.db
    .prepare('SELECT body FROM illustration_continuity WHERE chat_id=?')
    .get(chatId);
  return row ? JSON.parse(String(row.body)) : { revision: 0, notes: [] };
}

function write(store: Store, chatId: string, state: State) {
  store.db
    .prepare(
      'INSERT INTO illustration_continuity(chat_id,body) VALUES(?,?) ON CONFLICT(chat_id) DO UPDATE SET body=excluded.body'
    )
    .run(chatId, JSON.stringify(state));
}

const describe = (note: RangeNote) => ({
  id: note.id,
  text: note.text,
  fromSourceId: note.sourceIds[0],
  toSourceId: note.sourceIds.at(-1)!,
});

export function readIllustrationContinuity(
  store: Store,
  chatId: string,
  args: Record<string, unknown>
) {
  fields(args, ['sourceId']);
  store.chat(chatId);
  const sourceId = args.sourceId === undefined ? undefined : text(args.sourceId, 'scene ID', 100);
  if (sourceId && store.sourceMetadata(sourceId).chatId !== chatId)
    throw new HelperToolError(404, 'SCENE_NOT_FOUND', 'The scene is not in this chat.');
  const state = load(store, chatId);
  const notes = sourceId
    ? state.notes.filter((note) => note.sourceIds.includes(sourceId))
    : state.notes;
  return { chatId, revision: state.revision, notes: notes.map(describe) };
}

function isStrictAncestorSource(
  store: Store,
  chatId: string,
  ancestorId: string,
  targetId: string
): boolean {
  if (!ancestorId || !targetId || ancestorId === targetId) return false;
  return !!store.db
    .prepare(
      `WITH RECURSIVE ancestors(parent) AS (
        SELECT parent_revision FROM sources WHERE id=? AND chat_id=?
        UNION ALL
        SELECT s.parent_revision FROM ancestors a JOIN sources s ON s.id=a.parent WHERE a.parent IS NOT NULL AND s.chat_id=?
      )
      SELECT 1 FROM ancestors WHERE parent=? LIMIT 1`
    )
    .get(targetId, chatId, chatId, ancestorId);
}

export function sceneAppearanceNotes(
  store: Store,
  chatId: string,
  sourceId: string,
  autoCutoffSourceId?: string | null
): string[] {
  const state = load(store, chatId);
  const manual = state.notes
    .filter((note) => note.sourceIds.includes(sourceId))
    .map((note) => note.text);
  const allowAuto =
    Boolean(state.autoState?.summary) &&
    (autoCutoffSourceId === undefined
      ? isStrictAncestorSource(store, chatId, state.autoState!.sourceId, sourceId)
      : autoCutoffSourceId !== null &&
        (state.autoState!.sourceId === autoCutoffSourceId ||
          isStrictAncestorSource(store, chatId, state.autoState!.sourceId, autoCutoffSourceId)));
  if (allowAuto && state.autoState?.summary) {
    manual.push(
      `Previous cut sticky continuity (carry forward setting, time, weather, attire, and physical state unless current scene changes them; keep camera framing, gaze, and facial expressions fresh): ${state.autoState.summary}`
    );
  }
  return manual;
}

export function recordAutoIllustrationContinuity(
  store: Store,
  chatId: string,
  sourceId: string,
  promptText: string,
  caption: string,
  characters?: readonly NovelAICharacterPrompt[]
): void {
  const summary = extractContinuitySummary(promptText, caption, characters);
  if (!summary) return;
  const state = load(store, chatId);
  write(store, chatId, {
    ...state,
    autoState: {
      sourceId,
      summary,
      updatedAt: new Date().toISOString(),
    },
  });
  const head = store.chat(chatId).headRevision;
  if (head && head === sourceId) {
    captureSceneCheckpointInTransaction(store, chatId, head);
  }
}

export function saveIllustrationContinuity(
  store: Store,
  chatId: string,
  args: Record<string, unknown>
) {
  fields(args, ['expectedRevision', 'edits']);
  const explicitExpected =
    args.expectedRevision === undefined
      ? undefined
      : number(args.expectedRevision, 'continuity revision', 0);
  const edits = args.edits;
  if (!Array.isArray(edits) || !edits.length)
    throw new HelperToolError(400, 'CONTINUITY_EDITS_REQUIRED', 'Supply continuity edits.');
  return store.transaction(() => {
    const head = store.chat(chatId).headRevision;
    const state = load(store, chatId);
    const expected = explicitExpected ?? state.revision;
    if (state.revision !== expected)
      throw new HelperToolError(409, 'REVISION_CONFLICT', 'Illustration continuity changed.');
    const current = new Map(state.notes.map((note) => [note.id, note]));
    const seen = new Set<string>();
    const changedNotes: { sourceId: string; title: string }[] = [];
    const chain = store.db
      .prepare(`WITH RECURSIVE chain(id,parent,depth) AS (
      SELECT id,parent_revision,0 FROM sources WHERE id=? AND chat_id=?
      UNION ALL SELECT s.id,s.parent_revision,c.depth+1 FROM chain c JOIN sources s ON s.id=c.parent WHERE s.chat_id=?
    ) SELECT id FROM chain ORDER BY depth DESC`)
      .all(head, chatId, chatId)
      .map((row) => String(row.id));
    for (const raw of edits) {
      const edit = record(raw);
      fields(
        edit,
        edit.remove === true ? ['id', 'remove'] : ['id', 'fromSourceId', 'toSourceId', 'text']
      );
      const id = edit.id === undefined ? randomUUID() : text(edit.id, 'note ID', 100);
      if (seen.has(id))
        throw new HelperToolError(400, 'CONTINUITY_NOTE_DUPLICATE', 'Each note ID appears once.');
      seen.add(id);
      const previous = current.get(id);
      if ((edit.id !== undefined || edit.remove === true) && !previous)
        throw new HelperToolError(404, 'CONTINUITY_NOTE_NOT_FOUND', 'Read the notes again.');
      let note: RangeNote;
      if (edit.remove === true && previous) {
        note = previous;
        current.delete(id);
      } else {
        const content = text(
          edit.text === undefined ? previous?.text : edit.text,
          'continuity text',
          noteMax
        );
        let sourceIds = previous?.sourceIds;
        if (!sourceIds || edit.fromSourceId !== undefined || edit.toSourceId !== undefined) {
          const from = text(
            edit.fromSourceId === undefined ? previous?.sourceIds[0] : edit.fromSourceId,
            'first scene',
            100
          );
          const to = text(
            edit.toSourceId === undefined ? (previous?.sourceIds.at(-1) ?? from) : edit.toSourceId,
            'last scene',
            100
          );
          const start = chain.indexOf(from),
            end = chain.indexOf(to);
          if (start < 0 || end < start)
            throw new HelperToolError(
              400,
              'CONTINUITY_RANGE_INVALID',
              'Choose an ordered scene range in the current chat.'
            );
          sourceIds = chain.slice(start, end + 1);
        }
        note = { id, text: content, sourceIds };
        if (isDeepStrictEqual(note, previous)) continue;
        current.set(id, note);
      }
      changedNotes.push({
        sourceId: note.sourceIds[0],
        title: note.text.slice(0, 120).replace(/[\uD800-\uDBFF]$/u, ''),
      });
    }
    const next: State = {
      revision: state.revision + Number(changedNotes.length > 0),
      notes: [...current.values()],
      ...(state.autoState ? { autoState: state.autoState } : {}),
    };
    if (changedNotes.length) {
      write(store, chatId, next);
      if (head) captureSceneCheckpointInTransaction(store, chatId, head);
    }
    return {
      chatId,
      revision: next.revision,
      changed: changedNotes.length > 0,
      changedNotes,
      notes: next.notes.map(describe),
    };
  });
}

export function removeDeletedContinuityScenes(store: Store, chatId: string, removed: Set<string>) {
  const state = load(store, chatId);
  const autoRemoved = !!state.autoState && removed.has(state.autoState.sourceId);
  const notesChanged = state.notes.some((note) => note.sourceIds.some((id) => removed.has(id)));
  if (!notesChanged && !autoRemoved) return;
  const notes = state.notes
    .map((note) => ({ ...note, sourceIds: note.sourceIds.filter((id) => !removed.has(id)) }))
    .filter((note) => note.sourceIds.length);
  write(store, chatId, {
    revision: state.revision + Number(notesChanged),
    notes,
    ...(state.autoState && !autoRemoved ? { autoState: state.autoState } : {}),
  });
}

export function remapContinuityScenes(
  store: Store,
  chatId: string,
  absorbed: ReadonlySet<string>,
  survivorId: string
) {
  const state = load(store, chatId);
  const autoChanged = !!state.autoState && absorbed.has(state.autoState.sourceId);
  const notesChanged = state.notes.some((note) => note.sourceIds.some((id) => absorbed.has(id)));
  if (!notesChanged && !autoChanged) return;
  const notes = state.notes.map((note) => {
    if (!note.sourceIds.some((id) => absorbed.has(id))) return note;
    return {
      ...note,
      sourceIds: [...new Set(note.sourceIds.map((id) => (absorbed.has(id) ? survivorId : id)))],
    };
  });
  write(store, chatId, {
    revision: state.revision + Number(notesChanged),
    notes,
    ...(state.autoState
      ? {
          autoState: autoChanged ? { ...state.autoState, sourceId: survivorId } : state.autoState,
        }
      : {}),
  });
}

export function captureIllustrationContinuity(
  store: Store,
  chatId: string,
  history: { revision: string }[]
): ChatCopyState['illustrationContinuity'] {
  const state = load(store, chatId);
  if (!state.notes.length) return undefined;
  const indices = new Map(history.map(({ revision }, index) => [revision, index]));
  return state.notes.flatMap((note) => {
    const scenes = note.sourceIds.flatMap((id) => indices.get(id) ?? []);
    return scenes.length ? [{ text: note.text, scenes }] : [];
  });
}

export function restoreIllustrationContinuity(
  store: Store,
  chatId: string,
  history: { revision: string }[],
  value: unknown
) {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new HttpError(400, 'Invalid illustration continuity');
  const notes = value.map((entry) => {
    const item = record(entry);
    fields(item, ['text', 'scenes']);
    if (!Array.isArray(item.scenes) || !item.scenes.length)
      throw new HttpError(400, 'Invalid continuity scenes');
    const scenes = item.scenes.map((index) =>
      number(index, 'continuity scene', 0, history.length - 1)
    );
    if (scenes.some((index, i) => i > 0 && index !== scenes[i - 1] + 1))
      throw new HttpError(400, 'Invalid continuity range');
    return {
      id: randomUUID(),
      text: text(item.text, 'continuity text', noteMax),
      sourceIds: scenes.map((i) => history[i].revision),
    };
  });
  if (notes.length) write(store, chatId, { revision: 1, notes });
}
