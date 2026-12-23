import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { canRecoverMainJudgment } from '../core/main-judgment-recovery.js';
import { captureChatCopy, restoreChatCopy } from '../server/chat/chat-copy.js';
import { readerDetail } from '../server/chat/reader.js';
import { deleteScenes, sceneDeletionImpact } from '../server/chat/scene-deletion.js';
import {
  captureSceneCheckpointInTransaction,
  computeSceneBranchTree,
  restoreSceneCheckpointInTransaction,
  rewindChatBranch,
  selectChatBranch,
} from '../server/chat/scene-tree.js';
import {
  recordAutoIllustrationContinuity,
  sceneAppearanceNotes,
} from '../server/illustration/illustration-continuity.js';
import { readChatVariables, writeChatVariables } from '../server/chat/chat-variables.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/story.js';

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

describe('Wave 5: Scene Tree and Directing Board prompt injection', () => {
  test('non-destructive rewind, alternate takes branchTree, and checkpoint state restoration', () => {
    const store = createStore();
    try {
      const chat = createFixtureChat(store, '갈림길 테스트');
      const s1 = completedSource(store, chat.id, '장면 1: 비 내리는 항구.');
      const s2A = completedSource(store, chat.id, '장면 2A: 등대 쪽으로 걸어갔다.');

      // Save state on branch A
      writeChatVariables(store, chat.id, {
        expectedRevision: 0,
        expectedSourceHash: s2A.hash,
        idempotencyKey: randomUUID(),
        values: { route: 'lighthouse' },
      });
      store.transaction(() => {
        captureSceneCheckpointInTransaction(store, chat.id, s2A.id);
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
      const varsOnB = readChatVariables(store, chat.id);
      writeChatVariables(store, chat.id, {
        expectedRevision: varsOnB.revision,
        expectedSourceHash: s2B.hash,
        idempotencyKey: randomUUID(),
        values: { route: 'tavern' },
      });
      store.transaction(() => {
        captureSceneCheckpointInTransaction(store, chat.id, s2B.id);
      });

      // branchTree should now report 2 / 2 on s2B with prevHeadRevision = s2A
      const detailB = readerDetail(store, chat.id, {});
      expect(detailB.reader.branchTree?.[s2B.id]).toMatchObject({
        index: 2,
        total: 2,
        prevHeadRevision: s2A.id,
        nextHeadRevision: null,
      });

      // Switch back to branch A -> chat variables restore!
      const switched = selectChatBranch(store, chat.id, {
        targetHeadRevision: s2A.id,
        expectedHeadRevision: s2B.id,
      });
      expect(switched.headRevision).toBe(s2A.id);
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

  test('computeSceneBranchTree populates hiddenChildren on rewound heads while preserving backward-compatible fields', () => {
    const rows = [
      { id: 's1', parentRevision: null, createdAt: '2026-01-01T00:00:01Z' },
      { id: 's2a', parentRevision: 's1', createdAt: '2026-01-01T00:00:02Z' },
      { id: 's3a', parentRevision: 's2a', createdAt: '2026-01-01T00:00:03Z' },
      { id: 's2b', parentRevision: 's1', createdAt: '2026-01-01T00:00:04Z' },
    ];
    const labels: Record<string, string> = {
      s2a: '등대로 향하는 길',
      s2b: '주점으로 들어가는 길',
    };
    const tree = computeSceneBranchTree(rows, ['s1'], {
      labelForSource: (id) => labels[id] ?? id,
    });
    expect(tree.s1).toEqual({
      index: 1,
      total: 1,
      prevHeadRevision: null,
      nextHeadRevision: null,
      prevSiblingId: null,
      nextSiblingId: null,
      branchLeafRevision: 's2b',
      hiddenChildCount: 2,
      latestChildHeadRevision: 's2b',
      latestChildId: 's2b',
      hiddenChildren: [
        {
          childId: 's2a',
          headRevision: 's3a',
          label: '등대로 향하는 길',
          createdAt: '2026-01-01T00:00:02Z',
        },
        {
          childId: 's2b',
          headRevision: 's2b',
          label: '주점으로 들어가는 길',
          createdAt: '2026-01-01T00:00:04Z',
        },
      ],
    });

    const fallbackTree = computeSceneBranchTree(rows, ['s1']);
    expect(fallbackTree.s1?.hiddenChildren?.map((child) => child.label)).toEqual([
      '전개 1',
      '전개 2',
    ]);
  });

  test('readerDetail populates hiddenChildren labels for multiple rewound continuations', () => {
    const store = createStore();
    try {
      const chat = createFixtureChat(store, '다중 이전 전개 테스트');
      const s1 = completedSource(store, chat.id, '장면 1: 갈림길 앞.');
      const s2A = completedSource(store, chat.id, '장면 2A: 등대 길.');
      const s3A = completedSource(store, chat.id, '장면 3A: 등대 꼭대기.');

      rewindChatBranch(store, chat.id, {
        toSourceId: s1.id,
        expectedHeadRevision: s3A.id,
      });
      const s2B = completedSource(store, chat.id, '장면 2B: 주점 길.');
      rewindChatBranch(store, chat.id, {
        toSourceId: s1.id,
        expectedHeadRevision: s2B.id,
      });

      store.db.prepare('UPDATE sources SET request_text=NULL WHERE id=?').run(s2A.id);
      store.db.prepare('UPDATE runs SET request=? WHERE id=?').run('등대 쪽으로 가자', s2A.runId);
      store.db
        .prepare('UPDATE sources SET request_text=? WHERE id=?')
        .run('따뜻한 주점으로 가자', s2B.id);

      const detail = readerDetail(store, chat.id, {});
      const info = detail.reader.branchTree?.[s1.id];
      expect(info?.hiddenChildCount).toBe(2);
      expect(info?.latestChildId).toBe(s2B.id);
      expect(info?.latestChildHeadRevision).toBe(s2B.id);
      expect(info?.hiddenChildren).toEqual([
        expect.objectContaining({
          childId: s2A.id,
          headRevision: s3A.id,
          label: '등대 쪽으로 가자',
        }),
        expect.objectContaining({
          childId: s2B.id,
          headRevision: s2B.id,
          label: '따뜻한 주점으로 가자',
        }),
      ]);
    } finally {
      store.close();
    }
  });

  test('Wave 6: captures checkpoints on normal completion, enforces ancestor continuity, isolates branch runs, and deletes full subtrees', async () => {
    const store = createStore();
    try {
      const chat = createFixtureChat(store, '웨이브6 정합성');
      const s1 = completedSource(store, chat.id, '장면 1: 아침 항구.');
      writeChatVariables(store, chat.id, {
        expectedRevision: 0,
        expectedSourceHash: s1.hash,
        idempotencyKey: randomUUID(),
        values: { location: '항구', time: '1일차 아침' },
      });
      recordAutoIllustrationContinuity(
        store,
        chat.id,
        s1.id,
        'morning harbor, crisp coat',
        '아침 코트'
      );

      const s2A = completedSource(store, chat.id, '장면 2A: 한밤중 등대.');
      writeChatVariables(store, chat.id, {
        expectedRevision: readChatVariables(store, chat.id).revision,
        expectedSourceHash: s2A.hash,
        idempotencyKey: randomUUID(),
        values: { location: '등대', time: '1일차 밤' },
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
      const restoredAtS1 = readChatVariables(store, chat.id).values;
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
        .prepare('SELECT 1 FROM scene_checkpoints WHERE chat_id=? AND checkpoint_id=?')
        .get(chat.id, s2A.id);
      expect(orphanCheckpoint).toBeUndefined();

      // Rewinding to null clears lore & variables cleanly
      rewindChatBranch(store, chat.id, { toSourceId: null });
      expect(store.chat(chat.id).headRevision).toBeNull();
      expect(
        store.db.prepare('SELECT 1 FROM chat_lore_state WHERE chat_id=?').get(chat.id)
      ).toBeUndefined();
      expect(readChatVariables(store, chat.id).values).toEqual({});
    } finally {
      store.close();
    }
  });

  test('rewind clears variables added in later scenes, fork at earlier scene isolates future variables, and JUDGMENT_* errors remain rejudgeable', () => {
    const store = createStore();
    try {
      const chat = createFixtureChat(store, '누수 회귀 테스트');
      // Scene 1 created before any chat variables exist
      const s1 = completedSource(store, chat.id, '장면 1: 시작.');
      // Scene 2 introduces variables
      const s2 = completedSource(store, chat.id, '장면 2: 전개.');
      writeChatVariables(store, chat.id, {
        expectedRevision: 0,
        expectedSourceHash: s2.hash,
        idempotencyKey: randomUUID(),
        values: { secretKey: 'found' },
      });
      store.transaction(() => {
        captureSceneCheckpointInTransaction(store, chat.id, s2.id);
      });

      // Forking from s1 must NOT leak s2's variables
      const copyAtS1 = captureChatCopy(store, chat.id, s1.id);
      expect(copyAtS1.state.variables.values).toEqual({});
      const forked = restoreChatCopy(store, copyAtS1, randomUUID(), '포크 사본');
      expect(readChatVariables(store, forked.id).values).toEqual({});

      // Rewinding back to s1 clears variables (no varOutput at s1)
      rewindChatBranch(store, chat.id, { toSourceId: s1.id });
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

  test.each([true, false])(
    'deleting a shared scene keeps the notes of each surviving branch (has parent %s)',
    async (hasParent) => {
      const store = createStore();
      try {
        const { id } = createFixtureChat(store, '갈래별 메모');
        const parent = hasParent ? completedSource(store, id, '서막') : null;
        const fork = completedSource(store, id, '갈림길');
        const remember = (text: string, replacesId?: string) =>
          store.story.notes.write(id, {
            text,
            author: 'user',
            replacesId,
            expectedHeadRevision: store.chat(id).headRevision,
            expectedRevision: store.story.notes.revision(id),
          }).note;
        const common = remember('열쇠');
        const left = completedSource(store, id, '왼쪽');
        const edited = remember('왼쪽 갈래의 열쇠', common.id);
        const local = remember('왼쪽에서만 본 표식');
        const leaf = completedSource(store, id, '왼쪽 끝');
        rewindChatBranch(store, id, { toSourceId: fork.id });
        const right = completedSource(store, id, '오른쪽');
        if (parent) store.editSource(parent.id, { expectedRevision: 0, text: '수정한 서막' });
        const anchor = {
          atRevision: parent?.id ?? null,
          atHash: parent ? store.source(parent.id).hash : null,
        };
        const revision = store.story.notes.revision(id);
        await deleteScenes(store, id, fork.id, {
          ...sceneDeletionImpact(store, id, fork.id).request,
          scope: 'only',
          idempotencyKey: randomUUID(),
        });
        const entries = () =>
          store.story.notes.entries(store.story.notes.scope(id, store.chat(id).headRevision));
        expect(entries()).toEqual([{ ...common, ...anchor }]);
        expect(store.story.notes.revision(id)).toBe(revision + 1);
        for (const scene of [leaf, left]) {
          selectChatBranch(store, id, { targetHeadRevision: scene.id });
          expect(entries()).toEqual([{ ...edited, ...anchor }, local]);
        }
        selectChatBranch(store, id, { targetHeadRevision: right.id });
        expect(entries()).toEqual([{ ...common, ...anchor }]);
      } finally {
        store.close();
      }
    }
  );

  test('subtree deletion moves active notes once without leaking them to a sibling or reviving older orphans', async () => {
    const store = createStore();
    try {
      const { id } = createFixtureChat(store, '메모의 적용 범위');
      const parent = completedSource(store, id, '기점');
      const sibling = completedSource(store, id, '남을 갈래');
      rewindChatBranch(store, id, { toSourceId: parent.id });
      const fork = completedSource(store, id, '지울 갈래');
      const hidden = completedSource(store, id, '지울 갈래의 다른 결말');
      rewindChatBranch(store, id, { toSourceId: fork.id });
      const leaf = completedSource(store, id, '끝');
      const { note, revision } = store.story.notes.write(id, {
        text: '열쇠가 있다',
        author: 'user',
        expectedHeadRevision: leaf.id,
        expectedRevision: 0,
      });
      const orphan = { ...note, id: randomUUID(), atRevision: randomUUID() };
      const inactive = { ...note, id: randomUUID(), atRevision: hidden.id, atHash: hidden.hash };
      store.db
        .prepare('UPDATE chat_author_notes SET notes=? WHERE chat_id=?')
        .run(JSON.stringify([note, orphan, inactive]), id);
      expect(store.story.notes.entries(store.story.notes.scope(id, leaf.id))).toEqual([note]);
      const request = {
        ...sceneDeletionImpact(store, id, fork.id).request,
        scope: 'following' as const,
        idempotencyKey: randomUUID(),
      };
      const result = await deleteScenes(store, id, fork.id, request);
      expect(await deleteScenes(store, id, fork.id, request)).toEqual(result);
      expect(store.story.notes.revision(id)).toBe(revision + 1);
      const moved = { ...note, atRevision: parent.id, atHash: parent.hash };
      expect(store.story.notes.entries(store.story.notes.scope(id, parent.id))).toEqual([moved]);
      const row = store.db.prepare('SELECT notes FROM chat_author_notes WHERE chat_id=?').get(id);
      expect(JSON.parse(String(row?.notes))).toEqual([moved, orphan, inactive]);
      selectChatBranch(store, id, { targetHeadRevision: sibling.id });
      expect(store.story.notes.entries(store.story.notes.scope(id, sibling.id))).toEqual([]);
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
