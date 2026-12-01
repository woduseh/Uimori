import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { NATIVE_HOST_CONTEXT_ID } from '../core/provider-messages.js';
import { applyEpisodeHandover } from '../server/chat/episode-handover.js';
import { readerDetail } from '../server/chat/reader.js';
import { setSceneMemo } from '../server/chat/scene-memos.js';
import {
  computeSceneBranchTree,
  rewindChatBranch,
  selectChatBranch,
} from '../server/chat/scene-tree.js';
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
});
