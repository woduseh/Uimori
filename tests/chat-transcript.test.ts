import { importCraftedChatArchive, roundTripChatArchive } from './fixtures/chat-archive.js';
import { afterEach, describe, expect, test } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { HttpError } from '../server/request-validation.js';
import { createFixtureChat } from './fixtures/chat.js';
import { exportChatTranscript, importChatTranscript } from '../server/chat/chat-transcript.js';
import { captureChatCopy } from '../server/chat/chat-copy.js';
import { captureResourceBundle } from '../server/library/resource-bundle.js';
import { CHAT_BACKUP_FORMAT, CHAT_BACKUP_VERSION } from '../core/chat-backup.js';
import { CHAT_TRANSCRIPT_FORMAT, validateChatTranscript } from '../core/chat-transcript.js';
import { editTranslation } from '../server/chat/source-editing.js';
import { successfulTranslation } from '../server/execution/translation-artifacts.js';
import { forkChat } from '../server/chat/chat-fork.js';
import { createApp } from '../server/app.js';
import type { Content } from '../core/product.js';
import type { RunSnapshot } from '../core/types.js';
import {
  exportManuscriptFile,
  manuscriptExportMetadata,
} from '../server/chat/manuscript-export.js';
import { readerDetail } from '../server/chat/reader.js';
import { deleteLibraryItem } from '../server/library/library-deletion.js';
import { softDeleteLibraryItem } from './fixtures/soft-delete.js';
import { nativeContent } from './fixtures/native-content.js';
import { nativePrompt } from './fixtures/native-prompt.js';
import { ChatOptionsStore } from '../server/chat/chat-options.js';
import {
  findOccurrenceRanges,
  matchingOriginalExcerpt,
  replaceAllOccurrences,
} from '../core/bulk-replace.js';
import { emptyTheme, validateTheme } from '../core/themes.js';
import { applyChatBulkReplace, previewChatBulkReplace } from '../server/chat/bulk-replace.js';

const owned: { directory: string; store: Store }[] = [];
afterEach(async () => {
  for (const item of owned.splice(0)) {
    item.store.close();
    const target = resolve(item.directory);
    const within = relative(resolve(tmpdir()), target);
    if (
      isAbsolute(within) ||
      within.startsWith('..') ||
      !basename(target).startsWith('Uimori transcript tests ')
    )
      throw new Error('Refusing cleanup outside owned test directory');
    await rm(target, { recursive: true, force: true });
  }
});
async function database() {
  const directory = await mkdtemp(join(tmpdir(), 'Uimori transcript tests '));
  const store = new Store(join(directory, 'story.sqlite'));
  owned.push({ directory, store });
  return store;
}
function turn(store: Store, chatId: string, request: string, value: string) {
  const chat = store.chat(chatId);
  const profile = store.profiles.snapshot(chatId);
  const run = store.createRun(
    chatId,
    {
      request,
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: randomUUID(),
    },
    (current) =>
      ({
        chatId,
        parentRevision: current.headRevision,
        settingsRevision: current.settingsRevision,
        settings: current.settings,
        request,
        history: store.history(current.headRevision),
        resources: store.profiles.resources(chatId, profile),
        profile,
      }) satisfies RunSnapshot
  ).run;
  store.startRun(run.id);
  return store.source(
    store.completeRun(run.id, value, {
      modelCalls: 2,
      inputTokens: 50,
      outputTokens: 80,
      costUsd: 0.02,
    }).id
  );
}
function authoredChat(store: Store) {
  const chat = createFixtureChat(store, 'Original story');
  const glossary = store.product.content({
    kind: 'module',
    title: 'Glossary',
    description: 'Synthetic test data',
    text: 'terms',
    loading: 'pinned',
    relatedIds: [],
  }) as Content;
  const profile = store.profiles.get(chat.id);
  store.profiles.update(chat.id, {
    expectedRevision: profile.revision,
    packageAttachments: [
      ...profile.packageAttachments!,
      { id: glossary.id, revision: glossary.revision, role: 'module' },
    ],
  });
  const first = turn(store, chat.id, 'Open the story', 'Scene one.');
  editTranslation(store, first.id, {
    text: '첫 장면.',
    expectedRevision: 0,
    expectedSourceHash: first.hash,
  });
  store.userNotes.write(chat.id, {
    text: 'Keep the narrator formal.',
    author: 'user',
    expectedRevision: 0,
    expectedHeadRevision: first.id,
    idempotencyKey: 'note-1',
  });
  const second = turn(store, chat.id, 'Continue', 'Scene two.');
  return { chat, glossary, first, second };
}
function pinFixedPrompt(store: Store, chatId: string) {
  const prompt = store.product.promptPreset({
    title: 'Pinned prompt',
    role: 'main',
    program: nativePrompt('Write', { customPromptTemplateToggle: 'tone=Tone=text' }),
  }) as { id: string; revision: number };
  const profile = store.profiles.get(chatId);
  store.profiles.update(chatId, {
    expectedRevision: profile.revision,
    pinned: { mainPromptPresetId: prompt.id },
  });
  const options = new ChatOptionsStore(store);
  const state = options.get(chatId);
  options.fixed(chatId, {
    expectedRevision: state.revision,
    binding: state.binding,
    values: { tone: 'bold' },
  });
  return prompt;
}
const requests = (store: Store, chatId: string) =>
  store.history(store.chat(chatId).headRevision).map((item) => {
    const src = store.source(item.revision);
    return src.runId ? store.run(src.runId).request : (src.requestText ?? '');
  });

describe('Markdown manuscript export', () => {
  test('exports only current edited source text for the chosen scene range', async () => {
    const store = await database();
    const { chat, first, second } = authoredChat(store);
    store.editSource(first.id, {
      expectedRevision: 0,
      text: '<p>Edited scene.</p>\nStatus: ready',
    });
    const body = {
      format: 'markdown' as const,
      mode: 'source' as const,
      expectedHeadRevision: second.id,
    };
    const full = exportManuscriptFile(store, chat.id, body);
    expect(full.filename).toBe('Original story-원문.md');
    expect(full.contentType).toBe('text/markdown; charset=utf-8');
    expect(full.body.toString('utf8')).toBe('<p>Edited scene.</p>\nStatus: ready\n\nScene two.\n');
    const selected = exportManuscriptFile(store, chat.id, { ...body, fromScene: 2, toScene: 2 });
    expect(selected.body.toString('utf8')).toBe('Scene two.\n');
    expect(selected.filename).toBe('Original story-2-2-원문.md');
    expect(selected.body.toString('utf8')).not.toMatch(
      /Continue|Keep the narrator|modelCalls|request/
    );
    expect(() =>
      exportManuscriptFile(store, chat.id, { ...body, fromScene: 2, toScene: 1 })
    ).toThrow('MANUSCRIPT_RANGE_INVALID');
    expect(() => exportManuscriptFile(store, chat.id, { ...body, fromScene: 3 })).toThrow(
      'MANUSCRIPT_RANGE_INVALID'
    );
    expect(() =>
      exportManuscriptFile(store, chat.id, { ...body, fromScene: '1' as unknown as number })
    ).toThrow('MANUSCRIPT_RANGE_INVALID');
    expect(() =>
      exportManuscriptFile(store, chat.id, {
        ...body,
        expectedHeadRevision: first.id,
        fromScene: '1' as unknown as number,
      })
    ).toThrow('MANUSCRIPT_RANGE_CHANGED');
  });

  test('saved translations must match each current source and never fall back to source', async () => {
    const store = await database();
    const { chat, first, second } = authoredChat(store);
    const body = {
      format: 'markdown' as const,
      mode: 'translation' as const,
      expectedHeadRevision: second.id,
    };
    expect(() => exportManuscriptFile(store, chat.id, body)).toThrow(
      expect.objectContaining({
        code: 'MANUSCRIPT_TRANSLATION_MISSING',
        params: { scenes: '2', total: 1 },
      })
    );
    expect(
      exportManuscriptFile(store, chat.id, { ...body, fromScene: 1, toScene: 1 }).body.toString(
        'utf8'
      )
    ).toBe('첫 장면.\n');
    editTranslation(store, second.id, {
      text: '둘째 장면.',
      expectedRevision: 0,
      expectedSourceHash: second.hash,
    });
    expect(exportManuscriptFile(store, chat.id, body).body.toString('utf8')).toBe(
      '첫 장면.\n\n둘째 장면.\n'
    );
    store.editSource(first.id, { expectedRevision: 0, text: 'Changed source.' });
    expect(() => exportManuscriptFile(store, chat.id, body)).toThrow(
      expect.objectContaining({
        code: 'MANUSCRIPT_TRANSLATION_MISSING',
        params: { scenes: '1', total: 1 },
      })
    );
    const current = store.sourceMetadata(first.id);
    editTranslation(store, first.id, {
      text: '고친 장면.',
      expectedRevision: store.source(first.id).translationRevision,
      expectedSourceHash: current.hash,
    });
    expect(exportManuscriptFile(store, chat.id, body).body.toString('utf8')).toBe(
      '고친 장면.\n\n둘째 장면.\n'
    );
  });

  test('the opening is scene 0, scene numbers agree with Reader and metadata excludes manuscript bodies', async () => {
    const store = await database();
    const { chat, first, second } = authoredChat(store);
    store.db
      .prepare(
        "UPDATE runs SET snapshot=json_set(snapshot,'$.packageStart.mode','authored') WHERE id=?"
      )
      .run(first.runId);
    const metadata = manuscriptExportMetadata(store, chat.id);
    expect(metadata.scenes).toEqual([{ number: 0 }, { number: 1 }]);
    expect(metadata.scenes.map((scene) => scene.number)).toEqual(
      readerDetail(store, chat.id, {}).reader.navigation.map((scene) => scene.number)
    );
    expect(JSON.stringify(metadata)).not.toMatch(
      /Scene one|Scene two|Open the story|Keep the narrator/
    );
    expect(
      exportManuscriptFile(store, chat.id, {
        format: 'markdown',
        mode: 'source',
        expectedHeadRevision: second.id,
        fromScene: 0,
        toScene: 0,
      }).body.toString('utf8')
    ).toBe('Scene one.\n');
    const empty = createFixtureChat(store, 'Empty');
    expect(manuscriptExportMetadata(store, empty.id).scenes).toEqual([]);
    expect(() =>
      exportManuscriptFile(store, empty.id, {
        format: 'markdown',
        mode: 'source',
        expectedHeadRevision: null,
      })
    ).toThrow('MANUSCRIPT_EMPTY');
  });

  test('strips incomplete trailing UTF-16 high surrogate when truncating a 99-char + emoji title for Markdown export', async () => {
    const store = await database();
    const emojiTitle = `${'a'.repeat(99)}🌙`;
    const chat = createFixtureChat(store, emojiTitle);
    const first = turn(store, chat.id, 'Request', 'Scene with long emoji title.');
    const exported = exportManuscriptFile(store, chat.id, {
      format: 'markdown',
      mode: 'source',
      expectedHeadRevision: first.id,
    });
    expect(exported.filename).toBe(`${'a'.repeat(99)}-원문.md`);
    expect(() => encodeURIComponent(exported.filename)).not.toThrow();

    // Also verify the trailing-dot/space + emoji boundary at index 98..100.
    const spacedChat = createFixtureChat(store, `${'b'.repeat(98)} 🌙`);
    const spacedFirst = turn(store, spacedChat.id, 'Request', 'Scene two.');
    const spacedExported = exportManuscriptFile(store, spacedChat.id, {
      format: 'markdown',
      mode: 'source',
      expectedHeadRevision: spacedFirst.id,
    });
    expect(spacedExported.filename).toBe(`${'b'.repeat(98)}-원문.md`);
    expect(() => encodeURIComponent(spacedExported.filename)).not.toThrow();
  });
});

describe('chat transcript export and import', () => {
  test('transcript import and fork preserve authored data despite a deleted unrelated bot default', async () => {
    const store = await database();
    const { chat, second } = authoredChat(store);
    const original = exportChatTranscript(store, chat.id);
    const bot = original.packageAttachments.find((item) => item.role === 'bot')!;
    const persona = store.product.content({
      kind: 'persona',
      title: 'Unrelated default',
      description: 'Synthetic',
      text: 'Only for new chats',
      loading: 'pinned',
      relatedIds: [],
    }) as Content;
    store.organization.updateDefaults({
      botId: bot.id,
      persona: { mode: 'persona', persona: { id: persona.id } },
    });
    deleteLibraryItem(store, 'content', persona.id, { expectedRevision: persona.revision });

    const imported = importChatTranscript(
      store,
      {
        transcript: original,
        idempotencyKey: 'deleted-default-import',
      },
      'library'
    );
    const fork = forkChat(store, chat.id, {
      fromRevision: second.id,
      idempotencyKey: 'deleted-default-fork',
    });
    for (const copied of [imported.chat, fork]) {
      const transcript = exportChatTranscript(store, copied.id);
      expect(transcript.entries).toEqual(original.entries);
      expect(transcript.notes).toEqual(original.notes);
      expect(transcript.packageAttachments).toEqual(original.packageAttachments);
      expect(transcript.packageAttachments.some((item) => item.role === 'persona')).toBe(false);
    }
    expect(exportChatTranscript(store, chat.id).entries).toEqual(original.entries);
  });

  test('one package keeps its bot and persona roles through transcript, fork and backup', async () => {
    const store = await database();
    const { chat } = authoredChat(store);
    const profile = store.profiles.get(chat.id);
    const bot = profile.packageAttachments!.find((item) => item.role === 'bot')!;
    store.profiles.update(chat.id, {
      expectedRevision: profile.revision,
      packageAttachments: [...profile.packageAttachments!, { ...bot, role: 'persona' }],
    });
    const transcript = exportChatTranscript(store, chat.id);
    expect(transcript.packageAttachments.filter((item) => item.id === bot.id)).toEqual([
      bot,
      { ...bot, role: 'persona' },
    ]);
    expect(validateChatTranscript(transcript)).toEqual(transcript);
    const imported = importChatTranscript(
      store,
      { transcript, idempotencyKey: 'shared-roles' },
      'library'
    );
    expect(imported.skippedAttachments).toEqual([]);
    const fork = forkChat(store, chat.id, {
      fromRevision: store.chat(chat.id).headRevision!,
      idempotencyKey: 'shared-roles-fork',
    });
    const destination = await database();
    const restored = await roundTripChatArchive(store, destination, chat.id, 'shared-roles-backup');
    for (const [owner, copied] of [
      [store, imported.chat],
      [store, fork],
      [destination, restored.chat],
    ] as const) {
      const result = exportChatTranscript(owner, copied.id);
      expect(result.entries).toEqual(transcript.entries);
      expect(result.notes).toEqual(transcript.notes);
      const references = result.packageAttachments.filter((item) =>
        ['bot', 'persona'].includes(item.role)
      );
      expect(references.map((item) => item.role)).toEqual(['bot', 'persona']);
      expect(references[0].id).toBe(references[1].id);
      expect(owner.attempts.list(copied.id)).toEqual([]);
    }
  });

  test('an app-created backup preserves more than 500 notes when restored', async () => {
    const store = await database();
    const chat = createFixtureChat(store, 'Many short notes');
    for (let index = 0; index < 501; index++)
      store.userNotes.write(chat.id, {
        text: `Preserved note ${index}`,
        author: 'Writer',
        expectedRevision: index,
        expectedHeadRevision: null,
        idempotencyKey: `note-${index}`,
      });
    const expectedNotes = exportChatTranscript(store, chat.id).notes;
    expect(expectedNotes).toHaveLength(501);
    const destination = await database();
    const restored = await roundTripChatArchive(store, destination, chat.id, 'many-notes');
    expect(exportChatTranscript(destination, restored.chat.id).notes).toEqual(expectedNotes);
  });

  test('export keeps current edits and matching translations while respecting note and source scope', async () => {
    const store = await database();
    const { chat, first, second } = authoredChat(store);
    const edited = store.editSource(first.id, {
      expectedRevision: 0,
      text: 'Edited first scene.\n\nPreserve these paragraphs.',
    });
    expect(exportChatTranscript(store, chat.id, first.id).entries).toEqual([
      { request: 'Open the story', text: edited.text, translation: null },
    ]);
    editTranslation(store, first.id, {
      text: '고친 첫 장면.',
      expectedRevision: edited.translationRevision!,
      expectedSourceHash: edited.hash,
    });
    store.userNotes.write(chat.id, {
      text: 'A note for the second scene.',
      author: 'user',
      expectedRevision: 1,
      expectedHeadRevision: second.id,
      idempotencyKey: 'later-note',
    });
    const partial = exportChatTranscript(store, chat.id, first.id);
    expect(partial.entries).toEqual([
      { request: 'Open the story', text: edited.text, translation: '고친 첫 장면.' },
    ]);
    expect(partial.notes).toEqual([
      { text: 'Keep the narrator formal.', author: 'user', atIndex: 0, kind: 'author-note' },
    ]);
    expect(exportChatTranscript(store, chat.id).notes).toEqual([
      { text: 'Keep the narrator formal.', author: 'user', atIndex: 0, kind: 'author-note' },
      { text: 'A note for the second scene.', author: 'user', atIndex: 1, kind: 'author-note' },
    ]);
    expect(exportChatTranscript(store, chat.id, null)).toMatchObject({ entries: [], notes: [] });
    const foreign = createFixtureChat(store, 'Foreign chat');
    expect(() => exportChatTranscript(store, foreign.id, first.id)).toThrow('Source outside chat');
  });

  test('external memory remains attributed reference data through transcript, fork and backup', async () => {
    const store = await database();
    const chat = createFixtureChat(store, 'Imported memory fixture');
    const origin = { fileHash: 'a'.repeat(64), entryId: 'lore-4', title: 'Earlier account' };
    store.userNotes.write(chat.id, {
      text: 'A character claims the old gate was open.',
      author: '가져온 자료',
      kind: 'imported-memory',
      origin,
      expectedRevision: 0,
      expectedHeadRevision: null,
      idempotencyKey: 'historical-memory',
    });
    turn(store, chat.id, 'Continue', 'The gate is closed.');
    const transcript = exportChatTranscript(store, chat.id);
    expect(transcript.version).toBe(2);
    expect(transcript.notes[0]).toMatchObject({ kind: 'imported-memory', origin, atIndex: null });
    const imported = importChatTranscript(
      store,
      { transcript, idempotencyKey: 'attributed-copy' },
      'library'
    );
    const fork = forkChat(store, imported.chat.id, {
      fromRevision: imported.chat.headRevision!,
      idempotencyKey: 'memory-fork',
    });
    for (const copied of [imported.chat, fork]) {
      expect(
        store.userNotes.entries(store.userNotes.scope(copied.id, copied.headRevision))[0]
      ).toMatchObject({ kind: 'imported-memory', origin, atRevision: null });
      expect(exportChatTranscript(store, copied.id).notes).toEqual(transcript.notes);
    }
    const fresh = await database();
    const restored = await roundTripChatArchive(store, fresh, imported.chat.id, 'memory-backup');
    expect(exportChatTranscript(fresh, restored.chat.id).notes).toEqual(transcript.notes);
    expect(() =>
      validateChatTranscript({
        ...transcript,
        notes: [{ ...transcript.notes[0], origin: undefined }],
      })
    ).toThrow();
  });

  test('a transcript carries authored history only and imports as a new chat with the same reading', async () => {
    const store = await database();
    const { chat, first, second } = authoredChat(store);
    const transcript = exportChatTranscript(store, chat.id);
    expect(transcript.format).toBe(CHAT_TRANSCRIPT_FORMAT);
    expect(transcript.title).toBe('Original story');
    expect(transcript.entries).toEqual([
      { request: 'Open the story', text: 'Scene one.', translation: '첫 장면.' },
      { request: 'Continue', text: 'Scene two.', translation: null },
    ]);
    expect(transcript.notes).toEqual([
      { text: 'Keep the narrator formal.', author: 'user', atIndex: 0, kind: 'author-note' },
    ]);
    expect(transcript.packageAttachments.map((item) => item.role)).toEqual(['bot', 'module']);
    expect(JSON.stringify(transcript)).not.toMatch(/snapshot|usage|attempt|runId/);
    expect(validateChatTranscript(JSON.parse(JSON.stringify(transcript)))).toEqual(transcript);

    const imported = importChatTranscript(
      store,
      { transcript, idempotencyKey: 'import-1' },
      'library'
    );
    expect(imported.created).toBe(true);
    expect(imported.skippedAttachments).toEqual([]);
    const id = imported.chat.id;
    expect(id).not.toBe(chat.id);
    const history = store.history(store.chat(id).headRevision);
    expect(history.map((item) => item.text)).toEqual(['Scene one.', 'Scene two.']);
    expect(requests(store, id)).toEqual(['Open the story', 'Continue']);
    for (const item of history) {
      const importedSource = store.source(item.revision);
      expect(importedSource.runId).toBeNull();
    }
    expect(
      Number(store.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE chat_id=?').get(id)!.n)
    ).toBe(0);
    expect(store.chat(id).headRevision).toBe(history[1].revision);
    expect(store.source(history[0].revision).parentRevision).toBeNull();
    expect(store.source(history[1].revision).parentRevision).toBe(history[0].revision);
    expect(history.map((item) => store.sourceOriginal(item.revision).hash)).toEqual([
      first.hash,
      second.hash,
    ]);
    const copiedFirst = store.source(history[0].revision);
    expect(copiedFirst.hash).toBe(first.hash);
    expect(successfulTranslation(store, copiedFirst)?.result?.text).toBe('첫 장면.');
    expect(successfulTranslation(store, store.source(history[1].revision))).toBeNull();
    const notes = store.userNotes.entries(store.userNotes.scope(id, store.chat(id).headRevision));
    expect(notes.map((note) => [note.text, note.atRevision])).toEqual([
      ['Keep the narrator formal.', history[0].revision],
    ]);
    const profile = store.profiles.get(id);
    expect(profile.packageAttachments?.map((item) => item.role)).toEqual(['bot', 'module']);
    expect(
      store.db
        .prepare("SELECT COUNT(*) AS n FROM jobs WHERE chat_id=? AND kind<>'translation'")
        .get(id)
    ).toEqual({ n: 0 });

    const again = exportChatTranscript(store, id);
    expect({ ...again, exportedAt: transcript.exportedAt, title: transcript.title }).toEqual(
      transcript
    );
    const fork = forkChat(store, id, {
      fromRevision: history[1].revision,
      idempotencyKey: 'fork-1',
    });
    expect(store.history(store.chat(fork.id).headRevision).map((item) => item.text)).toEqual([
      'Scene one.',
      'Scene two.',
    ]);
  });

  test('a fork keeps the deleted bot, module and pinned model its chat holds', async () => {
    const store = await database();
    const { chat, glossary, second } = authoredChat(store);
    const connection = store.product.connection({
      title: 'Pinned connection',
      protocol: 'fixture-sse-v1',
      endpoint: 'http://127.0.0.1:9',
      enabled: true,
    }) as { id: string; revision: number };
    const model = store.product.model({
      title: 'Pinned model',
      connectionId: connection.id,
      modelId: 'fixture',
      maxOutputTokens: 1024,
      temperature: null,
    }) as { id: string; revision: number };
    const profile = store.profiles.get(chat.id);
    store.profiles.update(chat.id, {
      expectedRevision: profile.revision,
      pinned: { mainModel: { id: model.id } },
    });
    const bot = store.product.stored(
      'content',
      profile.packageAttachments!.find((item) => item.role === 'bot')!.id
    );
    for (const [kind, item] of [
      ['content', bot],
      ['content', glossary],
      ['model', model],
    ] as const)
      softDeleteLibraryItem(store, kind, item);

    const fork = forkChat(store, chat.id, {
      fromRevision: second.id,
      idempotencyKey: 'deleted-held-fork',
    });
    const copied = store.profiles.get(fork.id);
    expect(copied.packageAttachments!.map(({ id, role }) => ({ id, role }))).toEqual([
      { id: bot.id, role: 'bot' },
      { id: glossary.id, role: 'module' },
    ]);
    expect(copied.pinned).toEqual({ mainModel: { id: model.id } });
  });

  test('a fork keeps a deleted pinned prompt and its fixed options and still refuses to run it', async () => {
    const store = await database();
    const { chat, second } = authoredChat(store);
    const prompt = pinFixedPrompt(store, chat.id);
    softDeleteLibraryItem(store, 'prompt-preset', prompt);

    const fork = forkChat(store, chat.id, {
      fromRevision: second.id,
      idempotencyKey: 'deleted-pinned-prompt-fork',
    });
    expect(store.profiles.get(fork.id).pinned).toEqual({ mainPromptPresetId: prompt.id });
    expect(new ChatOptionsStore(store).get(fork.id, 'preserve').fixedValues).toEqual({
      tone: 'bold',
    });
    expect(
      JSON.parse(
        String(
          store.db.prepare('SELECT body FROM chat_prompt_options WHERE chat_id=?').get(fork.id)!
            .body
        )
      )
    ).not.toHaveProperty('definitions');
    expect(() => store.profiles.snapshot(fork.id)).toThrow('PINNED_PROMPT_UNAVAILABLE');
  });

  test('a restored backup still refuses a pinned prompt that is not a main prompt', async () => {
    const store = await database();
    const { chat } = authoredChat(store);
    const prompt = store.product.promptPreset({
      title: 'Pinned prompt',
      role: 'main',
      text: 'Write',
    }) as { id: string };
    const profile = store.profiles.get(chat.id);
    store.profiles.update(chat.id, {
      expectedRevision: profile.revision,
      pinned: { mainPromptPresetId: prompt.id },
    });
    const copy = captureChatCopy(store, chat.id, undefined, true);
    const items = [
      ...new Map(
        copy.transcript.packageAttachments.map(({ id }) => [id, { kind: 'content' as const, id }])
      ).values(),
      { kind: 'prompt-preset' as const, id: prompt.id },
    ];
    const resources = captureResourceBundle(store, items, 'preserve');
    const pinned = resources.prompts.find((entry) => entry.source.id === prompt.id)!;
    pinned.source.role = 'translation';
    const destination = await database();
    await expect(
      importCraftedChatArchive(
        destination,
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
        'translation-pinned'
      )
    ).rejects.toThrow('PINNED_PROMPT_NOT_MAIN');
    expect(destination.chats()).toEqual([]);
  });

  test('a profile save keeps a deleted package it already holds and refuses a newly attached one', async () => {
    const store = await database();
    const { chat, glossary } = authoredChat(store);
    const persona = store.product.content({
      kind: 'persona',
      title: 'Traveler',
      description: 'Synthetic test data',
      text: 'A traveler',
      loading: 'pinned',
      relatedIds: [],
      package: nativeContent({ name: 'Traveler' }, {}, 'persona'),
    }) as Content;
    softDeleteLibraryItem(store, 'content', glossary);
    softDeleteLibraryItem(store, 'content', persona);
    const profile = store.profiles.get(chat.id);
    const held = profile.packageAttachments!;
    expect(() =>
      store.profiles.update(chat.id, {
        expectedRevision: profile.revision,
        packageAttachments: [
          ...held,
          { id: persona.id, revision: persona.revision, role: 'persona' },
        ],
      })
    ).toThrow('LIBRARY_ITEM_DELETED');
    const saved = store.profiles.update(chat.id, {
      expectedRevision: profile.revision,
      authorNote: 'Keep held packages',
      packageAttachments: held,
    });
    expect(saved.packageAttachments!.map(({ id, role }) => ({ id, role }))).toEqual(
      held.map(({ id, role }) => ({ id, role }))
    );
  });

  test('an import reports a deleted library package as skipped instead of attaching it', async () => {
    const store = await database();
    const { chat, glossary } = authoredChat(store);
    const transcript = exportChatTranscript(store, chat.id);
    softDeleteLibraryItem(store, 'content', glossary);
    const imported = importChatTranscript(
      store,
      { transcript, idempotencyKey: 'deleted-module' },
      'library'
    );
    expect(imported.skippedAttachments).toEqual([
      { id: glossary.id, revision: glossary.revision, role: 'module' },
    ]);
    expect(
      store.profiles.get(imported.chat.id).packageAttachments!.map((item) => item.role)
    ).toEqual(['bot']);
  });

  test('a replayed import key returns the same chat and missing library references are reported', async () => {
    const store = await database();
    const { chat } = authoredChat(store);
    const transcript = exportChatTranscript(store, chat.id);
    const first = importChatTranscript(
      store,
      { transcript, idempotencyKey: 'same-key' },
      'library'
    );
    const replay = importChatTranscript(
      store,
      { transcript, idempotencyKey: 'same-key' },
      'library'
    );
    expect(replay).toEqual({ chat: first.chat, created: false, skippedAttachments: [] });
    expect(store.chats().filter((item) => item.title === 'Original story')).toHaveLength(2);

    const withUnknown = {
      ...transcript,
      packageAttachments: [
        ...transcript.packageAttachments.filter((item) => item.role === 'bot'),
        { id: 'missing-module', revision: 3, role: 'module' },
      ],
    };
    const partial = importChatTranscript(
      store,
      {
        transcript: withUnknown,
        title: 'Restored',
        idempotencyKey: 'partial',
      },
      'library'
    );
    expect(partial.chat.title).toBe('Restored');
    expect(partial.skippedAttachments).toEqual([
      { id: 'missing-module', revision: 3, role: 'module' },
    ]);
    expect(
      store.profiles.get(partial.chat.id).packageAttachments!.map((item) => item.role)
    ).toEqual(['bot']);
    expect(
      importChatTranscript(
        store,
        {
          transcript: withUnknown,
          title: 'Restored',
          idempotencyKey: 'partial',
        },
        'library'
      )
    ).toEqual({ ...partial, created: false });

    const withoutBot = { ...transcript, packageAttachments: [] };
    expect(() =>
      importChatTranscript(store, { transcript: withoutBot, idempotencyKey: 'no-bot' }, 'library')
    ).toThrow('CHAT_TRANSCRIPT_BOT_REQUIRED');
  });

  test('chat backup restores transcript receipts as history without claiming destination keys', async () => {
    const store = await database();
    const { chat } = authoredChat(store);
    const transcript = exportChatTranscript(store, chat.id);
    const first = importChatTranscript(
      store,
      { transcript, idempotencyKey: 'portable-key' },
      'library'
    );
    const fresh = await database();
    const restored = await roundTripChatArchive(store, fresh, first.chat.id, 'restore');
    const historical = fresh.db
      .prepare('SELECT kind,entity_id FROM events WHERE chat_id=? AND kind LIKE ? ORDER BY seq')
      .all(restored.chat.id, 'chat.transcript-import%');
    expect(historical).toEqual(
      store.db
        .prepare('SELECT kind,entity_id FROM events WHERE chat_id=? AND kind LIKE ? ORDER BY seq')
        .all(first.chat.id, 'chat.transcript-import%')
        .map((row) => ({ ...row, kind: `${row.kind}.history` }))
    );
    const imported = importChatTranscript(
      fresh,
      {
        transcript: exportChatTranscript(fresh, restored.chat.id),
        title: 'New destination import',
        idempotencyKey: 'portable-key',
      },
      'library'
    );
    expect(imported.created).toBe(true);
    expect(imported.chat.id).not.toBe(restored.chat.id);
  });

  test('foreign formats, other versions and unknown fields are rejected before any write', async () => {
    const store = await database();
    const { chat } = authoredChat(store);
    const transcript = exportChatTranscript(store, chat.id);
    const before = store.chats().length;
    const cases: [unknown, string][] = [
      [{ ...transcript, format: 'uimori-archive' }, 'CHAT_TRANSCRIPT_INVALID_FORMAT'],
      [{ ...transcript, version: 3 }, 'CHAT_TRANSCRIPT_UNSUPPORTED_VERSION'],
      [{ ...transcript, runs: [] }, 'CHAT_TRANSCRIPT_UNKNOWN_FIELD'],
      ...[0, 1].map((revisionOffset): [unknown, string] => [
        {
          ...transcript,
          packageAttachments: [
            ...transcript.packageAttachments,
            {
              ...transcript.packageAttachments[0],
              revision: transcript.packageAttachments[0].revision + revisionOffset,
            },
          ],
        },
        'CHAT_TRANSCRIPT_DUPLICATE_REFERENCE',
      ]),
      [
        { ...transcript, entries: [{ request: 'x', text: '   ', translation: null }] },
        'CHAT_TRANSCRIPT_INVALID_TEXT',
      ],
      [
        { ...transcript, notes: [{ text: 'n', author: 'u', atIndex: 5 }] },
        'CHAT_TRANSCRIPT_INVALID_NOTE_ANCHOR',
      ],
    ];
    for (const [value, code] of cases)
      expect(() =>
        importChatTranscript(store, { transcript: value, idempotencyKey: code }, 'library')
      ).toThrow(new HttpError(400, code));
    expect(store.chats().length).toBe(before);
  });
});

test('the transcript routes download the file and create the chat over HTTP', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'Uimori transcript tests '));
  const app = await createApp({
    dbPath: join(directory, 'story.sqlite'),
    buildId: 'transcript-synthetic',
    instanceId: randomUUID(),
    testMode: true,
  });
  await app.ready();
  try {
    const { chat } = authoredChat(app.store);
    const headers = { host: '127.0.0.1', 'content-type': 'application/json' };
    const transcript = exportChatTranscript(app.store, chat.id);
    const manuscript = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/manuscript-export/download`,
      headers,
      payload: {
        format: 'markdown',
        mode: 'translation',
        expectedHeadRevision: app.store.chat(chat.id).headRevision,
      },
    });
    expect(manuscript.statusCode).toBe(409);
    expect(manuscript.json()).toEqual({
      code: 'MANUSCRIPT_TRANSLATION_MISSING',
      params: { scenes: '2', total: 1 },
    });
    const imported = await app.inject({
      method: 'POST',
      url: '/api/chats/import-transcript',
      headers,
      payload: JSON.stringify({ transcript, idempotencyKey: 'http-1' }),
    });
    expect(imported.statusCode, imported.body).toBe(200);
    const result = imported.json();
    expect(result.created).toBe(true);
    expect(requests(app.store, result.chat.id)).toEqual(['Open the story', 'Continue']);
    const rejected = await app.inject({
      method: 'POST',
      url: '/api/chats/import-transcript',
      headers,
      payload: JSON.stringify({ transcript: { format: 'other' }, idempotencyKey: 'http-2' }),
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json()).toEqual({ code: 'CHAT_TRANSCRIPT_INVALID' });
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a backup restores its profile, drops retired image flags and refuses a malformed profile without writing', async () => {
  const store = await database();
  const chat = createFixtureChat(store, 'Backup profile');
  turn(store, chat.id, 'Request', 'A scene.');
  const profile = store.profiles.get(chat.id);
  store.profiles.update(chat.id, {
    expectedRevision: profile.revision,
    authorNote: 'Keep the harbor bell.',
  });
  const copy = captureChatCopy(store, chat.id, undefined, true);
  const resources = captureResourceBundle(
    store,
    copy.transcript.packageAttachments.map(({ id }) => ({ kind: 'content' as const, id })),
    'preserve'
  );
  const restore = async (state: Record<string, unknown>, key: string) => {
    const destination = await database();
    const nextCopy = structuredClone(copy);
    nextCopy.state.profile = state as never;
    const result = importCraftedChatArchive(
      destination,
      {
        source: store,
        resources,
        backup: {
          format: CHAT_BACKUP_FORMAT,
          version: CHAT_BACKUP_VERSION,
          createdAt: new Date().toISOString(),
          title: chat.title,
          chats: [nextCopy],
        },
      },
      key
    );
    return { destination, result };
  };
  const saved = copy.state.profile;
  const { destination, result } = await restore(
    { ...saved, image: true, imageTranslation: false },
    'kept'
  );
  const restored = (await result).chat;
  expect(destination.profiles.get(restored.id)).toMatchObject({
    authorNote: 'Keep the harbor bell.',
  });
  expect(destination.profiles.get(restored.id)).not.toHaveProperty('image');
  expect(destination.profiles.get(restored.id)).not.toHaveProperty('imageTranslation');
  for (const [key, state] of [
    ['wrong-types', { authorNote: 12345 }],
    ['revision', { ...saved, expectedRevision: 999 }],
    ['attachments', { ...saved, packageAttachments: 'oops' }],
  ] as const) {
    const refused = await restore(state, key);
    await expect(refused.result).rejects.toMatchObject({ code: 'CHAT_BACKUP_INVALID' });
    expect(refused.destination.chats()).toEqual([]);
    expect(refused.destination.product.all('content')).toEqual([]);
  }
});

test('a transcript with two personas is refused before a chat or an import receipt exists', async () => {
  const store = await database();
  const chat = createFixtureChat(store, 'Two readers');
  turn(store, chat.id, 'Request', 'A scene.');
  const persona = (title: string) =>
    store.product.content({
      kind: 'persona',
      title,
      description: '',
      text: title,
      loading: 'pinned',
      relatedIds: [],
      package: nativeContent({ name: title, description: title }, {}, 'persona'),
    }) as Content;
  const transcript = exportChatTranscript(store, chat.id);
  transcript.packageAttachments.push(
    ...[persona('First reader'), persona('Second reader')].map((item) => ({
      id: item.id,
      revision: item.revision,
      role: 'persona' as const,
    }))
  );
  const chats = store.chats().length;
  expect(() =>
    importChatTranscript(store, { transcript, idempotencyKey: 'two-readers' }, 'library')
  ).toThrow('CHAT_TRANSCRIPT_DUPLICATE_REFERENCE');
  expect(store.chats()).toHaveLength(chats);
  expect(store.db.prepare('SELECT COUNT(*) AS n FROM import_operations').get()).toEqual({ n: 0 });
});

test('bulk replace previews and atomically applies translation replacements with CAS conflict check', async () => {
  const store = await database();
  const chat = createFixtureChat(store, 'Translation Fix');
  const s1 = turn(store, chat.id, 'Scene 1', 'Minho smiled quietly.');
  const s2 = turn(store, chat.id, 'Scene 2', 'Minho opened the letter.');
  editTranslation(store, s1.id, {
    text: '민오가 조용히 미소 지었다. 민오는 창밖을 보았다.',
    expectedRevision: 0,
    expectedSourceHash: s1.hash,
  });
  editTranslation(store, s2.id, {
    text: '민오는 편지를 열었다.',
    expectedRevision: 0,
    expectedSourceHash: s2.hash,
  });

  const preview = previewChatBulkReplace(store, chat.id, {
    find: '민오',
    replace: '민호',
    kind: 'translation',
    caseSensitive: true,
  });
  expect(preview.totalMatches).toBe(3);
  expect(preview.items).toHaveLength(2);

  const applied = applyChatBulkReplace(store, chat.id, {
    find: '민오',
    replace: '민호',
    kind: 'translation',
    caseSensitive: true,
    targets: preview.items.map((item) => ({
      sourceId: item.sourceId,
      kind: item.kind,
      expectedRevision: item.expectedRevision,
      expectedSourceHash: item.expectedSourceHash,
      expectedTextHash: item.expectedTextHash,
    })),
  });
  expect(applied.updatedCount).toBe(2);
  expect(applied.totalReplacements).toBe(3);

  expect(() =>
    applyChatBulkReplace(store, chat.id, {
      find: '민오',
      replace: '민호',
      kind: 'translation',
      caseSensitive: true,
      targets: [
        {
          sourceId: preview.items[0]!.sourceId,
          kind: 'translation',
          expectedRevision: preview.items[0]!.expectedRevision,
          expectedSourceHash: preview.items[0]!.expectedSourceHash,
          expectedTextHash: preview.items[0]!.expectedTextHash,
        },
      ],
    })
  ).toThrow(/REVISION_CONFLICT/);

  const original =
    'First English paragraph.\n\nSecond English paragraph with lantern.\n\nThird English paragraph.';
  const translated = '첫 번째 한국어 문단.\n\n등불이 빛나는 두 번째 문단.\n\n세 번째 한국어 문단.';
  const idx = translated.indexOf('등불이');
  expect(matchingOriginalExcerpt(translated, idx, idx + 3, original)).toBe(
    'Second English paragraph with lantern.'
  );
  expect(replaceAllOccurrences('Mira and MIRA', 'mira', '미라', false)).toEqual({
    text: '미라 and 미라',
    count: 2,
  });
  expect(
    replaceAllOccurrences(
      'Mira saw <span data-name="Mira">Mira</span> {{char::Mira}} <a2ui>{"name":"Mira"}</a2ui>',
      'Mira',
      'Sera',
      true,
      true
    )
  ).toEqual({
    text: 'Sera saw <span data-name="Mira">Sera</span> {{char::Mira}} <a2ui>{"name":"Mira"}</a2ui>',
    count: 2,
  });
  // Protects nested CBS macros and HTML comments while returning exact prose match ranges
  const nestedSource =
    'Mira <!-- Mira comment --> {{#if_pure {{equal::{{getvar::Mira}}::Mira}}}}Mira{{/if}}';
  expect(replaceAllOccurrences(nestedSource, 'Mira', 'Sera', true, true)).toEqual({
    text: 'Sera <!-- Mira comment --> {{#if_pure {{equal::{{getvar::Mira}}::Mira}}}}Sera{{/if}}',
    count: 2,
  });
  expect(findOccurrenceRanges(nestedSource, 'Mira', true, true)).toEqual([
    { start: 0, end: 4 },
    { start: nestedSource.lastIndexOf('Mira'), end: nestedSource.lastIndexOf('Mira') + 4 },
  ]);
});

test('validateTheme rejects CSS injection in colors', () => {
  expect(() =>
    validateTheme({
      ...emptyTheme('악성 테마'),
      colors: { light: { bg: 'red; background-image: url(evil)' }, dark: {} },
    })
  ).toThrow(/valid CSS color/);
});
