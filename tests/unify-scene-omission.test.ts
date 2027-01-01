import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { CHAT_BACKUP_FORMAT, CHAT_BACKUP_VERSION } from '../core/chat-backup.js';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { executeTool } from '../core/writer-tools.js';
import { createApp } from '../server/app.js';
import {
  exportChatBackupArchive,
  importChatBackupArchiveRequest,
} from '../server/chat/chat-backup.js';
import { captureChatCopy } from '../server/chat/chat-copy.js';
import { readVisibleBranchSceneIds } from '../server/chat/input-suggestion-voice.js';
import { readSceneContext, updateSceneContext } from '../server/chat/scene-context.js';
import { DATABASE_SCHEMA_VERSION } from '../server/db/database-schema.js';
import {
  migrateSceneOverridesToContext,
  SCENE_OVERRIDES_MIGRATION_MARKER,
} from '../server/db/narrative-frame-compat.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import { executeMcpTool } from '../server/helper/mcp-tools.js';
import { createEntity, createEpistemic } from '../server/library/narrative-graph-store.js';
import { readerDetail } from '../server/chat/reader.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { sha256Hex } from '../core/sha256.js';
import { prepareNativeArchive } from '../server/library/native-transfer-archive.js';
import { captureResourceBundle } from '../server/library/resource-bundle.js';
import { uploadDirectory } from '../server/library/uploads.js';
import { Store } from '../server/store.js';
import { resolveVisibleContextForChat } from '../server/story/narrative-context.js';
import { importCraftedChatArchive } from './fixtures/chat-archive.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/story.js';

const dirs: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createDbPath(prefix = 'uimori-unify-omission-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return join(dir, 'app.sqlite');
}

function openStore(path = createDbPath()): Store {
  const store = new Store(path);
  stores.push(store);
  return store;
}

async function readStreamBytes(stream: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function stageArchiveUpload(store: Store, bytes: Buffer): string {
  const uploadId = randomBytes(16).toString('hex');
  const dir = uploadDirectory(store.path);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${uploadId}.bin`), bytes);
  return uploadId;
}

describe('Unified scene context exclusion (chat_turn_frame.sceneOverrides -> scene_context.scene_enabled)', () => {
  test('migrates legacy chat_turn_frame.defaults_json.sceneOverrides (omitted + restricted) losslessly and idempotently while preserving request_enabled/request_text', () => {
    const dbPath = createDbPath();
    const seed = new Store(dbPath);
    const chat = createFixtureChat(seed, '레거시 마이그레이션 채팅');
    const s1 = completedSource(seed, chat.id, '장면 1: 기존 요청 편집 포함');
    const s2 = completedSource(seed, chat.id, '장면 2: 구 restricted 원문 보존');
    const s3 = completedSource(seed, chat.id, '장면 3: 이미 scene_enabled=0');
    const s4 = completedSource(seed, chat.id, '장면 4: 일반 공개 장면');

    // Seed pre-existing scene_context rows on s1 and s3 to verify request fields & revision preservation.
    updateSceneContext(seed, s1.id, {
      expectedRevision: 0,
      requestText: '보존할 수정 요청',
      requestEnabled: false,
      sceneEnabled: true,
    });
    updateSceneContext(seed, s1.id, {
      expectedRevision: 1,
      requestText: '보존할 최종 수정 요청',
    });
    updateSceneContext(seed, s3.id, {
      expectedRevision: 0,
      requestText: '이미 제외된 요청',
      requestEnabled: false,
      sceneEnabled: false,
    });
    expect(readSceneContext(seed.db, s1.id)).toEqual({
      revision: 2,
      requestText: '보존할 최종 수정 요청',
      requestEnabled: false,
      sceneEnabled: true,
    });
    expect(readSceneContext(seed.db, s3.id)).toEqual({
      revision: 1,
      requestText: '이미 제외된 요청',
      requestEnabled: false,
      sceneEnabled: false,
    });

    // Simulate a pre-unification v36 DB: remove migration marker and inject legacy defaults_json + direction_json.
    const savedDirection = { timeAnchor: { sourceId: s4.id, sourceHash: s4.hash } };
    seed.db
      .prepare(
        `INSERT INTO chat_turn_frame(chat_id, head_source_id, defaults_json, direction_json, revision, updated_at)
         VALUES(?, ?, ?, ?, 5, '2026-12-01T00:00:00.000Z')`
      )
      .run(
        chat.id,
        s4.id,
        JSON.stringify({
          sceneOverrides: {
            [s1.id]: { kind: 'omitted' },
            [s2.id]: { kind: 'restricted', visibleText: '옛 대체문', sourceHash: s2.hash },
            [s3.id]: { kind: 'omitted' },
            'dangling-deleted-source-id': { kind: 'omitted' },
          },
        }),
        JSON.stringify(savedDirection)
      );
    seed.db.prepare('DELETE FROM app_metadata WHERE key=?').run(SCENE_OVERRIDES_MIGRATION_MARKER);
    seed.close();

    // First open triggers one-time idempotent migration in a transaction.
    const migrated = new Store(dbPath);
    try {
      expect(DATABASE_SCHEMA_VERSION).toBe(36);
      expect(
        migrated.db
          .prepare('SELECT value FROM app_metadata WHERE key=?')
          .get(SCENE_OVERRIDES_MIGRATION_MARKER)
      ).toEqual({ value: '1' });
      expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      // s1 preserves request_text and request_enabled while flipping scene_enabled -> 0.
      expect(readSceneContext(migrated.db, s1.id)).toEqual({
        revision: 3,
        requestText: '보존할 최종 수정 요청',
        requestEnabled: false,
        sceneEnabled: false,
      });
      // s2 (legacy restricted) becomes scene_enabled = 0 with original manuscript text intact.
      expect(readSceneContext(migrated.db, s2.id)).toEqual({
        revision: 1,
        requestText: null,
        requestEnabled: true,
        sceneEnabled: false,
      });
      expect(migrated.source(s2.id).text).toBe('장면 2: 구 restricted 원문 보존');
      // s3 was already scene_enabled = 0 -> revision untouched (idempotent).
      expect(readSceneContext(migrated.db, s3.id)).toEqual({
        revision: 1,
        requestText: '이미 제외된 요청',
        requestEnabled: false,
        sceneEnabled: false,
      });
      // s4 remains included.
      expect(readSceneContext(migrated.db, s4.id).sceneEnabled).toBe(true);

      // chat_turn_frame.defaults_json cleared while active direction & revision stay intact.
      expect(migrated.narrativeLedger.readFrame(chat.id)).toMatchObject({
        headSourceId: s4.id,
        defaults: {},
        direction: savedDirection,
        revision: 5,
      });

      // Calling the migration helper again directly is a strict no-op.
      migrateSceneOverridesToContext(migrated.db);
      expect(readSceneContext(migrated.db, s1.id).revision).toBe(3);
      expect(readSceneContext(migrated.db, s2.id).revision).toBe(1);
    } finally {
      migrated.close();
    }

    // Re-opening a second time skips migration via marker and preserves exact state.
    const reopened = openStore(dbPath);
    expect(readSceneContext(reopened.db, s1.id)).toEqual({
      revision: 3,
      requestText: '보존할 최종 수정 요청',
      requestEnabled: false,
      sceneEnabled: false,
    });
    expect(readSceneContext(reopened.db, s2.id).sceneEnabled).toBe(false);
    expect(reopened.narrativeLedger.readFrame(chat.id).defaults).toEqual({});
  });

  test('flashback completion records scene_context.scene_enabled = 0, isolates story.search/visibility/input-suggestion, and restores via single scene_context toggle', async () => {
    const dbPath = createDbPath();
    const app = await createApp({ dbPath, buildId: 'test', testMode: true });
    const store = app.store;
    try {
      const work = store.product.content({
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: '회상 통일 작품',
        description: '',
        work: { ...createEmptyNativeWork(), premiseMd: '전제', worldMd: '세계' },
      }) as NativeWorkContent;
      createEntity(store, work.id, {
        slug: 'seoha',
        kind: 'character',
        name: '서하',
        summaryMd: '주인공',
      });
      const chat = store.createChat('회상 통일 채팅', { botId: work.id });
      const s1 = completedSource(store, chat.id, 'SCENE1_OPEN_TOKEN: 첫날 비가 내렸다.');
      const s2 = completedSource(store, chat.id, 'SCENE2_PRESENT_TOKEN: 현재의 갈등이 깊어졌다.');
      const fixedClock = () => ({ iso: '2026-12-01T00:00:00.000Z', unix: 1_796_083_200 });

      // Stage flashback anchored at s1 and complete flashback scene s3.
      store.narrativeLedger.updateFrame(chat.id, {
        direction: { timeAnchor: { sourceId: s1.id, sourceHash: s1.hash } },
      });
      const chatBeforeFb = store.chat(chat.id);
      const fbProfile = store.profiles.snapshot(chat.id, 'main', s2.id);
      const fbRun = store.createRun(
        chat.id,
        {
          request: '그날 오후를 회상한다.',
          expectedRevision: s2.id,
          expectedSettingsRevision: chatBeforeFb.settingsRevision,
          idempotencyKey: 'flashback-unify-1',
        },
        (c) => ({
          chatId: chat.id,
          parentRevision: s2.id,
          settingsRevision: c.settingsRevision,
          settings: c.settings,
          request: '그날 오후를 회상한다.',
          history: store.history(s2.id),
          resources: store.profiles.resources(chat.id, fbProfile),
          profile: fbProfile,
        })
      ).run;
      store.startRun(fbRun.id);
      const s3 = store.completeRun(
        fbRun.id,
        'FLASHBACK_CANARY_9921: 그날 서하는 웃으며 열쇠를 건넸다.',
        { modelCalls: 1, inputTokens: 80, outputTokens: 40, costUsd: 0 }
      );

      // 1. Auto-excluded ONLY in scene_context (scene_enabled = 0), never in chat_turn_frame.defaults.
      expect(readSceneContext(store.db, s3.id)).toMatchObject({
        sceneEnabled: false,
        requestEnabled: true,
      });
      expect(store.narrativeLedger.readFrame(chat.id).defaults).toEqual({});

      // 2. Visibility gate, story.search, and story.read exclude s3 cleanly.
      const visibleBeforeRestore = resolveVisibleContextForChat(store, chat.id, 'reader')!.visible;
      expect(visibleBeforeRestore.history.find((h) => h.sourceId === s3.id)).toEqual({
        kind: 'omitted',
        sourceId: s3.id,
      });
      const presentProfile = store.profiles.snapshot(chat.id, 'inspect', s3.id);
      const presentSnap = freezeReservationSnapshot(
        store,
        {
          chatId: chat.id,
          parentRevision: s3.id,
          settingsRevision: store.chat(chat.id).settingsRevision,
          settings: store.chat(chat.id).settings,
          request: '현재로 돌아온다.',
          history: store.history(s3.id),
          resources: store.profiles.resources(chat.id, presentProfile),
          profile: presentProfile,
        },
        { purpose: 'preview-main', executionClock: fixedClock }
      );
      const searchExcluded = executeTool(presentSnap, {
        callId: 'search-1',
        name: 'story.search',
        args: { query: 'FLASHBACK_CANARY_9921' },
      });
      expect(searchExcluded.denied).toBe(false);
      expect(searchExcluded.result).toMatchObject({ results: [], total: 0 });
      expect(JSON.stringify(searchExcluded.result)).not.toContain('FLASHBACK_CANARY_9921');
      const readExcluded = executeTool(presentSnap, {
        callId: 'read-1',
        name: 'story.read',
        args: { sceneNumber: 3 },
      });
      expect(readExcluded).toMatchObject({
        denied: true,
        result: { code: 'RESOURCE_UNAVAILABLE' },
      });

      // 3. Input suggestion visibility helpers exclude s3 and HTTP endpoint rejects flashback head as stale.
      expect(readVisibleBranchSceneIds(store, s3.id)).toEqual([s1.id, s2.id]);
      expect(store.sources.history(s3.id, { maxScenes: 10 }).map((h) => h.revision)).toEqual([
        s1.id,
        s2.id,
      ]);
      const currentChat = store.chat(chat.id);
      const ctx = readSceneContext(store.db, s3.id);
      const frame = store.narrativeLedger.readFrame(chat.id);
      const suggestRes = await app.inject({
        method: 'POST',
        url: `/api/chats/${chat.id}/input-suggestion`,
        payload: {
          sourceId: s3.id,
          sourceHash: s3.hash,
          contextRevision: ctx.revision,
          frameRevision: frame.revision,
          settingsRevision: currentChat.settingsRevision,
          suggestionRevision: 0,
          trigger: 'manual',
        },
      });
      expect(suggestRes.statusCode).toBe(409);
      expect(suggestRes.json().code).toBe('INPUT_SUGGESTION_STALE');

      // 4. Single updateSceneContext({ sceneEnabled: true }) immediately restores s3 everywhere!
      updateSceneContext(store, s3.id, {
        expectedRevision: readSceneContext(store.db, s3.id).revision,
        sceneEnabled: true,
      });
      expect(readSceneContext(store.db, s3.id).sceneEnabled).toBe(true);
      expect(readVisibleBranchSceneIds(store, s3.id)).toEqual([s1.id, s2.id, s3.id]);
      const visibleAfterRestore = resolveVisibleContextForChat(store, chat.id, 'reader')!.visible;
      expect(visibleAfterRestore.history.find((h) => h.sourceId === s3.id)).toMatchObject({
        kind: 'verbatim',
        sourceId: s3.id,
      });
      const restoredSnap = freezeReservationSnapshot(
        store,
        {
          chatId: chat.id,
          parentRevision: s3.id,
          settingsRevision: store.chat(chat.id).settingsRevision,
          settings: store.chat(chat.id).settings,
          request: '다시 확인한다.',
          history: store.history(s3.id),
          resources: store.profiles.resources(chat.id, presentProfile),
          profile: presentProfile,
        },
        { purpose: 'preview-main', executionClock: fixedClock }
      );
      const searchRestored = executeTool(restoredSnap, {
        callId: 'search-2',
        name: 'story.search',
        args: { query: 'FLASHBACK_CANARY_9921' },
      });
      expect(searchRestored.denied).toBe(false);
      expect(searchRestored.result).toMatchObject({ total: 1 });
      expect(JSON.stringify(searchRestored.result)).toContain('FLASHBACK_CANARY_9921');
      const readRestored = executeTool(restoredSnap, {
        callId: 'read-2',
        name: 'story.read',
        args: { sceneNumber: 3 },
      });
      expect(readRestored.denied).toBe(false);
      expect(JSON.stringify(readRestored.result)).toContain('FLASHBACK_CANARY_9921');
    } finally {
      await app.close();
    }
  });

  test('legacy 1.x .chat.uimori narrativeSceneOverrides (omitted + restricted) restores into scene_context.scene_enabled = 0 without losing request settings and without re-exporting duplicates', async () => {
    const source = openStore();
    const chat = createFixtureChat(source, '1.x 백업 호환 채팅');
    const s0 = completedSource(source, chat.id, '장면 0: 요청 수정 + omitted');
    const s1 = completedSource(source, chat.id, '장면 1: 구 restricted 원문');
    completedSource(source, chat.id, '장면 2: 일반 장면');

    updateSceneContext(source, s0.id, {
      expectedRevision: 0,
      requestText: '보존될 1.x 요청문',
      requestEnabled: false,
      sceneEnabled: true,
    });

    const copy = captureChatCopy(source, chat.id, undefined, true);
    expect(copy.state.narrativeSceneOverrides).toBeUndefined();
    // Inject 1.x legacy narrativeSceneOverrides (both omitted and restricted).
    Object.assign(copy.state, {
      narrativeSceneOverrides: [
        { atSceneIndex: 0, override: { kind: 'omitted' } },
        {
          atSceneIndex: 1,
          override: { kind: 'restricted', visibleText: '대체 텍스트', sourceHash: s1.hash },
        },
      ],
    });

    const resources = captureResourceBundle(
      source,
      copy.transcript.packageAttachments.map(({ id }) => ({ kind: 'content' as const, id })),
      'preserve'
    );
    const target = openStore();
    const restored = await importCraftedChatArchive(
      target,
      {
        source,
        resources,
        backup: {
          format: CHAT_BACKUP_FORMAT,
          version: CHAT_BACKUP_VERSION,
          createdAt: new Date().toISOString(),
          title: chat.title,
          chats: [copy],
        },
      },
      'legacy-v1-overrides-restore'
    );

    const restoredHistory = target.history(restored.chat.headRevision);
    expect(restoredHistory).toHaveLength(3);
    // Scene 0 preserved requestText/requestEnabled AND gained sceneEnabled=false.
    expect(readSceneContext(target.db, restoredHistory[0]!.revision)).toMatchObject({
      requestText: '보존될 1.x 요청문',
      requestEnabled: false,
      sceneEnabled: false,
    });
    // Scene 1 (restricted) restored as sceneEnabled=false with original prose intact.
    expect(readSceneContext(target.db, restoredHistory[1]!.revision)).toMatchObject({
      requestText: null,
      requestEnabled: true,
      sceneEnabled: false,
    });
    expect(restoredHistory[1]!.text).toBe(s1.text);
    // Scene 2 stays visible.
    expect(readSceneContext(target.db, restoredHistory[2]!.revision).sceneEnabled).toBe(true);
    expect(target.narrativeLedger.readFrame(restored.chat.id).defaults).toEqual({});

    // Re-export as modern .chat.uimori archive: no duplicate narrativeSceneOverrides, full sceneContext preserved.
    const reExportCopy = captureChatCopy(target, restored.chat.id, undefined, true);
    expect(reExportCopy.state.narrativeSceneOverrides).toBeUndefined();
    expect(reExportCopy.transcript.entries[0]!.sceneContext).toEqual({
      requestText: '보존될 1.x 요청문',
      requestEnabled: false,
      sceneEnabled: false,
    });
    expect(reExportCopy.transcript.entries[1]!.sceneContext).toEqual({
      requestText: null,
      requestEnabled: true,
      sceneEnabled: false,
    });

    // Full archive round-trip preserves everything identically.
    const archiveBytes = await readStreamBytes(exportChatBackupArchive(target, restored.chat.id));
    const target2 = openStore();
    const prepared = await prepareNativeArchive(
      target2,
      stageArchiveUpload(target2, archiveBytes),
      'chat'
    );
    const restored2 = importChatBackupArchiveRequest(target2, {
      preparedId: prepared.preparedId,
      digest: prepared.digest,
      idempotencyKey: 'modern-roundtrip-check',
    });
    const h2 = target2.history(restored2.chat.headRevision);
    expect(readSceneContext(target2.db, h2[0]!.revision)).toMatchObject({
      requestText: '보존될 1.x 요청문',
      requestEnabled: false,
      sceneEnabled: false,
    });
    expect(readSceneContext(target2.db, h2[1]!.revision).sceneEnabled).toBe(false);
    expect(readSceneContext(target2.db, h2[2]!.revision).sceneEnabled).toBe(true);
  });

  test('MCP context_notes frame_update adapts legacy defaults.sceneOverrides into scene_context without clobbering existing exclusions on empty defaults', async () => {
    const store = openStore();
    const chat = createFixtureChat(store, 'MCP 호환 채팅');
    const s1 = completedSource(store, chat.id, '장면 1');
    const s2 = completedSource(store, chat.id, '장면 2');

    updateSceneContext(store, s1.id, {
      expectedRevision: 0,
      requestText: '보존할 요청',
      requestEnabled: false,
      sceneEnabled: true,
    });
    updateSceneContext(store, s2.id, { expectedRevision: 0, sceneEnabled: false });

    const callMcp = async (args: Record<string, unknown>) => {
      const response = await executeMcpTool('context_notes', args, {
        store,
        signal: new AbortController().signal,
        chatChanged: () => {},
        chatDeleted: () => {},
        sceneChanged: () => {},
      });
      return {
        isError: response.isError === true,
        body: JSON.parse((response.content[0] as { text: string }).text),
      };
    };

    // Passing legacy defaults.sceneOverrides writes scene_context.scene_enabled = 0 and keeps defaults_json empty.
    const res1 = await callMcp({
      action: 'frame_update',
      chatId: chat.id,
      defaults: { sceneOverrides: { [s1.id]: { kind: 'omitted' } } },
    });
    expect(res1.isError, JSON.stringify(res1.body)).toBe(false);
    expect(res1.body.defaults).toEqual({});
    expect(readSceneContext(store.db, s1.id)).toMatchObject({
      requestText: '보존할 요청',
      requestEnabled: false,
      sceneEnabled: false,
    });
    expect(readSceneContext(store.db, s2.id).sceneEnabled).toBe(false);

    // Passing empty defaults: {} MUST NOT wipe out previously excluded scenes in scene_context.
    const res2 = await callMcp({
      action: 'frame_update',
      chatId: chat.id,
      defaults: {},
    });
    expect(res2.isError, JSON.stringify(res2.body)).toBe(false);
    expect(readSceneContext(store.db, s1.id).sceneEnabled).toBe(false);
    expect(readSceneContext(store.db, s2.id).sceneEnabled).toBe(false);
  });

  test('toggling scene_context.scene_enabled increments _narrative_ledger_epoch and invalidates readerWorkPresentationCache', () => {
    const store = openStore();
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );
    const blobHash = sha256Hex(tinyPng);
    storeImage(store.db, { hash: blobHash, mime: 'image/png', bytes: tinyPng });

    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '캐시 무효화 검증 작품',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        premiseMd: '전제',
        worldMd: '세계',
        images: [
          {
            id: 'secret_img',
            title: '비밀 이미지',
            description: '',
            mime: 'image/png',
            blobHash,
            allowedUse: 'inline',
          },
        ],
      },
    }) as NativeWorkContent;
    const { entity: hero } = createEntity(store, work.id, {
      slug: 'hero',
      kind: 'character',
      name: '주인공',
      summaryMd: '화자',
    });
    const { epistemic: secret } = createEpistemic(store, work.id, {
      slug: 'hidden-key',
      title: '열쇠의 정체',
      truthMd: '열쇠는 지하실로 통한다.',
      defaultRevealed: false,
      disclosurePolicy: 'strict',
    });
    const currentRev = store.product.stored('content', work.id).revision;
    const updatedWork = store.product.content(
      {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: work.title,
        description: '',
        expectedRevision: currentRev,
        work: {
          ...work.work,
          policy: {
            perspective: { person: 'third', distance: 'limited', focalEntityId: hero.id },
            context: { epistemicMode: 'strict' },
          },
          visuals: {
            assets: {
              secret_img: {
                role: 'cg',
                visibility: { kind: 'requires-secret', secretId: secret.id },
              },
            },
          },
        },
      },
      work.id
    ) as NativeWorkContent;

    const chat = store.createChat('캐시 무효화 채팅', { botId: updatedWork.id });
    const s1 = completedSource(store, chat.id, '장면 1: 열쇠의 비밀을 깨달았다.');
    completedSource(store, chat.id, '장면 2: 지하실 문 앞에 섰다.');
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'epistemic',
      op: 'assert',
      origin: 'author',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: hero.id,
        state: 'knows',
      },
    });

    const listEventsSpy = vi.spyOn(store.narrativeLedger, 'listAncestryEvents');

    // 1. First readerDetail misses readerWorkPresentationCache and computes visual catalog.
    const before = readerDetail(store, chat.id, {}).reader;
    expect(before.imageAliases?.secret_img).toBe(`/api/package-image-blobs/${blobHash}`);
    expect(listEventsSpy).toHaveBeenCalledTimes(1);
    const epochBefore = store.narrativeLedgerEpoch();

    // 2. Repeated read with unchanged state hits readerWorkPresentationCache (no recomputation).
    readerDetail(store, chat.id, {});
    expect(listEventsSpy).toHaveBeenCalledTimes(1);

    // 3. Disabling s1 in scene_context bumps _narrative_ledger_epoch and invalidates readerWorkPresentationCache.
    updateSceneContext(store, s1.id, { expectedRevision: 0, sceneEnabled: false });
    const epochAfterDisable = store.narrativeLedgerEpoch();
    expect(epochAfterDisable).toBeGreaterThan(epochBefore);

    const afterDisable = readerDetail(store, chat.id, {}).reader;
    expect(listEventsSpy).toHaveBeenCalledTimes(2);
    expect(afterDisable.presentationRevisions?.[s1.id]).not.toBe(
      before.presentationRevisions?.[s1.id]
    );

    // 4. Subsequent read hits the refreshed cache entry.
    readerDetail(store, chat.id, {});
    expect(listEventsSpy).toHaveBeenCalledTimes(2);

    // 5. Re-enabling s1 bumps _narrative_ledger_epoch again and invalidates the cache once more.
    updateSceneContext(store, s1.id, { expectedRevision: 1, sceneEnabled: true });
    expect(store.narrativeLedgerEpoch()).toBeGreaterThan(epochAfterDisable);
    const afterRestore = readerDetail(store, chat.id, {}).reader;
    expect(listEventsSpy).toHaveBeenCalledTimes(3);
    expect(afterRestore.presentationRevisions?.[s1.id]).not.toBe(
      afterDisable.presentationRevisions?.[s1.id]
    );
    expect(afterRestore.presentationRevisions?.[s1.id]?.split(':')[1]).toBe('0');
  });
});
