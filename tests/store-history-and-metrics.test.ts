import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { afterEach, describe, expect, test } from 'vitest';
import { instrumentDatabase, measureSql } from '../server/db/sql-metrics.js';
import {
  illustrationSettingsView,
  updateIllustrationSettings,
} from '../server/illustration/illustration-settings.js';
import { Store, type VolatileChange } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/illustration.js';

const directories: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function createStore() {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-wave2-'));
  directories.push(directory);
  const store = new Store(join(directory, 'story.sqlite'));
  stores.push(store);
  return store;
}

describe('sql-metrics instrumentation', () => {
  test('preserves StatementSync prototype without mutation and measures SQL when active', () => {
    const db = instrumentDatabase(new DatabaseSync(':memory:'));
    try {
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
      db.prepare('INSERT INTO items (id, name) VALUES (?, ?)').run(1, 'a');

      const unmeasured = db.prepare('SELECT id, name FROM items WHERE id=?');
      expect(Object.getPrototypeOf(unmeasured)).toBe(StatementSync.prototype);
      expect(unmeasured.get(1)).toEqual({ id: 1, name: 'a' });

      const usage = { statements: 0, elapsedMs: 0 };
      measureSql(usage, () => {
        const stmt = db.prepare('SELECT id, name FROM items WHERE id=?');
        expect(Object.getPrototypeOf(stmt)).toBe(StatementSync.prototype);
        expect(stmt.get(1)).toEqual({ id: 1, name: 'a' });
        expect([...stmt.iterate(1)]).toEqual([{ id: 1, name: 'a' }]);
        expect(unmeasured.get(1)).toEqual({ id: 1, name: 'a' });
        db.exec('SELECT 1');
      });
      expect(usage.statements).toBe(4);
      expect(usage.elapsedMs).toBeGreaterThanOrEqual(0);
    } finally {
      db.close();
    }
  });
});

describe('Store.history recursive CTE contracts', () => {
  test('returns ordered ancestry with latest edits and scene_context, and rejects missing/cyclic/corrupt rows', () => {
    const store = createStore();
    expect(store.history(null)).toEqual([]);
    expect(() => store.history('missing-source')).toThrow('Source not found');

    const chat = createFixtureChat(store, 'History Chain');
    const first = completedSource(store, chat.id, '첫 번째 장면');
    const second = completedSource(store, chat.id, '두 번째 장면');
    const edited = store.editSource(first.id, {
      text: '수정된 첫 번째 장면',
      expectedRevision: 0,
    });
    store.db
      .prepare(
        'INSERT INTO scene_context(source_id,revision,request_text,request_enabled,scene_enabled) VALUES(?,?,?,?,?)'
      )
      .run(second.id, 1, '수정 요청', 1, 0);

    expect(store.history(second.id)).toEqual([
      { revision: first.id, text: edited.text, contentHash: edited.hash },
      {
        revision: second.id,
        text: second.text,
        sceneContext: {
          revision: 1,
          requestText: '수정 요청',
          requestEnabled: true,
          sceneEnabled: false,
        },
      },
    ]);

    store.db.prepare('UPDATE sources SET parent_revision=? WHERE id=?').run(second.id, first.id);
    expect(() => store.history(second.id)).toThrow('Source ancestry cycle');

    store.db.prepare('UPDATE sources SET parent_revision=NULL WHERE id=?').run(first.id);
    store.db.prepare('UPDATE sources SET hash=? WHERE id=?').run('not-a-sha256', second.id);
    expect(() => store.history(second.id)).toThrow('SOURCE_IDENTITY_INVALID');
  });
});

describe('illustration-settings invalidation', () => {
  test('emits a single post-commit invalidation instead of per-chat events', () => {
    const store = createStore();
    createFixtureChat(store, 'Chat A');
    createFixtureChat(store, 'Chat B');
    const beforeEvents = Number(
      (store.db.prepare('SELECT COUNT(*) AS count FROM events').get() as { count: number }).count
    );
    const seen: VolatileChange[] = [];
    store.observeInvalidations((name) => seen.push(name));

    const { revision, ...current } = illustrationSettingsView(store);
    updateIllustrationSettings(store, {
      ...current,
      expectedRevision: revision,
      maxPerSource: 2,
    });

    const afterEvents = Number(
      (store.db.prepare('SELECT COUNT(*) AS count FROM events').get() as { count: number }).count
    );
    expect(afterEvents).toBe(beforeEvents);
    expect(seen).toEqual(['illustration-settings']);
  });
});
