import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { buildPrefixFingerprint } from '../core/prefix-fingerprint.js';
import { WORK_STATE_MAX_MUTATIONS_PER_BATCH } from '../core/work-state-actions.js';
import { AppError } from '../server/app-errors.js';
import { createChat } from '../server/chat/chat-creation.js';
import {
  collectAncestrySourceIds,
  readSceneCheckpoint,
  resolveEffectiveSceneCheckpoint,
  resolveWorkStateAtRevision,
  ROOT_SCENE_CHECKPOINT_ID,
  writeSceneCheckpointRow,
  writeSceneCheckpointWorkStateInTransaction,
} from '../server/chat/scene-tree.js';
import { planUnusedData } from '../server/db/unused-data-scan.js';
import {
  buildMainProviderRequest,
  measureProviderRequest,
} from '../server/execution/main-request.js';
import { inspectNextRequest } from '../server/execution/request-preview.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import type { AgentActionContext } from '../server/helper/agent-action-types.js';
import { executeAgentTool } from '../server/helper/agent-tools.js';
import { DEFAULT_READ_FIT } from '../server/helper/helper-read-fit.js';
import { deleteLibraryItem } from '../server/library/library-deletion.js';
import {
  createEntity,
  deleteEntity,
  readNarrativeGraph,
  updateEntity,
} from '../server/library/narrative-graph-store.js';
import { modelWorkspace, updateModelWorkspace } from '../server/library/prompt-workspace.js';
import {
  createResourceCheckpoint,
  deleteResourceCheckpoint,
  listResourceCheckpoints,
  RESOURCE_CHECKPOINT_LIMIT,
} from '../server/library/resource-checkpoints.js';
import { readForEdit, saveResource } from '../server/library/resource-service.js';
import {
  applyChatWorkStateAction,
  readChatWorkState,
} from '../server/story/work-state-action-routes.js';
import { resolveOutfitMapForVisibleEntities } from '../server/story/outfit-state.js';
import { Store } from '../server/store.js';

const tempDirs: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-v063-1-'));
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

function setupMainModel(store: Store) {
  const conn = store.product.connection({
    title: 'Preview Test OpenAI',
    protocol: 'openai-responses-v1',
    endpoint: 'https://api.openai.com/v1',
    credentialRef: null,
    enabled: true,
  });
  const model = store.product.model({
    title: 'Preview Test Model',
    connectionId: conn.id,
    modelId: 'gpt-5',
    maxOutputTokens: 4096,
    temperature: null,
    enabled: true,
  });
  const ws = modelWorkspace(store);
  updateModelWorkspace(store, {
    expectedRevision: ws.revision,
    routes: { ...ws.routes, main: { id: model.id } },
    translationPolicy: ws.translationPolicy,
  });
  return { conn, model };
}

function makeNativeWork(patch: Partial<ReturnType<typeof createEmptyNativeWork>> = {}) {
  return { ...createEmptyNativeWork(), ...patch };
}

describe('v0.63.1 patch hardening', () => {
  test('1. Corrupt scene_checkpoints fail closed on writes/default reads and report explicitly on read-only paths', async () => {
    const store = createStore();
    setupMainModel(store);
    const bot = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '체크포인트 손상 테스트',
      description: '',
      work: makeNativeWork({ premiseMd: '테스트 전제' }),
    });
    const { chat } = createChat(store, { title: '손상 검증 채팅', botId: bot.id });
    const s1 = store.transaction(() =>
      store.sources.createStandaloneInTransaction(chat.id, {
        text: '첫 장면',
        parentRevision: null,
      })
    );
    writeSceneCheckpointRow(store, chat.id, ROOT_SCENE_CHECKPOINT_ID, {
      workState: { gold: 100 },
      workStateRevision: 1,
      capturedAt: new Date().toISOString(),
    });
    // Inject corrupt JSON directly into s1's checkpoint row
    store.db
      .prepare(
        'INSERT OR REPLACE INTO scene_checkpoints(chat_id,checkpoint_id,body,updated_at) VALUES(?,?,?,?)'
      )
      .run(chat.id, s1.id, '{corrupt-json', new Date().toISOString());

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    // Default read throws SCENE_CHECKPOINT_CORRUPT instead of silently returning undefined
    expect(() => readSceneCheckpoint(store, chat.id, s1.id)).toThrowError(AppError);
    try {
      readSceneCheckpoint(store, chat.id, s1.id);
    } catch (error) {
      expect((error as AppError).code).toBe('SCENE_CHECKPOINT_CORRUPT');
    }

    // Write path must refuse to overwrite corrupt checkpoint row
    expect(() =>
      store.transaction(() =>
        writeSceneCheckpointWorkStateInTransaction(store, chat.id, s1.id, { gold: 200 }, 2)
      )
    ).toThrowError(AppError);
    expect(() =>
      applyChatWorkStateAction(store, {
        chatId: chat.id,
        operations: [{ type: 'setState', key: 'gold', value: 200 }],
      })
    ).toThrowError(AppError);
    const rawRow = store.db
      .prepare('SELECT body FROM scene_checkpoints WHERE chat_id=? AND checkpoint_id=?')
      .get(chat.id, s1.id) as { body: string };
    expect(rawRow.body).toBe('{corrupt-json');

    // Read-only paths with report policy remain accessible while surfacing corruptCheckpointIds
    const resolved = resolveEffectiveSceneCheckpoint(store, chat.id, s1.id, {
      onCorrupt: 'report',
    });
    expect(resolved.corruptCheckpointIds).toEqual([s1.id]);
    expect(resolved.checkpoint.workState).toEqual({ gold: 100 });

    const workStateRead = readChatWorkState(store, chat.id);
    expect(workStateRead.corruptCheckpointIds).toEqual([s1.id]);
    expect(workStateRead.workState).toEqual({ gold: 100 });

    const { preview } = await inspectNextRequest(store, chat.id, '다음 장면');
    expect(preview.caveats).toContain('SCENE_CHECKPOINT_CORRUPT');
    expect(stderrSpy).toHaveBeenCalled();
  });

  test('2. workState.outfits stores canonical entity.id so slug renames preserve outfits and legacy keys deduplicate cleanly', () => {
    const store = createStore();
    const bot = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '사방옥연 테스트',
      description: '',
      work: makeNativeWork({ premiseMd: '황궁 배경' }),
    });
    const { entity: yeonhwa } = createEntity(store, bot.id, {
      kind: 'character',
      name: '연화',
      slug: 'yeonhwa',
      aliases: ['시녀 연화'],
      projection: {
        illustration: {
          appearanceMd: '흑발',
          outfits: [
            { id: 'daily', name: '평상복', promptMd: 'daily hanbok' },
            { id: 'wedding', name: '혼례복', promptMd: 'red wedding dress' },
          ],
        },
      },
    });
    const { chat } = createChat(store, { title: '복장 영속 테스트', botId: bot.id });
    const s1 = store.transaction(() =>
      store.sources.createStandaloneInTransaction(chat.id, {
        text: '입궁 첫날',
        parentRevision: null,
      })
    );

    // Seed a legacy v0.63.0 slug-keyed outfit state first
    store.transaction(() =>
      writeSceneCheckpointWorkStateInTransaction(
        store,
        chat.id,
        s1.id,
        { outfits: { yeonhwa: 'daily' } },
        1
      )
    );

    // Legacy slug key still resolves cleanly before any new mutation
    const legacyResolved = resolveOutfitMapForVisibleEntities(
      resolveWorkStateAtRevision(store, chat.id, s1.id).values.outfits,
      readNarrativeGraph(store.db, bot.id).entities
    );
    expect(legacyResolved.stateOutfitByEntity).toEqual({ [yeonhwa.id]: 'daily' });

    // Updating outfit via 0-LLM action writes canonical entity.id and prunes legacy slug key
    const applied = applyChatWorkStateAction(store, {
      chatId: chat.id,
      operations: [{ type: 'setOutfit', entity: '시녀 연화', outfit: '혼례복' }],
    });
    expect(applied.workState.outfits).toEqual({ [yeonhwa.id]: 'wedding' });

    // Rename entity slug from yeonhwa -> lady-yeonhwa
    updateEntity(store, bot.id, yeonhwa.id, { slug: 'lady-yeonhwa' });

    // Outfit state remains attached via immutable entity.id
    const afterRename = resolveOutfitMapForVisibleEntities(
      resolveWorkStateAtRevision(store, chat.id, s1.id).values.outfits,
      readNarrativeGraph(store.db, bot.id).entities
    );
    expect(afterRename.stateOutfitByEntity).toEqual({ [yeonhwa.id]: 'wedding' });
    expect(afterRename.stateOutfitLabels).toEqual(['연화: wedding']);

    // If both legacy key and canonical ID coexist in an imported map, canonical ID wins without duplicate labels
    const coexisting = resolveOutfitMapForVisibleEntities(
      { 'lady-yeonhwa': 'daily', [yeonhwa.id]: 'wedding' },
      readNarrativeGraph(store.db, bot.id).entities
    );
    expect(coexisting.stateOutfitByEntity).toEqual({ [yeonhwa.id]: 'wedding' });
    expect(coexisting.stateOutfitLabels).toEqual(['연화: wedding']);

    // Clearing outfit removes canonical ID and any legacy alias/slug keys too
    store.transaction(() =>
      writeSceneCheckpointWorkStateInTransaction(
        store,
        chat.id,
        s1.id,
        { outfits: { 'lady-yeonhwa': 'daily', [yeonhwa.id]: 'wedding' } },
        2
      )
    );
    const cleared = applyChatWorkStateAction(store, {
      chatId: chat.id,
      operations: [{ type: 'setOutfit', entity: '연화', outfit: null }],
    });
    expect(cleared.workState.outfits).toBeUndefined();
  });

  test('3. Batched CTE ancestry & checkpoint resolution handles deep chains (500 scenes) and parent cycles safely', () => {
    const store = createStore();
    const bot = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '장편 테스트',
      description: '',
      work: makeNativeWork({ premiseMd: '장편 서사' }),
    });
    const { chat } = createChat(store, { title: '500장면 체인', botId: bot.id });
    writeSceneCheckpointRow(store, chat.id, ROOT_SCENE_CHECKPOINT_ID, {
      workState: { chapter: 0, heroAlive: true },
      workStateRevision: 1,
      variableState: { revision: 1, values: { mood: 'calm' } },
      capturedAt: new Date().toISOString(),
    });

    let parent: string | null = null;
    const ids: string[] = [];
    store.transaction(() => {
      for (let i = 0; i < 500; i++) {
        const s = store.sources.createStandaloneInTransaction(chat.id, {
          text: `장면 ${i + 1}`,
          parentRevision: parent,
        });
        ids.push(s.id);
        parent = s.id;
      }
      // Clear sparse intermediate checkpoints so resolution truly walks 500 ancestors via 2-query CTE+batch
      store.db
        .prepare('DELETE FROM scene_checkpoints WHERE chat_id=? AND checkpoint_id <> ?')
        .run(chat.id, ROOT_SCENE_CHECKPOINT_ID);
      writeSceneCheckpointRow(store, chat.id, ids[250]!, {
        workState: { chapter: 251, heroAlive: true },
        workStateRevision: 2,
        capturedAt: new Date().toISOString(),
      });
    });

    const headId = ids[ids.length - 1]!;
    const ancestry = collectAncestrySourceIds(store, chat.id, headId);
    expect(ancestry).toHaveLength(500);
    expect(ancestry[0]).toBe(headId);
    expect(ancestry[499]).toBe(ids[0]);

    const resolved = resolveEffectiveSceneCheckpoint(store, chat.id, headId);
    expect(resolved.checkpoint.workState).toEqual({ chapter: 251, heroAlive: true });
    expect(resolved.checkpoint.variableState?.values).toEqual({ mood: 'calm' });
    expect(resolved.corruptCheckpointIds).toEqual([]);

    // Corrupt cycle in sources.parent_revision terminates without infinite loop
    const cycleChat = createChat(store, { title: '사이클 테스트', botId: bot.id }).chat;
    const [a, b] = store.transaction(() => {
      const sA = store.sources.createStandaloneInTransaction(cycleChat.id, {
        text: 'A',
        parentRevision: null,
      });
      const sB = store.sources.createStandaloneInTransaction(cycleChat.id, {
        text: 'B',
        parentRevision: sA.id,
      });
      store.db.prepare('UPDATE sources SET parent_revision=? WHERE id=?').run(sB.id, sA.id);
      return [sA.id, sB.id] as const;
    });
    const cycleAncestry = collectAncestrySourceIds(store, cycleChat.id, b);
    expect(cycleAncestry).toEqual([b, a]);
  });

  test('4. Named resource checkpoints survive >25 edits, protect active blobs, restore work + graph atomically, and remain undoable', async () => {
    const store = createStore();
    const ctx = makeMcpCtx(store);
    const pngBytes = Buffer.from('fake-png-bytes-for-checkpoint-retention');
    const imgHash = createHash('sha256').update(pngBytes).digest('hex');
    store.db
      .prepare('INSERT INTO image_blobs(hash,mime,bytes) VALUES(?,?,?)')
      .run(imgHash, 'image/png', pngBytes);

    const bot = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '원본 사방옥연',
      description: '초기 설명',
      work: makeNativeWork({
        premiseMd: '초기 전제 v0',
        images: [
          {
            id: 'hero-portrait',
            title: '주인공 초상',
            description: '초상화',
            blobHash: imgHash,
            mime: 'image/png',
            allowedUse: 'both',
          },
        ],
      }),
    });
    const { entity: yeonhwa } = createEntity(store, bot.id, {
      kind: 'character',
      name: '연화',
      slug: 'yeonhwa',
      summaryMd: '원본 시녀 설정',
    });

    // 1) Create named checkpoint via MCP resource_save(action='checkpoint')
    const createdCp = (await executeAgentTool(
      'resource_save',
      {
        action: 'checkpoint',
        checkpointAction: 'create',
        kind: 'content',
        id: bot.id,
        label: '대개편 전 안전지점',
      },
      ctx
    )) as { checkpoint: { id: string; label: string; sourceRevision: number }; total: number };
    expect(createdCp.checkpoint.label).toBe('대개편 전 안전지점');
    expect(createdCp.total).toBe(1);

    // 2) Perform 28 consecutive edits (> 25 undo limit), remove image and delete entity
    deleteEntity(store, bot.id, yeonhwa.id);
    for (let i = 1; i <= 28; i++) {
      const current = readForEdit(store, 'content', bot.id);
      const model = structuredClone(current) as Record<string, any>;
      delete model.id;
      delete model.revision;
      model.work.premiseMd = `수정본 v${i}`;
      model.work.images = [];
      saveResource(store, { kind: 'content', id: bot.id, model: model as any });
    }
    expect(readNarrativeGraph(store.db, bot.id).entities).toHaveLength(0);

    // 3) Unused-data scanner must preserve blob referenced by active checkpoint!
    store.db.prepare('INSERT OR IGNORE INTO image_cleanup_candidates(hash) VALUES(?)').run(imgHash);
    const planWhileActive = planUnusedData(store.db);
    expect(planWhileActive.images).not.toContain(imgHash);

    // 4) Restore named checkpoint in 1 call -> restores BOTH work body and narrative graph!
    const restored = (await executeAgentTool(
      'resource_save',
      {
        action: 'checkpoint',
        checkpointAction: 'restore',
        kind: 'content',
        id: bot.id,
        checkpointId: createdCp.checkpoint.id,
      },
      ctx
    )) as { revision: number; restoredCheckpoint: { id: string; label: string } };
    expect(restored.restoredCheckpoint.id).toBe(createdCp.checkpoint.id);
    const afterRestore = store.product.stored('content', bot.id);
    expect((afterRestore as any).work.premiseMd).toBe('초기 전제 v0');
    expect((afterRestore as any).work.images).toHaveLength(1);
    expect(readNarrativeGraph(store.db, bot.id).entities.map((e) => e.slug)).toEqual(['yeonhwa']);

    // 5) Normal undo reverts the checkpoint restore itself back to v28 + 0 entities!
    await executeAgentTool('resource_save', { action: 'undo', kind: 'content', id: bot.id }, ctx);
    const afterUndoRestore = store.product.stored('content', bot.id);
    expect((afterUndoRestore as any).work.premiseMd).toBe('수정본 v28');
    expect(readNarrativeGraph(store.db, bot.id).entities).toHaveLength(0);

    // 6) Limit enforcement: creating > RESOURCE_CHECKPOINT_LIMIT evicts oldest automatically
    for (let i = 0; i < RESOURCE_CHECKPOINT_LIMIT + 1; i++) {
      createResourceCheckpoint(store, 'content', bot.id, { label: `batch-${i}` });
    }
    const listed = listResourceCheckpoints(store, 'content', bot.id);
    expect(listed.checkpoints).toHaveLength(RESOURCE_CHECKPOINT_LIMIT);
    expect(listed.checkpoints.some((c) => c.id === createdCp.checkpoint.id)).toBe(false);

    // Delete one checkpoint explicitly
    const delRes = deleteResourceCheckpoint(store, 'content', bot.id, listed.checkpoints[0]!.id);
    expect(delRes.deleted).toBe(true);

    // Re-create a checkpoint referencing imgHash by first putting imgHash back then hiding the work
    const cpBeforeDelete = createResourceCheckpoint(store, 'content', bot.id, {
      label: '삭제 전',
    });
    expect(cpBeforeDelete.checkpoint.id).toBeTruthy();
    const latestBot = store.product.stored('content', bot.id);
    deleteLibraryItem(store, 'content', bot.id, { expectedRevision: latestBot.revision });
    store.db.prepare('INSERT OR IGNORE INTO image_cleanup_candidates(hash) VALUES(?)').run(imgHash);
    const planAfterHide = planUnusedData(store.db);
    expect(planAfterHide.images).toContain(imgHash);
  });

  test('5. Zero-cost request preview computes prefixDiff against previous completed writing attempt and exposes it via chat_manage(preview)', async () => {
    const store = createStore();
    const { model } = setupMainModel(store);
    const ctx = makeMcpCtx(store);
    const bot = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '캐시 진단 작품',
      description: '',
      work: makeNativeWork({
        premiseMd: '변하지 않는 원래 전제 문장입니다.',
        worldMd: '고정된 세계관 배경입니다.',
      }),
    });
    const { chat } = createChat(store, { title: '캐시 비교 채팅', botId: bot.id });
    const s1 = store.transaction(() =>
      store.sources.createStandaloneInTransaction(chat.id, {
        text: '1장 도입부 원고입니다.',
        parentRevision: null,
      })
    );

    // Build baseline prefixFingerprint matching a completed previous writing attempt
    const profile = store.product.snapshot(chat.id, 'main', s1.id);
    const snap = await prepareNativeRisuRun(
      freezeReservationSnapshot(
        store,
        {
          chatId: chat.id,
          parentRevision: s1.id,
          settingsRevision: chat.settingsRevision,
          settings: chat.settings as any,
          request: '첫 번째 지시',
          history: store.history(s1.id),
          resources: store.product.resources(chat.id, profile),
          profile,
        },
        {
          purpose: 'preview-main',
          executionClock: () => {
            const iso = new Date().toISOString();
            return { iso, unix: Math.floor(Date.parse(iso) / 1000) };
          },
        }
      ),
      { preview: true }
    );
    const built = buildMainProviderRequest(snap);
    const target = profile.models.main!;
    const measured = measureProviderRequest(built.request, target);
    const baselineFp = buildPrefixFingerprint(
      target.connection.protocol,
      target.modelId,
      measured.body,
      built.request,
      measured.wireBlockMap
    );
    expect(baselineFp).not.toBeNull();

    const now = new Date().toISOString();
    store.db
      .prepare(
        `INSERT INTO attempts(
          id, chat_id, run_id, job_id, role, connection_id, model_id, status, request, started_at, usage_kind
        ) VALUES(?, ?, NULL, NULL, 'main', ?, ?, 'completed', ?, ?, 'writing')`
      )
      .run(
        'att-prev-writing-1',
        chat.id,
        target.connection.id,
        model.modelId,
        JSON.stringify({ prefixFingerprint: baselineFp }),
        now
      );

    // Preview with identical canon and same request -> identical prefix
    const samePreview = await inspectNextRequest(store, chat.id, '첫 번째 지시');
    expect(samePreview.preview.prefixDiff?.previousAttemptId).toBe('att-prev-writing-1');
    expect(samePreview.preview.prefixDiff?.diff.reason).toBe('identical');
    expect(samePreview.preview.prefixDiff?.diff.matchRatio).toBe(1);

    // Mutate Zone 2 canon (premiseMd) -> $0 preview flags exact divergence without any paid call
    const botEdit = readForEdit(store, 'content', bot.id);
    const updatedModel = structuredClone(botEdit) as Record<string, any>;
    delete updatedModel.id;
    delete updatedModel.revision;
    updatedModel.work.premiseMd = '완전히 새로 고친 전제 문장이라 프리픽스가 깨집니다.';
    saveResource(store, { kind: 'content', id: bot.id, model: updatedModel as any });

    const mcpPreview = (await executeAgentTool(
      'chat_manage',
      { action: 'preview', chatId: chat.id, request: '첫 번째 지시' },
      ctx
    )) as {
      preview: {
        prefixDiff?: {
          previousAttemptId: string;
          diff: { reason: string; divergedBlockId: string | null; matchRatio: number };
        };
      };
    };
    expect(mcpPreview.preview.prefixDiff?.previousAttemptId).toBe('att-prev-writing-1');
    expect(mcpPreview.preview.prefixDiff?.diff.reason).toBe('content-changed');
    expect(mcpPreview.preview.prefixDiff?.diff.divergedBlockId).toBeTruthy();
    expect(mcpPreview.preview.prefixDiff!.diff.matchRatio).toBeLessThan(1);
  });

  test('6. work_state_apply batch limit raised to 128 while rejecting 129+ operations', async () => {
    expect(WORK_STATE_MAX_MUTATIONS_PER_BATCH).toBe(128);
    const store = createStore();
    const ctx = makeMcpCtx(store);
    const bot = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '배치 상태 테스트',
      description: '',
      work: makeNativeWork({ premiseMd: '테스트' }),
    });
    const { chat } = createChat(store, { title: '대량 상태 갱신', botId: bot.id });

    const ops32 = Array.from({ length: 32 }, (_, i) => ({
      type: 'setState',
      key: `stat_${i}`,
      value: i,
    }));
    const res32 = (await executeAgentTool(
      'context_notes',
      { action: 'work_state_apply', chatId: chat.id, operations: ops32 },
      ctx
    )) as { changedState: boolean; workState: Record<string, unknown> };
    expect(res32.changedState).toBe(true);
    expect(res32.workState.stat_31).toBe(31);

    const ops129 = Array.from({ length: 129 }, (_, i) => ({
      type: 'setState',
      key: `over_${i}`,
      value: i,
    }));
    await expect(
      executeAgentTool(
        'context_notes',
        { action: 'work_state_apply', chatId: chat.id, operations: ops129 },
        ctx
      )
    ).rejects.toThrow();
  });
});
