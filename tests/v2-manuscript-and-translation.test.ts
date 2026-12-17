import { afterEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHAT_TRANSCRIPT_FORMAT, CHAT_TRANSCRIPT_VERSION } from '../core/chat-transcript.js';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { Store } from '../server/store.js';
import { exportChatTranscript, importChatTranscript } from '../server/chat/chat-transcript.js';
import { readerDetail } from '../server/chat/reader.js';
import { forkChat } from '../server/chat/chat-fork.js';
import { deleteScenes, sceneDeletionImpact } from '../server/chat/scene-deletion.js';
import { ManuscriptSearch } from '../server/chat/manuscript-search.js';
import { appendHelperScene } from '../server/helper/helper-scene-tools.js';
import { applyHelperSettingsUpdate } from '../server/helper/helper-settings-tools.js';
import { inspectNextRequest } from '../server/execution/request-preview.js';
import { promptWorkspace } from '../server/library/prompt-workspace.js';
import { displayTranslationJob } from '../core/translation-display.js';
import { latestTranslation } from '../server/chat/source-editing.js';

const tempDirs: string[] = [];
const openStores: Store[] = [];

function createTestStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-v2-manuscript-'));
  tempDirs.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  openStores.push(store);
  return store;
}

afterEach(() => {
  for (const store of openStores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('v2 standalone manuscripts and hash-matched translation restoration', () => {
  test('restoring original text H1 -> H2 -> H1 reactivates matching edited translation across reader and transcript export without resurrecting failed jobs', () => {
    const store = createTestStore();
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '원고 독립 테스트 작품',
      description: '',
      work: createEmptyNativeWork('novel'),
    });

    const imported = importChatTranscript(
      store,
      {
        idempotencyKey: 'v2-transcript-import-1',
        transcript: {
          format: CHAT_TRANSCRIPT_FORMAT,
          version: CHAT_TRANSCRIPT_VERSION,
          exportedAt: '2026-12-18T00:00:00.000Z',
          title: '번역 판본 복원 채팅',
          packageAttachments: [{ id: work.id, revision: work.revision, role: 'bot' }],
          notes: [],
          entries: [
            {
              request: '첫 장면을 써 줘.',
              text: 'The winter train arrived at platform three.',
              translation: '겨울 기차가 3번 승강장에 도착했다.',
            },
          ],
        },
      },
      'preserve'
    );
    expect(imported.created).toBe(true);
    const chatId = imported.chat.id;
    const headId = store.chat(chatId).headRevision!;
    const initialSource = store.source(headId);

    // Zero synthetic runs created on pure manuscript import!
    expect(initialSource.runId).toBeNull();
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE chat_id=?').get(chatId)!.n).toBe(
      0
    );

    // 1. Plant a failed retranslation attempt first, then polish the translation on H1
    const failedJob = store.retranslate(headId);
    const claimed = store.claimJob(failedJob.id, 'test-worker', { prompt: 'translate' })!;
    store.failJob(claimed.id, claimed.generation!, 'test-worker', 'PROVIDER_ERROR');

    store.editTranslation(headId, {
      text: '겨울 열차가 제3승강장으로 미끄러져 들어왔다.',
    });
    expect(
      displayTranslationJob(store.source(headId), latestTranslation(store, headId) ?? undefined)
        ?.result?.text
    ).toBe('겨울 열차가 제3승강장으로 미끄러져 들어왔다.');

    // 2. Edit original text to H2 (and even add a translation on H2!)
    const editedH2 = store.editSource(headId, {
      text: 'The summer ferry departed from pier seven.',
    });
    expect(editedH2.hash).not.toBe(initialSource.hash);

    // While on H2 with no H2 translation yet, active translation is absent
    expect(
      displayTranslationJob(store.source(headId), latestTranslation(store, headId) ?? undefined)
    ).toBeUndefined();
    expect(exportChatTranscript(store, chatId).entries[0]!.translation).toBeNull();

    // Add an H2 translation to verify J2(H2) does NOT shadow J1(H1) when H1 is restored!
    store.editTranslation(headId, {
      text: '여름 연락선이 7번 부두를 떠났다.',
    });
    expect(exportChatTranscript(store, chatId).entries[0]!.translation).toBe(
      '여름 연락선이 7번 부두를 떠났다.'
    );

    // 3. Restore original text back to exact H1
    const restoredH1 = store.editSource(headId, {
      text: 'The winter train arrived at platform three.',
    });
    expect(restoredH1.hash).toBe(initialSource.hash);

    // Matching H1 polished translation is automatically current again!
    const activeAfterRestore = latestTranslation(store, headId);
    expect(activeAfterRestore?.status).toBe('completed');
    expect(activeAfterRestore?.sourceHash).toBe(initialSource.hash);
    expect(displayTranslationJob(restoredH1, activeAfterRestore ?? undefined)?.result?.text).toBe(
      '겨울 열차가 제3승강장으로 미끄러져 들어왔다.'
    );

    // Failed job stayed failed, never resurrected
    expect(store.job(failedJob.id).status).toBe('failed');

    // Reader detail & transcript export both expose the restored H1 translation
    const detail = readerDetail(store, chatId, {});
    const readerJobs = detail.jobs.filter((j) => j.sourceRevision === headId);
    expect(
      readerJobs.some((j) => j.result?.text === '겨울 열차가 제3승강장으로 미끄러져 들어왔다.')
    ).toBe(true);
    expect(exportChatTranscript(store, chatId).entries[0]!.translation).toBe(
      '겨울 열차가 제3승강장으로 미끄러져 들어왔다.'
    );
  });

  test('story_edit append creates standalone scenes without synthetic runs and integrates with search, preview, fork, and scene deletion', async () => {
    const store = createTestStore();
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '수동 장면 삽입 작품',
      description: '',
      work: {
        ...createEmptyNativeWork('novel'),
        premiseMd: '해안 도시의 기록 보관소 이야기.',
      },
    });
    const conn = store.product.connection({
      title: 'Preview OpenAI',
      protocol: 'openai-responses-v1',
      endpoint: 'https://api.openai.com/v1',
      credentialRef: null,
      enabled: true,
    });
    const model = store.product.model({
      title: 'Astra Writer',
      connectionId: conn.id,
      modelId: 'gpt-6.2-astra',
      maxOutputTokens: 8192,
      temperature: null,
      enabled: true,
    });
    applyHelperSettingsUpdate(store, {
      setting: 'global.mainModel',
      expectedRevision: promptWorkspace(store).revision,
      value: model.id,
    });
    const chat = store.createChat('수동 원고 채팅', { botId: work.id });

    const appended1 = appendHelperScene(store, chat.id, {
      text: '안개 낀 새벽, 서하는 등대 계단을 올랐다.',
      requestText: '1장 도입부 직접 집필',
      title: '1장 · 안개 등대',
      translationText: 'On a foggy dawn, Seoha climbed the lighthouse stairs.',
      isOpening: true,
    });
    expect(appended1.standalone).toBe(true);

    const appended2 = appendHelperScene(store, chat.id, {
      text: '꼭대기 유리창 너머로 은빛 기적이 울렸다.',
      requestText: '2장 직접 이어 쓰기',
      title: '2장 · 은빛 기적',
    });
    expect(appended2.parentRevision).toBe(appended1.sourceId);

    // Zero rows in runs table!
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE chat_id=?').get(chat.id)!.n).toBe(
      0
    );

    // Manuscript search indexes standalone scenes cleanly
    const search = new ManuscriptSearch(store);
    try {
      const hits = await search.search({
        query: '등대 계단',
        scope: 'chat',
        chatId: chat.id,
        kinds: ['original'],
      });
      expect(hits.items.map((item) => item.target.sourceId)).toEqual([appended1.sourceId]);
    } finally {
      await search.close();
    }

    // Request preview compiles history including standalone scenes
    const preview = await inspectNextRequest(store, chat.id, '다음 장면을 이어 써 줘.');
    expect(JSON.stringify(preview)).toContain('안개 낀 새벽, 서하는 등대 계단을 올랐다.');
    expect(JSON.stringify(preview)).toContain('꼭대기 유리창 너머로 은빛 기적이 울렸다.');

    // Forking a chat with standalone scenes works cleanly
    const forked = forkChat(store, chat.id, {
      fromRevision: appended2.sourceId,
      idempotencyKey: 'fork-standalone-chat',
    });
    expect(store.history(store.chat(forked.id).headRevision)).toHaveLength(2);

    // Deleting a standalone scene rewinds cleanly without foreign-key issues
    const impact = sceneDeletionImpact(store, chat.id, appended2.sourceId);
    const deleted = await deleteScenes(store, chat.id, appended2.sourceId, {
      scope: 'only',
      idempotencyKey: 'delete-standalone-scene-2',
      ...impact.request,
    });
    expect(deleted.headRevision).toBe(appended1.sourceId);
    expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
