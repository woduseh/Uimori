import { afterEach, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { foldToolEvents } from '../core/helper-folding.js';
import type { ToolEvent } from '../core/types.js';
import { executeDbQuery } from '../server/db/db-query.js';
import { Store } from '../server/store.js';
import { fixtureBotInput } from './fixtures/chat.js';

const directories: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-helper-core-'));
  directories.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return store;
}

test('db_query authorizer allows live agent views and blocks secrets, DDL, writes, and load_extension', () => {
  const store = createStore();
  store.credentials.set('SECRET_KEY_REF', 'super-secret-value-never-readable');
  const bot = store.product.content(
    fixtureBotInput('Lighthouse Bot', 'A lonely beacon by the sea.')
  );

  const schema = executeDbQuery(store.path, {}) as { views: { name: string }[] };
  expect(schema.views.map((view) => view.name)).toEqual([
    'agent_resources',
    'agent_chats',
    'agent_messages',
    'agent_usage',
    'agent_helper_inputs',
  ]);

  const found = executeDbQuery(store.path, {
    sql: "SELECT id, title, json_extract(document, '$.card.description') AS desc FROM agent_resources WHERE id=?",
    params: [bot.id],
  }) as { rows: Record<string, unknown>[] };
  expect(found.rows).toEqual([
    { id: bot.id, title: 'Lighthouse Bot', desc: 'A lonely beacon by the sea.' },
  ]);

  // sqlite_master / PRAGMA return the schema view notice rather than raw sqlite metadata
  const master = executeDbQuery(store.path, {
    sql: 'SELECT name FROM sqlite_master',
  }) as { note?: string };
  expect(master.note).toContain('not queryable');

  // Sensitive tables, writes, and load_extension are strictly denied
  for (const blocked of [
    'SELECT * FROM app_metadata',
    'SELECT * FROM access_sessions',
    'SELECT * FROM push_subscriptions',
    "SELECT load_extension('evil')",
    'DELETE FROM chats',
    'SELECT 1; DROP TABLE chats',
  ]) {
    expect(() => executeDbQuery(store.path, { sql: blocked }), blocked).toThrow();
  }
});

test('foldToolEvents folds older bulky reads while preserving recent reads and all mutations verbatim', () => {
  const big = 'x'.repeat(1_200);
  const events: ToolEvent[] = [
    {
      callId: 'r1',
      name: 'resource_read',
      args: { kind: 'content', id: 'bot-1' },
      result: { id: 'bot-1', revision: 3, text: big },
      denied: false,
    },
    {
      callId: 'w1',
      name: 'resource_patch',
      args: { kind: 'content', id: 'bot-1' },
      result: { id: 'bot-1', revision: 4, note: big },
      denied: false,
    },
    {
      callId: 'r2',
      name: 'db_query',
      args: { sql: 'SELECT 1' },
      result: { rows: [{ a: big }] },
      denied: false,
    },
    {
      callId: 'r3',
      name: 'guide_read',
      args: { name: 'CBS' },
      result: { text: big },
      denied: false,
    },
    {
      callId: 'r4',
      name: 'code_check',
      args: { action: 'diagnose' },
      result: { findings: [big] },
      denied: false,
    },
    {
      callId: 'r5',
      name: 'story_edit',
      args: { action: 'read' },
      result: { text: big },
      denied: false,
    },
    {
      callId: 'r6',
      name: 'resource_read',
      args: { id: 'bot-2' },
      result: { text: big },
      denied: false,
    },
  ];
  const isRead = (event: ToolEvent) => event.name !== 'resource_patch';
  const { events: folded, foldedCallIds } = foldToolEvents(events, isRead, 4);

  expect([...foldedCallIds]).toEqual(['r1', 'r2']);
  expect(folded[0]!.result).toMatchObject({
    folded: true,
    tool: 'resource_read',
    summary: { id: 'bot-1', revision: 3, textChars: 1_200 },
  });
  // Mutation receipt is NEVER folded even when older and large
  expect(folded[1]).toEqual(events[1]);
  expect(folded[2]!.result).toMatchObject({
    folded: true,
    tool: 'db_query',
    summary: { rowsCount: 1 },
  });
  // Latest 4 reads remain verbatim
  expect(folded[3]).toEqual(events[3]);
  expect(folded[4]).toEqual(events[4]);
  expect(folded[5]).toEqual(events[5]);
  expect(folded[6]).toEqual(events[6]);
});
