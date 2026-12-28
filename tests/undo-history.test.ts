import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, vi } from 'vitest';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { defaultCreativePolicy } from '../core/creative-policy.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { editableResource } from '../core/resource-editing.js';
import {
  DATABASE_SCHEMA_VERSION,
  databaseSchemaVersion,
  initializeDatabaseSchema,
} from '../server/db/database-schema.js';
import * as codec from '../server/db/undo-codec.js';
import { appendUndo, readUndoRows } from '../server/db/undo-history.js';
import { planUnusedData, UndoReferenceCache } from '../server/db/unused-data-scan.js';
import {
  createEntity,
  readNarrativeGraph,
  updateEntity,
} from '../server/library/narrative-graph-store.js';
import {
  createResourceCheckpoint,
  restoreResourceCheckpoint,
} from '../server/library/resource-checkpoints.js';
import {
  readPreviousResource,
  saveResource,
  undoResource,
} from '../server/library/resource-service.js';
import {
  buildWorkUndoPayload,
  pushResourceUndoSnapshotInTransaction,
  RESOURCE_UNDO_STACK_LIMIT,
} from '../server/library/work-undo.js';
import { nativeContent } from './fixtures/native-content.js';
import { createTestStore, reopenTestStore } from './fixtures/story.js';

const prose = Array.from(
  { length: 950 },
  (_, i) => `기록 ${i} — 책장이 넘어갈 때마다 달라지는 문장 ${i * 79}.\n`
).join('');
function read(db: DatabaseSync, id: string) {
  const rows = db.prepare(
    "SELECT seq,model FROM resource_undo_entries WHERE kind='content' AND id=? ORDER BY seq DESC"
  );
  return [...readUndoRows(rows.iterate(id))];
}

test('editing past the history limit, reopening and rewriting after undo preserve 25 full documents', () => {
  let store = createTestStore();
  function save(id: string | null, title: string) {
    const text = `${title}\n${prose}`;
    return saveResource(store, {
      kind: 'content',
      id,
      model: {
        kind: 'bot',
        title,
        text,
        description: '',
        loading: 'pinned',
        relatedIds: [],
        package: nativeContent({ name: title, description: text }),
      },
    }).saved;
  }
  const id = (save(null, '첫 판') as { id: string }).id;
  for (let i = 1; i <= 34; i++) save(id, `판본 ${i}`);
  const rows = read(store.db, id);
  expect(rows).toHaveLength(RESOURCE_UNDO_STACK_LIMIT);
  expect(
    rows.filter(({ model }) => model instanceof codec.UndoFrame && model.relative).length
  ).toBeGreaterThan(10);
  store = reopenTestStore(store);
  undoResource(store, 'content', id);
  save(id, '다른 결말');
  for (let i = 33; i >= 9; i--) {
    const before = readPreviousResource(store, 'content', id);
    const restored = undoResource(store, 'content', id, before.savedRevision);
    const model = editableResource('content', restored.saved) as { title: string; text: string };
    expect(model.title).toBe(`판본 ${i}`);
    expect(model.text).toBe(`판본 ${i}\n${prose}`);
  }
  expect(read(store.db, id)).toHaveLength(0);
});

test('previous versions distinguish graph edits, unchanged graphs and legacy document-only history', () => {
  const store = createTestStore();
  const model = {
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: '원본',
    description: '',
    work: { ...createEmptyNativeWork(), premiseMd: '비가 내리는 항구' },
  } as const;
  const id = (saveResource(store, { kind: 'content', id: null, model }).saved as { id: string }).id;
  const previous = () => readPreviousResource(store, 'content', id);
  const first = createEntity(store, id, {
    slug: 'seoha',
    kind: 'character',
    name: '서하',
    summaryMd: '처음 요약',
  });
  expect(previous()).toMatchObject({
    graphSnapshot: 'empty',
    graphChanges: ['entities'],
    removesGraphReferences: true,
  });
  const second = updateEntity(store, id, first.entity.id, { summaryMd: '수정한 요약' });
  expect(previous()).toMatchObject({ graphSnapshot: 'present', graphChanges: ['entities'] });
  expect(previous()).not.toHaveProperty('removesGraphReferences');
  undoResource(store, 'content', id, second.contentRevision);
  expect(readNarrativeGraph(store.db, id).entities[0]?.summaryMd).toBe('처음 요약');

  const { saved } = saveResource(store, {
    kind: 'content',
    id,
    model: { ...model, title: '제목만 수정' },
  });
  expect(previous()).not.toHaveProperty('graphChanges');
  expect(previous()).toMatchObject({ graphSnapshot: 'present' });
  // Before combined history, entries contained only the work document.
  let revision = saved.revision;
  for (const payload of [model, { __uimoriWorkUndo: 2, model }]) {
    appendUndo(store.db, 'content', id, revision, payload);
    expect(previous()).toMatchObject({ graphSnapshot: 'unavailable' });
    const result = undoResource(store, 'content', id, revision);
    expect(result).toMatchObject({ graphNotUndone: true });
    expect(readNarrativeGraph(store.db, id).entities[0]?.summaryMd).toBe('처음 요약');
    revision = result.saved.revision;
  }
});

test('v31 migration preserves exact snapshots, gaps, short entries and unrelated resources in a verified backup', () => {
  let store = createTestStore();
  const source = new Map<number, string>();
  const insert = store.db.prepare(
    'INSERT INTO resource_undo_entries(kind,id,seq,saved_revision,model) VALUES(?,?,?,?,?)'
  );
  for (const seq of [1, 2, 3, 5, 6, 7, 8, 9]) {
    const json =
      seq === 7
        ? '{"short":true}'
        : JSON.stringify(
            {
              __uimoriWorkUndo: 2,
              model: { title: `장면 ${seq}`, prose },
              narrativeGraph: { entities: [{ id: 'writer', text: prose + seq }] },
            },
            null,
            2
          );
    source.set(seq, json);
    insert.run('content', 'a', seq, 100 + seq, codec.encodeUndoModel(json));
  }
  const extra = codec.encodeUndoModel(JSON.stringify({ prose }));
  insert.run('theme', 'a', 1, 2, extra);
  insert.run('content', 'b', 1, 4, extra);
  store.db.exec('PRAGMA user_version=31');
  store = reopenTestStore(store);
  expect(databaseSchemaVersion(store.db)).toBe(DATABASE_SCHEMA_VERSION);
  for (const { seq, model } of read(store.db, 'a'))
    expect(codec.decodeUndoModel(model)).toBe(source.get(seq));
  expect(read(store.db, 'a').find((row) => row.seq === 3)?.model).toMatchObject({
    relative: false,
  });
  expect(read(store.db, 'b')[0].model).toMatchObject({ relative: false });
  expect(
    store.db.prepare("SELECT model FROM resource_undo_entries WHERE kind='theme'").get()?.model
  ).toBe(extra);
  const dir = dirname(store.path);
  const file = readdirSync(dir).find((name) =>
    name.includes(`.pre-v${DATABASE_SCHEMA_VERSION}-from-v31-`)
  );
  expect(file).toBeTruthy();
  const backup = new DatabaseSync(join(dir, file!), { readOnly: true });
  try {
    expect(databaseSchemaVersion(backup)).toBe(31);
    const rows = backup
      .prepare(
        "SELECT seq,saved_revision,model FROM resource_undo_entries WHERE kind='content' AND id='a' ORDER BY seq"
      )
      .all();
    expect(rows).toHaveLength(source.size);
    expect(
      store.db
        .prepare(
          "SELECT seq,saved_revision FROM resource_undo_entries WHERE kind='content' AND id='a' ORDER BY seq"
        )
        .all()
    ).toEqual(rows.map(({ seq, saved_revision }) => ({ seq, saved_revision })));
    for (const { seq, model } of rows)
      expect(model).toBe(codec.encodeUndoModel(source.get(Number(seq))!));
  } finally {
    backup.close();
  }
});

test('v32 restores old work policies from checkpoints and relative undo frames without rewriting compressed history', () => {
  let store = createTestStore();
  const id = 'work';
  const policy = { context: { voice: 'off' } } as const;
  const legacy = (title: string) => {
    const defaultPolicy = defaultCreativePolicy('novel');
    defaultPolicy.context.voice = policy.context.voice;
    return {
      title,
      description: '',
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      work: { ...createEmptyNativeWork(), premiseMd: prose, defaultPolicy },
    } as const;
  };
  const saved = { ...legacy('checkpoint'), id, revision: 3 };
  store.db
    .prepare("INSERT INTO versions(kind,id,revision,body) VALUES('content',?,3,?)")
    .run(id, JSON.stringify(saved));
  const { checkpoint } = createResourceCheckpoint(store, 'content', id);
  appendUndo(store.db, 'content', id, 2, legacy('first'));
  appendUndo(store.db, 'content', id, 3, buildWorkUndoPayload(legacy('second'), null));
  const frames = () =>
    store.db
      .prepare('SELECT seq, model FROM resource_undo_entries WHERE id=? ORDER BY seq')
      .all(id);
  const encoded = frames();
  expect(read(store.db, id).at(-1)?.model).toMatchObject({ relative: true });
  store.db.exec('PRAGMA user_version=32');
  store = reopenTestStore(store);
  expect(frames()).toEqual(encoded);

  const work = { ...createEmptyNativeWork(), premiseMd: prose, policy };
  for (const title of ['second', 'first']) {
    const preview = readPreviousResource(store, 'content', id);
    expect(preview.model).toEqual({ ...legacy(title), work });
    const restored = undoResource(store, 'content', id, preview.savedRevision);
    expect(editableResource('content', restored.saved)).toEqual(preview.model);
  }
  const restored = restoreResourceCheckpoint(store, 'content', id, checkpoint.id);
  expect(editableResource('content', restored.saved)).toEqual({ ...legacy('checkpoint'), work });
});

test('cleanup reaches an image held only by a relative snapshot and reuses the cached reference scan', () => {
  const store = createTestStore();
  const { db } = store,
    cache = new UndoReferenceCache();
  const hash = createHash('sha256').update('kept by the previous edition').digest('hex');
  db.exec("INSERT INTO versions(kind,id,revision,body) VALUES('content','work',4,'{}')");
  db.prepare('INSERT INTO image_cleanup_candidates VALUES(?)').run(hash);
  const push = (revision: number) =>
    pushResourceUndoSnapshotInTransaction(
      store,
      'content',
      'work',
      revision,
      { prose, revision, hash: revision === 2 ? hash : null },
      []
    );
  store.transaction(() => {
    push(2);
    push(3);
    push(4);
  });
  expect(read(db, 'work').at(-1)?.model).toMatchObject({ relative: true });
  expect(planUnusedData(db, cache).images).toEqual([]);
  const decode = vi.spyOn(codec, 'parseUndoModel');
  try {
    expect(planUnusedData(db, cache).images).toEqual([]);
    expect(decode).not.toHaveBeenCalled();
  } finally {
    decode.mockRestore();
  }
  store.transaction(() => {
    push(9);
  });
  expect(read(db, 'work')).toHaveLength(1);
  expect(planUnusedData(db, cache).images).toEqual([hash]);
});

test('a write failure halfway through migration leaves the schema and all original snapshots intact', () => {
  const { db } = createTestStore();
  const insert = db.prepare("INSERT INTO resource_undo_entries VALUES('content','work',?,?,?)");
  for (const seq of [1, 2, 3]) {
    insert.run(seq, seq + 1, codec.encodeUndoModel(JSON.stringify({ prose, seq })));
  }
  const records = () => db.prepare('SELECT * FROM resource_undo_entries ORDER BY seq').all();
  const before = records();
  db.exec(`
    PRAGMA user_version=31;
    CREATE TRIGGER interrupt_repacking BEFORE UPDATE OF model ON resource_undo_entries
    WHEN OLD.seq=2 BEGIN SELECT RAISE(ABORT,'interrupted repack'); END;
  `);
  expect(() => initializeDatabaseSchema(db)).toThrow('interrupted repack');
  expect(databaseSchemaVersion(db)).toBe(31);
  expect(records()).toEqual(before);
  expect(db.isTransaction).toBe(false);
  expect(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(1);
});
