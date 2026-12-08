import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { CHAT_BACKUP_FORMAT, CHAT_BACKUP_VERSION } from '../core/chat-backup.js';
import { importChatBackup } from '../server/chat/chat-backup.js';
import { captureChatCopy } from '../server/chat/chat-copy.js';
import { DATABASE_SCHEMA_VERSION, databaseSchemaVersion } from '../server/db/database-schema.js';
import {
  pruneExpiredExecutionInputs,
  releaseCompletedIllustrationInputs,
} from '../server/execution/execution-retention.js';
import { captureResourceBundle } from '../server/library/resource-bundle.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';

const ownedDirs: string[] = [];

function tempDbPath(name = 'schema-v19.sqlite') {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-schema-v19-'));
  ownedDirs.push(dir);
  return join(dir, name);
}

afterEach(() => {
  for (const dir of ownedDirs.splice(0)) {
    const rel = relative(resolve(tmpdir()), resolve(dir));
    if (isAbsolute(rel) || rel.startsWith('..') || !rel.startsWith('uimori-schema-v19-'))
      throw new Error('Unsafe cleanup');
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Schema v19 migration and retention', () => {
  test('v18 -> v19 migration creates backup, migrates active author_notes, drops legacy tables, and cleans bloat', () => {
    const dbPath = tempDbPath();
    const seed = new Store(dbPath);
    const chat = createFixtureChat(seed, 'Migration Chat');
    const run = seed.createRun(
      chat.id,
      {
        request: 'Opening',
        expectedRevision: chat.headRevision,
        expectedSettingsRevision: chat.settingsRevision,
        idempotencyKey: randomUUID(),
      },
      (c) => ({
        chatId: chat.id,
        parentRevision: c.headRevision,
        settingsRevision: c.settingsRevision,
        settings: c.settings,
        request: 'Opening',
        history: [],
        resources: [],
      })
    ).run;
    seed.startRun(run.id);
    const source = seed.completeRun(run.id, 'First scene text.', {
      modelCalls: 0,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
    });

    const botId = seed.organization.metadata(chat.id)!.botId;

    // Simulate a realistic v18 database shape before upgrading to v19.
    seed.db.exec('PRAGMA foreign_keys=OFF;');
    seed.db.exec(`
      CREATE TABLE helper_artifact_jobs(id TEXT PRIMARY KEY);
      CREATE TABLE helper_artifacts(id TEXT PRIMARY KEY, job_id TEXT REFERENCES helper_artifact_jobs(id));
      CREATE TABLE helper_conversation_groups(id TEXT PRIMARY KEY);
      CREATE TABLE helper_conversation_memberships(conversation_id TEXT PRIMARY KEY, group_id TEXT REFERENCES helper_conversation_groups(id));
      CREATE TABLE helper_message_changes(message_id TEXT PRIMARY KEY);
      CREATE TABLE helper_seed_messages(id TEXT PRIMARY KEY);
      CREATE TABLE outline_reviews(id TEXT PRIMARY KEY);
      CREATE TABLE chat_lore_overrides(id TEXT PRIMARY KEY);
      CREATE TABLE chat_override_heads(chat_id TEXT PRIMARY KEY);
      CREATE TABLE chat_override_operations(id TEXT PRIMARY KEY);
      CREATE TABLE chat_option_operations(id TEXT PRIMARY KEY);
      CREATE TABLE outline_batches(id TEXT PRIMARY KEY);
      CREATE TABLE chat_folders(id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, title TEXT NOT NULL);
      INSERT INTO chat_folders(id, bot_id, title) VALUES ('folder-1', '${botId}', 'Old Folder');

      DROP TABLE chat_organization;
      CREATE TABLE chat_organization(
        chat_id TEXT PRIMARY KEY REFERENCES chats(id),
        bot_id TEXT NOT NULL,
        folder_id TEXT REFERENCES chat_folders(id),
        revision INTEGER NOT NULL CHECK(revision>0),
        sort_position INTEGER NOT NULL
      );
      INSERT INTO chat_organization(chat_id, bot_id, folder_id, revision, sort_position)
        VALUES ('${chat.id}', '${botId}', 'folder-1', 3, 7);

      DROP TABLE helper_task_attempts;
      CREATE TABLE helper_task_attempts(
        task_id TEXT NOT NULL REFERENCES helper_tasks(id) ON DELETE CASCADE,
        attempt_id TEXT PRIMARY KEY REFERENCES attempts(id) ON DELETE CASCADE,
        purpose TEXT NOT NULL,
        segment INTEGER NOT NULL,
        artifact_job_id TEXT REFERENCES helper_artifact_jobs(id) ON DELETE SET NULL
      );

      DROP TABLE chat_author_notes;
      CREATE TABLE author_notes(
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats(id),
        entry TEXT NOT NULL,
        retired_at TEXT,
        replaces_id TEXT REFERENCES author_notes(id)
      );
      CREATE TABLE author_note_heads(chat_id TEXT PRIMARY KEY REFERENCES chats(id), revision INTEGER NOT NULL);
      CREATE TABLE author_note_commands(chat_id TEXT NOT NULL REFERENCES chats(id), request_key TEXT NOT NULL, command TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(chat_id,request_key));

      DROP TABLE access_sessions;
      CREATE TABLE access_sessions(token_hash TEXT PRIMARY KEY, authority_hash TEXT NOT NULL);
      INSERT INTO access_sessions(token_hash, authority_hash) VALUES ('tok-1', 'auth-1');
    `);

    const noteA = {
      id: 'note-a',
      chatId: chat.id,
      atRevision: source.id,
      atHash: source.hash,
      kind: 'author-note',
      text: 'Old replaced text',
      declaration: { author: 'user', text: 'Old replaced text' },
    };
    const noteB = {
      id: 'note-b',
      chatId: chat.id,
      atRevision: source.id,
      atHash: source.hash,
      kind: 'author-note',
      text: 'Current active note',
      declaration: { author: 'user', text: 'Current active note' },
    };
    const noteC = {
      id: 'note-c',
      chatId: chat.id,
      atRevision: source.id,
      atHash: source.hash,
      kind: 'author-note',
      text: 'Will be retired',
      declaration: { author: 'user', text: 'Will be retired' },
    };
    const noteCRetire = {
      id: 'note-c-retire',
      chatId: chat.id,
      atRevision: source.id,
      atHash: source.hash,
      kind: 'author-note',
      text: '',
      declaration: { author: 'user', text: '' },
      retired: true,
    };

    const insNote = seed.db.prepare(
      'INSERT INTO author_notes(id,chat_id,entry,retired_at,replaces_id) VALUES(?,?,?,NULL,?)'
    );
    insNote.run(noteA.id, chat.id, JSON.stringify(noteA), null);
    insNote.run(noteB.id, chat.id, JSON.stringify(noteB), noteA.id);
    insNote.run(noteC.id, chat.id, JSON.stringify(noteC), null);
    insNote.run(noteCRetire.id, chat.id, JSON.stringify(noteCRetire), noteC.id);
    seed.db.prepare('INSERT INTO author_note_heads(chat_id,revision) VALUES(?,?)').run(chat.id, 4);

    const nowIso = new Date().toISOString();
    seed.db
      .prepare('INSERT INTO events(chat_id,kind,entity_id,at) VALUES(?,?,?,?)')
      .run(chat.id, 'prompt-workspace.updated', '1', nowIso);
    seed.db
      .prepare('INSERT INTO events(chat_id,kind,entity_id,at) VALUES(?,?,?,?)')
      .run(chat.id, 'illustration-settings.updated', '1', nowIso);
    seed.db
      .prepare('INSERT INTO events(chat_id,kind,entity_id,at) VALUES(?,?,?,?)')
      .run(chat.id, 'chat.title.manual', chat.id, nowIso);

    seed.db
      .prepare(
        `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,generation,owner,attempt,input,diagnostic,error,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        'illu-1',
        chat.id,
        source.id,
        source.hash,
        'manual',
        'completed',
        1,
        null,
        1,
        JSON.stringify({
          prompt: 'keep me',
          visualCanon: 'huge visual canon',
          characterProfiles: ['profile'],
          sceneAppearanceNotes: 'notes',
        }),
        null,
        null,
        nowIso,
        nowIso
      );

    seed.db.exec('PRAGMA user_version=18; PRAGMA foreign_keys=ON;');
    seed.close();

    const upgraded = new Store(dbPath);
    try {
      expect(databaseSchemaVersion(upgraded.db)).toBe(DATABASE_SCHEMA_VERSION);
      expect(upgraded.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      const backups = readdirSync(dirname(dbPath)).filter((name) =>
        name.startsWith(`schema-v19.sqlite.pre-v${DATABASE_SCHEMA_VERSION}-from-v18-`)
      );
      expect(backups).toHaveLength(1);

      const dropped = [
        'helper_artifacts',
        'helper_artifact_jobs',
        'helper_conversation_groups',
        'helper_conversation_memberships',
        'helper_message_changes',
        'helper_seed_messages',
        'outline_reviews',
        'chat_lore_overrides',
        'chat_override_heads',
        'chat_override_operations',
        'chat_folders',
        'author_notes',
        'author_note_heads',
        'author_note_commands',
        'chat_option_operations',
        'outline_batches',
      ];
      for (const table of dropped) {
        expect(
          upgraded.db
            .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
            .get(table),
          `table ${table} should be dropped`
        ).toBeUndefined();
      }

      const orgCols = upgraded.db
        .prepare('PRAGMA table_info(chat_organization)')
        .all()
        .map((c) => String(c.name));
      expect(orgCols).not.toContain('folder_id');
      expect(upgraded.organization.metadata(chat.id)).toEqual({
        botId,
        organizationRevision: 3,
        sortPosition: 7,
      });

      const attemptCols = upgraded.db
        .prepare('PRAGMA table_info(helper_task_attempts)')
        .all()
        .map((c) => String(c.name));
      expect(attemptCols).not.toContain('artifact_job_id');

      expect(upgraded.story.notes.revision(chat.id)).toBe(4);
      const activeNotes = upgraded.story.notes.entries(
        upgraded.story.notes.scope(chat.id, source.id)
      );
      expect(activeNotes.map((n) => n.id)).toEqual(['note-b']);
      expect(activeNotes[0]?.text).toBe('Current active note');

      const sessionRow = upgraded.db
        .prepare('SELECT last_seen_at FROM access_sessions WHERE token_hash=?')
        .get('tok-1') as { last_seen_at: number };
      expect(sessionRow.last_seen_at).toBeGreaterThan(0);

      const eventKinds = (
        upgraded.db.prepare('SELECT kind FROM events WHERE chat_id=?').all(chat.id) as {
          kind: string;
        }[]
      ).map((r) => r.kind);
      expect(eventKinds).not.toContain('prompt-workspace.updated');
      expect(eventKinds).not.toContain('illustration-settings.updated');
      expect(eventKinds).toContain('chat.title.manual');

      const illuInput = JSON.parse(
        String(
          (
            upgraded.db.prepare('SELECT input FROM illustration_jobs WHERE id=?').get('illu-1') as {
              input: string;
            }
          ).input
        )
      ) as Record<string, unknown>;
      expect(illuInput.prompt).toBe('keep me');
      expect(illuInput.visualCanon).toBe('huge visual canon');
      expect(illuInput.characterProfiles).toBeUndefined();
      expect(illuInput.sceneAppearanceNotes).toBeUndefined();
    } finally {
      upgraded.close();
    }
  });

  test('retention prunes old transient events while keeping title/fork events and strips completed illustration bloat', () => {
    const store = new Store(tempDbPath('retention.sqlite'));
    try {
      const chat = createFixtureChat(store, 'Retention Chat');
      const run = store.createRun(
        chat.id,
        {
          request: 'Hello',
          expectedRevision: chat.headRevision,
          expectedSettingsRevision: chat.settingsRevision,
          idempotencyKey: randomUUID(),
        },
        (c) => ({
          chatId: chat.id,
          parentRevision: c.headRevision,
          settingsRevision: c.settingsRevision,
          settings: c.settings,
          request: 'Hello',
          history: [],
          resources: [],
        })
      ).run;
      store.startRun(run.id);
      const source = store.completeRun(run.id, 'Scene body.', {
        modelCalls: 0,
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
      });

      const oldIso = new Date(Date.now() - 10 * 86_400_000).toISOString();
      const recentIso = new Date().toISOString();
      const insEvent = store.db.prepare(
        'INSERT INTO events(chat_id,kind,entity_id,at) VALUES(?,?,?,?)'
      );
      insEvent.run(chat.id, 'run.completed', 'old-run', oldIso);
      insEvent.run(chat.id, 'chat.title.generated', chat.id, oldIso);
      insEvent.run(chat.id, 'chat.title.manual', chat.id, oldIso);
      insEvent.run(chat.id, 'chat.forked', '{}', oldIso);
      insEvent.run(chat.id, 'run.completed', 'recent-run', recentIso);

      store.db
        .prepare(
          `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,generation,owner,attempt,input,diagnostic,error,created_at,updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          'illu-ret',
          chat.id,
          source.id,
          source.hash,
          'manual',
          'completed',
          1,
          null,
          1,
          JSON.stringify({
            prompt: 'kept',
            visualCanon: 'strip-me',
            characterProfiles: ['strip-me'],
            sceneAppearanceNotes: 'strip-me',
          }),
          null,
          null,
          recentIso,
          recentIso
        );

      releaseCompletedIllustrationInputs(store.db, 'illu-ret');
      const stripped = JSON.parse(
        String(
          (
            store.db.prepare('SELECT input FROM illustration_jobs WHERE id=?').get('illu-ret') as {
              input: string;
            }
          ).input
        )
      ) as Record<string, unknown>;
      expect(stripped).toEqual({ prompt: 'kept', visualCanon: 'strip-me' });

      pruneExpiredExecutionInputs(store.db);
      const remaining = store.db
        .prepare('SELECT kind, entity_id FROM events WHERE chat_id=? ORDER BY seq')
        .all(chat.id) as { kind: string; entity_id: string }[];
      expect(remaining.some((e) => e.kind === 'run.completed' && e.entity_id === 'old-run')).toBe(
        false
      );
      expect(
        remaining.some((e) => e.kind === 'run.completed' && e.entity_id === 'recent-run')
      ).toBe(true);
      expect(remaining.some((e) => e.kind === 'chat.title.generated')).toBe(true);
      expect(remaining.some((e) => e.kind === 'chat.title.manual')).toBe(true);
      expect(remaining.some((e) => e.kind === 'chat.forked')).toBe(true);
    } finally {
      store.close();
    }
  });

  test('legacy chat backup with retired authoring, worldState, sceneMemos, profile.image, and imageHandoff fields imports cleanly', async () => {
    const store = new Store(tempDbPath('backup-legacy.sqlite'));
    try {
      const chat = createFixtureChat(store, 'Legacy Backup Compat');
      const profile = store.product.profile(chat.id);
      store.product.updateProfile(chat.id, {
        expectedRevision: profile.revision,
        authorNote: '작가 노트 보존 확인',
      });
      const copy = captureChatCopy(store, chat.id);
      const selected = copy.transcript.packageAttachments.map((ref) => ({
        kind: 'content' as const,
        id: ref.id,
      }));
      const resources = captureResourceBundle(store, selected, 'preserve');
      if (resources.contents[0]?.source.package) {
        (resources.contents[0].source.package as Record<string, unknown>).imageHandoff = {
          owner: 'jev',
          reason: 'legacy-handoff',
        };
      }
      copy.state.profile = {
        ...copy.state.profile,
        image: true,
        imageTranslation: false,
      } as never;
      copy.state.authoring = {
        outline: [{ id: 'n-1', level: 'arc', title: 'Old arc' }],
        outlineSources: [],
        outlineFocusId: 'n-1',
        options: {},
        lore: [
          {
            selector: {
              target: 'package',
              role: 'bot',
              packageId: 'legacy-bot',
              loreId: '1',
              field: 'text',
            },
            value: 'Legacy lore override text',
          },
        ],
      } as never;
      (copy.state as Record<string, unknown>).worldState = {
        time: '밤',
        location: '부두',
        summary: '옛 세계 현황',
        goals: [],
        characters: [],
      };
      (copy.state as Record<string, unknown>).sceneMemos = [{ atIndex: 0, memo: '옛 메모' }];

      const imported = await importChatBackup(store, {
        backup: {
          format: CHAT_BACKUP_FORMAT,
          version: CHAT_BACKUP_VERSION,
          createdAt: new Date().toISOString(),
          title: chat.title,
          resources,
          chats: [copy],
        },
        idempotencyKey: 'legacy-lore-import-key',
      });
      expect(imported.created).toBe(true);
      expect(imported.chats).toHaveLength(1);
      const restoredProfile = store.product.profile(imported.chats[0]!.id);
      expect(restoredProfile.authorNote).toBe('작가 노트 보존 확인');
      expect(restoredProfile).not.toHaveProperty('image');
      expect(restoredProfile).not.toHaveProperty('imageTranslation');
    } finally {
      store.close();
    }
  });
});
