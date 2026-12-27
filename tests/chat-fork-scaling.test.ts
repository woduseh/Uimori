import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import type { ChatCopy } from '../core/chat-backup.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { sha256Hex } from '../core/sha256.js';
import { splitSource } from '../core/source-blocks.js';
import type { RunSnapshot } from '../core/types.js';
import { captureChatCopy, restoreChatCopy } from '../server/chat/chat-copy.js';
import { createChatAsync } from '../server/chat/chat-creation.js';
import { forkChat } from '../server/chat/chat-fork.js';
import {
  collectAncestrySourceIds,
  readSceneCheckpoint,
  resolveWorkControlsAtRevision,
  resolveWorkStateAtRevision,
  selectChatBranch,
  writeSceneCheckpointRow,
  writeSceneCheckpointWorkControlsInTransaction,
  writeSceneCheckpointWorkStateInTransaction,
} from '../server/chat/scene-tree.js';
import {
  newIllustrationPresentation,
  saveIllustrationPresentation,
} from '../server/illustration/illustration-presentation.js';
import { storeImage } from '../server/illustration/image-storage.js';
import type { Store } from '../server/store.js';
import { createTestStore } from './fixtures/story.js';

function instrumentQueries(store: Store) {
  let count = 0;
  const origPrepare = store.db.prepare.bind(store.db);
  store.db.prepare = ((sql: string) => {
    const stmt = origPrepare(sql);
    for (const method of ['get', 'all', 'run'] as const) {
      const orig = stmt[method].bind(stmt) as (...args: unknown[]) => unknown;
      Reflect.set(stmt, method, (...args: unknown[]) => {
        count++;
        return orig(...args);
      });
    }
    return stmt;
  }) as typeof store.db.prepare;
  return {
    reset() {
      count = 0;
    },
    count() {
      return count;
    },
  };
}

function normalizeCopyForEquivalence(copy: ChatCopy): string {
  const indexBySourceId = new Map(
    (copy.state.messages ?? []).map((msg, idx) => [msg.sourceId, `scene-${idx}`])
  );
  const remapId = (id: string | null | undefined) => (id ? (indexBySourceId.get(id) ?? id) : id);

  const normalized: ChatCopy = {
    ...copy,
    transcript: {
      ...copy.transcript,
      exportedAt: 'NORMALIZED',
    },
    state: {
      ...copy.state,
      messages: (copy.state.messages ?? []).map((msg) => ({
        ...msg,
        sourceId: remapId(msg.sourceId)!,
        ...(msg.readScope
          ? {
              readScope: {
                ...msg.readScope,
                writeParentRevision: remapId(msg.readScope.writeParentRevision) ?? null,
                readThroughRevision: remapId(msg.readScope.readThroughRevision) ?? null,
              },
            }
          : {}),
      })),
      ...(copy.state.narrativeLedger
        ? {
            narrativeLedger: copy.state.narrativeLedger.map((ev) => ({
              ...ev,
              originalEventId: undefined,
            })),
          }
        : {}),
    },
    illustrations: copy.illustrations.map((ill) => ({
      ...ill,
      group: `group-${ill.entry}-${ill.position}`,
    })),
  };
  return JSON.stringify(normalized);
}

function commitScene(
  store: Store,
  chatId: string,
  text: string,
  request: string,
  extraSnapshot: Partial<RunSnapshot> = {}
) {
  const chat = store.chat(chatId);
  const frozen = store.profiles.snapshot(chatId);
  const { run } = store.createRun(
    chatId,
    {
      request,
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: randomUUID(),
    },
    (state) =>
      ({
        chatId,
        parentRevision: state.headRevision,
        settingsRevision: state.settingsRevision,
        settings: state.settings,
        request,
        history: [],
        resources: [],
        profile: frozen,
        ...extraSnapshot,
      }) satisfies RunSnapshot
  );
  store.startRun(run.id);
  return store.completeRun(run.id, text, {
    modelCalls: 1,
    inputTokens: 50,
    outputTokens: 50,
    costUsd: 0.001,
  });
}

describe('O(1) checkpoint inheritance and batched chat copy/restore', () => {
  test('captureChatCopy -> restoreChatCopy produces byte-equivalent exported backups across rich state', async () => {
    const store = createTestStore();

    const work = createEmptyNativeWork('roleplay');
    work.openings = [{ id: 'intro-1', title: '도입', textMd: '항구에 안개가 깔렸다.' }];
    work.controls = [
      { id: 'tension', label: '긴장감', type: 'boolean', intent: '장면 긴장도', default: false },
    ];
    const bot = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '항구 도시',
      description: '테스트 작품',
      work,
    });
    const { chat } = await createChatAsync(store, {
      title: '원본 이야기',
      botId: bot.id,
      nativeStart: {
        packageRevision: store.product.stored('content', bot.id).revision,
        startId: 'intro-1',
        idempotencyKey: randomUUID(),
      },
    });
    const openingId = chat.headRevision!;

    // Root note + scene 0 note
    store.story.notes.write(chat.id, {
      text: '전체 배경 메모',
      author: 'author',
      kind: 'author-note',
      expectedRevision: 0,
      expectedHeadRevision: openingId,
      atRevision: null,
      idempotencyKey: 'note-root',
    });
    store.story.notes.write(chat.id, {
      text: '도입부 메모',
      author: 'author',
      kind: 'author-note',
      expectedRevision: 1,
      expectedHeadRevision: openingId,
      idempotencyKey: 'note-0',
    });

    // Set root workState
    store.transaction(() => {
      writeSceneCheckpointWorkStateInTransaction(store, chat.id, '__root__', { gold: 10 }, 1);
    });

    // Scene 1: normal scene with variables, workControls override, workState, scriptReplay, translation, and illustration
    const scene1 = commitScene(
      store,
      chat.id,
      '첫 번째 문단입니다.\n\n두 번째 문단입니다.',
      '계속 진행'
    );
    store.transaction(() => {
      store.db
        .prepare(
          'INSERT INTO chat_variable_states(chat_id,revision,values_json) VALUES(?,?,?) ON CONFLICT(chat_id) DO UPDATE SET revision=excluded.revision,values_json=excluded.values_json'
        )
        .run(chat.id, 1, JSON.stringify({ chapter: '1' }));
      writeSceneCheckpointWorkControlsInTransaction(
        store,
        chat.id,
        scene1.id,
        { tension: true },
        2
      );
      writeSceneCheckpointWorkStateInTransaction(
        store,
        chat.id,
        scene1.id,
        { gold: 25, visited: true },
        2
      );
      const cp = readSceneCheckpoint(store, chat.id, scene1.id)!;
      writeSceneCheckpointRow(store, chat.id, scene1.id, {
        ...cp,
        variableState: { revision: 1, values: { chapter: '1' } },
        scriptReceipt: {
          trigger: 'commit',
          baseWorkState: { gold: 10 },
          baseWorkControls: { tension: false },
          appliedWorkState: { gold: 25, visited: true },
          appliedWorkControls: { tension: true },
          writebackApplied: false,
          appliedAt: cp.capturedAt,
        },
      });
    });

    // Completed translation rev 1 + failed translation rev 2 (must still pick rev 1!)
    const trText = 'First paragraph.\n\nSecond paragraph.';
    const trJobId = randomUUID();
    const failedJobId = randomUUID();
    const nowIso = new Date().toISOString();
    store.db
      .prepare(
        "INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,revision,generation,created_at,updated_at) VALUES(?,?,?,?,'translation','completed',1,1,?,?)"
      )
      .run(trJobId, chat.id, scene1.id, scene1.hash, nowIso, nowIso);
    store.db.prepare('INSERT INTO job_results VALUES(?,?,?,?)').run(
      trJobId,
      1,
      JSON.stringify({
        mock: false,
        manual: true,
        sourceRevision: scene1.id,
        sourceHash: scene1.hash,
        text: trText,
      }),
      nowIso
    );
    store.db
      .prepare(
        "INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,revision,generation,created_at,updated_at) VALUES(?,?,?,?,'translation','failed',2,1,?,?)"
      )
      .run(failedJobId, chat.id, scene1.id, scene1.hash, nowIso, nowIso);

    // Illustration with presentation + translation layout anchor
    const blocks = splitSource(scene1);
    const trHash = sha256Hex(trText);
    const trBlocks = splitSource({ id: scene1.id, chatId: chat.id, text: trText, hash: trHash });
    const targetId = randomUUID();
    const illJobId = randomUUID();
    const imgBytes = Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ');
    const imgHash = sha256Hex(imgBytes);
    storeImage(store.db, { hash: imgHash, mime: 'image/webp', bytes: imgBytes });
    store.db
      .prepare(
        "INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,generation,attempt,input,created_at,updated_at) VALUES(?,?,?,?,'manual','completed',1,1,?,?,?)"
      )
      .run(
        illJobId,
        chat.id,
        scene1.id,
        scene1.hash,
        JSON.stringify({
          version: 1,
          task: 'render',
          generator: 'none',
          settingsRevision: 1,
          styleGuidance: '',
          maxAutoRetries: 0,
          target: {
            id: targetId,
            order: 0,
            focus: '항구 풍경',
            visualBrief: '안개 낀 항구',
            startAnchor: blocks[0]!.anchor,
            endAnchor: blocks[0]!.anchor,
          },
        }),
        nowIso,
        nowIso
      );
    store.db
      .prepare(
        'INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at) VALUES(?,?,?,?,?,?,?,?)'
      )
      .run(
        randomUUID(),
        illJobId,
        chat.id,
        0,
        'image/webp',
        imgHash,
        JSON.stringify({ caption: '안개 낀 부두', width: 512, height: 512 }),
        nowIso
      );
    const presentation = newIllustrationPresentation(scene1.hash);
    presentation.targets[targetId] = { latestRequestedJobId: illJobId, displayedJobId: illJobId };
    presentation.heroTargetId = targetId;
    presentation.translation = {
      target: {
        mode: 'translation',
        textHash: trHash,
        translationJobId: trJobId,
        translationRevision: 1,
      },
      targetSetHash: sha256Hex(targetId),
      afterByTarget: { [targetId]: trBlocks[0]!.anchor },
    };
    saveIllustrationPresentation(store, scene1.id, presentation);

    // Scene 2: flashback anchored at openingId
    commitScene(store, chat.id, '과거의 기억이 스쳐 지나갔다.', '회상 장면', {
      readScope: {
        mode: 'flashback',
        writeParentRevision: scene1.id,
        readThroughRevision: openingId,
      },
      capturedSources: [openingId],
    });

    const originalCopy = captureChatCopy(store, chat.id);
    expect(originalCopy.transcript.entries[1]?.translation).toBe(trText);
    expect(originalCopy.illustrations).toHaveLength(1);
    expect(originalCopy.illustrations[0]?.translation?.textHash).toBe(trHash);
    expect(originalCopy.state.messages?.[2]?.readScope?.mode).toBe('flashback');

    const restored = restoreChatCopy(
      store,
      originalCopy,
      'roundtrip-key',
      originalCopy.transcript.title
    );
    const reexportedCopy = captureChatCopy(store, restored.id);

    expect(normalizeCopyForEquivalence(reexportedCopy)).toBe(
      normalizeCopyForEquivalence(originalCopy)
    );
  });

  test('legacy chat without intermediate scene_checkpoints inherits ancestor workControls and workState on commit and branch switch', async () => {
    const store = createTestStore();

    const work = createEmptyNativeWork('roleplay');
    work.controls = [
      { id: 'mood', label: '분위기', type: 'boolean', intent: '장면 분위기', default: false },
    ];
    const bot = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '레거시 작품',
      description: '',
      work,
    });
    const { chat } = await createChatAsync(store, { title: '레거시 챗', botId: bot.id });

    const scene1 = commitScene(store, chat.id, '장면 1 본문입니다.', '1');
    store.transaction(() => {
      writeSceneCheckpointWorkControlsInTransaction(store, chat.id, scene1.id, { mood: true }, 1);
      writeSceneCheckpointWorkStateInTransaction(store, chat.id, scene1.id, { hp: 42 }, 1);
    });

    const scene2 = commitScene(store, chat.id, '장면 2 본문입니다.', '2');
    // Simulate legacy v0.18.0 DB where intermediate scene2 lacks a scene_checkpoints row
    store.db
      .prepare('DELETE FROM scene_checkpoints WHERE chat_id=? AND checkpoint_id=?')
      .run(chat.id, scene2.id);
    expect(readSceneCheckpoint(store, chat.id, scene2.id)).toBeUndefined();

    // Commit scene3 on top of legacy scene2 (must fall back to ancestry walk and inherit scene1's state)
    const scene3 = commitScene(store, chat.id, '장면 3 본문입니다.', '3');
    const cp3 = readSceneCheckpoint(store, chat.id, scene3.id);
    expect(cp3?.workControls).toEqual({ mood: true });
    expect(cp3?.workState).toEqual({ hp: 42 });

    // Create a sibling branch off scene1 with different state, then switch back to scene3
    const sibling = store.transaction(() =>
      store.sources.createStandaloneInTransaction(chat.id, {
        text: '분기 장면 본문입니다.',
        parentRevision: scene1.id,
        advanceHead: true,
      })
    );
    store.transaction(() => {
      writeSceneCheckpointWorkControlsInTransaction(store, chat.id, sibling.id, { mood: false }, 2);
      writeSceneCheckpointWorkStateInTransaction(store, chat.id, sibling.id, { hp: 99 }, 2);
    });

    selectChatBranch(store, chat.id, { targetHeadRevision: scene3.id });
    expect(resolveWorkControlsAtRevision(store, chat.id, scene3.id)).toEqual({ mood: true });
    expect(resolveWorkStateAtRevision(store, chat.id, scene3.id).values).toEqual({ hp: 42 });
  });

  test('commits fall back to ancestor workControls and workState when direct parent checkpoint row omits those fields', async () => {
    const store = createTestStore();

    const work = createEmptyNativeWork('roleplay');
    work.controls = [
      { id: 'mood', label: '분위기', type: 'boolean', intent: '장면 분위기', default: false },
    ];
    const bot = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '부분 체크포인트 작품',
      description: '',
      work,
    });
    const { chat } = await createChatAsync(store, { title: '부분 체크포인트 챗', botId: bot.id });

    // Case 1: __root__ has workState, scene1 has a checkpoint row without workState
    const scene1 = commitScene(store, chat.id, '장면 1 본문입니다.', '1');
    store.transaction(() => {
      writeSceneCheckpointWorkStateInTransaction(store, chat.id, '__root__', { gold: 10 }, 1);
      writeSceneCheckpointWorkControlsInTransaction(store, chat.id, scene1.id, { mood: true }, 1);
      const cp1 = readSceneCheckpoint(store, chat.id, scene1.id)!;
      const { workState: _ws, workStateRevision: _wsr, ...withoutWorkState } = cp1;
      writeSceneCheckpointRow(store, chat.id, scene1.id, withoutWorkState);
    });

    const scene2 = commitScene(store, chat.id, '장면 2 본문입니다.', '2');
    const cp2 = readSceneCheckpoint(store, chat.id, scene2.id);
    expect(cp2?.workState).toEqual({ gold: 10 });
    expect(cp2?.workControls).toEqual({ mood: true });

    // Case 2: intermediate scene2 checkpoint row exists but omits both workControls and workState
    store.transaction(() => {
      const existing = readSceneCheckpoint(store, chat.id, scene2.id)!;
      const {
        workControls: _wc,
        workControlsRevision: _wcr,
        workState: _ws,
        workStateRevision: _wsr,
        ...stripped
      } = existing;
      writeSceneCheckpointRow(store, chat.id, scene2.id, stripped);
    });

    const scene3 = commitScene(store, chat.id, '장면 3 본문입니다.', '3');
    const cp3 = readSceneCheckpoint(store, chat.id, scene3.id);
    expect(cp3?.workControls).toEqual({ mood: true });
    expect(cp3?.workState).toEqual({ gold: 10 });
  });

  test('collectAncestrySourceIds and forkChat stay within bounded query budgets at 250 scenes', () => {
    const store = createTestStore();

    const work = createEmptyNativeWork('roleplay');
    const bot = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '장편 작품',
      description: '',
      work,
    });
    const chat = store.createChat('장편 이야기', { botId: bot.id });
    const frozen = store.profiles.snapshot(chat.id);
    const sceneCount = 250;
    let head: string | null = null;
    const expectedIds: string[] = [];

    store.transaction(() => {
      for (let i = 0; i < sceneCount; i++) {
        const { run } = store.createRunInTransaction(
          chat.id,
          {
            request: `장면 ${i} 계속`,
            expectedRevision: head,
            expectedSettingsRevision: chat.settingsRevision,
            idempotencyKey: `seed-${i}`,
          },
          (state) =>
            ({
              chatId: chat.id,
              parentRevision: head,
              settingsRevision: state.settingsRevision,
              settings: state.settings,
              request: `장면 ${i} 계속`,
              history: [],
              resources: [],
              profile: frozen,
            }) satisfies RunSnapshot
        );
        store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(run.id);
        const src = store.completeRunInTransaction(run.id, `장면 ${i}의 본문 내용입니다.`, {
          modelCalls: 1,
          inputTokens: 100,
          outputTokens: 100,
          costUsd: 0.001,
        });
        head = src.id;
        expectedIds.push(src.id);
      }
    });

    const meter = instrumentQueries(store);

    // 1. Ancestry scan stays single-query
    meter.reset();
    const ancestry = collectAncestrySourceIds(store, chat.id, head);
    expect(ancestry).toEqual(expectedIds.slice().reverse());
    expect(meter.count()).toBe(1);

    // 2. captureChatCopy stays under 100 queries
    meter.reset();
    const copy = captureChatCopy(store, chat.id, head);
    expect(copy.transcript.entries).toHaveLength(sceneCount);
    expect(meter.count()).toBeLessThan(100);

    // 3. forkChat stays within linear query budget (fails if O(N^2) walk returns)
    meter.reset();
    const forked = forkChat(store, chat.id, {
      fromRevision: head,
      idempotencyKey: 'scaling-fork-250',
    });
    const forkQueries = meter.count();

    expect(store.history(forked.headRevision)).toHaveLength(sceneCount);
    expect(forkQueries).toBeLessThan(2000);
  });

  test('SourceStore.history and historyMeta preserve cycle and missing-source error semantics', () => {
    const store = createTestStore();

    const work = createEmptyNativeWork('roleplay');
    const bot = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '오류 검증',
      description: '',
      work,
    });
    const chat = store.createChat('오류 검증 챗', { botId: bot.id });
    const s1 = commitScene(store, chat.id, '첫 장면', '1');
    const s2 = commitScene(store, chat.id, '둘째 장면', '2');

    expect(() => store.history('nonexistent-id')).toThrow('Source not found');
    expect(() => store.historyMeta('nonexistent-id')).toThrow('Source not found');

    // Create a cycle: s1.parent_revision = s2.id
    store.db.prepare('UPDATE sources SET parent_revision=? WHERE id=?').run(s2.id, s1.id);
    expect(() => store.history(s2.id)).toThrow('Source ancestry cycle');
    expect(() => store.historyMeta(s2.id)).toThrow('Source ancestry cycle');
    // collectAncestrySourceIds stops on cycle without throwing
    expect(collectAncestrySourceIds(store, chat.id, s2.id)).toEqual([s2.id, s1.id]);
  });
});
