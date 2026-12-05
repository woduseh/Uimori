import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  CHAT_DETACHED_TABLES,
  CHAT_OWNED_DELETE_TABLES,
  deleteChat,
  SOURCE_OWNED_DELETE_TABLES,
} from '../server/chat/chat-deletion.js';
import { Store } from '../server/store.js';
import { deleteLibraryItem } from '../server/library/library-deletion.js';
import { modelWorkspace, updateModelWorkspace } from '../server/library/prompt-workspace.js';
import { readChatVariables } from '../server/chat/chat-variables.js';
import { createFixtureChat } from './fixtures/chat.js';
import { prepareNativeFixtureRun } from './fixtures/native-run.js';

const directories: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-ownership-'));
  directories.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return store;
}

type TableRow = { name: string };
type ColumnRow = { name: string };
type ForeignKeyRow = { table: string; from: string; on_delete: string };

test('every schema table with chat_id or source_id is covered by CASCADE/SET NULL or chat-deletion.ts', () => {
  const store = createStore();
  const tables = store.db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .all() as TableRow[];

  const chatDeleteSet = new Set<string>(CHAT_OWNED_DELETE_TABLES);
  const chatDetachSet = new Set<string>(CHAT_DETACHED_TABLES);
  const sourceDeleteSet = new Set<string>(SOURCE_OWNED_DELETE_TABLES);

  const uncoveredChatTables: string[] = [];
  const uncoveredSourceTables: string[] = [];

  for (const { name } of tables) {
    const columns = (store.db.prepare(`PRAGMA table_info(${name})`).all() as ColumnRow[]).map(
      (column) => column.name
    );
    const foreignKeys = store.db
      .prepare(`PRAGMA foreign_key_list(${name})`)
      .all() as ForeignKeyRow[];

    if (columns.includes('chat_id')) {
      const hasChatCascade = foreignKeys.some(
        (fk) => fk.from === 'chat_id' && fk.table === 'chats' && fk.on_delete === 'CASCADE'
      );
      if (!hasChatCascade && !chatDeleteSet.has(name) && !chatDetachSet.has(name)) {
        uncoveredChatTables.push(name);
      }
    }

    if (columns.includes('source_id')) {
      const hasSourceCleanup = foreignKeys.some(
        (fk) =>
          fk.from === 'source_id' &&
          fk.table === 'sources' &&
          (fk.on_delete === 'CASCADE' || fk.on_delete === 'SET NULL')
      );
      if (!hasSourceCleanup && !sourceDeleteSet.has(name)) {
        uncoveredSourceTables.push(name);
      }
    }
  }

  expect(
    uncoveredChatTables,
    `Tables with chat_id missing ON DELETE CASCADE or chat-deletion.ts coverage: ${uncoveredChatTables.join(', ')}`
  ).toEqual([]);
  expect(
    uncoveredSourceTables,
    `Tables with source_id missing ON DELETE CASCADE/SET NULL or chat-deletion.ts coverage: ${uncoveredSourceTables.join(', ')}`
  ).toEqual([]);
});

test('deleteChat leaves zero orphan chat_id rows and passes PRAGMA foreign_key_check', async () => {
  const store = createStore();
  const chat = createFixtureChat(store, 'Ownership cleanup chat');
  const now = new Date().toISOString();
  const profile = {
    ...store.product.snapshot(chat.id),
    variableState: readChatVariables(store, chat.id),
  };
  const created = store.createRun(
    chat.id,
    {
      request: 'Scene one',
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: crypto.randomUUID(),
    },
    (current) => ({
      chatId: chat.id,
      parentRevision: chat.headRevision,
      settingsRevision: current.settingsRevision,
      settings: current.settings,
      request: 'Scene one',
      history: store.history(chat.headRevision),
      resources: store.product.resources(chat.id, profile),
      profile,
    })
  );
  const prepared = await prepareNativeFixtureRun(store, created.run);
  store.startRun(prepared.id);
  const source = store.completeRun(prepared.id, 'Scene body.', {
    modelCalls: 0,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
  });

  store.db
    .prepare('INSERT INTO scene_titles (source_id, title) VALUES (?, ?)')
    .run(source.id, 'First Lantern');
  store.db
    .prepare('INSERT INTO scene_memos (source_id, memo, updated_at) VALUES (?, ?, ?)')
    .run(source.id, 'Remember lantern.', now);
  store.db
    .prepare(
      'INSERT INTO chat_world_state (chat_id, revision, body, updated_at) VALUES (?, 1, ?, ?)'
    )
    .run(chat.id, JSON.stringify({ summary: 'Night at the lighthouse.' }), now);

  deleteChat(store, chat.id);

  expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  const tables = store.db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .all() as TableRow[];
  const leftovers: string[] = [];
  for (const { name } of tables) {
    const columns = (store.db.prepare(`PRAGMA table_info(${name})`).all() as ColumnRow[]).map(
      (column) => column.name
    );
    if (columns.includes('chat_id')) {
      const row = store.db
        .prepare(`SELECT COUNT(*) AS count FROM ${name} WHERE chat_id=?`)
        .get(chat.id) as { count: number };
      if (row.count > 0) leftovers.push(`${name}:${row.count}`);
    }
    if (columns.includes('source_id')) {
      const row = store.db
        .prepare(`SELECT COUNT(*) AS count FROM ${name} WHERE source_id=?`)
        .get(source.id) as { count: number };
      if (row.count > 0) leftovers.push(`${name}:${row.count}`);
    }
  }
  expect(leftovers).toEqual([]);
});

test('deleteLibraryItem clears main/translation/title routes while keeping helper/context/script refs', () => {
  const store = createStore();
  const connection = store.product.connection({
    title: 'Role Deletion Provider',
    protocol: 'openai-chat-v1',
    endpoint: 'http://127.0.0.1:1/v1',
    enabled: true,
  });
  const model = store.product.model({
    title: 'Shared Role Model',
    connectionId: connection.id,
    modelId: 'shared-model',
    maxOutputTokens: 1024,
    temperature: 0.7,
    enabled: true,
  });
  const current = modelWorkspace(store);
  updateModelWorkspace(store, {
    expectedRevision: current.revision,
    routes: { main: { id: model.id }, translation: { id: model.id } },
    titleModel: { id: model.id },
    helperModel: { id: model.id },
    contextModel: { id: model.id },
    scriptModel: { id: model.id },
    translationPolicy: current.translationPolicy,
  });

  deleteLibraryItem(store, 'model', model.id, { expectedRevision: model.revision });

  const after = modelWorkspace(store);
  expect(after.routes.main).toBeNull();
  expect(after.routes.translation).toBeNull();
  expect(after.titleModel).toBeNull();
  expect(after.helperModel).toEqual({ id: model.id });
  expect(after.contextModel).toEqual({ id: model.id });
  expect(after.scriptModel).toEqual({ id: model.id });
});
