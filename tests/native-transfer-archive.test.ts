import { legacyChatBackupFixture, legacyChatBackupWithBot } from './fixtures/legacy-backup.js';
import { expect, test } from 'vitest';
import Fastify from 'fastify';
import { createHash, randomBytes } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
  utimesSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Store } from '../server/store.js';
import { transferRoutes } from '../server/library/transfer-routes.js';
import { uploadDirectory } from '../server/library/uploads.js';
import { putImageBlob } from '../server/illustration/package-images.js';
import { processImage } from '../server/illustration/image-processing.js';
import { readImage } from '../server/illustration/image-storage.js';
import {
  applyNativeArchive,
  exportNativeArchive,
  prepareNativeArchive,
} from '../server/library/native-transfer-archive.js';
import { bundleDigest, captureResourceBundle } from '../server/library/resource-bundle.js';
import { queueImageCleanup } from '../server/db/unused-data.js';
import { planUnusedData } from '../server/db/unused-data-scan.js';
import type { ChatCopy } from '../core/chat-backup.js';
import { readNativeArchive } from '../server/library/native-transfer-archive-codec.js';
import {
  exportChatBackupArchive,
  importChatBackupArchiveRequest,
  importChatBackup,
} from '../server/chat/chat-backup.js';
import { isNativeWorkContent, NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { defaultCreativePolicy } from '../core/creative-policy.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import {
  createEntity,
  createEpistemic,
  readNarrativeGraph,
} from '../server/library/narrative-graph-store.js';
import { asLegacyContent, nativeContent } from './fixtures/native-content.js';
import { createFixtureChat } from './fixtures/chat.js';
import { softDeleteLibraryItem } from './fixtures/soft-delete.js';
import { exportChatTranscript, importChatTranscript } from '../server/chat/chat-transcript.js';
import { restoreIllustrations } from '../server/illustration/illustration-copy.js';
import type { Content } from '../core/product.js';
import { prepareStoredRisuImport } from '../server/risu/risu-import-prepared.js';
import { readImportReceipt, saveImportReceipt } from '../server/library/import-operations.js';
import { startImportStagingCleanup } from '../server/library/import-staging-cleanup.js';
import { captureChatCopy, restoreChatCopy } from '../server/chat/chat-copy.js';
import { resolveVisibleContextForChat } from '../server/story/narrative-context.js';
import {
  frozenIllustrationReferences,
  illustrationReferences,
  updateIllustrationReferences,
} from '../server/illustration/illustration-settings.js';
import { remapIllustrationPackageReferences } from '../server/illustration/illustration-reference-copy.js';
import { saveChatGenerationDefaults } from '../server/chat/chat-generation-defaults.js';
import { ChatOptionsStore } from '../server/chat/chat-options.js';
import { nativePrompt } from './fixtures/native-prompt.js';
import { createPackageStart } from '../server/library/package-start.js';
import { completedSource, createTestStore } from './fixtures/story.js';
import { readerDetail } from '../server/chat/reader.js';
import { exportManuscript } from '../server/chat/manuscript-export.js';
import { ManuscriptSearch } from '../server/chat/manuscript-search.js';
import type { ManuscriptSearchInput } from '#contracts/operations';
import type { ReaderRun } from '../core/types.js';

function upload(store: Store, bytes: Buffer) {
  const id = randomBytes(16).toString('hex');
  mkdirSync(uploadDirectory(store.path), { recursive: true });
  writeFileSync(join(uploadDirectory(store.path), `${id}.bin`), bytes);
  return id;
}
async function bytes(stream: AsyncIterable<unknown>) {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNIK1/1HwAFVQKH+f6iOwAAAABJRU5ErkJggg==',
  'base64'
);
async function bot(
  store: Store,
  imageCount = 1,
  kind: 'bot' | 'module' = 'bot',
  modules: { id: string; revision: number }[] = []
) {
  const processed = await processImage(png),
    image = putImageBlob(store.product, {
      mime: processed.mime,
      base64: processed.bytes.toString('base64'),
    });
  const pkg = nativeContent(
    { name: 'Archive card', description: 'Authored original' },
    {
      images: Array.from({ length: imageCount }, (_, index) => ({
        id: `asset-${index}`,
        title: `Name ${index}`,
        description: '',
        blobHash: image.hash,
        mime: image.mime,
        allowedUse: 'both',
      })),
      modules,
    },
    kind
  );
  return store.product.content({
    kind,
    title: pkg.title,
    description: pkg.description,
    text: pkg.body,
    loading: 'pinned',
    relatedIds: [],
    package: pkg,
  }) as import('../core/product.js').LegacyRisuContent;
}

test('12,288 logical assets export as one binary image and reimport preserves names and durable retry', async () => {
  const source = createTestStore(),
    original = await bot(source, 12_288),
    app = Fastify();
  transferRoutes(app, source, () => {});
  const exported = await app.inject({
    method: 'POST',
    url: '/api/native-transfers/export-archive',
    payload: { items: [{ kind: 'content', id: original.id }] },
  });
  expect(exported.statusCode).toBe(200);
  const archive = exported.rawPayload,
    members = readNativeArchive(archive.length, (offset, length) =>
      archive.subarray(offset, offset + length)
    );
  const manifest = JSON.parse(members.get('manifest.json')!().toString());
  expect(manifest.images).toHaveLength(1);
  expect(manifest.resources.images[0]).not.toHaveProperty('base64');
  expect(members.size).toBe(2);
  const target = createTestStore(),
    destination = Fastify();
  transferRoutes(destination, target, () => {});
  const preview = await prepareNativeArchive(target, upload(target, archive), 'resources');
  const command = {
    preparedId: preview.preparedId,
    digest: preview.digest,
    idempotencyKey: 'stable-native',
  };
  const imported = await destination.inject({
    method: 'POST',
    url: '/api/native-transfers/apply-archive',
    payload: command,
  });
  expect(imported.statusCode).toBe(200);
  const receipt = imported.json(),
    saved = asLegacyContent(target.product.stored('content', receipt.items[0].id));
  expect(saved.package.images).toHaveLength(12_288);
  expect(saved.package.images!.at(-1)!.title).toBe('Name 12287');
  expect(readImage(target.db, saved.package.images![0].blobHash).bytes).toEqual(
    (await processImage(png)).bytes
  );
  expect(
    existsSync(join(uploadDirectory(target.path), 'native-prepared', preview.preparedId))
  ).toBe(false);
  for (let index = 0; index < 260; index++)
    saveImportReceipt(target, `unrelated-${index}`, 'digest', { index });
  const retry = await destination.inject({
    method: 'POST',
    url: '/api/native-transfers/apply-archive',
    payload: command,
  });
  expect(retry.statusCode).toBe(200);
  expect(retry.json().created).toBe(false);
  expect(retry.json().items).toEqual(receipt.items);

  const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const legacyStored = { ...receipt, created: true };
  saveImportReceipt(
    target,
    'archive:legacy-ui-archive',
    sha({ id: preview.preparedId, digest: preview.digest, modelBindings: [] }),
    legacyStored
  );
  const legacyReplay = await destination.inject({
    method: 'POST',
    url: '/api/native-transfers/apply-archive',
    payload: { ...command, idempotencyKey: 'legacy-ui-archive' },
  });
  expect(legacyReplay.statusCode, legacyReplay.body).toBe(200);
  expect(legacyReplay.json()).toEqual({ ...legacyStored, created: false });
  const legacyConflict = await destination.inject({
    method: 'POST',
    url: '/api/native-transfers/apply-archive',
    payload: {
      ...command,
      idempotencyKey: 'legacy-ui-archive',
      digest: '0'.repeat(64),
    },
  });
  expect(legacyConflict.statusCode).toBe(409);
  await destination.close();
  await app.close();
});

test('corrupt archive image is rejected before any resource or blob registration', async () => {
  const source = createTestStore(),
    original = await bot(source),
    app = Fastify();
  transferRoutes(app, source, () => {});
  const result = await app.inject({
    method: 'POST',
    url: '/api/native-transfers/export-archive',
    payload: { items: [{ kind: 'content', id: original.id }] },
  });
  const archive = Buffer.from(result.rawPayload);
  const firstLength = archive.readUInt32LE(18),
    firstName = archive.readUInt16LE(26),
    secondOffset = 30 + firstName + firstLength;
  const dataOffset = secondOffset + 30 + archive.readUInt16LE(secondOffset + 26);
  archive[dataOffset + 10] ^= 1;
  const target = createTestStore();
  await expect(prepareNativeArchive(target, upload(target, archive), 'resources')).rejects.toThrow(
    'NATIVE_TRANSFER_FILE_INVALID'
  );
  expect(target.product.all('content')).toHaveLength(0);
  expect(target.db.prepare('SELECT count(*) AS n FROM image_blobs').get()!.n).toBe(0);
  await app.close();
});

test('chat archive restores authored resources without execution and recovers receipt after staging expires', async () => {
  const source = createTestStore(),
    original = await bot(source),
    empty = createFixtureChat(source, 'Archive conversation', { botId: original.id });
  const transcript = exportChatTranscript(source, empty.id);
  transcript.entries = [
    {
      request: 'Continue',
      text: `Scene with ![image](/api/package-image-blobs/${original.package.images![0].blobHash})`,
      translation: null,
    },
  ];
  const chat = importChatTranscript(
    source,
    { transcript, idempotencyKey: 'source-chat' },
    'library'
  ).chat;
  const originalSettings = {
    maxCalls: 128,
    storyUi: true,
    storyUiStyle: 'theme:archive-theme',
  } as const;
  source.settings(chat.id, chat.settingsRevision, originalSettings);
  const image = readImage(source.db, original.package.images![0].blobHash);
  source.transaction(() =>
    restoreIllustrations(source, source.history(chat.headRevision), [
      {
        entry: 0,
        mime: 'image/webp',
        base64: image.bytes.toString('base64'),
        title: 'Displayed illustration',
      },
    ])
  );
  const archive = await bytes(exportChatBackupArchive(source, chat.id)),
    target = createTestStore();
  saveChatGenerationDefaults(target, {
    expectedRevision: 0,
    maxCalls: 1,
    storyUi: false,
    storyUiStyle: 'modern',
    autoRefusalRetryEnabled: true,
    autoRefusalMaxRetries: 2,
  });
  const preview = await prepareNativeArchive(target, upload(target, archive), 'chat');
  expect(preview.backup?.title).toBe('Archive conversation');
  const command = {
    preparedId: preview.preparedId,
    digest: preview.digest,
    idempotencyKey: 'stable-chat'.padEnd(100, '-'),
  };
  const restored = importChatBackupArchiveRequest(target, command);
  expect(restored.chat.title).toBe(chat.title);
  expect(restored.chat.id).not.toBe(chat.id);
  expect(restored.chat.settings).toEqual(originalSettings);
  expect(target.history(restored.chat.headRevision)[0].text).toBe(transcript.entries[0].text);
  expect(target.db.prepare('SELECT count(*) AS n FROM illustration_images').get()!.n).toBe(1);
  const illustration = target.db.prepare('SELECT hash,body FROM illustration_images').get()!;
  expect(illustration.hash).toBe(image.hash);
  expect(JSON.parse(String(illustration.body)).caption).toBe('Displayed illustration');
  expect(target.product.all('content')).toHaveLength(1);
  const saved = asLegacyContent(target.product.all('content')[0] as Content);
  expect(saved.package.nativeRisu.card.description).toBe('Authored original');
  expect(
    createHash('sha256')
      .update(readImage(target.db, saved.package.images![0].blobHash).bytes)
      .digest('hex')
  ).toBe(saved.package.images![0].blobHash);
  expect(
    existsSync(join(uploadDirectory(target.path), 'native-prepared', preview.preparedId))
  ).toBe(false);
  for (let index = 0; index < 260; index++)
    saveImportReceipt(target, `other-import-${index}`, 'digest', { index });
  expect(importChatBackupArchiveRequest(target, command).created).toBe(false);
  expect(target.chats()).toHaveLength(1);
});

test('a restored authored opening reads, numbers, exports and searches like the original across repeated archive round trips', async () => {
  const source = createTestStore();
  const pkg = nativeContent({ name: 'Ari', first_mes: 'Ari opens the observatory door.' });
  const content = source.product.content({
    kind: 'bot',
    title: pkg.title,
    description: '',
    text: '',
    loading: 'pinned',
    relatedIds: [],
    package: pkg,
  }) as Content;
  const chat = createFixtureChat(source, 'Authored opening', { botId: content.id });
  await createPackageStart(source, chat.id, {
    packageId: content.id,
    packageRevision: content.revision,
    startId: 'start-0',
    expectedSettingsRevision: chat.settingsRevision,
    expectedProfileRevision: source.profiles.get(chat.id).revision,
    idempotencyKey: 'authored-opening',
  });
  completedSource(source, chat.id, 'The telescope turned toward the comet.');

  async function reading(store: Store, chatId: string) {
    store.db
      .prepare(
        "UPDATE runs SET snapshot=json_set(snapshot,'$.displayModelTitle','Writer') WHERE chat_id=?"
      )
      .run(chatId);
    const detail = readerDetail(store, chatId, {});
    const runs = new Map((detail.runs as ReaderRun[]).map((run) => [run.id, run]));
    const head = store.chat(chatId).headRevision;
    const search = new ManuscriptSearch(store);
    try {
      return {
        scenes: detail.reader.navigation.map((item) => {
          const run = runs.get(store.source(item.id).runId!)!;
          return {
            number: item.number,
            opening: item.opening ?? false,
            runOpening: run.opening ?? false,
            modelTitle: run.modelTitle ?? null,
          };
        }),
        firstScene: exportManuscript(store, chatId, {
          mode: 'source',
          fromScene: 1,
          toScene: 1,
          expectedHeadRevision: head,
        }).markdown,
        search: (
          await search.search({
            query: 'comet',
            scope: 'chat',
            chatId,
            kinds: ['original'],
          } as ManuscriptSearchInput)
        ).items.map((item) => item.sceneNumber),
      };
    } finally {
      await search.close();
    }
  }
  async function restore(from: Store, chatId: string, key: string) {
    const [opening] = captureChatCopy(from, chatId, undefined, true).state.messages ?? [];
    expect(opening).toEqual({
      sourceId: expect.any(String),
      sourceHash: expect.any(String),
      opening: true,
    });
    const archive = await bytes(exportChatBackupArchive(from, chatId)),
      target = createTestStore();
    const preview = await prepareNativeArchive(target, upload(target, archive), 'chat');
    const restored = importChatBackupArchiveRequest(target, {
      preparedId: preview.preparedId,
      digest: preview.digest,
      idempotencyKey: key.padEnd(100, '-'),
    });
    return { store: target, chatId: restored.chat.id };
  }

  const original = await reading(source, chat.id);
  expect(original).toEqual({
    scenes: [
      { number: 0, opening: true, runOpening: true, modelTitle: null },
      { number: 1, opening: false, runOpening: false, modelTitle: 'Writer' },
    ],
    firstScene: 'The telescope turned toward the comet.\n',
    search: [1],
  });
  const restoredOpening = (restored: { store: Store; chatId: string }) =>
    restored.store.run(
      restored.store.source(
        restored.store.history(restored.store.chat(restored.chatId).headRevision)[0].revision
      ).runId!
    ).snapshot;
  const once = await restore(source, chat.id, 'first-restore');
  expect(restoredOpening(once).packageStart).toBeUndefined();
  expect(restoredOpening(once).nativeRisuAuthored).toMatchObject({
    action: 'copied-opening',
    greeting: true,
  });
  expect(await reading(once.store, once.chatId)).toEqual(original);
  const twice = await restore(once.store, once.chatId, 'second-restore');
  expect(restoredOpening(twice).nativeRisuAuthored).toEqual(
    restoredOpening(once).nativeRisuAuthored
  );
  expect(await reading(twice.store, twice.chatId)).toEqual(original);
});

test('old chat backups and copies omit restricted scenes without exposing their text or activating retired defaults', async () => {
  const source = createTestStore();
  const chat = createFixtureChat(source, '옛 설정이 있는 채팅');
  const first = completedSource(source, chat.id, '숨겨 둔 원문');
  const second = completedSource(source, chat.id, '공개 장면');
  const legacy = legacyChatBackupFixture(source, chat.id);
  const copy = legacy.chats[0]!;
  Object.assign(copy.state, {
    narrativeDefaults: {
      defaultPerspective: { person: 'first' },
      creativeOverrides: { mode: 'novel' },
      autoExtract: true,
      sceneOverrides: { [second.id]: { kind: 'omitted' } },
    },
    narrativeSceneOverrides: [
      {
        atSceneIndex: 0,
        override: { kind: 'restricted', visibleText: '이전 대체문', sourceHash: first.hash },
      },
    ],
  });
  const { resources, ...backup } = legacy;
  const archive = await bytes(exportNativeArchive(source, resources, backup));
  const target = createTestStore();
  const preview = await prepareNativeArchive(target, upload(target, archive), 'chat');
  const restored = importChatBackupArchiveRequest(target, {
    preparedId: preview.preparedId,
    digest: preview.digest,
    idempotencyKey: 'legacy-scenes-archive',
  }).chat;
  const jsonChat = (
    await importChatBackup(target, { backup: legacy, idempotencyKey: 'legacy-scenes-json' })
  ).chat;
  const local = restoreChatCopy(source, copy, 'legacy-scenes-copy');
  for (const [store, result] of [
    [source, local],
    [target, restored],
    [target, jsonChat],
  ] as const) {
    const [hidden, publicScene] = store.history(result.headRevision);
    expect(hidden.revision).not.toBe(first.id);
    expect(hidden.text).toBe(first.text);
    expect(publicScene.text).toBe(second.text);
    expect(store.narrativeLedger.readFrame(result.id).defaults).toEqual({
      sceneOverrides: { [hidden.revision]: { kind: 'omitted' } },
    });
    const visible = resolveVisibleContextForChat(store, result.id, 'reader')!.visible.history;
    expect(visible[0]).toEqual({ kind: 'omitted', sourceId: hidden.revision });
    expect(JSON.stringify(visible)).toContain(second.text);
    const exported = captureChatCopy(store, result.id);
    expect(exported.state).not.toHaveProperty('narrativeDefaults');
    expect(exported.state.narrativeSceneOverrides).toEqual([
      { atSceneIndex: 0, override: { kind: 'omitted' } },
    ]);
  }
});

test('invalid portable hiding rules reject the entire restore even when the backup includes retired defaults', async () => {
  const source = createTestStore();
  const chat = createFixtureChat(source, '장면 숨김 검증');
  completedSource(source, chat.id);
  const target = createTestStore();
  const hidden = { atSceneIndex: 0, override: { kind: 'omitted' } };
  for (const rules of [[hidden, hidden], [{ atSceneIndex: 0, override: { kind: 'unknown' } }]]) {
    const backup = legacyChatBackupFixture(source, chat.id);
    Object.assign(backup.chats[0]!.state, {
      narrativeDefaults: { autoExtract: false },
      narrativeSceneOverrides: rules,
    });
    await expect(
      importChatBackup(target, { backup, idempotencyKey: 'bad-rules' })
    ).rejects.toMatchObject({
      code: 'CHAT_BACKUP_INVALID',
    });
    expect(target.chats()).toHaveLength(0);
    expect(target.product.all('content')).toHaveLength(0);
  }
});

test('chat copies and backups preserve character appearances and remap only their owned images', async () => {
  const source = createTestStore();
  const descendant = await bot(source, 1, 'module');
  const intermediate = await bot(source, 0, 'module', [
    { id: descendant.id, revision: descendant.revision },
  ]);
  const original = await bot(source, 1, 'bot', [
    { id: intermediate.id, revision: intermediate.revision },
  ]);
  const chat = createFixtureChat(source, 'Character references', { botId: original.id });
  const local = source.assets.create(chat.id, {
    title: '채팅 초상',
    mime: 'image/png',
    base64: png.toString('base64'),
    description: '',
    actor: '',
    outfit: '',
    location: '',
    allowedUse: 'both',
  });
  const packageRef = `package:${original.id}:bot:asset-0`;
  const descendantRef = `package:${descendant.id}:module:asset-0`;
  const profiles = [
    { id: 'one', name: '하나', appearance: '푸른 눈과 긴 머리', referenceRef: local.id },
    { id: 'two', name: '둘', appearance: '은빛 머리', referenceRef: packageRef },
    { id: 'three', name: '셋', appearance: '주근깨' },
    { id: 'four', name: '넷', appearance: '검은 곱슬머리', referenceRef: descendantRef },
  ];
  updateIllustrationReferences(source, chat.id, {
    expectedRevision: 0,
    references: [
      { ref: packageRef, role: 'style' },
      { ref: descendantRef, role: 'style' },
    ],
    characterProfiles: profiles,
  });
  const copy = captureChatCopy(source, chat.id);
  expect(copy.transcript.packageAttachments.some((item) => item.id === descendant.id)).toBe(false);
  expect(copy.state.illustrationReferences?.images).toHaveLength(1);
  const localCopy = restoreChatCopy(source, copy, 'character-local-copy');
  const localSaved = illustrationReferences(source, localCopy.id);
  expect(localSaved.characterProfiles[0].referenceRef).not.toBe(local.id);
  expect(localSaved.characterProfiles[1].referenceRef).toBe(packageRef);
  expect(localSaved.characterProfiles[3].referenceRef).toBe(descendantRef);
  expect(source.assets.list(localCopy.id)).toHaveLength(1);

  const archive = await bytes(exportChatBackupArchive(source, chat.id));
  const target = createTestStore();
  const preview = await prepareNativeArchive(target, upload(target, archive), 'chat');
  const restored = importChatBackupArchiveRequest(target, {
    preparedId: preview.preparedId,
    digest: preview.digest,
    idempotencyKey: 'characters-archive',
  }).chat;
  const jsonTarget = createTestStore();
  const jsonChat = (
    await importChatBackup(jsonTarget, {
      backup: legacyChatBackupFixture(source, chat.id),
      idempotencyKey: 'characters-json',
    })
  ).chat;
  for (const [owner, result] of [
    [target, restored],
    [jsonTarget, jsonChat],
  ] as const) {
    const saved = illustrationReferences(owner, result.id);
    const importedBot = owner.profiles
      .get(result.id)
      .packageAttachments!.find((item) => item.role === 'bot')!;
    const importedPackageRef = `package:${importedBot.id}:bot:asset-0`;
    const importedBotContent = asLegacyContent(owner.product.stored('content', importedBot.id));
    const importedIntermediate = asLegacyContent(
      owner.product.stored('content', importedBotContent.package.modules![0].id)
    );
    const importedDescendantId = importedIntermediate.package.modules![0].id;
    expect(importedDescendantId).not.toBe(descendant.id);
    const importedDescendantRef = `package:${importedDescendantId}:module:asset-0`;
    const assets = owner.assets.list(result.id);
    expect(assets).toHaveLength(1);
    expect(assets[0].title).toBe('채팅 초상');
    expect(saved.characterProfiles).toEqual([
      { ...profiles[0], referenceRef: assets[0].id },
      { ...profiles[1], referenceRef: importedPackageRef },
      profiles[2],
      { ...profiles[3], referenceRef: importedDescendantRef },
    ]);
    expect(saved.references).toEqual([
      { ref: importedPackageRef, role: 'style' },
      { ref: importedDescendantRef, role: 'style' },
    ]);
    expect(frozenIllustrationReferences(owner, result.id)).toMatchObject([
      { ref: importedPackageRef, role: 'character' },
      { ref: importedDescendantRef, role: 'character' },
      { ref: assets[0].id, role: 'character' },
    ]);
  }
});

test('package reference remapping matches the complete owner, role and image shape', () => {
  const copy = {
    references: [
      { ref: 'package:owner:part:module:portrait', role: 'style' as const },
      { ref: 'package:owner:part:unknown:portrait', role: 'style' as const },
      { ref: 'package:missing:module:portrait', role: 'style' as const },
    ],
    characterProfiles: [
      {
        id: 'one',
        name: '인물',
        appearance: '외형',
        referenceRef: 'package:owner:part:module:portrait',
      },
    ],
    images: [],
  };
  remapIllustrationPackageReferences(copy, new Map([['owner:part', 'new-owner']]));
  expect(copy.references.map((item) => item.ref)).toEqual([
    'package:new-owner:module:portrait',
    'package:owner:part:unknown:portrait',
    'package:missing:module:portrait',
  ]);
  expect(copy.characterProfiles[0].referenceRef).toBe('package:new-owner:module:portrait');
});

test('native archive cancellation releases the shared preparation budget before another Risu worker starts', async () => {
  const source = createTestStore(),
    original = await bot(source),
    app = Fastify();
  transferRoutes(app, source, () => {});
  const exported = await app.inject({
    method: 'POST',
    url: '/api/native-transfers/export-archive',
    payload: { items: [{ kind: 'content', id: original.id }] },
  });
  const target = createTestStore(),
    other = createTestStore(),
    id = upload(target, exported.rawPayload);
  const controller = new AbortController();
  const running = prepareNativeArchive(target, id, 'resources', controller.signal);
  const preparedRoot = join(uploadDirectory(target.path), 'native-prepared');
  const activePath = join(preparedRoot, readdirSync(preparedRoot)[0]);
  const expired = new Date(Date.now() - 25 * 60 * 60 * 1000);
  utimesSync(activePath, expired, expired);
  const stopCleanup = startImportStagingCleanup(target);
  expect(existsSync(activePath)).toBe(true);
  stopCleanup();
  const risuSource = {
    name: 'next.json',
    base64: Buffer.from(
      JSON.stringify({
        spec: 'chara_card_v3',
        spec_version: '3.0',
        data: { name: 'After cancellation', description: '', assets: [] },
      })
    ).toString('base64'),
  };
  await expect(prepareStoredRisuImport(other.path, { source: risuSource })).rejects.toThrow(
    'RISU_IMPORT_BUSY'
  );
  controller.abort();
  await expect(running).rejects.toThrow('RISU_IMPORT_CANCELLED');
  expect(readdirSync(join(uploadDirectory(target.path), 'native-prepared'))).toEqual([]);
  expect(target.product.all('content')).toHaveLength(0);
  expect((await prepareStoredRisuImport(other.path, { source: risuSource })).summary.images).toBe(
    0
  );
  await app.close();
});

test('an explicit v1 JSON backup still restores without a JSON output endpoint', async () => {
  const source = createTestStore();
  const chat = createFixtureChat(source, 'Legacy input');
  const botId = source.profiles
    .get(chat.id)
    .packageAttachments!.find((ref) => ref.role === 'bot')!.id;
  const owner = source.product.stored('content', botId);
  const backup = legacyChatBackupWithBot(owner, chat.settings, {
    title: 'Archived JSON conversation',
    text: 'The old manuscript stays readable.',
    translation: '예전 원고를 계속 읽을 수 있어요.',
  });
  const target = createTestStore();
  const command = { backup, idempotencyKey: 'legacy-json-input' };
  const restored = await importChatBackup(target, command);
  expect(restored.created).toBe(true);
  expect(exportChatTranscript(target, restored.chat.id).entries).toEqual([
    {
      request: 'Write',
      text: 'The old manuscript stays readable.',
      translation: '예전 원고를 계속 읽을 수 있어요.',
    },
  ]);
  expect((await importChatBackup(target, command)).created).toBe(false);
  expect(target.chats()).toHaveLength(1);
});

test('legacy JSON restores a native work with sparse policy while retaining the original chat receipt', async () => {
  const source = createTestStore();
  const owner = source.product.content({
    kind: 'bot',
    format: NATIVE_WORK_FORMAT,
    title: 'Legacy novel',
    description: '',
    work: createEmptyNativeWork(),
  });
  const chat = createFixtureChat(source, 'Legacy chat', { botId: owner.id });
  completedSource(source, chat.id, 'Original manuscript.');
  const backup = legacyChatBackupFixture(source, chat.id);
  const entry = backup.resources.contents[0]!.source;
  if (!isNativeWorkContent(entry)) throw new Error('expected native work');
  const defaultPolicy = defaultCreativePolicy('novel');
  defaultPolicy.context.epistemicMode = 'strict';
  Object.assign(entry.work, { defaultPolicy, policyInheritance: { form: true } });
  const digest = bundleDigest(backup);
  // Historical chat receipts discarded retired guides before hashing, but kept the wire policy.
  Object.assign(backup.chats[0]!.state, {
    storyGuide: 'Retired',
    storyGuideCards: [],
    storyGuidePolicyHash: 'old',
    illustrationContinuity: [{ scenes: [0], text: 'Retired manual range note' }],
  });
  const target = createTestStore();
  const command = { backup, idempotencyKey: 'legacy-native-policy' };
  const received = JSON.parse(JSON.stringify(command)) as typeof command;
  const original = structuredClone(received);
  const restored = await importChatBackup(target, received);
  expect(received).toStrictEqual(original);
  expect(restored.created).toBe(true);
  expect(target.history(restored.chat.headRevision)[0].text).toBe('Original manuscript.');
  const botId = target.profiles
    .get(restored.chat.id)
    .packageAttachments!.find((ref) => ref.role === 'bot')!.id;
  const saved = target.product.stored('content', botId);
  if (!isNativeWorkContent(saved)) throw new Error('expected restored native work');
  expect(saved.work).toEqual({
    ...createEmptyNativeWork(),
    policy: { context: { epistemicMode: 'strict' } },
  });
  expect(readImportReceipt(target, 'chat:legacy-native-policy', digest)).toEqual({
    chatIds: [restored.chat.id],
    sources: 1,
  });
  const retry = await importChatBackup(target, command);
  expect(retry.created).toBe(false);
  expect(retry.chat.id).toBe(restored.chat.id);
  expect(target.chats()).toHaveLength(1);
  expect(target.product.all('content')).toHaveLength(1);
  // This changes only the wire data, not the resulting sparse policy.
  defaultPolicy.authorship.userCharacter = 'reserved';
  await expect(importChatBackup(target, command)).rejects.toMatchObject({ statusCode: 409 });
});

test('a chat backup carries the deleted library items its chat holds and restores them live', async () => {
  const source = createTestStore();
  const chat = createFixtureChat(source, 'Held items');
  const glossary = source.product.content({
    kind: 'module',
    title: 'Held glossary',
    description: 'Synthetic test data',
    text: 'terms',
    loading: 'pinned',
    relatedIds: [],
  }) as Content;
  const profile = source.profiles.get(chat.id);
  source.profiles.update(chat.id, {
    expectedRevision: profile.revision,
    packageAttachments: [
      ...profile.packageAttachments!,
      { id: glossary.id, revision: glossary.revision, role: 'module' },
    ],
  });
  const bot = source.product.stored(
    'content',
    profile.packageAttachments!.find((item) => item.role === 'bot')!.id
  );
  softDeleteLibraryItem(source, 'content', bot);
  softDeleteLibraryItem(source, 'content', glossary);

  const archive = await bytes(exportChatBackupArchive(source, chat.id));
  const target = createTestStore();
  const preview = await prepareNativeArchive(target, upload(target, archive), 'chat');
  const restored = importChatBackupArchiveRequest(target, {
    preparedId: preview.preparedId,
    digest: preview.digest,
    idempotencyKey: 'held-items-archive',
  }).chat;
  const attachments = target.profiles.get(restored.id).packageAttachments!;
  expect(attachments.map((item) => item.role)).toEqual(['bot', 'module']);
  expect(attachments.every((item) => target.product.isLive('content', item.id))).toBe(true);
  expect(target.product.stored('content', attachments[1].id).title).toBe('Held glossary');
});

test('a chat backup carries a deleted pinned prompt and its fixed options and restores them live', async () => {
  const source = createTestStore();
  const chat = createFixtureChat(source, 'Held prompt');
  const prompt = source.product.promptPreset({
    title: 'Held pinned prompt',
    role: 'main',
    program: nativePrompt('Write', { customPromptTemplateToggle: 'tone=Tone=text' }),
  }) as { id: string; revision: number };
  const profile = source.profiles.get(chat.id);
  source.profiles.update(chat.id, {
    expectedRevision: profile.revision,
    pinned: { mainPromptPresetId: prompt.id },
  });
  const options = new ChatOptionsStore(source);
  const state = options.get(chat.id);
  options.fixed(
    chat.id,
    {
      expectedRevision: state.revision,
      binding: state.binding,
      values: { tone: 'bold' },
      operationId: 'fix-tone',
    },
    'held-prompt-options'
  );
  softDeleteLibraryItem(source, 'prompt-preset', prompt);

  const archive = await bytes(exportChatBackupArchive(source, chat.id));
  const target = createTestStore();
  const preview = await prepareNativeArchive(target, upload(target, archive), 'chat');
  const restored = importChatBackupArchiveRequest(target, {
    preparedId: preview.preparedId,
    digest: preview.digest,
    idempotencyKey: 'held-prompt-archive',
  }).chat;
  const pinned = target.profiles.get(restored.id).pinned!.mainPromptPresetId!;
  expect(target.product.isLive('prompt-preset', pinned)).toBe(true);
  expect(target.product.stored('prompt-preset', pinned).title).toBe('Held pinned prompt');
  expect(new ChatOptionsStore(target).get(restored.id).fixedValues).toEqual({ tone: 'bold' });
});

test('a chat archive with a prompt preset in a bot slot is refused whole, a bot in the pin slot is not pinned, and the untouched copy restores', async () => {
  const source = createTestStore();
  const chat = createFixtureChat(source, 'Swapped slots');
  const prompt = source.product.promptPreset({
    title: 'Pinned prompt',
    role: 'main',
    program: nativePrompt('Write'),
  }) as { id: string };
  const profile = source.profiles.get(chat.id);
  source.profiles.update(chat.id, {
    expectedRevision: profile.revision,
    pinned: { mainPromptPresetId: prompt.id },
  });
  const archive = await bytes(exportChatBackupArchive(source, chat.id));
  const target = createTestStore();
  const prepare = async (edit?: (copy: ChatCopy, botId: string, promptId: string) => void) => {
    const preview = await prepareNativeArchive(target, upload(target, archive), 'chat');
    const path = join(
      uploadDirectory(target.path),
      'native-prepared',
      preview.preparedId,
      'prepared.json'
    );
    const staged = JSON.parse(readFileSync(path, 'utf8'));
    const { resources, backup } = staged.manifest;
    edit?.(backup.chats[0], resources.contents[0].source.id, resources.prompts[0].source.id);
    writeFileSync(path, JSON.stringify(staged));
    return { preparedId: preview.preparedId, digest: bundleDigest(staged.manifest) };
  };

  const promptAsBot = await prepare((copy, _bot, promptId) => {
    copy.transcript.packageAttachments[0].id = promptId;
  });
  expect(() =>
    importChatBackupArchiveRequest(target, { ...promptAsBot, idempotencyKey: 'prompt-as-bot' })
  ).toThrow('CHAT_BACKUP_INVALID');
  expect(target.chats()).toEqual([]);
  expect(target.product.all('content')).toEqual([]);

  const botAsPrompt = await prepare((copy, botId) => {
    copy.state.profile.pinned = { mainPromptPresetId: botId };
  });
  const unpinned = importChatBackupArchiveRequest(target, {
    ...botAsPrompt,
    idempotencyKey: 'bot-as-prompt',
  }).chat;
  expect(target.profiles.get(unpinned.id).pinned).toBeUndefined();

  const restored = importChatBackupArchiveRequest(target, {
    ...(await prepare()),
    idempotencyKey: 'untouched',
  }).chat;
  const restoredProfile = target.profiles.get(restored.id);
  const pinned = restoredProfile.pinned!.mainPromptPresetId!;
  expect(target.product.stored('prompt-preset', pinned).title).toBe('Pinned prompt');
  const bot = restoredProfile.packageAttachments!.find((ref) => ref.role === 'bot')!;
  expect(target.product.isLive('content', bot.id)).toBe(true);
});

test('concurrent copies of the same chat backup return one committed result', async () => {
  const store = createTestStore();
  const chat = createFixtureChat(store, 'Concurrent backup');
  completedSource(store, chat.id, 'Original manuscript.');
  const body = { backup: legacyChatBackupFixture(store, chat.id), idempotencyKey: 'same-copy' };
  const [first, second] = await Promise.all([
    importChatBackup(store, body),
    importChatBackup(store, body),
  ]);
  expect([first.created, second.created].sort()).toEqual([false, true]);
  expect(first.chat.id).toBe(second.chat.id);
  expect(store.chats()).toHaveLength(2);
  expect((await importChatBackup(store, body)).created).toBe(false);
});

test('script-only package URLs survive image conversion, collection and re-export', async () => {
  const source = createTestStore();
  const original = putImageBlob(source.product, {
    mime: 'image/png',
    base64: png.toString('base64'),
  });
  const converted = await processImage(png);
  expect(original.hash).not.toBe(converted.hash);
  const scripts = (hash: string) => ({
    entry: 'main.js',
    modules: [
      { id: 'main.js', source: "export { images } from './images.ts';" },
      {
        id: 'images.ts',
        language: 'ts' as const,
        source: [
          `const src = "/api/package-image-blobs/${hash}";`,
          `export const images = [src, '/api/package-image-blobs/${hash}?w=320'];`,
          `// /api/package-image-blobs/${'0'.repeat(64)} /api/assets/leave-this-alone`,
        ].join('\n'),
      },
    ],
  });
  const bot = source.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: 'Script-only image',
    description: '',
    work: { ...createEmptyNativeWork(), scripts: scripts(original.hash) },
  });
  const bundle = (store: Store, id: string) =>
    captureResourceBundle(store, [{ kind: 'content', id }], 'library');
  const exported = bundle(source, bot.id);
  expect(exported.images.map((i) => i.hash)).toEqual([original.hash]);
  const archive = await bytes(exportNativeArchive(source, exported));
  const target = createTestStore();
  const prepared = await prepareNativeArchive(target, upload(target, archive), 'resources');
  const receipt = applyNativeArchive(target, {
    preparedId: prepared.preparedId,
    digest: prepared.digest,
    idempotencyKey: 'script-url',
  });
  const saved = target.product.stored('content', receipt.items[0]!.id);
  if (!isNativeWorkContent(saved)) throw new Error('expected native work');
  expect(saved.work.images).toEqual([]);
  expect(saved.work.scripts).toEqual(scripts(converted.hash));
  queueImageCleanup(target.db, [converted.hash]);
  expect(planUnusedData(target.db).images).not.toContain(converted.hash);
  expect(readImage(target.db, converted.hash).bytes).toEqual(converted.bytes);
  expect(bundle(target, saved.id).images.map((i) => i.hash)).toEqual([converted.hash]);
});

test('NativeWork + narrative graph .uimori archive round-trips and supports duplicate import with remapped image hashes and graph UUIDs', async () => {
  const source = createTestStore();
  const processed = await processImage(png);
  const img = putImageBlob(source.product, {
    mime: processed.mime,
    base64: processed.bytes.toString('base64'),
  });
  const work = source.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: 'Archive Native Work',
    description: 'Portable archive work',
    work: {
      ...createEmptyNativeWork(),
      premiseMd: `Premise ![cover](/api/package-image-blobs/${img.hash})`,
      images: [
        {
          id: 'cover-1',
          title: 'Cover',
          description: '',
          blobHash: img.hash,
          mime: img.mime,
          allowedUse: 'both',
        },
      ],
      portraitImageId: 'cover-1',
    },
  });
  const hero = createEntity(source, work.id, {
    slug: 'archive-hero',
    kind: 'character',
    name: '아카이브 주인공',
    summaryMd: `Ref ![img](/api/package-image-blobs/${img.hash})`,
    projection: { illustration: { referenceImageId: 'cover-1' } },
  }).entity;
  createEpistemic(source, work.id, {
    slug: 'archive-secret',
    subjectEntityId: hero.id,
    title: '비밀',
    truthMd: '아카이브 비밀 본문',
  });
  const current = source.product.stored('content', work.id);
  if (!isNativeWorkContent(current)) throw new Error('expected native work');
  source.product.content(
    {
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: current.title,
      description: current.description,
      expectedRevision: current.revision,
      work: {
        ...current.work,
        policy: {
          frame: 'ensemble',
          perspective: { focalEntityId: hero.id, unreliableNarrator: false },
          context: { preloadActiveCast: true },
        },
        defaultCastIds: [hero.id],
        protagonistIds: [hero.id],
      },
    },
    work.id
  );

  const sourceApp = Fastify();
  transferRoutes(sourceApp, source, () => {});
  const exported = await sourceApp.inject({
    method: 'POST',
    url: '/api/native-transfers/export-archive',
    payload: { items: [{ kind: 'content', id: work.id }] },
  });
  expect(exported.statusCode).toBe(200);
  const archiveBytes = exported.rawPayload;
  const members = readNativeArchive(archiveBytes.length, (offset, length) =>
    archiveBytes.subarray(offset, offset + length)
  );
  const manifest = JSON.parse(members.get('manifest.json')!().toString()) as {
    resources: { version: number };
  };
  expect(manifest.resources.version).toBe(2);
  // Older Uikobo readers still dereference this field in manifest.json.
  expect(manifest.resources).toHaveProperty(
    'contents.0.source.work.defaultPolicy.perspective.focalEntityId',
    hero.id
  );

  const target = createTestStore();
  const targetApp = Fastify();
  transferRoutes(targetApp, target, () => {});
  const prep1 = await prepareNativeArchive(target, upload(target, archiveBytes), 'resources');
  expect(prep1.warnings.map((w) => w.code)).not.toContain('NATIVE_WORK_POLICY_MIGRATED');
  const res1 = await targetApp.inject({
    method: 'POST',
    url: '/api/native-transfers/apply-archive',
    payload: {
      preparedId: prep1.preparedId,
      digest: prep1.digest,
      idempotencyKey: 'archive-native-1',
    },
  });
  expect(res1.statusCode).toBe(200);
  const receipt1 = res1.json() as { created: boolean; items: Array<{ kind: string; id: string }> };

  const prep2 = await prepareNativeArchive(target, upload(target, archiveBytes), 'resources');
  const res2 = await targetApp.inject({
    method: 'POST',
    url: '/api/native-transfers/apply-archive',
    payload: {
      preparedId: prep2.preparedId,
      digest: prep2.digest,
      idempotencyKey: 'archive-native-2',
    },
  });
  expect(res2.statusCode).toBe(200);
  const receipt2 = res2.json() as { created: boolean; items: Array<{ kind: string; id: string }> };

  expect(receipt1.created).toBe(true);
  expect(receipt2.created).toBe(true);
  const id1 = receipt1.items[0]!.id;
  const id2 = receipt2.items[0]!.id;
  expect(id1).not.toBe(id2);

  const g1 = readNarrativeGraph(target.db, id1);
  const g2 = readNarrativeGraph(target.db, id2);
  expect(g1.entities).toHaveLength(1);
  expect(g2.entities).toHaveLength(1);
  expect(g1.entities[0]!.id).not.toBe(g2.entities[0]!.id);
  expect(g1.epistemics[0]!.subjectEntityId).toBe(g1.entities[0]!.id);
  expect(g2.epistemics[0]!.subjectEntityId).toBe(g2.entities[0]!.id);

  const w1 = target.product.stored('content', id1);
  expect(isNativeWorkContent(w1)).toBe(true);
  if (isNativeWorkContent(w1)) {
    expect(w1.work.defaultCastIds).toEqual([g1.entities[0]!.id]);
    expect(w1.work).not.toHaveProperty('defaultPolicy');
    expect(w1.work.policy).toEqual({
      frame: 'ensemble',
      perspective: { focalEntityId: g1.entities[0]!.id, unreliableNarrator: false },
      context: { preloadActiveCast: true },
    });
    expect(readImage(target.db, w1.work.images[0]!.blobHash).bytes.length).toBeGreaterThan(0);
  }
});
