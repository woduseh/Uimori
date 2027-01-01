import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { CHAT_BACKUP_FORMAT, CHAT_BACKUP_VERSION } from '../core/chat-backup.js';
import { importCraftedChatArchive } from './fixtures/chat-archive.js';
import { captureChatCopy } from '../server/chat/chat-copy.js';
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

describe('Execution retention and legacy chat backup import', () => {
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
      const profile = store.profiles.get(chat.id);
      store.profiles.update(chat.id, {
        expectedRevision: profile.revision,
        authorNote: '작가 노트 보존 확인',
      });
      const copy = captureChatCopy(store, chat.id);
      const selected = copy.transcript.packageAttachments.map((ref) => ({
        kind: 'content' as const,
        id: ref.id,
      }));
      const resources = captureResourceBundle(store, selected, 'preserve');
      const firstSource = resources.contents[0]?.source;
      if (firstSource && 'package' in firstSource && firstSource.package) {
        (firstSource.package as Record<string, unknown>).imageHandoff = {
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

      const imported = await importCraftedChatArchive(
        store,
        {
          source: store,
          resources,
          backup: {
            format: CHAT_BACKUP_FORMAT,
            version: CHAT_BACKUP_VERSION,
            createdAt: new Date().toISOString(),
            title: chat.title,
            chats: [copy],
          },
        },
        'legacy-lore-import-key'
      );
      expect(imported.created).toBe(true);
      expect(imported.chats).toHaveLength(1);
      const restoredProfile = store.profiles.get(imported.chats[0]!.id);
      expect(restoredProfile.authorNote).toBe('작가 노트 보존 확인');
      expect(restoredProfile).not.toHaveProperty('image');
      expect(restoredProfile).not.toHaveProperty('imageTranslation');
    } finally {
      store.close();
    }
  });
});
