import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { selectActiveCast } from '../core/cast-selection.js';
import { CHAT_BACKUP_FORMAT, CHAT_BACKUP_VERSION, type ChatBackup } from '../core/chat-backup.js';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { replayNarrativeLedger } from '../core/narrative-ledger.js';
import { evaluateNarrativeVisibility } from '../core/narrative-visibility.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import {
  exportChatBackupArchive,
  importChatBackup,
  importChatBackupArchiveRequest,
} from '../server/chat/chat-backup.js';
import { captureChatCopy } from '../server/chat/chat-copy.js';
import { forkChat } from '../server/chat/chat-fork.js';
import {
  readChatVariables,
  writeChatVariablesInTransaction,
} from '../server/chat/chat-variables.js';
import { deleteScenes, sceneDeletionImpact } from '../server/chat/scene-deletion.js';
import { resolveFlashbackReadScope } from '../server/execution/flashback-scope.js';
import {
  resolveNarrativeContext,
  resolveReaderPresentationNarrative,
} from '../server/story/narrative-context.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import { readRunSnapshot, readStoredRunSnapshot } from '../server/execution/run-projections.js';
import { retryRun } from '../server/execution/run-retry.js';
import { captureTranslationReferences } from '../server/execution/translation-context.js';
import { recordAutoIllustrationContinuity } from '../server/illustration/illustration-continuity.js';
import { illustrationJob, reserveIllustrationPlan } from '../server/illustration/illustrations.js';
import {
  createEntity,
  createEpistemic,
  readNarrativeGraph,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { prepareNativeArchive } from '../server/library/native-transfer-archive.js';
import { captureResourceBundle } from '../server/library/resource-bundle.js';
import { uploadDirectory } from '../server/library/uploads.js';
import { buildTranslationNativeCbsContext } from '../server/risu/risu-native-translation.js';
import type { Store } from '../server/store.js';
import { fixtureSettings } from './fixtures/illustration.js';
import { completedSource, createTestStore } from './fixtures/story.js';

const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function makeStore(): Store {
  const store = createTestStore();
  stores.push(store);
  return store;
}

function stageUpload(store: Store, bytes: Buffer): string {
  const id = randomBytes(16).toString('hex');
  mkdirSync(uploadDirectory(store.path), { recursive: true });
  writeFileSync(join(uploadDirectory(store.path), `${id}.bin`), bytes);
  return id;
}

async function readStreamBytes(stream: AsyncIterable<Buffer | Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function recordCompletedTranslation(
  store: Store,
  chatId: string,
  source: { id: string; hash: string },
  translatedText: string
) {
  const id = randomUUID();
  const now = new Date().toISOString();
  store.db
    .prepare(
      "INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,revision,generation,created_at,updated_at) VALUES(?,?,?,?,'translation','completed',1,1,?,?)"
    )
    .run(id, chatId, source.id, source.hash, now, now);
  store.db.prepare('INSERT INTO job_results VALUES(?,?,?,?)').run(
    id,
    1,
    JSON.stringify({
      mock: false,
      manual: false,
      sourceRevision: source.id,
      sourceHash: source.hash,
      text: translatedText,
    }),
    now
  );
  return id;
}

function setWorkFocus(store: Store, workId: string, focalEntityId?: string) {
  const { revision, work, kind, format, title, description } = store.product.stored(
    'content',
    workId
  ) as NativeWorkContent;
  return store.product.content(
    {
      expectedRevision: revision,
      kind,
      format,
      title,
      description,
      work: {
        ...work,
        policy: {
          ...work.policy,
          perspective: focalEntityId
            ? { person: 'third', distance: 'limited', focalEntityId }
            : { person: 'auto', distance: 'auto' },
        },
      },
    },
    workId
  ) as NativeWorkContent;
}

function seedFlashbackLetterWorld(store: Store) {
  const work = store.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: '편지의 행방',
    description: '회상 격리 테스트 작품',
    work: {
      ...createEmptyNativeWork(),
      premiseMd: '유진은 아버지가 편지를 가로챘다는 사실을 처음에는 모른다.',
      worldMd: '항구 마을과 서점.',
    },
  }) as NativeWorkContent;

  const yujin = createEntity(store, work.id, {
    slug: 'yujin',
    kind: 'character',
    name: '유진',
    summaryMd: '서점 주인의 딸',
    projection: {
      illustration: {
        appearanceMd: '긴 갈색 머리, 흰 블라우스',
        gender: 'female',
      },
    },
  }).entity;
  const seoha = createEntity(store, work.id, {
    slug: 'seoha',
    kind: 'character',
    name: '서하',
    summaryMd: '항구 서점 단골',
  }).entity;
  const secret = createEpistemic(store, work.id, {
    slug: 'father-intercepted-letters',
    title: '편지 가로채기 비밀',
    subjectEntityId: yujin.id,
    truthMd: 'FATHER_INTERCEPTED_LETTERS_SPOILER_991',
    disclosurePolicy: 'strict',
    defaultRevealed: false,
  }).epistemic;
  upsertEpistemicHolder(store, work.id, secret.id, yujin.id, {
    state: 'unaware',
    perceivedMd: '서하가 답장을 보내지 않았다고 믿는다.',
  });

  const focusedWork = setWorkFocus(store, work.id, yujin.id);
  const chat = store.createChat('편지 회상 채팅', { botId: focusedWork.id });

  // Scene 1: Yujin does NOT know letter fate.
  store.transaction(() => {
    writeChatVariablesInTransaction(
      store,
      chat.id,
      {
        expectedRevision: 0,
        expectedSourceHash: null,
        idempotencyKey: 'var-s1',
        values: { letter_status: 'unaware_s1' },
      },
      false
    );
  });
  const s1 = completedSource(
    store,
    chat.id,
    'SCENE1_CONTENT_UNAWARE: 유진은 서하의 편지가 아직 오지 않았다고 생각하며 창밖을 바라보았다.'
  );
  recordCompletedTranslation(store, chat.id, s1, 'TRANS_S1_UNAWARE');

  // Scene 2: Yujin learns father intercepted letters + future injury + future continuity.
  store.transaction(() => {
    writeChatVariablesInTransaction(
      store,
      chat.id,
      {
        expectedRevision: readChatVariables(store, chat.id).revision,
        expectedSourceHash: s1.hash,
        idempotencyKey: 'var-s2',
        values: { letter_status: 'intercepted_s2' },
      },
      false
    );
  });
  const s2 = completedSource(
    store,
    chat.id,
    'SCENE2_FUTURE_SPOILER: 유진은 서재 서랍에서 아버지가 편지를 가로챘음을 알게 되었다.'
  );
  recordCompletedTranslation(store, chat.id, s2, 'TRANS_S2_FUTURE_SPOILER');
  store.narrativeLedger.appendEvent(chat.id, {
    sourceId: s2.id,
    kind: 'epistemic',
    op: 'assert',
    claimId: 'yujin-learns-letters',
    payload: {
      kind: 'epistemic',
      epistemicId: secret.id,
      holderEntityId: yujin.id,
      state: 'knows',
    },
  });
  store.narrativeLedger.appendEvent(chat.id, {
    sourceId: s2.id,
    kind: 'fact',
    op: 'assert',
    claimId: 's2-injury',
    payload: {
      kind: 'fact',
      factType: 'injury',
      subjectEntityId: yujin.id,
      textMd: 'S2_FUTURE_HAND_BANDAGE_882',
    },
  });
  recordAutoIllustrationContinuity(
    store,
    chat.id,
    s2.id,
    'S2_FUTURE_AUTO_CONTINUITY_773',
    'future bandaged hand'
  );

  // Scene 3: Flashback anchored right after Scene 1.
  store.narrativeLedger.updateFrame(chat.id, {
    direction: { timeAnchor: { sourceId: s1.id, sourceHash: s1.hash } },
  });
  const fbProfile = store.profiles.snapshot(chat.id, 'main', s2.id);
  const { run: fbRun } = store.transaction(() =>
    store.createRun(
      chat.id,
      {
        request: '회상: 편지를 기다리던 첫날 오후를 회상한다.',
        expectedRevision: s2.id,
        expectedSettingsRevision: chat.settingsRevision,
        expectedProfileRevision: fbProfile.revision,
        idempotencyKey: 'fb-scene-3',
      },
      (current) => ({
        chatId: chat.id,
        parentRevision: s2.id,
        settingsRevision: current.settingsRevision,
        settings: current.settings,
        request: '회상: 편지를 기다리던 첫날 오후를 회상한다.',
        history: store.history(s2.id),
        resources: store.profiles.resources(chat.id, fbProfile),
        profile: fbProfile,
      })
    )
  );
  store.startRun(fbRun.id);
  const s3 = store.completeRun(
    fbRun.id,
    'SCENE3_FLASHBACK_BODY: 유진은 아직 아무것도 모른 채 빈 우편함을 열어 보았다.',
    { modelCalls: 1, inputTokens: 100, outputTokens: 50, costUsd: 0 }
  );

  return { work: focusedWork, yujin, seoha, secret, chat, s1, s2, s3 };
}

describe('Uimori v0.58.2 surgical bug fixes', () => {
  describe('Bug 1: Flashback readScope preserved and remapped on chat copy AND backup export/restore', () => {
    test('writer and reader references use the flashback prefix even if the input carries the entire later branch', () => {
      const store = makeStore();
      const { s1, s2, s3 } = seedFlashbackLetterWorld(store);
      const frozen = readRunSnapshot(store, s3.runId!);
      const input = { ...frozen, history: store.history(s2.id) };
      expect(JSON.stringify(input.history)).toContain('SCENE2_FUTURE_SPOILER');
      const writer = resolveNarrativeContext(store, input, { consumeDirection: false })!.narrative;
      const reader = resolveReaderPresentationNarrative(store, input)!;
      for (const view of [writer, reader]) {
        expect(view.visibleHistory.map((item) => item.sourceId)).toEqual([s1.id]);
        expect(view.timeAnchor?.sourceId).toBe(s1.id);
        expect(JSON.stringify(view)).not.toMatch(
          /SCENE2_FUTURE_SPOILER|S2_FUTURE_HAND_BANDAGE_882|FATHER_INTERCEPTED_LETTERS_SPOILER_991/u
        );
      }
      expect(input.history).toHaveLength(2);
    });

    test('Sia repro: chat copy (forkChat), JSON backup, and .uimori archive all preserve flashback readScope across translation, illustration, and retry without leaking Scene 2', async () => {
      const store = makeStore();
      const { work, chat, s1, s2, s3 } = seedFlashbackLetterWorld(store);

      // Baseline verification on original chat: Scene 3 strictly sees [Scene 1, Scene 3], zero Scene 2.
      const origRestored = readRunSnapshot(store, s3.runId!);
      expect(origRestored.history.map((e) => e.revision)).toEqual([s1.id]);
      const origCbs = buildTranslationNativeCbsContext(
        store,
        s3,
        readStoredRunSnapshot(store, s3.runId!)
      )!;
      expect(JSON.stringify(origCbs.messages)).toContain('SCENE1_CONTENT_UNAWARE');
      expect(JSON.stringify(origCbs.messages)).toContain('SCENE3_FLASHBACK_BODY');
      expect(JSON.stringify(origCbs.messages)).not.toContain('SCENE2_FUTURE_SPOILER');
      expect(origCbs.variables.letter_status).toBe('unaware_s1');

      const assertFlashbackIsolated = (targetStore: Store, targetChatId: string, label: string) => {
        const targetChat = targetStore.chat(targetChatId);
        const hist = targetStore.history(targetChat.headRevision);
        expect(hist, `${label}: 3 scenes`).toHaveLength(3);
        const [c1, c2, c3] = hist.map((entry) => targetStore.source(entry.revision));
        expect(c1!.id, `${label}: new scene 1 id`).not.toBe(s1.id);
        expect(c2!.id, `${label}: new scene 2 id`).not.toBe(s2.id);
        expect(c3!.id, `${label}: new scene 3 id`).not.toBe(s3.id);

        // 1. Stored readScope is durably persisted and remapped to new scene IDs
        const stored3 = readStoredRunSnapshot(targetStore, c3!.runId!);
        expect(stored3.readScope, `${label}: stored readScope`).toEqual({
          mode: 'flashback',
          writeParentRevision: c2!.id,
          readThroughRevision: c1!.id,
        });

        // 2. Full translation snapshot restoration sees ONLY [Scene 1] (zero Scene 2!)
        const restoredSnap = readRunSnapshot(targetStore, c3!.runId!);
        expect(
          restoredSnap.history.map((e) => e.revision),
          `${label}: executionSnapshot history`
        ).toEqual([c1!.id]);
        expect(JSON.stringify(restoredSnap.history), `${label}: no S2 text`).not.toContain(
          'SCENE2_FUTURE_SPOILER'
        );
        expect(
          restoredSnap.profile?.variableState?.values?.letter_status,
          `${label}: S1 variable`
        ).toBe('unaware_s1');
        expect(
          JSON.stringify(restoredSnap.narrative ?? {}),
          `${label}: no S2 secret/fact`
        ).not.toContain('FATHER_INTERCEPTED_LETTERS_SPOILER_991');
        expect(
          JSON.stringify(restoredSnap.narrative ?? {}),
          `${label}: no S2 injury`
        ).not.toContain('S2_FUTURE_HAND_BANDAGE_882');

        // 3. Translation references strictly include Scene 1's translation and NEVER Scene 2's
        using refs = captureTranslationReferences(targetStore, restoredSnap);
        const loadedRefs = refs.load();
        expect(
          loadedRefs.map((r) => r.text),
          `${label}: translation refs`
        ).toEqual(['TRANS_S1_UNAWARE']);

        // 4. Translation CBS context references ONLY [Scene 1, Scene 3], zero Scene 2!
        const cbs = buildTranslationNativeCbsContext(targetStore, c3!, stored3);
        expect(cbs, `${label}: cbs context`).toBeDefined();
        expect(cbs!.variables.letter_status, `${label}: cbs variable`).toBe('unaware_s1');
        const cbsDump = JSON.stringify(cbs!.messages);
        expect(cbsDump, `${label}: cbs has S1`).toContain('SCENE1_CONTENT_UNAWARE');
        expect(cbsDump, `${label}: cbs has S3`).toContain('SCENE3_FLASHBACK_BODY');
        expect(cbsDump, `${label}: cbs excludes S2`).not.toContain('SCENE2_FUTURE_SPOILER');

        // 5. Illustration planning scopes strictly to Scene 1 (zero Scene 2 injury/continuity!)
        const illJob = reserveIllustrationPlan(targetStore, c3!, 'manual', {
          settings: fixtureSettings(),
          testMode: true,
        });
        const illInput = illustrationJob(targetStore, illJob.id).input;
        expect(JSON.stringify(illInput), `${label}: ill excludes S2 injury`).not.toContain(
          'S2_FUTURE_HAND_BANDAGE_882'
        );
        expect(JSON.stringify(illInput), `${label}: ill excludes S2 continuity`).not.toContain(
          'S2_FUTURE_AUTO_CONTINUITY_773'
        );

        // 6. Copy-retry (with edited request) AND replace-retry strictly stay in flashback [Scene 1]!
        const copyRetried = retryRun(targetStore, c3!.runId!, `copy-retry-${label}`, {
          mode: 'copy',
          request: '회상 수정 요청',
        });
        expect(copyRetried.run.snapshot.readScope?.mode, `${label}: copy-retry mode`).toBe(
          'flashback'
        );
        expect(
          copyRetried.run.snapshot.history.map((e) => e.text),
          `${label}: copy-retry history`
        ).toEqual([c1!.text]);
        expect(
          JSON.stringify(copyRetried.run.snapshot.narrative ?? {}),
          `${label}: copy-retry no S2 spoiler`
        ).not.toContain('FATHER_INTERCEPTED_LETTERS_SPOILER_991');
        expect(
          copyRetried.run.snapshot.profile?.variableState?.values?.letter_status,
          `${label}: copy-retry variable`
        ).toBe('unaware_s1');

        const replaceRetried = retryRun(targetStore, c3!.runId!, `replace-retry-${label}`, {
          mode: 'replace',
        });
        expect(replaceRetried.run.snapshot.readScope, `${label}: replace-retry readScope`).toEqual({
          mode: 'flashback',
          writeParentRevision: c2!.id,
          readThroughRevision: c1!.id,
        });
        expect(
          replaceRetried.run.snapshot.history.map((e) => e.revision),
          `${label}: replace-retry history`
        ).toEqual([c1!.id]);
        expect(
          JSON.stringify(replaceRetried.run.snapshot.narrative ?? {}),
          `${label}: replace-retry no S2 spoiler`
        ).not.toContain('FATHER_INTERCEPTED_LETTERS_SPOILER_991');
      };

      // Path A: Chat copy via forkChat
      const copied = forkChat(store, chat.id, {
        fromRevision: s3.id,
        idempotencyKey: 'fork-flashback-1',
      });
      assertFlashbackIsolated(store, copied.id, 'forkChat');

      // Path B: JSON chat backup export & restore into a brand-new Store
      const copy = captureChatCopy(store, chat.id, undefined, true);
      const resources = captureResourceBundle(
        store,
        [{ kind: 'content', id: work.id }],
        'preserve'
      ) as ChatBackup['resources'];
      const backup: ChatBackup = {
        format: CHAT_BACKUP_FORMAT,
        version: CHAT_BACKUP_VERSION,
        createdAt: new Date().toISOString(),
        title: chat.title,
        resources,
        chats: [copy],
      };
      const jsonDest = makeStore();
      const restoredJson = await importChatBackup(jsonDest, {
        backup,
        idempotencyKey: 'restore-flashback-json-1',
      });
      assertFlashbackIsolated(jsonDest, restoredJson.chat.id, 'jsonBackup');

      // Path C: .chat.uimori archive export & restore into a brand-new Store
      const archiveBytes = await readStreamBytes(exportChatBackupArchive(store, chat.id));
      const archiveDest = makeStore();
      const uploadId = stageUpload(archiveDest, archiveBytes);
      const prepared = await prepareNativeArchive(archiveDest, uploadId, 'chat');
      const restoredArchive = importChatBackupArchiveRequest(archiveDest, {
        preparedId: prepared.preparedId,
        digest: prepared.digest,
        idempotencyKey: 'restore-flashback-archive-1',
      });
      assertFlashbackIsolated(archiveDest, restoredArchive.chat.id, 'archiveBackup');
    });

    test('v0.18.0+ backups lacking readScope remain 100% compatible, while crafted invalid/foreign readScope is rejected with CHAT_BACKUP_INVALID', async () => {
      const store = makeStore();
      const { work, chat } = seedFlashbackLetterWorld(store);
      const copy = captureChatCopy(store, chat.id, undefined, true);
      const resources = captureResourceBundle(
        store,
        [{ kind: 'content', id: work.id }],
        'preserve'
      ) as ChatBackup['resources'];

      // 1. Legacy backup without readScope on state.messages restores cleanly
      const legacyCopy = structuredClone(copy);
      for (const msg of legacyCopy.state.messages ?? []) {
        delete msg.readScope;
      }
      const legacyDest = makeStore();
      const restoredLegacy = await importChatBackup(legacyDest, {
        backup: {
          format: CHAT_BACKUP_FORMAT,
          version: CHAT_BACKUP_VERSION,
          createdAt: new Date().toISOString(),
          title: chat.title,
          resources,
          chats: [legacyCopy],
        },
        idempotencyKey: 'legacy-no-readscope',
      });
      expect(restoredLegacy.created).toBe(true);
      expect(legacyDest.history(restoredLegacy.chat.headRevision)).toHaveLength(3);

      // 2. Crafted backup pointing readThroughRevision to a foreign/unknown ID is rejected
      const foreignCopy = structuredClone(copy);
      foreignCopy.state.messages![2]!.readScope = {
        mode: 'flashback',
        writeParentRevision: foreignCopy.state.messages![1]!.sourceId,
        readThroughRevision: 'foreign-chat-source-id',
      };
      const foreignDest = makeStore();
      await expect(
        importChatBackup(foreignDest, {
          backup: {
            format: CHAT_BACKUP_FORMAT,
            version: CHAT_BACKUP_VERSION,
            createdAt: new Date().toISOString(),
            title: chat.title,
            resources,
            chats: [foreignCopy],
          },
          idempotencyKey: 'crafted-foreign-readscope',
        })
      ).rejects.toThrow(/CHAT_BACKUP_INVALID/);

      // 3. Crafted backup pointing readThroughRevision forward (self/later index) is rejected
      const forwardCopy = structuredClone(copy);
      forwardCopy.state.messages![2]!.readScope = {
        mode: 'flashback',
        writeParentRevision: forwardCopy.state.messages![1]!.sourceId,
        readThroughRevision: forwardCopy.state.messages![2]!.sourceId,
      };
      const forwardDest = makeStore();
      await expect(
        importChatBackup(forwardDest, {
          backup: {
            format: CHAT_BACKUP_FORMAT,
            version: CHAT_BACKUP_VERSION,
            createdAt: new Date().toISOString(),
            title: chat.title,
            resources,
            chats: [forwardCopy],
          },
          idempotencyKey: 'crafted-forward-readscope',
        })
      ).rejects.toThrow(/CHAT_BACKUP_INVALID/);
    });
  });

  describe('Bug 2: Deleting a flashback anchor scene re-anchors safely without 404 or future spoilers', () => {
    test('Sia repro: deleting Scene 1 (no surviving predecessor) re-anchors flashback Scene 3 to explicit baseline (zero prior scenes, zero 404, zero Scene 2 leak)', async () => {
      const store = makeStore();
      const { work, chat, s1, s2, s3 } = seedFlashbackLetterWorld(store);

      // Delete Scene 1 with scope: 'only' (Scene 2 and flashback Scene 3 survive)
      const impact = sceneDeletionImpact(store, chat.id, s1.id);
      const deleted = await deleteScenes(store, chat.id, s1.id, {
        ...impact.request,
        scope: 'only',
        idempotencyKey: 'delete-s1-anchor',
      });
      expect(deleted.deleted).toBe(true);
      expect(store.history(store.chat(chat.id).headRevision).map((e) => e.revision)).toEqual([
        s2.id,
        s3.id,
      ]);

      // Stored snapshot on Scene 3 must be explicitly re-anchored to baseline (readThroughRevision: null)
      const stored3 = readStoredRunSnapshot(store, s3.runId!);
      expect(stored3.readScope).toEqual({
        mode: 'flashback',
        writeParentRevision: s2.id,
        readThroughRevision: null,
      });
      expect(stored3.narrativeReceipt?.readScope).toEqual({
        mode: 'flashback',
        writeParentRevision: s2.id,
        readThroughRevision: null,
      });
      expect(stored3.narrativeReceipt?.timeAnchor).toBeUndefined();
      expect(stored3.narrativeReceipt?.consumedDirection?.timeAnchor).toBeUndefined();

      // 1. Translation snapshot restoration MUST NOT throw 404 AND MUST NOT leak Scene 2!
      const restored = readRunSnapshot(store, s3.runId!);
      expect(restored.history).toEqual([]);
      expect(restored.profile?.variableState?.values?.letter_status).not.toBe('intercepted_s2');
      expect(JSON.stringify(restored.narrative ?? {})).not.toContain(
        'FATHER_INTERCEPTED_LETTERS_SPOILER_991'
      );
      expect(JSON.stringify(restored.narrative ?? {})).not.toContain('S2_FUTURE_HAND_BANDAGE_882');

      // 2. Translation references MUST NOT leak Scene 2's translation
      using refs = captureTranslationReferences(store, restored);
      expect(refs.load()).toEqual([]);

      // 3. Translation CBS context MUST NOT throw 404 and MUST see ONLY [Scene 3], zero Scene 2!
      const cbs = buildTranslationNativeCbsContext(store, store.source(s3.id), stored3);
      expect(cbs).toBeDefined();
      expect(cbs!.variables.letter_status).not.toBe('intercepted_s2');
      const cbsDump = JSON.stringify(cbs!.messages);
      expect(cbsDump).toContain('SCENE3_FLASHBACK_BODY');
      expect(cbsDump).not.toContain('SCENE2_FUTURE_SPOILER');

      // 4. Illustration planning MUST NOT throw 404 and MUST NOT leak Scene 2 injury/continuity!
      const illJob = reserveIllustrationPlan(store, store.source(s3.id), 'manual', {
        settings: fixtureSettings(),
        testMode: true,
      });
      const illInput = illustrationJob(store, illJob.id).input;
      expect(JSON.stringify(illInput)).not.toContain('S2_FUTURE_HAND_BANDAGE_882');
      expect(JSON.stringify(illInput)).not.toContain('S2_FUTURE_AUTO_CONTINUITY_773');

      // 5. Retrying / regenerating Scene 3 stays at baseline (history: [], zero Scene 2 leak!)
      const retriedCopy = retryRun(store, s3.runId!, 'retry-baseline-copy', { mode: 'copy' });
      expect(retriedCopy.run.snapshot.readScope?.mode).toBe('flashback');
      expect(retriedCopy.run.snapshot.readScope?.readThroughRevision).toBeNull();
      expect(retriedCopy.run.snapshot.history).toEqual([]);
      expect(retriedCopy.run.snapshot.narrative?.turnFrameMd).toContain('초기 설정 기준');
      expect(JSON.stringify(retriedCopy.run.snapshot.narrative ?? {})).not.toContain(
        'FATHER_INTERCEPTED_LETTERS_SPOILER_991'
      );

      // 6. Copying & backing up AFTER deleting Scene 1 preserves baseline readScope (readThroughRevision: null)
      const copiedAfterDelete = forkChat(store, chat.id, {
        fromRevision: s3.id,
        idempotencyKey: 'fork-after-s1-delete',
      });
      const copiedHead = store.chat(copiedAfterDelete.id).headRevision!;
      const copiedS3 = store.source(copiedHead);
      expect(
        readStoredRunSnapshot(store, copiedS3.runId!).readScope?.readThroughRevision
      ).toBeNull();
      expect(readRunSnapshot(store, copiedS3.runId!).history).toEqual([]);

      const copy = captureChatCopy(store, chat.id, undefined, true);
      const resources = captureResourceBundle(
        store,
        [{ kind: 'content', id: work.id }],
        'preserve'
      ) as ChatBackup['resources'];
      const dest = makeStore();
      const restoredBackup = await importChatBackup(dest, {
        backup: {
          format: CHAT_BACKUP_FORMAT,
          version: CHAT_BACKUP_VERSION,
          createdAt: new Date().toISOString(),
          title: chat.title,
          resources,
          chats: [copy],
        },
        idempotencyKey: 'restore-after-s1-delete',
      });
      const restoredS3 = dest.source(dest.chat(restoredBackup.chat.id).headRevision!);
      expect(readStoredRunSnapshot(dest, restoredS3.runId!).readScope).toEqual({
        mode: 'flashback',
        writeParentRevision: dest.history(restoredS3.id)[0]!.revision,
        readThroughRevision: null,
      });
      expect(readRunSnapshot(dest, restoredS3.runId!).history).toEqual([]);
    });

    test('deleting Scene 1b when Scene 1a exists BEFORE anchor re-anchors flashback Scene 3 to nearest surviving predecessor Scene 1a', async () => {
      const store = makeStore();
      const work = store.product.content({
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: '선행 씬 재앵커 테스트',
        description: '중간 앵커 삭제 테스트',
        work: createEmptyNativeWork(),
      }) as NativeWorkContent;
      const chat = store.createChat('중간 앵커 채팅', { botId: work.id });

      store.transaction(() => {
        writeChatVariablesInTransaction(
          store,
          chat.id,
          {
            expectedRevision: 0,
            expectedSourceHash: null,
            idempotencyKey: 'var-1a',
            values: { stage: 's1a_ok' },
          },
          false
        );
      });
      const s1a = completedSource(store, chat.id, 'SCENE_1A_SURVIVING_PREDECESSOR');
      store.transaction(() => {
        writeChatVariablesInTransaction(
          store,
          chat.id,
          {
            expectedRevision: readChatVariables(store, chat.id).revision,
            expectedSourceHash: s1a.hash,
            idempotencyKey: 'var-1b',
            values: { stage: 's1b_deleted' },
          },
          false
        );
      });
      const s1b = completedSource(store, chat.id, 'SCENE_1B_ANCHOR_TO_DELETE');
      store.transaction(() => {
        writeChatVariablesInTransaction(
          store,
          chat.id,
          {
            expectedRevision: readChatVariables(store, chat.id).revision,
            expectedSourceHash: s1b.hash,
            idempotencyKey: 'var-2',
            values: { stage: 's2_future_forbidden' },
          },
          false
        );
      });
      const s2 = completedSource(store, chat.id, 'SCENE_2_FUTURE_SPOILER');

      store.narrativeLedger.updateFrame(chat.id, {
        direction: { timeAnchor: { sourceId: s1b.id, sourceHash: s1b.hash } },
      });
      const fbProfile = store.profiles.snapshot(chat.id, 'main', s2.id);
      const { run: fbRun } = store.transaction(() =>
        store.createRun(
          chat.id,
          {
            request: '회상: 1b 직후 시점',
            expectedRevision: s2.id,
            expectedSettingsRevision: chat.settingsRevision,
            expectedProfileRevision: fbProfile.revision,
            idempotencyKey: 'fb-1b',
          },
          (current) => ({
            chatId: chat.id,
            parentRevision: s2.id,
            settingsRevision: current.settingsRevision,
            settings: current.settings,
            request: '회상: 1b 직후 시점',
            history: store.history(s2.id),
            resources: store.profiles.resources(chat.id, fbProfile),
            profile: fbProfile,
          })
        )
      );
      store.startRun(fbRun.id);
      const s3 = store.completeRun(fbRun.id, 'SCENE_3_FLASHBACK_TEXT', {
        modelCalls: 1,
        inputTokens: 10,
        outputTokens: 10,
        costUsd: 0,
      });

      // Delete Scene 1b (scope: 'only') -> Scene 3 must re-anchor to Scene 1a, NEVER Scene 2!
      const impact = sceneDeletionImpact(store, chat.id, s1b.id);
      await deleteScenes(store, chat.id, s1b.id, {
        ...impact.request,
        scope: 'only',
        idempotencyKey: 'del-1b',
      });

      const stored3 = readStoredRunSnapshot(store, s3.runId!);
      expect(stored3.readScope).toEqual({
        mode: 'flashback',
        writeParentRevision: s2.id,
        readThroughRevision: s1a.id,
      });
      expect(stored3.narrativeReceipt?.timeAnchor).toEqual({
        sourceId: s1a.id,
        sourceHash: s1a.hash,
      });

      const restored = readRunSnapshot(store, s3.runId!);
      expect(restored.history.map((e) => e.revision)).toEqual([s1a.id]);
      expect(restored.profile?.variableState?.values?.stage).toBe('s1a_ok');
      expect(JSON.stringify(restored.history)).not.toContain('SCENE_2_FUTURE_SPOILER');

      const cbs = buildTranslationNativeCbsContext(store, store.source(s3.id), stored3)!;
      expect(cbs.variables.stage).toBe('s1a_ok');
      const cbsDump = JSON.stringify(cbs.messages);
      expect(cbsDump).toContain('SCENE_1A_SURVIVING_PREDECESSOR');
      expect(cbsDump).toContain('SCENE_3_FLASHBACK_TEXT');
      expect(cbsDump).not.toContain('SCENE_2_FUTURE_SPOILER');

      const retried = retryRun(store, s3.runId!, 'retry-after-1b-del', { mode: 'replace' });
      expect(retried.run.snapshot.readScope?.readThroughRevision).toBe(s1a.id);
      expect(retried.run.snapshot.history.map((e) => e.revision)).toEqual([s1a.id]);
    });

    test('pre-existing DB with dangling readScope target degrades gracefully to nearest surviving capturedSources predecessor or baseline without 404 or Scene 2 leak', () => {
      const store = makeStore();
      const { chat, s1, s2, s3 } = seedFlashbackLetterWorld(store);

      // Simulate a pre-v0.58.2 DB where Scene 3's readScope still references a deleted source ID.
      const stored3 = readStoredRunSnapshot(store, s3.runId!);
      stored3.readScope = {
        mode: 'flashback',
        writeParentRevision: s2.id,
        readThroughRevision: 'deleted-legacy-anchor-id',
      };
      store.db
        .prepare('UPDATE runs SET snapshot=? WHERE id=?')
        .run(JSON.stringify(stored3), s3.runId!);

      // executionSnapshot -> baseline ([]), zero 404, zero Scene 2!
      const restored = readRunSnapshot(store, s3.runId!);
      expect(restored.history).toEqual([]);
      expect(restored.readScope?.readThroughRevision).toBeNull();
      expect(restored.profile?.variableState?.values?.letter_status).not.toBe('intercepted_s2');
      expect(JSON.stringify(restored.narrative ?? {})).not.toContain(
        'FATHER_INTERCEPTED_LETTERS_SPOILER_991'
      );

      // buildTranslationNativeCbsContext -> [Scene 3] only, zero 404, zero Scene 2!
      const cbs = buildTranslationNativeCbsContext(store, store.source(s3.id), stored3);
      expect(cbs).toBeDefined();
      expect(JSON.stringify(cbs!.messages)).toContain('SCENE3_FLASHBACK_BODY');
      expect(JSON.stringify(cbs!.messages)).not.toContain('SCENE2_FUTURE_SPOILER');

      // illustration -> zero 404, zero Scene 2!
      const illJob = reserveIllustrationPlan(store, store.source(s3.id), 'manual', {
        settings: fixtureSettings(),
        testMode: true,
      });
      expect(JSON.stringify(illustrationJob(store, illJob.id).input)).not.toContain(
        'S2_FUTURE_HAND_BANDAGE_882'
      );

      // resolveFlashbackReadScope with capturedSources recovers nearest surviving predecessor before deleted anchor
      const recovered = resolveFlashbackReadScope(
        store,
        chat.id,
        {
          mode: 'flashback',
          writeParentRevision: s2.id,
          readThroughRevision: 'deleted-s1b',
        },
        { capturedSources: [s1.id, 'deleted-s1b'] }
      );
      expect(recovered.reanchored).toBe(true);
      expect(recovered.readThroughRevision).toBe(s1.id);
      expect(recovered.history.map((e) => e.revision)).toEqual([s1.id]);
    });
  });

  describe('Bug 3: Off-screen character movement must NOT override current scene location in automatic POV', () => {
    function seedBookstoreBeachWorld(store: Store) {
      const work = store.product.content({
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: '서점과 해변',
        description: '자동 시점 장소 분리 테스트 작품',
        work: {
          ...createEmptyNativeWork(),
          premiseMd: '유진과 서하는 서점에서 책을 고르고, 민재는 혼자 해변으로 갔다.',
        },
      }) as NativeWorkContent;

      const yujin = createEntity(store, work.id, {
        slug: 'yujin',
        kind: 'character',
        name: '유진',
        summaryMd: '주인공',
      }).entity;
      const seoha = createEntity(store, work.id, {
        slug: 'seoha',
        kind: 'character',
        name: '서하',
        summaryMd: '서점 동료',
      }).entity;
      const minjae = createEntity(store, work.id, {
        slug: 'minjae',
        kind: 'character',
        name: '민재',
        summaryMd: '해변 순찰 담당',
      }).entity;
      const bookshop = createEntity(store, work.id, {
        slug: 'bookshop',
        kind: 'location',
        name: '서점',
        summaryMd: '오래된 골목 서점',
      }).entity;
      const beach = createEntity(store, work.id, {
        slug: 'beach',
        kind: 'location',
        name: '해변',
        summaryMd: '바람이 세찬 겨울 해변',
      }).entity;
      const teahouse = createEntity(store, work.id, {
        slug: 'teahouse',
        kind: 'location',
        name: '찻집',
        summaryMd: '골목 끝 찻집',
      }).entity;

      const latestWork = store.product.stored('content', work.id) as NativeWorkContent;
      const { id: _workId, revision: workRev, ...workRest } = latestWork;
      const updatedWork = store.product.content(
        {
          ...workRest,
          expectedRevision: workRev,
          work: {
            ...latestWork.work,
            defaultLocationId: bookshop.id,
            policy: {
              perspective: {
                person: 'auto',
                distance: 'auto',
              },
            },
          },
        },
        work.id
      ) as NativeWorkContent;

      const chat = store.createChat('서점 자동 시점 채팅', { botId: updatedWork.id });
      const s1 = completedSource(
        store,
        chat.id,
        '유진과 서하는 서점 안쪽 서가 앞에서 함께 책을 고르고 있었다.'
      );
      store.narrativeLedger.appendEvent(chat.id, {
        sourceId: s1.id,
        kind: 'fact',
        op: 'assert',
        claimId: 'minjae-at-beach',
        payload: {
          kind: 'fact',
          factType: 'location',
          subjectEntityId: minjae.id,
          entityIds: [minjae.id],
          locationId: beach.id,
          textMd: '민재 혼자 해변에 도착했다.',
          visibility: { kind: 'public' },
        },
      });

      return { work: updatedWork, chat, s1, yujin, seoha, minjae, bookshop, beach, teahouse };
    }

    function runFreeze(store: Store, chatId: string, request: string) {
      const chat = store.chat(chatId);
      const profile = store.profiles.snapshot(chatId, 'main', chat.headRevision);
      return freezeReservationSnapshot(
        store,
        {
          chatId,
          parentRevision: chat.headRevision,
          settingsRevision: chat.settingsRevision,
          settings: chat.settings,
          request,
          history: store.history(chat.headRevision),
          resources: store.profiles.resources(chatId, profile),
          profile,
        },
        {
          purpose: 'preview-main',
          executionClock: () => ({
            iso: new Date().toISOString(),
            unix: Math.floor(Date.now() / 1000),
          }),
        }
      );
    }

    test('Sia repro: automatic POV stays at bookstore when off-screen Minjae arrives at beach, matching fixed Yujin POV while preserving Minjae whereabouts', () => {
      const store = makeStore();
      const fx = seedBookstoreBeachWorld(store);

      // 1. Automatic POV (no fixed focalEntityId): "서하가 유진에게 책을 건넸다." -> MUST stay at 서점!
      const autoSnap = runFreeze(store, fx.chat.id, '서하가 유진에게 책을 건넸다.');
      expect(autoSnap.narrative?.activeLocationId).toBe(fx.bookshop.id);
      expect(autoSnap.narrative?.turnFrameMd).toContain('현재 장소: 서점');
      expect(autoSnap.narrative?.turnFrameMd).not.toContain('현재 장소: 해변');

      // Verify individual whereabouts are cleanly preserved on entityLocations & ledger facts!
      const graph = readNarrativeGraph(store.db, fx.work.id);
      const replayed = store.narrativeLedger.readReplayedState(fx.chat.id).state;
      expect(replayed.currentLocationId).toBe(fx.bookshop.id);
      const visibleAuto = evaluateNarrativeVisibility(
        graph,
        replayed,
        {
          audience: 'writer',
          narration: 'limited',
          epistemicMode: 'strict',
          authorizedSecretIds: [],
          branchHead: fx.s1.id,
        },
        store.history(fx.s1.id),
        undefined,
        fx.bookshop.id
      );
      expect(visibleAuto.currentLocationId).toBe(fx.bookshop.id);
      expect(visibleAuto.entityLocations[fx.minjae.id]).toBe(fx.beach.id);

      // 2. Fixed Yujin POV: also stays at 서점!
      setWorkFocus(store, fx.work.id, fx.yujin.id);
      const fixedSnap = runFreeze(store, fx.chat.id, '서하가 유진에게 책을 건넸다.');
      expect(fixedSnap.narrative?.effectivePolicy.perspective.focalEntityId).toBe(fx.yujin.id);
      expect(fixedSnap.narrative?.activeLocationId).toBe(fx.bookshop.id);
      expect(fixedSnap.narrative?.turnFrameMd).toContain('현재 장소: 서점');
      expect(fixedSnap.narrative?.turnFrameMd).not.toContain('현재 장소: 해변');

      // 3. Switch back to automatic POV; terse input ("계속") & remote/mentioned Minjae MUST still stay at 서점!
      setWorkFocus(store, fx.work.id);
      const terseSnap = runFreeze(store, fx.chat.id, '계속');
      expect(terseSnap.narrative?.effectivePolicy.perspective.focalEntityId).toBeUndefined();
      expect(terseSnap.narrative?.activeLocationId).toBe(fx.bookshop.id);
      expect(
        runFreeze(store, fx.chat.id, '유진이 서하에게 민재 이야기를 꺼냈다.').narrative
          ?.activeLocationId
      ).toBe(fx.bookshop.id);
      expect(
        runFreeze(store, fx.chat.id, '유진이 민재에게 전화를 걸었다.').narrative?.activeLocationId
      ).toBe(fx.bookshop.id);

      // 4. Positive control: when Minjae IS actually participating in the current scene in auto POV,
      //    Minjae's whereabouts (해변) becomes the active scene location!
      const minjaeSceneSnap = runFreeze(
        store,
        fx.chat.id,
        '민재가 젖은 신발을 털며 천천히 숨을 골랐다.'
      );
      expect(minjaeSceneSnap.narrative?.activeLocationId).toBe(fx.beach.id);
      expect(minjaeSceneSnap.narrative?.turnFrameMd).toContain('현재 장소: 해변');
    });

    test('automatic POV resolves active participants location over work default and off-screen travel, honors explicit scene-wide moves, and never leaks private locations', () => {
      const store = makeStore();
      const fx = seedBookstoreBeachWorld(store);

      // Change work default to 찻집, record Yujin+Seoha at 서점 BEFORE Minjae at 해변.
      const latestForDefault = store.product.stored('content', fx.work.id) as NativeWorkContent;
      const { id: _id2, revision: rev2, ...rest2 } = latestForDefault;
      store.product.content(
        {
          ...rest2,
          expectedRevision: rev2,
          work: { ...latestForDefault.work, defaultLocationId: fx.teahouse.id },
        },
        fx.work.id
      );
      const graph = readNarrativeGraph(store.db, fx.work.id);
      const replayed = replayNarrativeLedger(
        { epistemics: graph.epistemics, defaultLocationId: fx.teahouse.id },
        [{ revision: fx.s1.id, contentHash: fx.s1.hash }],
        [
          {
            id: 'ev-ys-bookshop',
            chatId: fx.chat.id,
            sourceId: fx.s1.id,
            sourceHash: fx.s1.hash,
            seq: 1,
            kind: 'fact',
            op: 'assert',
            claimId: 'ys-at-bookshop',
            supersedesEventId: null,
            status: 'confirmed',
            origin: 'author',
            payload: {
              kind: 'fact',
              factType: 'location',
              subjectEntityId: fx.yujin.id,
              entityIds: [fx.yujin.id, fx.seoha.id],
              locationId: fx.bookshop.id,
              textMd: '유진과 서하는 서점에서 책을 고르고 있다.',
              visibility: { kind: 'public' },
            },
            createdAt: '2026-01-01T00:00:01.000Z',
          },
          {
            id: 'ev-minjae-beach',
            chatId: fx.chat.id,
            sourceId: fx.s1.id,
            sourceHash: fx.s1.hash,
            seq: 2,
            kind: 'fact',
            op: 'assert',
            claimId: 'minjae-at-beach',
            supersedesEventId: null,
            status: 'confirmed',
            origin: 'author',
            payload: {
              kind: 'fact',
              factType: 'location',
              subjectEntityId: fx.minjae.id,
              entityIds: [fx.minjae.id],
              locationId: fx.beach.id,
              textMd: '민재 혼자 해변에 도착했다.',
              visibility: { kind: 'public' },
            },
            createdAt: '2026-01-01T00:00:02.000Z',
          },
          {
            id: 'ev-private-beach',
            chatId: fx.chat.id,
            sourceId: fx.s1.id,
            sourceHash: fx.s1.hash,
            seq: 3,
            kind: 'fact',
            op: 'assert',
            claimId: 'yujin-private-beach',
            supersedesEventId: null,
            status: 'confirmed',
            origin: 'author',
            payload: {
              kind: 'fact',
              factType: 'location',
              subjectEntityId: fx.yujin.id,
              entityIds: [fx.yujin.id],
              locationId: fx.beach.id,
              textMd: '비공개 해변 이동',
              visibility: { kind: 'author-only' },
            },
            createdAt: '2026-01-01T00:00:03.000Z',
          },
        ]
      );

      const visible = evaluateNarrativeVisibility(
        graph,
        replayed,
        {
          audience: 'writer',
          narration: 'limited',
          epistemicMode: 'strict',
          authorizedSecretIds: [],
          branchHead: fx.s1.id,
        },
        store.history(fx.s1.id),
        undefined,
        fx.teahouse.id
      );
      // Author-only beach fact MUST NOT leak into entityLocations!
      expect(visible.entityLocations[fx.yujin.id]).toBe(fx.bookshop.id);
      expect(visible.entityLocations[fx.seoha.id]).toBe(fx.bookshop.id);
      expect(visible.entityLocations[fx.minjae.id]).toBe(fx.beach.id);

      // Active participants Yujin & Seoha -> 서점 (neither default 찻집 nor off-screen 해변!)
      const castYs = selectActiveCast(visible, {
        request: '서하가 유진에게 책을 건넸다.',
        work: fx.work.work,
      });
      expect(castYs.activeLocationId).toBe(fx.bookshop.id);

      // The request can name a character explicitly staged elsewhere without
      // moving the opening or silently turning that character into a participant.
      for (const absentIds of [[], [fx.minjae.id]]) {
        const staged = selectActiveCast(visible, {
          openingStaging: { presentIds: [fx.yujin.id], absentIds },
          request: '민재는 여기 없다.',
          work: fx.work.work,
        });
        expect(staged.activeLocationId).toBe(fx.bookshop.id);
        expect(staged.cast.find((entry) => entry.entityId === fx.minjae.id)?.role).toBe(
          absentIds.length ? 'absent' : 'reference'
        );
      }
      expect(
        selectActiveCast(
          { ...visible, history: [] },
          {
            openingStaging: { absentIds: [fx.minjae.id] },
            request: '민재 이야기가 나왔다.',
          }
        ).activeLocationId
      ).toBe(fx.teahouse.id);

      // Explicit scene-wide location update (no entityIds/subjectEntityId) DOES update auto POV scene location!
      store.narrativeLedger.appendEvent(fx.chat.id, {
        sourceId: fx.s1.id,
        kind: 'fact',
        op: 'assert',
        claimId: 'scene-moves-beach',
        payload: {
          kind: 'fact',
          factType: 'location',
          locationId: fx.beach.id,
          textMd: '모두 함께 해변으로 자리를 옮겼다.',
          visibility: { kind: 'public' },
        },
      });
      const sceneWideSnap = runFreeze(store, fx.chat.id, '서하가 유진에게 책을 건넸다.');
      expect(sceneWideSnap.narrative?.activeLocationId).toBe(fx.beach.id);
    });
  });
});
