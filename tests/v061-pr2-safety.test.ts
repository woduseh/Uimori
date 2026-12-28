import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { FastifyInstance } from 'fastify';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { formatCastReference } from '../web/features/story/narrative-labels.js';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { replayNarrativeLedger } from '../core/narrative-ledger.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { sha256Hex } from '../core/sha256.js';
import { createApp } from '../server/app.js';
import { readerDetail } from '../server/chat/reader.js';
import { deleteScenes, sceneDeletionImpact } from '../server/chat/scene-deletion.js';
import { rewindChatBranch, selectChatBranch } from '../server/chat/scene-tree.js';
import { editSource } from '../server/chat/source-editing.js';
import { previewNextRequest } from '../server/execution/request-preview.js';
import { executeMcpTool } from '../server/helper/mcp-tools.js';
import {
  createEntity,
  createEpistemic,
  createRelation,
  deleteEntity,
  readNarrativeGraph,
  updateEntity,
  updateEpistemic,
  updateRelation,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import {
  readPreviousResource,
  saveResource,
  undoResource,
} from '../server/library/resource-service.js';
import type { Store } from '../server/store.js';
import {
  diffEntityPatch,
  diffEpistemicPatch,
  diffRelationPatch,
  parseGraphConflictError,
  upsertGraphItem,
} from '../web/features/library/graph-edit-diff.js';
import {
  deriveRevealConfirmationItems,
  koreanObjectParticle,
  koreanSubjectParticle,
} from '../web/features/reader/scene-ledger-strip-model.js';
import { SceneNarrativeSection } from '../web/features/reader/SceneNarrativeSection.js';
import { RequestPreviewSemanticSection } from '../web/features/story/RequestPreviewSemanticSection.js';
import { ApiError } from '../web/lib/api.js';
import { queryKeys } from '../web/lib/query-client.js';
import { forgetChatStorage, forgetMissingChats, storageKeys } from '../web/lib/storage-keys.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource, createTestStore } from './fixtures/story.js';

const CANARY_TRUTH = 'CANARY_TRUTH_PR2_NEVER_IN_READER_RUN';
const dirs: string[] = [];
const stores: Store[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeStore(): Store {
  const store = createTestStore();
  stores.push(store);
  return store;
}

async function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-v061-pr2-'));
  dirs.push(dir);
  const app = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'test',
    testMode: true,
    updateCheck: false,
  });
  await app.ready();
  apps.push(app);
  return { app, store: app.store };
}

function seedWorkAndChat(store: Store) {
  const work = store.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: '안개 등대의 기록',
    description: 'PR 2 안전성 회귀 테스트 작품',
    work: {
      ...createEmptyNativeWork(),
      premiseMd: '초기 전제 v1',
    },
  }) as NativeWorkContent;
  const seoha = createEntity(store, work.id, {
    slug: 'seoha',
    kind: 'character',
    name: '서하',
    aliases: ['한 서하'],
    summaryMd: '초기 요약',
    sceneBriefMd: '초기 장면 상태',
    canonDetailMd: '초기 상세 설정',
    voiceProfile: {
      baselineMd: '차분한 존댓말',
      avoidanceMd: '과장된 감탄사 금지',
    },
  }).entity;
  const yujin = createEntity(store, work.id, {
    slug: 'yujin',
    kind: 'character',
    name: '유진',
    summaryMd: '기자',
  }).entity;
  const lighthouse = createEntity(store, work.id, {
    slug: 'lighthouse',
    kind: 'location',
    name: '안개 등대',
  }).entity;
  const relation = createRelation(store, work.id, {
    fromEntityId: seoha.id,
    toEntityId: yujin.id,
    relationKind: '동료',
    direction: 'mutual',
    summaryMd: '초기 관계 설명',
    voiceHintMd: '초기 어조 힌트',
    visibility: 'public',
  }).relation;
  const secret = createEpistemic(store, work.id, {
    slug: 'intercepted-letter',
    subjectEntityId: seoha.id,
    title: '가로챈 편지',
    truthMd: CANARY_TRUTH,
    revealConditionMd: '초기 공개 조건',
    disclosurePolicy: 'strict',
    defaultRevealed: false,
  }).epistemic;
  upsertEpistemicHolder(store, work.id, secret.id, seoha.id, { state: 'knows' });
  upsertEpistemicHolder(store, work.id, secret.id, yujin.id, { state: 'unaware' });
  const chat = createFixtureChat(store, 'PR 2 테스트 채팅', { botId: work.id });
  return { work, seoha, yujin, lighthouse, relation, secret, chat };
}

describe('v0.61 PR 2 — Part 1: Lightweight historyMeta & ancestry digest stability', () => {
  test('historyMeta matches full history 100% across branches and edits without loading prose text', () => {
    const store = makeStore();
    const { chat, seoha, yujin, secret } = seedWorkAndChat(store);

    const s1 = completedSource(store, chat.id, '장면 1: 초기 본문');
    const s2 = completedSource(store, chat.id, '장면 2: 갈래 A');
    const s3 = completedSource(store, chat.id, '장면 3: 갈래 A 끝');
    rewindChatBranch(store, chat.id, { toSourceId: s1.id });
    const s2b = completedSource(store, chat.id, '장면 2B: 다른 갈래');
    selectChatBranch(store, chat.id, { targetHeadRevision: s3.id });

    // Edit s2 twice to exercise latest source_edits hash resolution
    editSource(store, s2.id, { text: '장면 2: 1차 수정', expectedRevision: 0 });
    editSource(store, s2.id, { text: '장면 2: 2차 수정', expectedRevision: 1 });

    expect(store.historyMeta(null)).toEqual([]);

    const fullA = store.history(s3.id);
    const metaA = store.historyMeta(s3.id);
    expect(metaA.map((m) => m.revision)).toEqual(fullA.map((f) => f.revision));
    expect(metaA.map((m) => m.contentHash)).toEqual(
      fullA.map((f) => f.contentHash ?? sha256Hex(f.text))
    );
    expect(metaA.map((m) => m.parentRevision)).toEqual([null, s1.id, s2.id]);

    const fullB = store.history(s2b.id);
    const metaB = store.historyMeta(s2b.id);
    expect(metaB.map((m) => ({ revision: m.revision, contentHash: m.contentHash }))).toEqual(
      fullB.map((f) => ({
        revision: f.revision,
        contentHash: f.contentHash ?? sha256Hex(f.text),
      }))
    );

    // Seed confirmed + proposed + root events across branches
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: null,
      kind: 'fact',
      op: 'assert',
      claimId: 'root-fact',
      payload: { kind: 'fact', factType: 'world', textMd: '항구에 안개가 짙다.' },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'fact-s1',
      payload: { kind: 'fact', factType: 'event', textMd: '서하가 등대에 도착했다.' },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s2.id,
      kind: 'epistemic',
      op: 'assert',
      claimId: 'ep-s2',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: yujin.id,
        state: 'suspects',
      },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s3.id,
      kind: 'fact',
      op: 'assert',
      status: 'confirmed',
      claimId: 'conf-s3',
      payload: {
        kind: 'fact',
        factType: 'status',
        textMd: '확정 상태 이벤트',
        subjectEntityId: seoha.id,
      },
    });
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s2b.id,
      kind: 'fact',
      op: 'assert',
      claimId: 'branch-b-only',
      payload: { kind: 'fact', factType: 'event', textMd: '다른 갈래 전용 사건' },
    });

    // Spy to guarantee readReplayedState NEVER calls store.history and calls historyMeta ONCE
    const historySpy = vi.spyOn(store, 'history');
    const sourceHistorySpy = vi.spyOn(store.sources, 'history');
    const historyMetaSpy = vi.spyOn(store, 'historyMeta');

    const replayed = store.narrativeLedger.readReplayedState(chat.id, s3.id);

    expect(historySpy).not.toHaveBeenCalled();
    expect(sourceHistorySpy).not.toHaveBeenCalled();
    expect(historyMetaSpy).toHaveBeenCalledTimes(1);

    // Verify 100% equivalence against manual replay from full store.history()
    historySpy.mockRestore();
    sourceHistorySpy.mockRestore();
    const expectedAncestry = store.history(s3.id).map((s) => ({
      revision: s.revision,
      contentHash: s.contentHash ?? sha256Hex(s.text),
    }));
    const graph = readNarrativeGraph(store.db, chat.botId);
    const manualState = replayNarrativeLedger(
      { epistemics: graph.epistemics },
      expectedAncestry,
      replayed.events
    );
    expect(replayed.state).toEqual(manualState);

    // Missing source throws 404 just like history()
    expect(() => store.historyMeta('missing-source-id')).toThrowError(/Source not found/u);
  });

  test('readAncestryDigest tracks confirmed events and reverts cleanly on deletion', () => {
    const store = makeStore();
    const { chat } = seedWorkAndChat(store);
    const s1 = completedSource(store, chat.id, '장면 1');

    expect(store.narrativeLedger.readAncestryDigest(chat.id, s1.id)).toBe('');

    const ev1 = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      status: 'confirmed',
      payload: { kind: 'fact', factType: 'event', textMd: '확정 사건 1' },
    });
    const digest1 = store.narrativeLedger.readAncestryDigest(chat.id, s1.id);
    expect(digest1).not.toBe('');

    const ev2 = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      status: 'confirmed',
      payload: { kind: 'fact', factType: 'event', textMd: '확정 사건 2' },
    });
    expect(store.narrativeLedger.readAncestryDigest(chat.id, s1.id)).not.toBe(digest1);
    store.narrativeLedger.deleteEvent(chat.id, ev2.id);
    expect(store.narrativeLedger.readAncestryDigest(chat.id, s1.id)).toBe(digest1);
    store.narrativeLedger.deleteEvent(chat.id, ev1.id);
    expect(store.narrativeLedger.readAncestryDigest(chat.id, s1.id)).toBe('');
  });
});

describe('v0.61 PR 2 — Part 2: Confirmed ledger staleness, scene deletion reanchoring, and default status', () => {
  test('stale confirmed events are flagged in staleAuthorEventIds when source prose is edited', () => {
    const store = makeStore();
    const { chat, secret, yujin } = seedWorkAndChat(store);
    const s1 = completedSource(store, chat.id, '장면 1: 서하가 편지의 진실을 털어놓았다.');

    const ev = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'epistemic',
      op: 'assert',
      origin: 'author',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: yujin.id,
        state: 'knows',
      },
    });
    expect(
      store.narrativeLedger.readReplayedState(chat.id).state.staleAuthorEventIds
    ).not.toContain(ev.id);

    editSource(store, s1.id, {
      text: '장면 1: 서하는 끝내 입을 다물었다.',
      expectedRevision: 0,
    });
    expect(store.narrativeLedger.readReplayedState(chat.id).state.staleAuthorEventIds).toContain(
      ev.id
    );
  });

  test('deleting a scene (scope=only) reanchors confirmed events onto surviving child scene', async () => {
    const store = makeStore();
    const { chat } = seedWorkAndChat(store);
    completedSource(store, chat.id, '장면 1');
    const s2 = completedSource(store, chat.id, '장면 2 (삭제 대상)');
    const s3 = completedSource(store, chat.id, '장면 3 (자식)');

    const confirmedOnS2 = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s2.id,
      kind: 'fact',
      op: 'assert',
      status: 'confirmed',
      claimId: 'confirmed-s2',
      payload: { kind: 'fact', factType: 'event', textMd: '확정 사건 (이관 대상)' },
    });

    const impact = sceneDeletionImpact(store, chat.id, s2.id);
    await deleteScenes(store, chat.id, s2.id, {
      ...impact.request,
      scope: 'only',
      idempotencyKey: 'delete-s2-only-pr2',
    });

    const s3Events = store.narrativeLedger.listSourceEvents(chat.id, s3.id);
    expect(s3Events).toHaveLength(1);
    expect(s3Events[0]!.claimId).toBe(confirmedOnS2.claimId);
    expect(s3Events[0]!.status).toBe('confirmed');
    expect(s3Events[0]!.origin).toBe('reanchored');
  });

  test('MCP/helper and author HTTP ledger_write default to status=confirmed', async () => {
    const { app, store } = await makeApp();
    const { chat } = seedWorkAndChat(store);
    const s1 = completedSource(store, chat.id, '장면 1');

    const mcpStoreEvent = store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'fact',
      op: 'assert',
      origin: 'mcp',
      payload: { kind: 'fact', factType: 'event', textMd: 'MCP 직접 호출 기본값' },
    });
    expect(mcpStoreEvent.status).toBe('confirmed');

    const mcpDefault = await executeMcpTool(
      'context_notes',
      {
        action: 'ledger_write',
        chatId: chat.id,
        kind: 'fact',
        op: 'assert',
        payload: { kind: 'fact', factType: 'event', textMd: 'MCP 도구 기본값' },
      },
      {
        store,
        signal: new AbortController().signal,
        chatChanged: () => {},
        chatDeleted: () => {},
        sceneChanged: () => {},
      }
    );
    expect(mcpDefault.isError).not.toBe(true);
    const defaultParsed = JSON.parse((mcpDefault.content[0] as { text: string }).text);
    expect(defaultParsed.event.status).toBe('confirmed');

    const authorRes = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/narrative-ledger/events`,
      payload: {
        sourceId: s1.id,
        kind: 'fact',
        op: 'assert',
        payload: { kind: 'fact', factType: 'event', textMd: '작가 직접 추가' },
      },
    });
    expect(authorRes.statusCode, authorRes.body).toBe(200);
    expect(authorRes.json().event.status).toBe('confirmed');
  });
});

describe('v0.61 PR 2 — Part 3: Dirty-field PATCH, conflict auto-merge/409, and work restore alignment', () => {
  test('dirty-field diff helpers emit only modified fields and matching baselines', () => {
    const store = makeStore();
    const { seoha, relation, secret } = seedWorkAndChat(store);

    const entityDiff = diffEntityPatch(seoha, {
      slug: seoha.slug,
      kind: seoha.kind,
      name: seoha.name,
      aliases: [...seoha.aliases],
      summaryMd: seoha.summaryMd,
      sceneBriefMd: seoha.sceneBriefMd,
      canonDetailMd: '수정된 상세 설정',
      voiceProfile: { ...seoha.voiceProfile },
      projection: { ...seoha.projection },
      archived: seoha.archived,
    });
    expect(entityDiff.dirtyKeys).toEqual(['canonDetailMd']);
    expect(entityDiff.patch).toEqual({ canonDetailMd: '수정된 상세 설정' });
    expect(entityDiff.baseFields).toEqual({ canonDetailMd: '초기 상세 설정' });

    const relDiff = diffRelationPatch(relation, {
      fromEntityId: relation.fromEntityId,
      toEntityId: relation.toEntityId,
      relationKind: relation.relationKind,
      direction: relation.direction,
      summaryMd: '수정된 관계 설명',
      voiceHintMd: relation.voiceHintMd,
      visibility: relation.visibility,
      epistemicId: relation.epistemicId,
    });
    expect(relDiff.dirtyKeys).toEqual(['summaryMd']);
    expect(relDiff.patch).toEqual({ summaryMd: '수정된 관계 설명' });
    expect(relDiff.baseFields).toEqual({ summaryMd: '초기 관계 설명' });

    const epDiff = diffEpistemicPatch(secret, {
      slug: secret.slug,
      subjectEntityId: secret.subjectEntityId,
      title: secret.title,
      truthMd: secret.truthMd,
      revealConditionMd: '수정된 공개 조건',
      disclosurePolicy: secret.disclosurePolicy,
      defaultRevealed: secret.defaultRevealed,
    });
    expect(epDiff.dirtyKeys).toEqual(['revealConditionMd']);
    expect(epDiff.patch).toEqual({ revealConditionMd: '수정된 공개 조건' });
    expect(epDiff.baseFields).toEqual({ revealConditionMd: '초기 공개 조건' });
  });

  test('entity, relation, and epistemic PATCH auto-merge disjoint fields and return 409 + latest on same-field conflict', async () => {
    const { app, store } = await makeApp();
    const { work, seoha, relation, secret } = seedWorkAndChat(store);

    // 1. Entity: Tab A updates summaryMd, Tab B updates canonDetailMd -> auto-merge (200)
    const tabAEntity = await app.inject({
      method: 'PATCH',
      url: `/api/content/${work.id}/narrative-entities/${seoha.id}`,
      payload: {
        summaryMd: '탭 A 요약',
        expectedUpdatedAt: seoha.updatedAt,
        baseFields: { summaryMd: seoha.summaryMd },
      },
    });
    expect(tabAEntity.statusCode, tabAEntity.body).toBe(200);
    const afterTabA = tabAEntity.json().entity;
    expect(afterTabA.updatedAt).not.toBe(seoha.updatedAt);

    const tabBEntityMerge = await app.inject({
      method: 'PATCH',
      url: `/api/content/${work.id}/narrative-entities/${seoha.id}`,
      payload: {
        canonDetailMd: '탭 B 상세 설정',
        expectedUpdatedAt: seoha.updatedAt,
        baseFields: { canonDetailMd: seoha.canonDetailMd },
      },
    });
    expect(tabBEntityMerge.statusCode, tabBEntityMerge.body).toBe(200);
    const mergedEntity = tabBEntityMerge.json().entity;
    expect(mergedEntity.summaryMd).toBe('탭 A 요약');
    expect(mergedEntity.canonDetailMd).toBe('탭 B 상세 설정');

    // Entity voiceProfile sub-field auto-merge (baselineMd vs avoidanceMd)
    const vpA = updateEntity(store, work.id, seoha.id, {
      voiceProfile: { ...mergedEntity.voiceProfile, baselineMd: '탭 A 말투' },
      expectedUpdatedAt: mergedEntity.updatedAt,
      baseFields: { voiceProfile: mergedEntity.voiceProfile },
    }).entity;
    const vpB = updateEntity(store, work.id, seoha.id, {
      voiceProfile: { ...mergedEntity.voiceProfile, avoidanceMd: '탭 B 회피 표현' },
      expectedUpdatedAt: mergedEntity.updatedAt,
      baseFields: { voiceProfile: mergedEntity.voiceProfile },
    }).entity;
    expect(vpB.voiceProfile.baselineMd).toBe('탭 A 말투');
    expect(vpB.voiceProfile.avoidanceMd).toBe('탭 B 회피 표현');
    expect(vpA.updatedAt).not.toBe(vpB.updatedAt);

    // Entity: same-field conflict -> HTTP 409 NARRATIVE_GRAPH_CONFLICT with latest server state
    const tabCConflict = await app.inject({
      method: 'PATCH',
      url: `/api/content/${work.id}/narrative-entities/${seoha.id}`,
      payload: {
        canonDetailMd: '탭 C 충돌 상세',
        expectedUpdatedAt: seoha.updatedAt,
        baseFields: { canonDetailMd: seoha.canonDetailMd },
      },
    });
    expect(tabCConflict.statusCode).toBe(409);
    const conflictBody = tabCConflict.json();
    expect(conflictBody.code).toBe('NARRATIVE_GRAPH_CONFLICT');
    expect(conflictBody.params.kind).toBe('entity');
    expect(conflictBody.params.conflictingFields).toEqual(['canonDetailMd']);
    expect(conflictBody.params.latest.canonDetailMd).toBe('탭 B 상세 설정');
    expect(conflictBody.params.latest.updatedAt).toBe(vpB.updatedAt);

    // Client parser handles the 409 wire payload cleanly
    const parsedClientConflict = parseGraphConflictError<{ canonDetailMd: string }>(
      new ApiError('conflict', 409, conflictBody.code, conflictBody.params),
      'entity'
    );
    expect(parsedClientConflict?.conflictingFields).toEqual(['canonDetailMd']);
    expect(parsedClientConflict?.latest.canonDetailMd).toBe('탭 B 상세 설정');

    // Retrying with latest updatedAt resolves cleanly
    const resolvedEntity = await app.inject({
      method: 'PATCH',
      url: `/api/content/${work.id}/narrative-entities/${seoha.id}`,
      payload: {
        canonDetailMd: '탭 B + 탭 C 병합본',
        expectedUpdatedAt: conflictBody.params.latest.updatedAt,
        baseFields: { canonDetailMd: conflictBody.params.latest.canonDetailMd },
      },
    });
    expect(resolvedEntity.statusCode, resolvedEntity.body).toBe(200);
    expect(resolvedEntity.json().entity.canonDetailMd).toBe('탭 B + 탭 C 병합본');

    // 2. Relation: disjoint auto-merge + same-field 409
    const relA = updateRelation(store, work.id, relation.id, {
      summaryMd: '관계 요약 A',
      expectedUpdatedAt: relation.updatedAt,
      baseFields: { summaryMd: relation.summaryMd },
    }).relation;
    const relB = updateRelation(store, work.id, relation.id, {
      voiceHintMd: '어조 힌트 B',
      expectedUpdatedAt: relation.updatedAt,
      baseFields: { voiceHintMd: relation.voiceHintMd },
    }).relation;
    expect(relB.summaryMd).toBe('관계 요약 A');
    expect(relB.voiceHintMd).toBe('어조 힌트 B');
    expect(relA.updatedAt).not.toBe(relB.updatedAt);

    const relConflict = await app.inject({
      method: 'PATCH',
      url: `/api/content/${work.id}/narrative-relations/${relation.id}`,
      payload: {
        summaryMd: '충돌 관계 요약',
        expectedUpdatedAt: relation.updatedAt,
        baseFields: { summaryMd: relation.summaryMd },
      },
    });
    expect(relConflict.statusCode).toBe(409);
    expect(relConflict.json().code).toBe('NARRATIVE_GRAPH_CONFLICT');
    expect(relConflict.json().params.kind).toBe('relation');
    expect(relConflict.json().params.conflictingFields).toEqual(['summaryMd']);
    expect(relConflict.json().params.latest.summaryMd).toBe('관계 요약 A');

    // 3. Epistemic: disjoint auto-merge + same-field 409 (with holders preserved in latest)
    const epA = updateEpistemic(store, work.id, secret.id, {
      truthMd: '진실 수정 A',
      expectedUpdatedAt: secret.updatedAt,
      baseFields: { truthMd: secret.truthMd },
    }).epistemic;
    const epB = updateEpistemic(store, work.id, secret.id, {
      revealConditionMd: '공개 조건 B',
      expectedUpdatedAt: secret.updatedAt,
      baseFields: { revealConditionMd: secret.revealConditionMd },
    }).epistemic;
    expect(epB.truthMd).toBe('진실 수정 A');
    expect(epB.revealConditionMd).toBe('공개 조건 B');
    expect(epA.updatedAt).not.toBe(epB.updatedAt);

    const epConflict = await app.inject({
      method: 'PATCH',
      url: `/api/content/${work.id}/narrative-epistemics/${secret.id}`,
      payload: {
        truthMd: '충돌 진실 C',
        expectedUpdatedAt: secret.updatedAt,
        baseFields: { truthMd: secret.truthMd },
      },
    });
    expect(epConflict.statusCode).toBe(409);
    const epConflictJson = epConflict.json();
    expect(epConflictJson.code).toBe('NARRATIVE_GRAPH_CONFLICT');
    expect(epConflictJson.params.kind).toBe('epistemic');
    expect(epConflictJson.params.conflictingFields).toEqual(['truthMd']);
    expect(epConflictJson.params.latest.truthMd).toBe('진실 수정 A');
    expect(epConflictJson.params.latest.holders).toHaveLength(2);
  });

  test('saving work body then editing entity/relation/epistemic or deleting referenced entity preserves safe work body restore', () => {
    const store = makeStore();
    const { work, seoha, yujin, relation, secret } = seedWorkAndChat(store);

    const currentBeforeSave = store.product.stored('content', work.id) as NativeWorkContent;
    const savedV2 = saveResource(store, {
      kind: 'content',
      id: work.id,
      expectedRevision: currentBeforeSave.revision,
      model: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: currentBeforeSave.title,
        description: currentBeforeSave.description,
        work: {
          ...currentBeforeSave.work,
          premiseMd: '수정된 전제 v2',
          defaultCastIds: [seoha.id, yujin.id],
        },
      },
    });

    // Mutate entity, relation, and secret AFTER saving work body — each bumps content revision!
    const revAfterEntity = updateEntity(store, work.id, seoha.id, {
      summaryMd: '인물 수정 후에도 복원 가능해야 함',
    }).contentRevision;
    const revAfterRelation = updateRelation(store, work.id, relation.id, {
      summaryMd: '관계 수정 후에도 복원 가능해야 함',
    }).contentRevision;
    const revAfterSecret = updateEpistemic(store, work.id, secret.id, {
      revealConditionMd: '비밀 수정 후에도 복원 가능해야 함',
    }).contentRevision;

    expect(revAfterEntity).toBe(savedV2.saved.revision + 1);
    expect(revAfterRelation).toBe(savedV2.saved.revision + 2);
    expect(revAfterSecret).toBe(savedV2.saved.revision + 3);

    // readPreviousResource stays aligned with current revision (each graph mutation records an atomic work+graph checkpoint)
    const prev = readPreviousResource(store, 'content', work.id);
    expect(prev.savedRevision).toBe(revAfterSecret);
    expect(prev).toMatchObject({ graphChanges: ['epistemics'] });

    // Step-by-step atomic undo restores secret -> relation -> entity -> work body cleanly!
    const undoSecret = undoResource(store, 'content', work.id, revAfterSecret);
    expect(Object.hasOwn(undoSecret, 'graphNotUndone')).toBe(false);
    expect(
      readNarrativeGraph(store.db, work.id).epistemics.find((e) => e.id === secret.id)
        ?.revealConditionMd
    ).not.toBe('비밀 수정 후에도 복원 가능해야 함');

    expect(readPreviousResource(store, 'content', work.id)).toMatchObject({
      graphChanges: ['relations'],
    });
    const undoRel = undoResource(store, 'content', work.id, undoSecret.saved.revision);
    expect(
      readNarrativeGraph(store.db, work.id).relations.find((r) => r.id === relation.id)?.summaryMd
    ).not.toBe('관계 수정 후에도 복원 가능해야 함');

    expect(readPreviousResource(store, 'content', work.id)).toMatchObject({
      graphChanges: ['entities'],
    });
    const undoEnt = undoResource(store, 'content', work.id, undoRel.saved.revision);
    expect(
      readNarrativeGraph(store.db, work.id).entities.find((e) => e.id === seoha.id)?.summaryMd
    ).not.toBe('인물 수정 후에도 복원 가능해야 함');

    expect(readPreviousResource(store, 'content', work.id)).not.toHaveProperty('graphChanges');
    const undone = undoResource(store, 'content', work.id, undoEnt.saved.revision);
    expect(Object.hasOwn(undone, 'graphNotUndone')).toBe(false);
    expect((undone.saved as NativeWorkContent).work.premiseMd).toBe('초기 전제 v1');

    // Now test deleting an entity referenced by defaultCastIds: undoing the delete atomically restores BOTH the entity and defaultCastIds!
    const revBeforeV3 = undone.saved.revision;
    const savedV3 = saveResource(store, {
      kind: 'content',
      id: work.id,
      expectedRevision: revBeforeV3,
      model: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: work.title,
        description: work.description,
        work: {
          ...(undone.saved as NativeWorkContent).work,
          premiseMd: '전제 v3',
          defaultCastIds: [seoha.id, yujin.id],
        },
      },
    });
    const savedV4 = saveResource(store, {
      kind: 'content',
      id: work.id,
      expectedRevision: savedV3.saved.revision,
      model: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: work.title,
        description: work.description,
        work: {
          ...(savedV3.saved as NativeWorkContent).work,
          premiseMd: '전제 v4',
          defaultCastIds: [seoha.id, yujin.id],
        },
      },
    });
    const delRes = deleteEntity(store, work.id, yujin.id);
    expect(delRes.contentRevision).toBe(savedV4.saved.revision + 1);
    const undoneAfterDelete = undoResource(store, 'content', work.id, delRes.contentRevision);
    const restoredWork = (undoneAfterDelete.saved as NativeWorkContent).work;
    expect(restoredWork.premiseMd).toBe('전제 v4');
    expect(restoredWork.defaultCastIds).toEqual([seoha.id, yujin.id]);
    expect(readNarrativeGraph(store.db, work.id).entities.some((e) => e.id === yujin.id)).toBe(
      true
    );

    // Genuine external body mutation outside saveResource must STILL trigger 409 REVISION_CONFLICT
    const afterRestore = undoneAfterDelete.saved as NativeWorkContent;
    const savedV5 = saveResource(store, {
      kind: 'content',
      id: work.id,
      expectedRevision: afterRestore.revision,
      model: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: afterRestore.title,
        description: afterRestore.description,
        work: { ...afterRestore.work, premiseMd: '전제 v5' },
      },
    });
    const externalBypass = store.product.content(
      {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: '외부 직접 저장',
        description: afterRestore.description,
        work: { ...(savedV5.saved as NativeWorkContent).work, premiseMd: '외부 수정' },
        expectedRevision: savedV5.saved.revision,
      },
      work.id
    );
    expect(() => undoResource(store, 'content', work.id, externalBypass.revision)).toThrowError(
      /REVISION_CONFLICT/u
    );
  });
});

describe('v0.61 PR 2 — Part 4: Zero-cost post-turn revealAuthorization confirmation strip', () => {
  test('request preview counts characters and locations as references without assuming presence', async () => {
    const store = makeStore();
    const { chat } = seedWorkAndChat(store);
    const preview = await previewNextRequest(store, chat.id, '유진과 안개 등대를 조사한다.');
    const previewHtml = renderToStaticMarkup(
      createElement(RequestPreviewSemanticSection, { preview })
    );
    expect(preview.narrative?.activeCast?.map(({ name, role }) => [name, role])).toEqual([
      ['유진', 'reference'],
      ['안개 등대', 'reference'],
    ]);
    expect(previewHtml).toContain('관련 인물과 설정 자동 선택');
    expect(previewHtml).toContain('이번 장면 참고 2건');
    expect(previewHtml).toContain('참고한 인물과 설정');
    expect(previewHtml).toContain('안개 등대');
    expect(previewHtml).not.toMatch(/T\d|undefined|함께 있음/);
    expect(previewHtml).not.toContain(CANARY_TRUTH);
  });

  test('saved receipts retain mentions and render retired roles as plain names without tier codes', () => {
    const store = makeStore();
    const { work, chat, seoha, yujin, lighthouse } = seedWorkAndChat(store);
    const client = new QueryClient();
    client.setQueryData(queryKeys.narrativeGraph(work.id), readNarrativeGraph(store.db, work.id));
    const savedHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(SceneNarrativeSection, {
          chatId: chat.id,
          sourceEvents: [],
          receipt: {
            version: 1,
            contentId: work.id,
            ledgerDigest: '',
            ledgerEventCount: 0,
            frameRevision: 1,
            authorizedSecretIds: [],
            cast: [
              {
                entityId: seoha.id,
                role: 'mentioned',
                tiers: [0, 1],
                reasons: ['current-input-mentioned'],
              },
              { entityId: yujin.id, role: 'focal', reasons: ['author-focal'] },
              { entityId: lighthouse.id, role: 'reference', reasons: ['request'] },
            ],
          },
        })
      )
    );
    client.clear();
    expect(savedHtml).toContain('서하 (언급)');
    expect(formatCastReference('서하', 'remote')).toBe('서하');
    expect(savedHtml).toContain('유진 (초점)');
    expect(savedHtml).toContain('참고한 인물과 설정');
    expect(savedHtml).toContain('안개 등대');
    expect(savedHtml).not.toMatch(/T\d|undefined|등장 인물/);
    expect(savedHtml).not.toContain(CANARY_TRUTH);
  });

  test('references do not establish recipients and an explicit list never falls back to other characters', () => {
    const store = makeStore();
    const { work, seoha, yujin, lighthouse, secret } = seedWorkAndChat(store);
    const graph = readNarrativeGraph(store.db, work.id);
    const choices = (
      cast: Parameters<typeof deriveRevealConfirmationItems>[0]['cast'],
      intendedRecipients?: string[]
    ) =>
      deriveRevealConfirmationItems({
        sourceId: 'scene',
        revealAuthorizations: [
          { secretId: secret.id, intendedRecipients, scope: 'next-generation' },
        ],
        cast,
        entities: graph.entities,
        epistemics: graph.epistemics,
        ledgerEvents: [],
        replayedState: null,
        dismissedKeys: new Set(),
      }).map((item) => item.holderEntityId);
    const references = [
      { entityId: yujin.id, role: 'reference' },
      { entityId: lighthouse.id, role: 'reference' },
    ] as const;
    expect(choices(references)).toEqual(choices([]));
    expect(choices(references).sort()).toEqual([seoha.id, yujin.id].sort());
    for (const role of ['present', 'focal'] as const) {
      const withParticipant = [...references, { entityId: seoha.id, role }];
      expect(choices(withParticipant)).toEqual([seoha.id]);
      expect(choices(withParticipant, [yujin.id])).toEqual([yujin.id]);
      expect(choices(withParticipant, ['deleted'])).toEqual([]);
      expect(choices(withParticipant, [])).toEqual([]);
    }
  });

  test('readerDetail exposes minimal revealAuthorizations receipt without leaking secret truth_md', () => {
    const store = makeStore();
    const { chat, seoha, yujin, secret } = seedWorkAndChat(store);

    const s1 = completedSource(store, chat.id, '일반 장면 (공개 허가 없음)');
    const s2 = completedSource(store, chat.id, '서하가 유진에게 편지를 건넸다.');
    // Persist realistic NarrativeReceipt on s2's completed run
    const run2Row = store.db.prepare('SELECT snapshot FROM runs WHERE id=?').get(s2.runId) as {
      snapshot: string;
    };
    const run2Snap = JSON.parse(run2Row.snapshot);
    run2Snap.narrativeReceipt = {
      version: 1,
      contentId: chat.botId,
      contentRevision: 1,
      ledgerDigest: '',
      ledgerEventCount: 0,
      frameRevision: 1,
      consumedDirection: {
        revealAuthorizations: [
          {
            secretId: secret.id,
            intendedRecipients: [yujin.id],
            scope: 'next-generation',
          },
        ],
      },
      authorizedSecretIds: [secret.id],
      cast: [
        { entityId: seoha.id, role: 'present', tiers: [1], reasons: ['mention'] },
        { entityId: yujin.id, role: 'focal', tiers: [1], reasons: ['focal'] },
      ],
    };
    store.db
      .prepare('UPDATE runs SET snapshot=? WHERE id=?')
      .run(JSON.stringify(run2Snap), s2.runId);

    const detail = readerDetail(store, chat.id, {});
    const serialized = JSON.stringify(detail);
    expect(serialized).not.toContain(CANARY_TRUTH);

    const r1 = detail.runs.find((r) => r.id === s1.runId);
    const r2 = detail.runs.find((r) => r.id === s2.runId);
    expect(r1?.snapshot.narrativeReceipt).toBeUndefined();
    expect(r2?.snapshot.narrativeReceipt?.consumedDirection?.revealAuthorizations).toEqual([
      {
        secretId: secret.id,
        intendedRecipients: [yujin.id],
        scope: 'next-generation',
      },
    ]);
    expect(r2?.snapshot.narrativeReceipt?.cast).toEqual([
      { entityId: seoha.id, role: 'present' },
      { entityId: yujin.id, role: 'focal' },
    ]);
  });

  test('deriveRevealConfirmationItems handles particles, explicit & cast recipients, already-recorded events, and dismissals', () => {
    const store = makeStore();
    const { work, chat, seoha, yujin, secret } = seedWorkAndChat(store);
    const s1 = completedSource(store, chat.id, '장면 1');
    const graph = readNarrativeGraph(store.db, work.id);

    // Korean particles
    expect(koreanSubjectParticle('서하')).toBe('가');
    expect(koreanSubjectParticle('유진')).toBe('이');
    expect(koreanSubjectParticle('Mira')).toBe('이(가)');
    expect(koreanObjectParticle('가로챈 편지')).toBe('를');
    expect(koreanObjectParticle('숨겨진 비밀')).toBe('을');

    const baseLedger = store.narrativeLedger.readReplayedState(chat.id, s1.id);

    // Explicit recipient generates 1 item
    const explicitItems = deriveRevealConfirmationItems({
      sourceId: s1.id,
      revealAuthorizations: [
        { secretId: secret.id, intendedRecipients: [yujin.id], scope: 'next-generation' },
      ],
      cast: [
        { entityId: seoha.id, role: 'present' },
        { entityId: yujin.id, role: 'focal' },
      ],
      entities: graph.entities,
      epistemics: graph.epistemics,
      ledgerEvents: baseLedger.events,
      replayedState: baseLedger.state,
      dismissedKeys: new Set(),
    });
    expect(explicitItems).toHaveLength(1);
    expect(explicitItems[0]).toMatchObject({
      kind: 'reveal-confirmation',
      secretId: secret.id,
      holderEntityId: yujin.id,
      holderName: '유진',
      secretTitle: '가로챈 편지',
    });

    // Unscoped reveal uses active cast and skips seoha (who already 'knows' in baseline)
    const unscopedItems = deriveRevealConfirmationItems({
      sourceId: s1.id,
      revealAuthorizations: [{ secretId: secret.id, scope: 'next-generation' }],
      cast: [
        { entityId: seoha.id, role: 'present' },
        { entityId: yujin.id, role: 'focal' },
      ],
      entities: graph.entities,
      epistemics: graph.epistemics,
      ledgerEvents: baseLedger.events,
      replayedState: baseLedger.state,
      dismissedKeys: new Set(),
    });
    expect(unscopedItems.map((i) => i.holderEntityId)).toEqual([yujin.id]);

    // Dismissed key hides the chip cleanly
    const afterDismiss = deriveRevealConfirmationItems({
      sourceId: s1.id,
      revealAuthorizations: [
        { secretId: secret.id, intendedRecipients: [yujin.id], scope: 'next-generation' },
      ],
      entities: graph.entities,
      epistemics: graph.epistemics,
      ledgerEvents: baseLedger.events,
      replayedState: baseLedger.state,
      dismissedKeys: new Set([`${secret.id}:${yujin.id}`]),
    });
    expect(afterDismiss).toHaveLength(0);

    // Recording confirmed epistemic event on s1 hides the chip automatically
    store.narrativeLedger.appendEvent(chat.id, {
      sourceId: s1.id,
      kind: 'epistemic',
      op: 'assert',
      status: 'confirmed',
      payload: {
        kind: 'epistemic',
        epistemicId: secret.id,
        holderEntityId: yujin.id,
        state: 'knows',
      },
    });
    const afterRecord = store.narrativeLedger.readReplayedState(chat.id, s1.id);
    const itemsAfterRecord = deriveRevealConfirmationItems({
      sourceId: s1.id,
      revealAuthorizations: [
        { secretId: secret.id, intendedRecipients: [yujin.id], scope: 'next-generation' },
      ],
      entities: graph.entities,
      epistemics: graph.epistemics,
      ledgerEvents: afterRecord.events,
      replayedState: afterRecord.state,
      dismissedKeys: new Set(),
    });
    expect(itemsAfterRecord).toHaveLength(0);
  });

  test('storageKeys.dismissedRevealChips is cleaned up by forgetChatStorage and forgetMissingChats', () => {
    const store = new Map<string, string>();
    const fakeStorage = {
      get length() {
        return store.size;
      },
      key(i: number) {
        return [...store.keys()][i] ?? null;
      },
      getItem(k: string) {
        return store.get(k) ?? null;
      },
      setItem(k: string, v: string) {
        store.set(k, v);
      },
      removeItem(k: string) {
        store.delete(k);
      },
      clear() {
        store.clear();
      },
    };
    vi.stubGlobal('localStorage', fakeStorage);
    vi.stubGlobal('sessionStorage', fakeStorage);

    const keyA = storageKeys.dismissedRevealChips('chat-a', 'src-1');
    const keyB = storageKeys.dismissedRevealChips('chat-b', 'src-2');
    const keyC = storageKeys.dismissedRevealChips('chat-c', 'src-3');
    fakeStorage.setItem(keyA, '["sec:h1"]');
    fakeStorage.setItem(keyB, '["sec:h2"]');
    fakeStorage.setItem(keyC, '["sec:h3"]');

    forgetChatStorage('chat-a');
    expect(fakeStorage.getItem(keyA)).toBeNull();
    expect(fakeStorage.getItem(keyB)).toBe('["sec:h2"]');

    forgetMissingChats(new Set(['chat-b']));
    expect(fakeStorage.getItem(keyB)).toBe('["sec:h2"]');
    expect(fakeStorage.getItem(keyC)).toBeNull();
  });

  test('storageKeys.dismissedWorkControlsBanner is cleaned up by forgetChatStorage and forgetMissingChats', () => {
    const store = new Map<string, string>();
    const fakeStorage = {
      get length() {
        return store.size;
      },
      key(i: number) {
        return [...store.keys()][i] ?? null;
      },
      getItem(k: string) {
        return store.get(k) ?? null;
      },
      setItem(k: string, v: string) {
        store.set(k, v);
      },
      removeItem(k: string) {
        store.delete(k);
      },
      clear() {
        store.clear();
      },
    };
    vi.stubGlobal('localStorage', fakeStorage);
    vi.stubGlobal('sessionStorage', fakeStorage);

    const keyA = storageKeys.dismissedWorkControlsBanner('chat-a');
    const keyB = storageKeys.dismissedWorkControlsBanner('chat-b');
    const keyC = storageKeys.dismissedWorkControlsBanner('chat-c');
    fakeStorage.setItem(keyA, '1');
    fakeStorage.setItem(keyB, '1');
    fakeStorage.setItem(keyC, '1');

    forgetChatStorage('chat-a');
    expect(fakeStorage.getItem(keyA)).toBeNull();
    expect(fakeStorage.getItem(keyB)).toBe('1');

    forgetMissingChats(new Set(['chat-b']));
    expect(fakeStorage.getItem(keyB)).toBe('1');
    expect(fakeStorage.getItem(keyC)).toBeNull();
  });

  test('upsertGraphItem appends new items and replaces existing items in place without duplicating ids', () => {
    const initial = [
      { id: 'ent-1', name: '서하', rev: 1 },
      { id: 'ent-2', name: '유진', rev: 1 },
    ];
    expect(upsertGraphItem(initial, { id: 'ent-3', name: '도윤', rev: 1 })).toEqual([
      { id: 'ent-1', name: '서하', rev: 1 },
      { id: 'ent-2', name: '유진', rev: 1 },
      { id: 'ent-3', name: '도윤', rev: 1 },
    ]);
    // Simulates an SSE/background refetch arriving before patchGraph runs after createEntity
    expect(upsertGraphItem(initial, { id: 'ent-2', name: '유진 (최신)', rev: 2 })).toEqual([
      { id: 'ent-1', name: '서하', rev: 1 },
      { id: 'ent-2', name: '유진 (최신)', rev: 2 },
    ]);
  });
});
