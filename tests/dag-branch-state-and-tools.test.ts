import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { readChatVariables, writeChatVariables } from '../server/chat/chat-variables.js';
import { addBookmark, listBookmarks } from '../server/chat/reading-state.js';
import { readSceneCheckpoint } from '../server/chat/scene-tree.js';
import { executeAgentTool } from '../server/helper/agent-tools.js';
import type { AgentActionContext } from '../server/helper/agent-action-types.js';
import { DEFAULT_READ_FIT } from '../server/helper/helper-read-fit.js';
import { updateAgentPermissions } from '../server/helper/agent-permissions.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';

const tempDirs: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-dag-tools-'));
  tempDirs.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return store;
}

function makeMcpCtx(store: Store): AgentActionContext {
  return {
    mode: 'mcp',
    store,
    signal: new AbortController().signal,
    readFit: DEFAULT_READ_FIT,
    schedulePlacement: false,
    effects: {
      chatChanged: () => {},
      chatDeleted: () => {},
      sceneChanged: () => {},
    },
    cancelTask: () => ({}),
    requireChatId: (args) => {
      if (!args.chatId) throw new Error('chatId required');
      return args.chatId;
    },
    optionalChatId: (args) => args.chatId,
    assertImageInputSupported: () => {},
    deliverImage: (r) => r.result,
    runMutation: (_tool, _raw, _chatId, apply) => apply(),
    replayResult: () => undefined,
  };
}

describe('Scene DAG unified branch state & first-class agent manuscript tools', () => {
  test('append branching with advanceHead=false avoids write-only trap and inherits parent state (not live head state)', async () => {
    const store = createStore();
    const ctx = makeMcpCtx(store);
    const chat = createFixtureChat(store, 'DAG Test');

    // Build main chain S1 -> S2 with distinct variable states at S1 vs S2
    const s1 = (await executeAgentTool(
      'story_edit',
      { action: 'append', chatId: chat.id, text: '제1장: 저택의 입구', title: '1장' },
      ctx
    )) as { sourceId: string; sourceHash: string };

    writeChatVariables(store, chat.id, {
      expectedRevision: readChatVariables(store, chat.id).revision,
      expectedSourceHash: s1.sourceHash,
      idempotencyKey: 'var-s1',
      values: { route: 'main', hp: '100' },
    });

    const s2 = (await executeAgentTool(
      'story_edit',
      { action: 'append', chatId: chat.id, text: '제2장: 지하실로 내려갔다.', title: '2장 본선' },
      ctx
    )) as { sourceId: string; sourceHash: string };

    writeChatVariables(store, chat.id, {
      expectedRevision: readChatVariables(store, chat.id).revision,
      expectedSourceHash: s2.sourceHash,
      idempotencyKey: 'var-s2',
      values: { route: 'basement', hp: '40' },
    });

    // Create an alternative take S2_alt from S1 WITHOUT advancing head
    const s2Alt = (await executeAgentTool(
      'story_edit',
      {
        action: 'append',
        chatId: chat.id,
        parentRevision: s1.sourceId,
        advanceHead: false,
        text: '제2장 대안: 정원으로 발길을 돌렸다.',
        title: '2장 정원 루트',
      },
      ctx
    )) as { sourceId: string; headRevision: string };

    expect(s2Alt.headRevision).toBe(s2.sourceId);

    // 1) Checkpoint of s2Alt inherited S1's variables (hp=100, route=main), NOT live head S2's (hp=40, route=basement)!
    const altCheckpoint = readSceneCheckpoint(store, chat.id, s2Alt.sourceId);
    expect(altCheckpoint?.variableState?.values).toEqual({ route: 'main', hp: '100' });

    // 2) No write-only trap: s2Alt can be read, patched, titled, searched, and forked while off-head!
    const readAlt = (await executeAgentTool(
      'story_edit',
      { action: 'read', chatId: chat.id, sourceId: s2Alt.sourceId },
      ctx
    )) as { text: string; activeBranch: boolean };
    expect(readAlt.activeBranch).toBe(false);
    expect(readAlt.text).toContain('정원으로 발길을 돌렸다');

    const patchedAlt = (await executeAgentTool(
      'story_edit',
      {
        action: 'patch',
        chatId: chat.id,
        sourceId: s2Alt.sourceId,
        changes: [{ oldText: '정원으로', newText: '달빛 어린 장미 정원으로' }],
      },
      ctx
    )) as { changed: boolean; activeBranch: boolean };
    expect(patchedAlt.changed).toBe(true);
    expect(patchedAlt.activeBranch).toBe(false);

    const branchSearch = (await executeAgentTool(
      'story_edit',
      {
        action: 'search',
        chatId: chat.id,
        patterns: ['장미 정원'],
        includeBranches: true,
      },
      ctx
    )) as { totalMatches: number; matches: { activeBranch?: boolean }[] };
    expect(branchSearch.totalMatches).toBe(1);
    expect(branchSearch.matches[0]?.activeBranch).toBe(false);

    // 3) Forking from off-head s2Alt works cleanly
    const forked = (await executeAgentTool(
      'chat_manage',
      { action: 'fork', chatId: chat.id, sourceId: s2Alt.sourceId, title: '정원 분기 사본' },
      ctx
    )) as { id: string; headRevision: string };
    expect(store.history(forked.headRevision).map((h) => h.text)).toEqual([
      '제1장: 저택의 입구',
      '제2장 대안: 달빛 어린 장미 정원으로 발길을 돌렸다.',
    ]);
  });

  test('append branching with advanceHead=true and branch_switch preserve per-branch variables, notes, and context_heads summary checkpoints without bleed-over', async () => {
    const store = createStore();
    const ctx = makeMcpCtx(store);
    const chat = createFixtureChat(store, 'DAG Test');

    const s1 = (await executeAgentTool(
      'story_edit',
      { action: 'append', chatId: chat.id, text: '공통 오프닝 장면' },
      ctx
    )) as { sourceId: string; sourceHash: string };
    writeChatVariables(store, chat.id, {
      expectedRevision: 0,
      expectedSourceHash: s1.sourceHash,
      idempotencyKey: 'v1',
      values: { stage: 'opening' },
    });

    const s2A = (await executeAgentTool(
      'story_edit',
      { action: 'append', chatId: chat.id, text: 'A 루트 2장' },
      ctx
    )) as { sourceId: string; sourceHash: string };
    writeChatVariables(store, chat.id, {
      expectedRevision: readChatVariables(store, chat.id).revision,
      expectedSourceHash: s2A.sourceHash,
      idempotencyKey: 'v2a',
      values: { stage: 'route-A', clue: 'silver-key' },
    });

    // Seed a branch-A summary checkpoint on context_heads
    store.db
      .prepare(
        'INSERT INTO context_checkpoints(id,scope_key,chat_id,revision,hash,origin,plan,created_at,activated) VALUES(?,?,?,?,?,?,?,?,1)'
      )
      .run(
        'cp-branch-a',
        `chat:${chat.id}`,
        chat.id,
        1,
        'a'.repeat(64),
        'automatic',
        JSON.stringify({
          compacted: [
            { revision: s1.sourceId, hash: s1.sourceHash },
            { revision: s2A.sourceId, hash: s2A.sourceHash },
          ],
          summary: 'A 루트 요약',
        }),
        new Date().toISOString()
      );
    store.db
      .prepare(
        'INSERT INTO context_heads(scope_key,chat_id,revision,checkpoint_id) VALUES(?,?,1,?)'
      )
      .run(`chat:${chat.id}`, chat.id, 'cp-branch-a');

    // Now branch from s1 with advanceHead=true!
    const s2B = (await executeAgentTool(
      'story_edit',
      {
        action: 'append',
        chatId: chat.id,
        parentRevision: s1.sourceId,
        advanceHead: true,
        text: 'B 루트 2장',
      },
      ctx
    )) as { sourceId: string; headRevision: string };

    expect(s2B.headRevision).toBe(s2B.sourceId);
    // Live variables rewound to s1's state (stage=opening), zero bleed-over from s2A's silver-key!
    expect(readChatVariables(store, chat.id).values).toEqual({ stage: 'opening' });
    // Live context_heads cleared cp-branch-a because s2A is not on B's ancestry
    const headOnB = store.db
      .prepare('SELECT checkpoint_id FROM context_heads WHERE scope_key=?')
      .get(`chat:${chat.id}`) as { checkpoint_id: string | null };
    expect(headOnB.checkpoint_id).toBeNull();

    // Switch back to Branch A via branch_switch -> restores route-A variables AND cp-branch-a!
    const switchedToA = (await executeAgentTool(
      'story_edit',
      { action: 'branch_switch', chatId: chat.id, targetSourceId: s2A.sourceId },
      ctx
    )) as {
      changed: boolean;
      headRevision: string;
      restoredState: { hasSummaryCheckpoint: boolean };
    };
    expect(switchedToA.changed).toBe(true);
    expect(switchedToA.headRevision).toBe(s2A.sourceId);
    expect(switchedToA.restoredState.hasSummaryCheckpoint).toBe(true);
    expect(readChatVariables(store, chat.id).values).toEqual({
      stage: 'route-A',
      clue: 'silver-key',
    });
    const headBackOnA = store.db
      .prepare('SELECT checkpoint_id FROM context_heads WHERE scope_key=?')
      .get(`chat:${chat.id}`) as { checkpoint_id: string | null };
    expect(headBackOnA.checkpoint_id).toBe('cp-branch-a');
  });

  test('append_many, insert_between, split, merge, branch_tree, takes, take_adopt, rewind, and gated delete work end-to-end', async () => {
    const store = createStore();
    const ctx = makeMcpCtx(store);
    const chat = createFixtureChat(store, 'DAG Test');

    // 1) append_many creates 3 scenes in one call
    const batch = (await executeAgentTool(
      'story_edit',
      {
        action: 'append_many',
        chatId: chat.id,
        scenes: [
          { text: '1화 본문', title: '1화', isOpening: true, translationText: 'Ep 1' },
          { text: '3화 본문 (앞부분)\n\n3화 본문 (뒷부분)', title: '3화', translationText: 'Ep 3' },
          { text: '4화 본문', title: '4화', translationText: 'Ep 4' },
        ],
      },
      ctx
    )) as { count: number; sourceIds: string[]; headRevision: string };
    expect(batch.count).toBe(3);
    const [id1, id3, id4] = batch.sourceIds as [string, string, string];

    // Attach a ledger event & bookmark to id3 and id4 to verify anchor preservation
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: id3,
      kind: 'fact',
      op: 'assert',
      claimId: 'fact.sword',
      status: 'confirmed',
      origin: 'author',
      payload: { kind: 'fact', factType: 'possession', textMd: '검을 얻었다.' },
    });
    addBookmark(store, chat.id, {
      id: '11111111-1111-4111-8111-111111111111',
      target: { sourceId: id4, representation: 'original' },
      title: '4화 북마크',
      note: '중요 장면',
      quote: '4화 본문',
    });

    // 2) insert_between inserts 2화 between id1 and id3 without shifting id3/id4 IDs!
    const inserted = (await executeAgentTool(
      'story_edit',
      {
        action: 'insert_between',
        chatId: chat.id,
        beforeSourceId: id3,
        text: '2화 복선 장면',
        title: '2화',
        translationText: 'Ep 2',
      },
      ctx
    )) as { firstInsertedId: string; headRevision: string };
    expect(inserted.headRevision).toBe(id4);
    expect(store.history(store.chat(chat.id).headRevision).map((h) => h.revision)).toEqual([
      id1,
      inserted.firstInsertedId,
      id3,
      id4,
    ]);

    // 3) split splits id3 into two scenes (3화-상, 3화-하), relinking id4 to 3화-하 and moving ledger event to 3화-하
    const splitRes = (await executeAgentTool(
      'story_edit',
      {
        action: 'split',
        chatId: chat.id,
        sourceId: id3,
        parts: [
          { text: '3화 본문 (앞부분)', title: '3화-상', translationText: 'Ep 3A' },
          { text: '3화 본문 (뒷부분)', title: '3화-하', translationText: 'Ep 3B' },
        ],
      },
      ctx
    )) as { sourceIds: [string, string]; lastPartSourceId: string };
    const [id3A, id3B] = splitRes.sourceIds;
    expect(id3A).toBe(id3);
    expect(store.history(store.chat(chat.id).headRevision).map((h) => h.revision)).toEqual([
      id1,
      inserted.firstInsertedId,
      id3A,
      id3B,
      id4,
    ]);
    // Ledger event moved to id3B
    expect(
      store.db
        .prepare('SELECT source_id FROM narrative_ledger_events WHERE chat_id=? AND claim_id=?')
        .get(chat.id, 'fact.sword')
    ).toEqual({ source_id: id3B });

    // 4) merge is gated by MCP_DELETE_SETTING and detaches job-linked attempts before deleting absorbed jobs
    const id4Job = store.db
      .prepare('SELECT id FROM jobs WHERE source_revision=? LIMIT 1')
      .get(id4) as { id: string } | undefined;
    expect(id4Job?.id).toBeTruthy();
    store.db
      .prepare(
        `INSERT INTO attempts(id,chat_id,job_id,role,connection_id,model_id,status,request,started_at)
         VALUES('att-merge-fk',?,?, 'translation','conn-1','gpt-5.4','completed','{}',?)`
      )
      .run(chat.id, id4Job!.id, new Date().toISOString());

    await expect(
      executeAgentTool(
        'story_edit',
        {
          action: 'merge',
          chatId: chat.id,
          sourceIds: [id3B, id4],
        },
        ctx
      )
    ).rejects.toThrow('MCP_DELETE_DISABLED');

    updateAgentPermissions(store, { mcpAllowDelete: true });
    const merged = (await executeAgentTool(
      'story_edit',
      {
        action: 'merge',
        chatId: chat.id,
        sourceIds: [id3B, id4],
      },
      ctx
    )) as { mergedIntoSourceId: string; headRevision: string; translationRevision?: number };
    expect(merged.mergedIntoSourceId).toBe(id3B);
    expect(merged.headRevision).toBe(id3B);
    expect(merged.translationRevision).toBeGreaterThan(0);
    expect(store.source(id3B).text).toBe('3화 본문 (뒷부분)\n\n4화 본문');
    expect(listBookmarks(store, chat.id)[0]?.target.sourceId).toBe(id3B);
    expect(store.db.prepare('SELECT job_id FROM attempts WHERE id=?').get('att-merge-fk')).toEqual({
      job_id: null,
    });

    // 5) Create an alternative Take off id3A, inspect branch_tree and takes, and adopt the take
    const altTake = (await executeAgentTool(
      'story_edit',
      {
        action: 'append',
        chatId: chat.id,
        parentRevision: id3A,
        advanceHead: false,
        text: '3화-하 대안 테이크',
        title: '대안 엔딩',
      },
      ctx
    )) as { sourceId: string };

    const tree = (await executeAgentTool(
      'story_edit',
      { action: 'branch_tree', chatId: chat.id },
      ctx
    )) as { totalScenes: number; branchPointCount: number; leafCount: number };
    expect(tree.totalScenes).toBe(5);
    expect(tree.branchPointCount).toBe(1);
    expect(tree.leafCount).toBe(2);

    const takesView = (await executeAgentTool(
      'story_edit',
      { action: 'takes', chatId: chat.id, parentRevision: id3A, includeFullText: true },
      ctx
    )) as { totalTakes: number; activeTakeId: string; takes: { sourceId: string }[] };
    expect(takesView.totalTakes).toBe(2);
    expect(takesView.activeTakeId).toBe(id3B);

    const adopted = (await executeAgentTool(
      'story_edit',
      { action: 'take_adopt', chatId: chat.id, sourceId: altTake.sourceId },
      ctx
    )) as { headRevision: string; adoptedTakeId: string };
    expect(adopted.headRevision).toBe(altTake.sourceId);

    // 6) delete over MCP is blocked when mcpAllowDelete is toggled off, then prunes off-head id3B cleanly
    updateAgentPermissions(store, { mcpAllowDelete: false });
    await expect(
      executeAgentTool(
        'story_edit',
        { action: 'delete', chatId: chat.id, sourceId: id3B, scope: 'following' },
        ctx
      )
    ).rejects.toThrow('MCP_DELETE_DISABLED');

    updateAgentPermissions(store, { mcpAllowDelete: true });
    const delRes = (await executeAgentTool(
      'story_edit',
      { action: 'delete', chatId: chat.id, sourceId: id3B, scope: 'following' },
      ctx
    )) as { deleted: boolean; headRevision: string };
    expect(delRes.deleted).toBe(true);
    // Active head on altTake was untouched!
    expect(delRes.headRevision).toBe(altTake.sourceId);

    // 7) rewind to null rewinds before opening non-destructively, and branch_switch(toLeaf=true) restores tip
    const rewound = (await executeAgentTool(
      'story_edit',
      { action: 'rewind', chatId: chat.id, toSourceId: null },
      ctx
    )) as { headRevision: string | null; activeSceneCount: number };
    expect(rewound.headRevision).toBeNull();
    expect(rewound.activeSceneCount).toBe(0);

    const fastForward = (await executeAgentTool(
      'story_edit',
      { action: 'branch_switch', chatId: chat.id, targetSourceId: id1, toLeaf: true },
      ctx
    )) as { headRevision: string };
    expect(fastForward.headRevision).toBe(altTake.sourceId);
  });

  test('guards active runs on append, preserves downstream loreState on upstream merge, and inherits ancestor variables on off-head fork', async () => {
    const store = createStore();
    updateAgentPermissions(store, { mcpAllowDelete: true });
    const ctx = makeMcpCtx(store);
    const chat = createFixtureChat(store, 'Audit Edge Cases');

    const batch = (await executeAgentTool(
      'story_edit',
      {
        action: 'append_many',
        chatId: chat.id,
        scenes: [{ text: '장면 1', isOpening: true }, { text: '장면 2' }, { text: '장면 3' }],
      },
      ctx
    )) as { sourceIds: [string, string, string] };
    const [s1, s2, s3] = batch.sourceIds;

    // Live lore state anchored at s2 while head is s3: merging [s1, s2] must remap lore_state.source_id to s1
    store.db
      .prepare('INSERT INTO chat_lore_state(chat_id, source_id, body) VALUES(?,?,?)')
      .run(chat.id, s2, '{"matched":["sword"]}');
    await executeAgentTool(
      'story_edit',
      { action: 'merge', chatId: chat.id, sourceIds: [s1, s2] },
      ctx
    );
    expect(
      store.db.prepare('SELECT source_id, body FROM chat_lore_state WHERE chat_id=?').get(chat.id)
    ).toEqual({ source_id: s1, body: '{"matched":["sword"]}' });

    // Off-head fork from a sparse v28-style branch scene inherits ancestor variableState
    store.db
      .prepare(
        'INSERT OR REPLACE INTO scene_checkpoints(chat_id,checkpoint_id,body,updated_at) VALUES(?,?,?,?)'
      )
      .run(
        chat.id,
        s1,
        JSON.stringify({
          variableState: { revision: 2, values: { gold: '500' } },
          capturedAt: new Date().toISOString(),
        }),
        new Date().toISOString()
      );
    const side = (await executeAgentTool(
      'story_edit',
      {
        action: 'append',
        chatId: chat.id,
        parentRevision: s1,
        advanceHead: false,
        text: '방계 장면',
      },
      ctx
    )) as { sourceId: string };
    // Simulate v28 migrated scene with no own checkpoint row
    store.db
      .prepare('DELETE FROM scene_checkpoints WHERE chat_id=? AND checkpoint_id=?')
      .run(chat.id, side.sourceId);

    const forked = (await executeAgentTool(
      'chat_manage',
      { action: 'fork', chatId: chat.id, sourceId: side.sourceId, title: 'Off-head Fork' },
      ctx
    )) as { id: string };
    expect(readChatVariables(store, forked.id).values).toEqual({ gold: '500' });

    // Active run blocks append(advanceHead=true) even when appending on current head
    const now = new Date().toISOString();
    store.db
      .prepare(
        `INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,created_at,updated_at)
         VALUES('run-live',?,?,'running','{}','{}','rk-live','{"kind":"generate"}',?,?)`
      )
      .run(chat.id, s3, now, now);
    await expect(
      executeAgentTool('story_edit', { action: 'append', chatId: chat.id, text: '충돌 장면' }, ctx)
    ).rejects.toThrow('RUN_ACTIVE');
  });
});
