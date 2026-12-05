import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { NATIVE_HOST_CONTEXT_ID } from '../core/provider-messages.js';
import { canRecoverMainJudgment } from '../core/main-judgment-recovery.js';
import { captureChatCopy, restoreChatCopy } from '../server/chat/chat-copy.js';
import { applyEpisodeHandover } from '../server/chat/episode-handover.js';
import { readerDetail } from '../server/chat/reader.js';
import { deleteScenes, sceneDeletionImpact } from '../server/chat/scene-deletion.js';
import { setSceneMemo } from '../server/chat/scene-memos.js';
import {
  computeSceneBranchTree,
  restoreSceneCheckpointInTransaction,
  rewindChatBranch,
  selectChatBranch,
} from '../server/chat/scene-tree.js';
import {
  recordAutoIllustrationContinuity,
  sceneAppearanceNotes,
} from '../server/illustration/illustration-continuity.js';
import {
  checkpointChatVariablesInTransaction,
  readChatVariables,
  writeChatVariables,
} from '../server/chat/chat-variables.js';
import { PROMPT_COMPILER_VERSION } from '../core/risu-prompt.js';
import { attachMainHostContext } from '../server/execution/main-host-context.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import { Store } from '../server/store.js';
import { readChatWorldState, saveChatWorldState } from '../server/story/world-state.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/illustration.js';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-wave5-tree-'));
  dirs.push(dir);
  return new Store(join(dir, 'app.sqlite'));
}

describe('Wave 5: Scene Tree, Directing Board prompt injection, and Episode Handover carryover', () => {
  test('non-destructive rewind, alternate takes branchTree, and checkpoint state restoration', () => {
    const store = createStore();
    try {
      const chat = createFixtureChat(store, '갈림길 테스트');
      const s1 = completedSource(store, chat.id, '장면 1: 비 내리는 항구.');
      const s2A = completedSource(store, chat.id, '장면 2A: 등대 쪽으로 걸어갔다.');

      // Save state on branch A
      saveChatWorldState(store, chat.id, {
        expectedRevision: 0,
        time: '밤 10시',
        location: '등대 앞',
        summary: '분기 A의 상황',
        goals: [{ text: '등대 열쇠 찾기', done: false }],
        characters: [],
        injectInPrompt: true,
      });
      writeChatVariables(store, chat.id, {
        expectedRevision: 0,
        expectedSourceHash: s2A.hash,
        idempotencyKey: randomUUID(),
        values: { route: 'lighthouse' },
      });
      store.transaction(() => {
        checkpointChatVariablesInTransaction(store, s2A.id, chat.id);
      });

      // Non-destructive rewind to s1 (s2A stays intact in DB!)
      const rewound = rewindChatBranch(store, chat.id, {
        toSourceId: s1.id,
        expectedHeadRevision: s2A.id,
      });
      expect(rewound.headRevision).toBe(s1.id);

      // Right after rewind, s1 exposes latestChildHeadRevision so user is never stuck
      const detailAfterRewind = readerDetail(store, chat.id, {});
      expect(detailAfterRewind.reader.branchTree?.[s1.id]?.latestChildHeadRevision).toBe(s2A.id);
      expect(detailAfterRewind.reader.branchTree?.[s1.id]?.hiddenChildCount).toBe(1);

      // Write alternate take s2B from s1
      const s2B = completedSource(store, chat.id, '장면 2B: 항구 주점으로 들어갔다.');
      const worldOnB = readChatWorldState(store, chat.id);
      saveChatWorldState(store, chat.id, {
        expectedRevision: worldOnB.revision,
        time: '밤 10시 30분',
        location: '항구 주점',
        summary: '분기 B의 상황',
        goals: [],
        characters: [],
        injectInPrompt: true,
      });
      const varsOnB = readChatVariables(store, chat.id);
      writeChatVariables(store, chat.id, {
        expectedRevision: varsOnB.revision,
        expectedSourceHash: s2B.hash,
        idempotencyKey: randomUUID(),
        values: { route: 'tavern' },
      });
      store.transaction(() => {
        checkpointChatVariablesInTransaction(store, s2B.id, chat.id);
      });

      // branchTree should now report 2 / 2 on s2B with prevHeadRevision = s2A
      const detailB = readerDetail(store, chat.id, {});
      expect(detailB.reader.branchTree?.[s2B.id]).toMatchObject({
        index: 2,
        total: 2,
        prevHeadRevision: s2A.id,
        nextHeadRevision: null,
      });

      // Switch back to branch A -> world state & chat variables restore!
      const switched = selectChatBranch(store, chat.id, {
        targetHeadRevision: s2A.id,
        expectedHeadRevision: s2B.id,
      });
      expect(switched.headRevision).toBe(s2A.id);
      expect(readChatWorldState(store, chat.id).location).toBe('등대 앞');
      expect(readChatVariables(store, chat.id).values.route).toBe('lighthouse');

      const detailA = readerDetail(store, chat.id, {});
      expect(detailA.reader.branchTree?.[s2A.id]).toMatchObject({
        index: 1,
        total: 2,
        prevHeadRevision: null,
        nextHeadRevision: s2B.id,
      });

      // Active run blocks branch switching with 409 RUN_ACTIVE
      const curChat = store.chat(chat.id);
      store.createRun(
        chat.id,
        {
          request: '진행 중 요청',
          expectedRevision: curChat.headRevision,
          expectedSettingsRevision: curChat.settingsRevision,
          idempotencyKey: randomUUID(),
        },
        (c) => ({
          chatId: chat.id,
          parentRevision: c.headRevision,
          settingsRevision: c.settingsRevision,
          settings: c.settings,
          request: '진행 중 요청',
          history: store.history(c.headRevision),
          resources: [],
        })
      );
      expect(() =>
        selectChatBranch(store, chat.id, {
          targetHeadRevision: s2B.id,
          expectedHeadRevision: s2A.id,
        })
      ).toThrow('RUN_ACTIVE');
    } finally {
      store.close();
    }
  });

  test('computeSceneBranchTree resolves deep descendant leaves accurately', () => {
    const rows = [
      { id: 's1', parentRevision: null, createdAt: '2026-01-01T00:00:01Z' },
      { id: 's2a', parentRevision: 's1', createdAt: '2026-01-01T00:00:02Z' },
      { id: 's3a', parentRevision: 's2a', createdAt: '2026-01-01T00:00:03Z' },
      { id: 's2b', parentRevision: 's1', createdAt: '2026-01-01T00:00:04Z' },
    ];
    const tree = computeSceneBranchTree(rows, ['s1', 's2b']);
    expect(tree.s2b).toEqual({
      index: 2,
      total: 2,
      prevHeadRevision: 's3a',
      nextHeadRevision: null,
      prevSiblingId: 's2a',
      nextSiblingId: null,
      branchLeafRevision: 's2b',
    });
  });

  test('worldState injectInPrompt ON/OFF and sceneMemos inject into host-context after prefix boundary', () => {
    const store = createStore();
    try {
      const chat = createFixtureChat(store, '디렉팅 주입 테스트');
      const s1 = completedSource(store, chat.id, '장면 1 본문.');
      setSceneMemo(store, s1.id, { memo: '복선: 열쇠는 미라의 주머니에 있음' });

      const saved = saveChatWorldState(store, chat.id, {
        expectedRevision: 0,
        time: '자정',
        location: '고서관 2층',
        summary: '정적 속에서 단서를 찾는 중',
        goals: [{ text: '고문서 해독', done: false }],
        characters: [
          {
            id: 'c1',
            name: '미라',
            role: '사서',
            location: '고서관 2층',
            outfit: '검은 망토',
            relation: '동료',
            affection: '신뢰',
            mood: '집중',
            note: '열쇠 소지',
          },
        ],
        injectInPrompt: true,
      });
      expect(saved.injectInPrompt).toBe(true);

      const baseSnapshot = {
        chatId: chat.id,
        parentRevision: s1.id,
        settingsRevision: chat.settingsRevision,
        settings: chat.settings,
        request: '다음 장면 전개',
        history: store.history(s1.id),
        resources: [],
        profile: store.product.snapshot(chat.id),
      };

      const frozenOn = freezeReservationSnapshot(store, structuredClone(baseSnapshot), {
        purpose: 'preview-main',
        executionClock: () => ({ iso: '2026-01-01T00:00:00Z', unix: 1767225600 }),
      });
      expect(frozenOn.worldState?.location).toBe('고서관 2층');
      expect(frozenOn.sceneMemos).toEqual([
        { revision: s1.id, memo: '복선: 열쇠는 미라의 주머니에 있음' },
      ]);

      // Verify host-context attaches after system/history messages and before current
      const withHost = attachMainHostContext({
        ...frozenOn,
        promptCompilation: {
          compilerVersion: PROMPT_COMPILER_VERSION,
          cachePlan: [],
          historyScope: 'm2-recent-or-full',
          messages: [
            {
              id: 'sys-0',
              role: 'system',
              content: [{ type: 'text', text: 'System contract' }],
              completion: 'complete',
              provenance: { blockId: 'sys', origin: 'prompt' },
            },
            {
              id: 'hist-0',
              role: 'assistant',
              content: [{ type: 'text', text: '장면 1 본문.' }],
              completion: 'complete',
              provenance: { blockId: 'history', origin: 'history' },
            },
            {
              id: 'cur-0',
              role: 'user',
              content: [{ type: 'text', text: '다음 장면 전개' }],
              completion: 'complete',
              provenance: { blockId: 'current', origin: 'current' },
            },
          ],
          usedSlots: [],
          warnings: [],
          trace: [],
          values: {},
        },
      });
      const hostMsg = withHost.promptCompilation?.messages.find(
        (m) => m.id === NATIVE_HOST_CONTEXT_ID
      );
      const hostText = hostMsg?.content[0]?.type === 'text' ? hostMsg.content[0].text : '';
      expect(hostText).toContain('고서관 2층');
      expect(hostText).toContain('복선: 열쇠는 미라의 주머니에 있음');
      // Ensure host message appears right before current user message (prefix cache sealed!)
      const hostIdx = withHost.promptCompilation!.messages.findIndex(
        (m) => m.id === NATIVE_HOST_CONTEXT_ID
      );
      const currentIdx = withHost.promptCompilation!.messages.findIndex(
        (m) => m.provenance.origin === 'current'
      );
      expect(hostIdx).toBe(currentIdx - 1);
      expect(withHost.promptCompilation!.messages[0]!.content[0]).toEqual({
        type: 'text',
        text: 'System contract',
      });

      // Turn injectInPrompt OFF -> worldState must NOT be injected
      saveChatWorldState(store, chat.id, {
        expectedRevision: saved.revision,
        time: saved.time,
        location: saved.location,
        summary: saved.summary,
        goals: saved.goals,
        characters: saved.characters,
        injectInPrompt: false,
      });
      const frozenOff = freezeReservationSnapshot(store, structuredClone(baseSnapshot), {
        purpose: 'preview-main',
        executionClock: () => ({ iso: '2026-01-01T00:00:00Z', unix: 1767225600 }),
      });
      expect(frozenOff.worldState).toBeUndefined();
    } finally {
      store.close();
    }
  });

  test('applyEpisodeHandover carries over worldState, storyGuide cards, and chat variables', () => {
    const store = createStore();
    try {
      const chat = createFixtureChat(store, '1부 완결');
      const s1 = completedSource(store, chat.id, '1부 마지막 장면.');
      saveChatWorldState(store, chat.id, {
        expectedRevision: 0,
        time: '1부 종료 직후',
        location: '국경 마을',
        summary: '여정이 끝났다',
        goals: [{ text: '수도 귀환', done: false }],
        characters: [],
        injectInPrompt: true,
      });
      store.db
        .prepare(
          'INSERT OR REPLACE INTO chat_story_guides(chat_id,revision,config,brief,cards) VALUES(?,1,?,NULL,?)'
        )
        .run(
          chat.id,
          JSON.stringify({ enabled: true, preset: 'balanced' }),
          JSON.stringify([{ id: 'card-1', title: '약속', summary: '겨울에 재회' }])
        );
      writeChatVariables(store, chat.id, {
        expectedRevision: 0,
        expectedSourceHash: s1.hash,
        idempotencyKey: randomUUID(),
        values: { trust: '95' },
      });

      const bot = store.product.available('content', chat.botId);
      const result = applyEpisodeHandover(store, chat.id, {
        mode: 'merge-bot',
        expectedBotRevision: bot.revision,
        chatTitle: '2부 시작',
        loreEntries: [
          {
            name: '1부 요약',
            keys: ['1부'],
            content: '국경 마을에서 여정이 끝났다.',
            constant: true,
          },
        ],
      });

      const carriedWorld = readChatWorldState(store, result.chat.id);
      expect(carriedWorld.location).toBe('국경 마을');
      expect(carriedWorld.injectInPrompt).toBe(true);

      const carriedVars = readChatVariables(store, result.chat.id);
      expect(carriedVars.values.trust).toBe('95');

      const carriedGuide = store.db
        .prepare('SELECT cards FROM chat_story_guides WHERE chat_id=?')
        .get(result.chat.id) as { cards: string } | undefined;
      expect(carriedGuide?.cards).toContain('겨울에 재회');
    } finally {
      store.close();
    }
  });

  test('Wave 6: captures checkpoints on normal completion, enforces ancestor continuity, isolates branch runs, and deletes full subtrees', async () => {
    const store = createStore();
    try {
      const chat = createFixtureChat(store, '웨이브6 정합성');
      const s1 = completedSource(store, chat.id, '장면 1: 아침 항구.');
      saveChatWorldState(store, chat.id, {
        expectedRevision: 0,
        time: '1일차 아침',
        location: '항구',
        summary: '여명',
        goals: [],
        characters: [],
        injectInPrompt: true,
      });
      recordAutoIllustrationContinuity(
        store,
        chat.id,
        s1.id,
        'morning harbor, crisp coat',
        '아침 코트'
      );

      const s2A = completedSource(store, chat.id, '장면 2A: 한밤중 등대.');
      const worldAfterS1 = readChatWorldState(store, chat.id);
      saveChatWorldState(store, chat.id, {
        expectedRevision: worldAfterS1.revision,
        time: '1일차 밤',
        location: '등대',
        summary: '폭풍우',
        goals: [],
        characters: [],
        injectInPrompt: true,
      });
      recordAutoIllustrationContinuity(
        store,
        chat.id,
        s2A.id,
        'stormy night lighthouse, rain cloak',
        '비옷'
      );

      // Retroactive continuity invariant: S2A's stormy night state must NOT bleed into S1!
      expect(sceneAppearanceNotes(store, chat.id, s1.id)).toEqual([]);

      // Add a failed run on S2A (Branch A)
      const currentChat = store.chat(chat.id);
      const currentProfile = store.product.snapshot(chat.id);
      const failedRun = store.createRun(
        chat.id,
        {
          request: '실패할 2A 후속 요청',
          expectedRevision: currentChat.headRevision,
          expectedSettingsRevision: currentChat.settingsRevision,
          idempotencyKey: randomUUID(),
        },
        (selected) => ({
          chatId: chat.id,
          parentRevision: selected.headRevision,
          settingsRevision: selected.settingsRevision,
          settings: selected.settings,
          request: '실패할 2A 후속 요청',
          history: store.history(selected.headRevision),
          profile: currentProfile,
          resources: store.product.resources(chat.id, currentProfile),
        })
      ).run;
      store.startRun(failedRun.id);
      store.finishRun(failedRun.id, 'failed', 'PROVIDER_ERROR');

      // Rewind to S1 (linear S1 -> S2A had S1 checkpointed automatically before S2A!)
      rewindChatBranch(store, chat.id, { toSourceId: s1.id, expectedHeadRevision: s2A.id });
      const restoredAtS1 = readChatWorldState(store, chat.id);
      expect(restoredAtS1.location).toBe('항구');
      expect(restoredAtS1.time).toBe('1일차 아침');

      // Branch B: S1 -> S2B
      const s2B = completedSource(store, chat.id, '장면 2B: 숲길 산책.');
      // Ancestor S1 continuity IS allowed for S2B, whereas S2A continuity would not be
      expect(sceneAppearanceNotes(store, chat.id, s2B.id).length).toBeGreaterThan(0);

      // Failed run from S2A must NOT bleed into Branch B reader view!
      const readerB = readerDetail(store, chat.id, {});
      expect(readerB.runs.some((r) => r.id === failedRun.id)).toBe(false);
      expect(readerB.reader.pendingRunIds ?? []).not.toContain(failedRun.id);
      expect(readerB.reader.branchTree?.[s2B.id]?.prevSiblingId).toBe(s2A.id);

      // Deep link to inactive branch scene S2A must NOT 404 — falls back cleanly to ancestor page!
      const fallbackReader = readerDetail(store, chat.id, { source: s2A.id });
      expect(fallbackReader.reader.order).toContain(s1.id);

      // Switch to S2A, create S3A, then rewind to S2A and create S3A_alt so S2A has a branched subtree
      selectChatBranch(store, chat.id, { targetHeadRevision: s2A.id });
      const s3A = completedSource(store, chat.id, '장면 3A');
      rewindChatBranch(store, chat.id, { toSourceId: s2A.id });
      const s3Alt = completedSource(store, chat.id, '장면 3A-대안');

      // Deleting S2A with scope 'following' deletes S2A + BOTH S3A and S3A_alt + checkpoints
      const impact = sceneDeletionImpact(store, chat.id, s2A.id);
      expect(impact.followingCount).toBe(3);
      const deleted = await deleteScenes(store, chat.id, s2A.id, {
        scope: 'following',
        idempotencyKey: randomUUID(),
        ...impact.request,
      });
      expect(deleted.sourceIds.sort()).toEqual([s2A.id, s3A.id, s3Alt.id].sort());
      expect(deleted.headRevision).toBe(s1.id);
      const orphanCheckpoint = store.db
        .prepare('SELECT 1 FROM app_metadata WHERE key=?')
        .get(`scene-checkpoint:${chat.id}:${s2A.id}`);
      expect(orphanCheckpoint).toBeUndefined();

      // Rewinding to null clears lore, worldState & autoState cleanly
      rewindChatBranch(store, chat.id, { toSourceId: null });
      expect(store.chat(chat.id).headRevision).toBeNull();
      expect(
        store.db.prepare('SELECT 1 FROM chat_lore_state WHERE chat_id=?').get(chat.id)
      ).toBeUndefined();
      expect(readChatWorldState(store, chat.id).revision).toBe(0);
    } finally {
      store.close();
    }
  });

  test('rewind clears worldState/variables added in later scenes, fork at earlier scene isolates future worldState, and JUDGMENT_* errors remain rejudgeable', () => {
    const store = createStore();
    try {
      const chat = createFixtureChat(store, '누수 회귀 테스트');
      // Scene 1 created before any worldState or chat variables exist
      const s1 = completedSource(store, chat.id, '장면 1: 시작.');
      // Scene 2 introduces worldState and variables
      const s2 = completedSource(store, chat.id, '장면 2: 전개.');
      saveChatWorldState(store, chat.id, {
        expectedRevision: 0,
        time: '2일차 밤',
        location: '지하 서고',
        summary: '미래 장면의 세계 현황',
        goals: [],
        characters: [],
        injectInPrompt: true,
      });
      writeChatVariables(store, chat.id, {
        expectedRevision: 0,
        expectedSourceHash: s2.hash,
        idempotencyKey: randomUUID(),
        values: { secretKey: 'found' },
      });
      store.transaction(() => {
        checkpointChatVariablesInTransaction(store, s2.id, chat.id);
      });

      // Forking from s1 must NOT leak s2's worldState
      const copyAtS1 = captureChatCopy(store, chat.id, s1.id);
      expect(copyAtS1.state.worldState).toBeUndefined();
      expect(copyAtS1.state.variables.values).toEqual({});
      const forked = restoreChatCopy(store, copyAtS1, randomUUID(), '포크 사본');
      expect(readChatWorldState(store, forked.id).revision).toBe(0);

      // Rewinding back to s1 clears both worldState (null checkpoint) and variables (no varOutput at s1)
      rewindChatBranch(store, chat.id, { toSourceId: s1.id });
      expect(readChatWorldState(store, chat.id).revision).toBe(0);
      expect(readChatVariables(store, chat.id).values).toEqual({});

      // Non-Typesafe judgment failure (JUDGMENT_*) must stay recoverable
      expect(
        canRecoverMainJudgment({
          status: 'failed',
          error: 'JUDGMENT_TIMEOUT',
          sourceRevision: null,
          partialText: 'generated draft',
          snapshot: {
            mainJudgmentEnabled: true,
            mainJudgment: {
              kind: 'main-refusal',
              request: 'req',
              response: 'generated draft',
            },
          } as never,
        })
      ).toBe(true);
    } finally {
      store.close();
    }
  });

  test('manual chat variable edits after scene completion survive switching to a sibling branch and back', () => {
    const store = createStore();
    try {
      const chat = createFixtureChat(store, '변수 체크포인트 분기 테스트');
      const s1 = completedSource(store, chat.id, '장면 1: 공통 시작.');
      const s2A = completedSource(store, chat.id, '장면 2A: 첫 번째 갈림길.');

      // Manually edit variables on branch A after s2A completed (no new scene run!)
      writeChatVariables(store, chat.id, {
        expectedRevision: 0,
        expectedSourceHash: s2A.hash,
        idempotencyKey: randomUUID(),
        values: { hp: '75', lantern: 'lit' },
      });

      // Rewind to s1 and write sibling branch B with different variables
      rewindChatBranch(store, chat.id, { toSourceId: s1.id });
      expect(readChatVariables(store, chat.id).values).toEqual({});
      const s2B = completedSource(store, chat.id, '장면 2B: 두 번째 갈림길.');
      writeChatVariables(store, chat.id, {
        expectedRevision: readChatVariables(store, chat.id).revision,
        expectedSourceHash: s2B.hash,
        idempotencyKey: randomUUID(),
        values: { hp: '20', lantern: 'extinguished' },
      });

      // Switch back to branch A -> manual edits must be restored intact
      selectChatBranch(store, chat.id, { targetHeadRevision: s2A.id });
      expect(readChatVariables(store, chat.id).values).toEqual({ hp: '75', lantern: 'lit' });

      // Switch back to branch B -> branch B edits must also be restored intact
      selectChatBranch(store, chat.id, { targetHeadRevision: s2B.id });
      expect(readChatVariables(store, chat.id).values).toEqual({
        hp: '20',
        lantern: 'extinguished',
      });
    } finally {
      store.close();
    }
  });

  test('completing a child scene with native Risu variable mutations preserves the parent scene checkpoint and survives chat copy/restore rewind', () => {
    const store = createStore();
    try {
      const chat = createFixtureChat(store, '자식 장면 변수 체크포인트 보존 테스트');
      const s1 = completedSource(store, chat.id, '장면 1: 여정의 시작.');

      writeChatVariables(store, chat.id, {
        expectedRevision: 0,
        expectedSourceHash: s1.hash,
        idempotencyKey: randomUUID(),
        values: { hp: '100', stage: 'one' },
      });

      const currentChat = store.chat(chat.id);
      const { run } = store.createRun(
        chat.id,
        {
          request: '다음 장면 진행',
          expectedRevision: currentChat.headRevision,
          expectedSettingsRevision: currentChat.settingsRevision,
          idempotencyKey: randomUUID(),
        },
        (c) => ({
          chatId: chat.id,
          parentRevision: c.headRevision,
          settingsRevision: c.settingsRevision,
          settings: c.settings,
          request: '다음 장면 진행',
          history: store.history(c.headRevision),
          resources: [],
          nativeRisuExecution: {
            beforeVariableRevision: 1,
            variables: { hp: '100', stage: 'one' },
            output: {
              variables: { hp: '40', stage: 'two' },
              messages: [
                { id: `source:${s1.id}`, role: 'char', data: s1.text },
                { id: 'current-input', role: 'user', data: '다음 장면 진행' },
                { id: 'current-output', role: 'char', data: '장면 2: 전투 후 부상.' },
              ],
            },
          } as never,
        })
      );
      store.startRun(run.id);
      const s2 = store.completeRun(run.id, '장면 2: 전투 후 부상.', {
        modelCalls: 1,
        inputTokens: 10,
        outputTokens: 10,
        costUsd: 0,
      });
      expect(readChatVariables(store, chat.id).values).toEqual({ hp: '40', stage: 'two' });

      const copy = captureChatCopy(store, chat.id);
      const restored = restoreChatCopy(store, copy, randomUUID(), '복원된 사본');
      expect(readChatVariables(store, restored.id).values).toEqual({ hp: '40', stage: 'two' });

      rewindChatBranch(store, chat.id, { toSourceId: s1.id, expectedHeadRevision: s2.id });
      expect(readChatVariables(store, chat.id).values).toEqual({ hp: '100', stage: 'one' });

      const restoredHistory = store.history(restored.headRevision);
      expect(restoredHistory).toHaveLength(2);
      rewindChatBranch(store, restored.id, {
        toSourceId: restoredHistory[0]!.revision,
        expectedHeadRevision: restored.headRevision,
      });
      expect(readChatVariables(store, restored.id).values).toEqual({ hp: '100', stage: 'one' });
    } finally {
      store.close();
    }
  });

  test('author notes preserve original atRevision on edit and restore across branch rewind and null-root rewind', () => {
    const store = createStore();
    try {
      const chat = createFixtureChat(store, '작가 노트 체크포인트');
      const rootNote = store.story.notes.write(chat.id, {
        text: '작품 전체 톤: 담백한 1인칭',
        author: 'user',
        expectedRevision: 0,
        expectedHeadRevision: null,
      });
      const s1 = completedSource(store, chat.id, '장면 1: 첫 만남.');
      const s1Note = store.story.notes.write(chat.id, {
        text: '장면 1 이후 떡밥: 붉은 열쇠',
        author: 'user',
        expectedRevision: rootNote.revision,
        expectedHeadRevision: s1.id,
      });
      const s2 = completedSource(store, chat.id, '장면 2: 여관 도착.');
      const edited = store.story.notes.write(chat.id, {
        text: '장면 1 이후 떡밥: 붉은 열쇠(부러짐)',
        author: 'user',
        expectedRevision: s1Note.revision,
        expectedHeadRevision: s2.id,
        replacesId: s1Note.note.id,
      });
      expect(edited.note.atRevision).toBe(s1.id);

      const retired = store.story.notes.write(chat.id, {
        text: '',
        author: 'user',
        expectedRevision: edited.revision,
        expectedHeadRevision: s2.id,
        replacesId: edited.note.id,
        retired: true,
      });
      expect(
        store.story.notes.entries(store.story.notes.scope(chat.id, s2.id)).map((n) => n.id)
      ).toEqual([rootNote.note.id]);

      rewindChatBranch(store, chat.id, { toSourceId: s1.id, expectedHeadRevision: s2.id });
      const atS1 = store.story.notes.entries(store.story.notes.scope(chat.id, s1.id));
      expect(atS1.map((n) => n.text)).toEqual([
        '작품 전체 톤: 담백한 1인칭',
        '장면 1 이후 떡밥: 붉은 열쇠',
      ]);

      rewindChatBranch(store, chat.id, { toSourceId: null, expectedHeadRevision: s1.id });
      const atRoot = store.story.notes.entries(store.story.notes.scope(chat.id, null));
      expect(atRoot.map((n) => n.text)).toEqual(['작품 전체 톤: 담백한 1인칭']);
      expect(store.story.notes.revision(chat.id)).toBeGreaterThan(retired.revision);
    } finally {
      store.close();
    }
  });

  test('author notes survive scene edits, re-anchor when their scene is deleted, and remain intact on restore-to-root failures without secret leaks', async () => {
    const store = createStore();
    try {
      const chat = createFixtureChat(store, '노트 보존 경계');
      const s1 = completedSource(store, chat.id, 'Scene one text.');
      const s2 = completedSource(store, chat.id, 'Scene two text.');
      store.story.notes.write(chat.id, {
        text: 'Remember the silver key.',
        author: 'user',
        expectedRevision: 0,
        expectedHeadRevision: s2.id,
        idempotencyKey: randomUUID(),
      });

      store.editSource(s2.id, { expectedRevision: 0, text: 'Scene two text (typo fixed).' });
      expect(
        store.story.notes.entries(store.story.notes.scope(chat.id, s2.id)).map((note) => note.text)
      ).toEqual(['Remember the silver key.']);

      const impact = sceneDeletionImpact(store, chat.id, s2.id);
      await deleteScenes(store, chat.id, s2.id, {
        scope: 'only',
        ...impact.request,
        idempotencyKey: randomUUID(),
      });
      const afterDelete = store.story.notes.entries(store.story.notes.scope(chat.id, s1.id));
      expect(afterDelete.map((note) => note.text)).toEqual(['Remember the silver key.']);
      expect(afterDelete[0]?.atRevision).toBe(s1.id);

      const notes = JSON.stringify([
        { id: 'root', text: 'Root note', atRevision: null },
        { id: 'scene', text: 'Scene note', atRevision: s1.id },
      ]);
      store.db
        .prepare(
          'INSERT OR REPLACE INTO chat_author_notes(chat_id,notes,revision,updated_at) VALUES(?,?,1,?)'
        )
        .run(chat.id, notes, new Date().toISOString());

      const event = store.event.bind(store);
      let thrown = false;
      vi.spyOn(store, 'event').mockImplementation((...args: Parameters<Store['event']>) => {
        if (args[1] === 'context.notes.updated' && !thrown) {
          thrown = true;
          throw new Error('event write failed');
        }
        return event(...args);
      });
      expect(() =>
        store.transaction(() => restoreSceneCheckpointInTransaction(store, chat.id, null))
      ).toThrow('event write failed');
      expect(
        String(
          store.db.prepare('SELECT notes FROM chat_author_notes WHERE chat_id=?').get(chat.id)
            ?.notes
        )
      ).toBe(notes);

      const secret = 'PRIVATE_AUTHOR_NOTE_SECRET';
      const unreadable = `[{"text":"${secret}"`;
      store.db
        .prepare('UPDATE chat_author_notes SET notes=? WHERE chat_id=?')
        .run(unreadable, chat.id);
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      store.transaction(() => restoreSceneCheckpointInTransaction(store, chat.id, null));
      expect(
        String(
          store.db.prepare('SELECT notes FROM chat_author_notes WHERE chat_id=?').get(chat.id)
            ?.notes
        )
      ).toBe(unreadable);
      const logged = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
      expect(logged).toContain('UNEXPECTED_FAILURE scene-tree.author-notes-parse');
      expect(logged).not.toContain(secret);
    } finally {
      store.close();
    }
  });
});
