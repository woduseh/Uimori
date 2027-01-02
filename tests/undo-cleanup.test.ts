import { createHash } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { initializeDatabaseSchema } from '../server/db/database-schema.js';
import * as codec from '../server/db/undo-codec.js';
import {
  deferImageCleanup,
  PendingImageCleanup,
  pruneUnusedData,
} from '../server/db/unused-data.js';
import { planUnusedData, UndoReferenceCache } from '../server/db/unused-data-scan.js';
import {
  cleanupDroppedUndoPayloadsInTransaction,
  pushResourceUndoSnapshotInTransaction,
  RESOURCE_UNDO_STACK_LIMIT,
} from '../server/library/work-undo.js';
import { createTestStore, reopenTestStore } from './fixtures/story.js';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const compressed = (body: unknown) =>
  codec.encodeUndoModel(JSON.stringify({ prose: '바닷가'.repeat(2000), body }));

test('schema 36 preserves manual checkpoints and their exclusive assets across cleanup and restarts', () => {
  let store = createTestStore();
  expect(store.db.prepare('PRAGMA user_version').get()?.user_version).toBe(36);
  const image = digest('image'),
    media = digest('media'),
    theme = digest('theme');
  const checkpoint = store.db.prepare('INSERT INTO app_metadata VALUES(?,?)');
  checkpoint.run(
    'resource-checkpoint:content:work:saved',
    JSON.stringify({
      payload: compressed({ cover: image, audio: `/api/package-media-blobs/${media}` }),
    })
  );
  checkpoint.run(
    'resource-checkpoint:theme:theme-id:saved',
    JSON.stringify({
      payload: JSON.stringify({ assets: [{ hash: theme }] }),
    })
  );
  const addImage = store.db.prepare(
    "INSERT INTO image_blobs(hash,mime,bytes) VALUES(?,'image/png',?)"
  );
  addImage.run(image, Buffer.from('image'));
  addImage.run(digest('unused'), Buffer.from('unused'));
  store.db
    .prepare("INSERT INTO media_blobs VALUES(?,'audio','audio/mp3',?,5,'2000-01-01')")
    .run(media, Buffer.from('media'));
  const addTheme = store.db.prepare(
    "INSERT INTO theme_assets VALUES(?,'image','image/png',?,5,'2000-01-01')"
  );
  addTheme.run(theme, Buffer.from('theme'));
  addTheme.run(digest('trash'), Buffer.from('trash'));
  const undo = compressed({ title: '남아 있는 편집 이력' });
  store.db.prepare("INSERT INTO resource_undo_entries VALUES('content','work',1,1,?)").run(undo);
  store.db.exec(`
    INSERT INTO app_metadata VALUES ('resource-checkpoint:content:work:old','legacy'),
      ('resource-checkpoint:theme:theme-id:broken','{'),
      ('resource-checkpoint-other','unrelated');
    CREATE UNIQUE INDEX one_active_connection_test_per_model ON provider_connection_tests(model_id) WHERE status='running';
    INSERT INTO provider_connection_tests VALUES('test','key','model',1,'running',NULL,'{}');
  `);
  const checkpoints = () =>
    store.db
      .prepare(
        "SELECT key,value FROM app_metadata WHERE key GLOB 'resource-checkpoint*' ORDER BY key"
      )
      .all();
  const before = checkpoints();
  for (let i = 0; i < 2; i++) {
    store = reopenTestStore(store);
    pruneUnusedData(store.db, null);
    expect(checkpoints()).toEqual(before);
    expect(store.db.prepare('SELECT hash FROM image_blobs').all()).toEqual([{ hash: image }]);
    expect(store.db.prepare('SELECT hash FROM media_blobs').all()).toEqual([{ hash: media }]);
    expect(store.db.prepare('SELECT hash FROM theme_assets').all()).toEqual([{ hash: theme }]);
    expect(
      store.db.prepare('SELECT model FROM resource_undo_entries WHERE id=?').get('work')?.model
    ).toBe(undo);
    expect(store.db.prepare('SELECT 1 FROM provider_connection_tests').get()).toBeUndefined();
    expect(
      store.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE name='one_active_connection_test_per_model'")
        .get()
    ).toBeUndefined();
  }
});

test('failed startup pruning rolls back both retired connection tests and their index', () => {
  const { db } = createTestStore();
  db.exec(`
    CREATE UNIQUE INDEX one_active_connection_test_per_model ON provider_connection_tests(model_id) WHERE status='running';
    INSERT INTO provider_connection_tests VALUES('test','key','model',1,'running',NULL,'{}');
    CREATE TRIGGER fail_cleanup AFTER DELETE ON provider_connection_tests BEGIN
      SELECT RAISE(ABORT, 'interrupted cleanup');
    END;
  `);
  expect(() => initializeDatabaseSchema(db)).toThrow('interrupted cleanup');
  expect(db.isTransaction).toBe(false);
  expect(db.prepare('SELECT id FROM provider_connection_tests').get()?.id).toBe('test');
  expect(
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name='one_active_connection_test_per_model'")
      .get()
  ).toBeDefined();
});

test('cached scans still follow live hidden IDs, rollback, reused undo slots and revision changes', () => {
  const { db } = createTestStore();
  const cache = new UndoReferenceCache();
  const scan = () => {
    const plan = planUnusedData(db, cache);
    expect(plan).toEqual(planUnusedData(db));
    return plan;
  };
  const direct = digest('direct'),
    image = digest('image'),
    media = digest('media'),
    indirect = digest('indirect');
  const put = db.prepare("INSERT INTO versions(kind,id,revision,body) VALUES('content',?,1,?)");
  put.run('work', '{}');
  const model = compressed({
    relatedIds: ['linked'],
    entries: [
      { blobHash: direct },
      `/api/package-image-blobs/${image} /api/package-media-blobs/${media}`,
    ],
  });
  const save = db.prepare(
    "INSERT OR REPLACE INTO resource_undo_entries VALUES('content','work',1,?,?)"
  );
  save.run(1, model);
  for (const hash of [direct, image, media, indirect])
    db.prepare('INSERT INTO image_cleanup_candidates VALUES(?)').run(hash);
  expect(scan().images).toEqual([indirect]);
  const decode = vi.spyOn(codec, 'parseUndoModel');
  try {
    planUnusedData(db, cache);
    expect(decode).not.toHaveBeenCalled();
    planUnusedData(db);
    expect(decode).toHaveBeenCalledTimes(1);
  } finally {
    decode.mockRestore();
  }
  put.run('linked', JSON.stringify({ hash: indirect }));
  db.exec("INSERT INTO library_hidden VALUES('content','linked')");
  expect(scan()).toEqual({ hidden: [], images: [] });
  db.exec('BEGIN');
  try {
    save.run(1, compressed({}));
    expect(scan().hidden).toEqual([{ kind: 'content', id: 'linked' }]);
  } finally {
    db.exec('ROLLBACK');
  }
  expect(scan()).toEqual({ hidden: [], images: [] });
  save.run(2, model);
  expect(scan().images).toHaveLength(4);
});

test('a warm cleanup worker opens a fresh snapshot and observes a different blob at the same undo revision', async () => {
  const store = createTestStore();
  const { db } = store;
  const cleaner = new PendingImageCleanup(store);
  const a = digest('a'),
    b = digest('b');
  db.exec("INSERT INTO versions(kind,id,revision,body) VALUES('content','work',1,'{}')");
  const put = db.prepare(
    "INSERT OR REPLACE INTO resource_undo_entries VALUES('content','work',1,1,?)"
  );
  const insert = db.prepare(
    "INSERT OR IGNORE INTO image_blobs(hash,mime,bytes) VALUES(?,'image/png',?)"
  );
  try {
    for (const keep of [a, a, b]) {
      insert.run(a, Buffer.from('a'));
      insert.run(b, Buffer.from('b'));
      put.run(compressed({ hash: keep }));
      deferImageCleanup(db, [a, b]);
      await cleaner.flush();
      expect(db.prepare('SELECT hash FROM image_blobs').all()).toEqual([{ hash: keep }]);
    }
  } finally {
    await cleaner.close();
  }
});

test('unchanged images on the 26th save do not read the other 25 snapshots', () => {
  const store = createTestStore();
  const hash = digest('kept');
  const push = (revision: number) =>
    pushResourceUndoSnapshotInTransaction(
      store,
      'content',
      'work',
      revision,
      { previous: revision, hash, prose: '진행'.repeat(1500) },
      [{ hash }]
    );
  store.transaction(() => {
    for (let i = 1; i <= RESOURCE_UNDO_STACK_LIMIT; i++) push(i);
    const spy = vi.spyOn(store.db, 'prepare');
    try {
      push(RESOURCE_UNDO_STACK_LIMIT + 1);
      expect(
        spy.mock.calls.some(([sql]) => sql.startsWith('SELECT model FROM resource_undo_entries'))
      ).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
  expect(store.db.prepare('SELECT count(*) AS n FROM resource_undo_entries').get()?.n).toBe(
    RESOURCE_UNDO_STACK_LIMIT
  );
});

test('expiry queues only unreferenced hashes, preserving adjacent hex and compressed undo', () => {
  const store = createTestStore();
  const { db } = store;
  const hashes = ['live', 'retained', 'orphan'].map(digest);
  const [live, retained, orphan] = hashes;
  store.observeImageCleanup(() => {});
  const add = db.prepare("INSERT INTO image_blobs(hash,mime,bytes) VALUES(?,'image/png',?)");
  for (const [i, hash] of hashes.entries()) add.run(hash, Buffer.from(String(i)));
  db.prepare("INSERT INTO resource_undo_entries VALUES('content','work',1,1,?)").run(
    compressed({ hash: retained })
  );
  store.transaction(() =>
    cleanupDroppedUndoPayloadsInTransaction(
      store,
      'content',
      'work',
      [{ images: hashes }],
      [{ previous: 'a' + live + 'b' }]
    )
  );
  expect(db.prepare('SELECT hash FROM image_cleanup_candidates').all()).toEqual([{ hash: orphan }]);
});

test('legacy checkpoints preserve package image and media blobs referenced in punctuated URLs', () => {
  const store = createTestStore();
  const { db } = store;
  const imgHash = digest('cp-img');
  const mediaHash = digest('cp-media');
  const orphanHash = digest('cp-orphan');
  db.prepare("INSERT INTO image_blobs(hash,mime,bytes) VALUES(?,'image/png',?)").run(
    imgHash,
    Buffer.from('img')
  );
  db.prepare("INSERT INTO image_blobs(hash,mime,bytes) VALUES(?,'image/png',?)").run(
    orphanHash,
    Buffer.from('orphan')
  );
  db.prepare(
    "INSERT INTO media_blobs(hash,kind,mime,bytes,byte_length,created_at) VALUES(?,'audio','audio/mpeg',?,5,'2027-01-01T00:00:00.000Z')"
  ).run(mediaHash, Buffer.from('audio'));
  db.prepare('INSERT INTO app_metadata(key,value) VALUES(?,?)').run(
    'resource-checkpoint:content:work-1:cp_1',
    JSON.stringify({
      version: 1,
      payload: compressed({
        prose: `See /api/package-image-blobs/${imgHash}. and /api/package-media-blobs/${mediaHash}_preview`,
      }),
    })
  );
  db.prepare('INSERT INTO image_cleanup_candidates(hash) VALUES(?),(?),(?)').run(
    imgHash,
    mediaHash,
    orphanHash
  );
  const plan = planUnusedData(db);
  expect(plan.images).toEqual([orphanHash]);
});
