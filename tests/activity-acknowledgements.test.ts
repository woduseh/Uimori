import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  activityAcknowledgementKey,
  normalizeActivityAcknowledgementKey,
  parseActivityAcknowledgementKey,
} from '../core/activity-feed.js';
import { sha256Hex } from '../core/sha256.js';
import {
  acknowledgeActivities,
  acknowledgedActivities,
  activityFeed,
} from '../server/activity-feed.js';
import { readerActivities } from '../server/chat/reader.js';
import { pruneExpiredExecutionInputs } from '../server/execution/execution-retention.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { Store } from '../server/store.js';
import { activityAcknowledgementKey as webActivityAcknowledgementKey } from '../web/features/workspace/activity-notices.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/story.js';
import { createTestDirectory } from './fixtures/test-directory.js';

const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function createTempStore(): Store {
  const dir = createTestDirectory('uimori-activity-ack-');
  const store = new Store(join(dir.directory, 'app.sqlite'));
  cleanup.push(() => {
    store.close();
    dir.remove();
  });
  return store;
}

function seedTranslationAndIllustration(store: Store, chatId: string, baseIso: string) {
  const src = completedSource(store, chatId, '별빛 아래의 골목');
  const createdMs = Date.parse(baseIso);
  const createdAt = new Date(createdMs).toISOString();
  const eventAt = new Date(createdMs + 5).toISOString();
  const updatedAt = new Date(createdMs + 10_000).toISOString();

  store.db
    .prepare(
      `INSERT INTO jobs(id, chat_id, source_revision, source_hash, kind, status, generation, input, created_at, updated_at, revision)
       VALUES(?, ?, ?, ?, 'translation', 'completed', 1, '{}', ?, ?, 1)`
    )
    .run('tr-1', chatId, src.id, src.hash, createdAt, updatedAt);
  store.db
    .prepare(
      `INSERT INTO attempts(id, chat_id, run_id, job_id, role, connection_id, model_id, status, request, started_at, is_synthetic)
       VALUES('att-tr-1', ?, NULL, 'tr-1', 'translation', 'c1', 'm1', 'completed', '{}', ?, 0)`
    )
    .run(chatId, createdAt);
  store.db
    .prepare(
      `INSERT INTO events(seq, chat_id, kind, entity_id, at)
       VALUES((SELECT COALESCE(MAX(seq),0)+1 FROM events), ?, 'job.queued', 'tr-1', ?)`
    )
    .run(chatId, eventAt);

  const imgHash = sha256Hex(Buffer.from('activity-ack-img'));
  storeImage(store.db, {
    hash: imgHash,
    mime: 'image/png',
    bytes: Buffer.from('activity-ack-img'),
  });
  store.db
    .prepare(
      `INSERT INTO illustration_jobs(id, chat_id, source_revision, source_hash, origin, status, generation, attempt, input, created_at, updated_at)
       VALUES('ill-1', ?, ?, ?, 'manual', 'completed', 1, 1, '{}', ?, ?)`
    )
    .run(chatId, src.id, src.hash, createdAt, updatedAt);
  store.db
    .prepare(
      `INSERT INTO illustration_images(id, job_id, chat_id, position, mime, hash, body, created_at)
       VALUES('img-1', 'ill-1', ?, 0, 'image/png', ?, '{}', ?)`
    )
    .run(chatId, imgHash, updatedAt);
  store.db
    .prepare(
      `INSERT INTO events(seq, chat_id, kind, entity_id, at)
       VALUES((SELECT COALESCE(MAX(seq),0)+1 FROM events), ?, 'illustration.queued', 'ill-1', ?)`
    )
    .run(chatId, eventAt);

  return { src, createdAt, eventAt, updatedAt };
}

describe('activity acknowledgement key stability', () => {
  test('acknowledged translation and illustration activities do not resurface after 7-day event pruning', () => {
    const store = createTempStore();
    const chat = createFixtureChat(store, '보존 확인 채팅');
    const baseIso = new Date().toISOString();
    seedTranslationAndIllustration(store, chat.id, baseIso);

    const before = activityFeed(store);
    expect(before.items.map((item) => item.acknowledgementKey).sort()).toEqual([
      activityAcknowledgementKey({ kind: 'illustration', id: 'ill-1', generation: 1 }),
      activityAcknowledgementKey({ kind: 'translation', id: 'tr-1', generation: 1 }),
    ]);

    const readerItems = readerActivities(store, chat.id, {}).items;
    for (const item of before.items) {
      const matched = readerItems.find(
        (entry) => entry.kind === item.kind && (entry.id === 'tr-1' || entry.id === 'ill-1')
      );
      expect(matched).toBeDefined();
      expect(webActivityAcknowledgementKey(matched!)).toBe(item.acknowledgementKey);
    }

    acknowledgeActivities(
      store,
      chat.id,
      before.items.map((item) => item.acknowledgementKey)
    );
    expect(activityFeed(store).items).toHaveLength(0);

    // Simulate 8 days passing so retention deletes job.queued and illustration.queued events.
    pruneExpiredExecutionInputs(store.db, { nowMs: Date.parse(baseIso) + 8 * 86_400_000 });
    const remainingQueued = store.db
      .prepare(
        "SELECT COUNT(*) AS n FROM events WHERE kind IN ('job.queued','illustration.queued')"
      )
      .get() as { n: number };
    expect(remainingQueued.n).toBe(0);

    expect(activityFeed(store).items).toHaveLength(0);
  });

  test('legacy 4-tuple acknowledgements stored with pruned events.at stay recognized and normalized', () => {
    const store = createTempStore();
    const chat = createFixtureChat(store, '레거시 호환 채팅');
    const baseIso = new Date().toISOString();
    const { createdAt, eventAt } = seedTranslationAndIllustration(store, chat.id, baseIso);

    // Pre-populate DB with legacy 4-tuple keys using events.at (and a duplicate created_at row + request key).
    const legacyTrKey = JSON.stringify(['translation', 'tr-1', 1, eventAt]);
    const legacyIllKeyEvent = JSON.stringify(['illustration', 'ill-1', 1, eventAt]);
    const legacyIllKeyCreated = JSON.stringify(['illustration', 'ill-1', 1, createdAt]);
    const requestKey = 'request:req-123';
    const insert = store.db.prepare(
      'INSERT INTO activity_acknowledgements(chat_id, key_hash, activity_key) VALUES(?, ?, ?)'
    );
    for (const key of [legacyTrKey, legacyIllKeyEvent, legacyIllKeyCreated, requestKey]) {
      insert.run(chat.id, sha256Hex(key), key);
    }

    // Delete queued events to mirror post-retention production DB.
    pruneExpiredExecutionInputs(store.db, { nowMs: Date.parse(baseIso) + 8 * 86_400_000 });

    expect(activityFeed(store).items).toHaveLength(0);
    expect(acknowledgedActivities(store, chat.id).sort()).toEqual(
      [
        activityAcknowledgementKey({ kind: 'illustration', id: 'ill-1', generation: 1 }),
        activityAcknowledgementKey({ kind: 'translation', id: 'tr-1', generation: 1 }),
        requestKey,
      ].sort()
    );
  });

  test('legacy 4-tuple keys posted by older tabs normalize on write, while retried generations resurface', () => {
    const store = createTempStore();
    const chat = createFixtureChat(store, '재시도 채팅');
    const baseIso = new Date().toISOString();
    const { src, eventAt } = seedTranslationAndIllustration(store, chat.id, baseIso);

    // Replace illustration with a failed generation=1 job.
    store.db
      .prepare("UPDATE illustration_jobs SET status='failed', error='TEST_FAIL' WHERE id='ill-1'")
      .run();

    // Acknowledge using a legacy 4-tuple payload.
    acknowledgeActivities(store, chat.id, [JSON.stringify(['illustration', 'ill-1', 1, eventAt])]);
    const storedRow = store.db
      .prepare(
        "SELECT activity_key FROM activity_acknowledgements WHERE chat_id=? AND activity_key LIKE '%ill-1%'"
      )
      .get(chat.id) as { activity_key: string };
    expect(storedRow.activity_key).toBe(
      activityAcknowledgementKey({ kind: 'illustration', id: 'ill-1', generation: 1 })
    );
    expect(activityFeed(store).items.some((item) => item.kind === 'illustration')).toBe(false);

    // Retry increments generation to 2 and fails again -> must reappear as a new alert.
    store.db
      .prepare(
        "UPDATE illustration_jobs SET generation=2, attempt=2, status='failed', error='TEST_FAIL_2', updated_at=? WHERE id='ill-1' AND source_revision=?"
      )
      .run(new Date(Date.parse(baseIso) + 20_000).toISOString(), src.id);

    const afterRetry = activityFeed(store).items.filter((item) => item.kind === 'illustration');
    expect(afterRetry).toHaveLength(1);
    expect(afterRetry[0].acknowledgementKey).toBe(
      activityAcknowledgementKey({ kind: 'illustration', id: 'ill-1', generation: 2 })
    );
    expect(normalizeActivityAcknowledgementKey('request:abc')).toBe('request:abc');
  });

  test('parseActivityAcknowledgementKey parses current 3-tuple and legacy 4-tuple keys and rejects request keys', () => {
    expect(
      parseActivityAcknowledgementKey(
        activityAcknowledgementKey({ kind: 'translation', id: 'job-9', generation: 2 })
      )
    ).toEqual({ kind: 'translation', id: 'job-9', generation: 2 });
    expect(
      parseActivityAcknowledgementKey(
        JSON.stringify(['illustration', 'ill-9', 1, '2026-01-01T00:00:00.000Z'])
      )
    ).toEqual({ kind: 'illustration', id: 'ill-9', generation: 1 });
    expect(parseActivityAcknowledgementKey('request:req-1')).toBeNull();
    expect(parseActivityAcknowledgementKey('not-json')).toBeNull();
  });
});
