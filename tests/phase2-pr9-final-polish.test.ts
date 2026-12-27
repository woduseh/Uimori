import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { selectActiveCast } from '../core/cast-selection.js';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { defaultCreativePolicy } from '../core/creative-policy.js';
import { buildCanonEntityIndex, renderNarrativeTurnFrame } from '../core/entity-projection.js';
import { replayNarrativeLedger } from '../core/narrative-ledger.js';
import { evaluateNarrativeVisibility } from '../core/narrative-visibility.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { buildMainInput } from '../core/provider.js';
import { selectVoicesForCast } from '../core/voice-selection.js';
import { createApp } from '../server/app.js';
import { buildSemanticHostContext } from '../server/execution/main-host-context.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import { createEntity, readNarrativeGraph } from '../server/library/narrative-graph-store.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import { modelWorkspace, updateModelWorkspace } from '../server/library/prompt-workspace.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import type { Store } from '../server/store.js';
import { completedSource, createTestStore } from './fixtures/story.js';

const dirs: string[] = [];
const stores: Store[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-pr9-app-'));
  dirs.push(dir);
  const app = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'test',
    testMode: true,
    updateCheck: false,
  });
  await app.ready();
  apps.push(app);
  const store = (app as FastifyInstance & { store: Store }).store;
  const conn = store.product.connection({
    title: 'Test Fixture SSE',
    protocol: 'fixture-sse-v1',
    endpoint: 'http://127.0.0.1:41999/v1/stream',
    credentialRef: 'TEST_KEY',
    enabled: true,
  });
  const model = store.product.model({
    title: 'Test Main Model',
    connectionId: conn.id,
    modelId: 'fixture-pr9-model',
    maxOutputTokens: 1024,
    temperature: null,
    enabled: true,
  });
  const mw = modelWorkspace(store);
  updateModelWorkspace(store, {
    expectedRevision: mw.revision,
    routes: { ...mw.routes, main: { id: model.id } },
    translationPolicy: mw.translationPolicy,
  });
  return { app, store, dir };
}

function makeNativeWork(store: Store, title: string): NativeWorkContent {
  const work = createEmptyNativeWork();
  work.premiseMd = '안개 항구에서 펼쳐지는 인물 중심 서사.';
  work.worldMd = '오래된 항구 서점과 구도심.';
  return store.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title,
    description: title,
    work,
  }) as NativeWorkContent;
}

describe('PR 9 — Polish #1/#2 & Cache Hygiene', () => {
  test('[Polish #1] avoidanceMd is prefixed with 피하는 표현: and never double-prefixed', () => {
    const store = createTestStore();
    stores.push(store);
    const work = makeNativeWork(store, '말투 피하는 표현 라벨 작품');
    const a = createEntity(store, work.id, {
      slug: 'a',
      kind: 'character',
      name: '서하',
      summaryMd: '정중한 서점 주인',
      voiceProfile: {
        baselineMd: '차분하고 정중한 존댓말.',
        avoidanceMd: '비속어, 과한 감탄',
      },
    }).entity;
    const b = createEntity(store, work.id, {
      slug: 'b',
      kind: 'character',
      name: '유진',
      summaryMd: '이미 라벨을 적은 인물',
      voiceProfile: {
        baselineMd: '담백한 반말.',
        avoidanceMd: '피하는 표현: 과장된 존칭',
      },
    }).entity;
    const c = createEntity(store, work.id, {
      slug: 'c',
      kind: 'character',
      name: '민재',
      summaryMd: '목록형 피하는 표현',
      voiceProfile: {
        baselineMd: '짧은 문장.',
        avoidanceMd: '- 유행어\n- 과도한 말줄임표',
      },
    }).entity;

    const graph = readNarrativeGraph(store.db, work.id);
    const visible = evaluateNarrativeVisibility(
      graph,
      replayNarrativeLedger({ epistemics: [] }, [], []),
      {
        focalEntityId: a.id,
        audience: 'writer',
        narration: 'limited',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: null,
      },
      []
    );
    const policy = defaultCreativePolicy('novel');
    const castResult = selectActiveCast(visible, {
      request: '서하, 유진, 민재가 한자리에 모였다.',
      history: [],
      openingStaging: { presentIds: [a.id, b.id, c.id] },
      latestIsAuthoredOpening: true,
      autoInfer: true,
    });
    const voices = selectVoicesForCast(visible, castResult.cast, {
      policy,
      request: '서하, 유진, 민재가 한자리에 모였다.',
    });
    const { turnFrameMd } = renderNarrativeTurnFrame(visible, castResult, voices, policy, work.id);

    expect(turnFrameMd).toContain('피하는 표현: 비속어, 과한 감탄');
    expect(turnFrameMd).toContain('피하는 표현: 과장된 존칭');
    expect(turnFrameMd).not.toContain('피하는 표현: 피하는 표현:');
    expect(turnFrameMd).toContain('피하는 표현:\n- 유행어\n- 과도한 말줄임표');
  });

  test('[Polish #2] volatile catalog deduplicates ONLY exact entity IDs rendered inside <entity_index> so overflow secondary entities stay visible in catalog', async () => {
    const { store } = await makeApp();
    const work = makeNativeWork(store, '대규모 조연 카탈로그 보존 작품');

    const createdIds: string[] = [];
    for (let i = 1; i <= 500; i++) {
      const entity = createEntity(store, work.id, {
        slug: `npc-${String(i).padStart(3, '0')}`,
        kind: 'character',
        name: `조연인물${String(i).padStart(3, '0')}`,
        summaryMd: `항구 구도심 ${i}번 구역에서 오랜 세월 기록과 물자를 관리하며 상인들과 교류하는 현장 담당자.`,
        canonDetailMd: `조연인물${i}의 상세 배경 설정 문서.`,
        sortOrder: i,
      }).entity;
      createdIds.push(entity.id);
    }

    const chat = store.createChat('대규모 색인 테스트', { botId: work.id });
    const s1 = completedSource(store, chat.id, '항구에 안개가 깔렸다.');
    const profile = store.profiles.snapshot(chat.id, 'main', s1.id);
    let snap = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: s1.id,
        settingsRevision: chat.settingsRevision,
        settings: chat.settings,
        request: '항구 풍경을 살핀다.',
        history: store.history(s1.id),
        resources: store.profiles.resources(chat.id, profile),
        profile,
      },
      {
        purpose: 'preview-main',
        executionClock: () => ({ iso: '2026-12-17T06:00:00.000Z', unix: 1_797_487_200 }),
      }
    );
    snap = await prepareNativeRisuRun(snap, { preview: true });
    snap = compileSnapshotPrompt(snap);

    const indexedResourceIds = snap.narrative?.indexedEntityResourceIds ?? [];
    expect(indexedResourceIds.length).toBeGreaterThan(0);
    expect(indexedResourceIds.length).toBeLessThan(createdIds.length);

    const directIndex = buildCanonEntityIndex(
      evaluateNarrativeVisibility(
        readNarrativeGraph(store.db, work.id),
        replayNarrativeLedger({ epistemics: [] }, [], []),
        {
          audience: 'writer',
          narration: 'limited',
          epistemicMode: 'strict',
          authorizedSecretIds: [],
          branchHead: s1.id,
        },
        store.history(s1.id)
      )
    );
    expect(directIndex.indexedEntityIds.map((id) => `entity:${work.id}:${id}`)).toEqual(
      indexedResourceIds
    );

    const indexedSet = new Set(indexedResourceIds);
    const firstIndexedResId = indexedResourceIds[0]!;
    const overflowEntityId = createdIds.find((id) => !indexedSet.has(`entity:${work.id}:${id}`))!;
    const overflowResId = `entity:${work.id}:${overflowEntityId}`;
    expect(snap.narrative!.canonEntityIndexMd).not.toContain(
      `조연인물${String(createdIds.indexOf(overflowEntityId) + 1).padStart(3, '0')}`
    );

    const writerInput = buildMainInput(snap, [], undefined, { delivery: 'writer' });
    expect(writerInput.catalog.some((item) => item.id === firstIndexedResId)).toBe(false);
    expect(writerInput.catalog.some((item) => item.id === overflowResId)).toBe(true);

    const host = buildSemanticHostContext(snap, writerInput, { hasCanonEntityIndex: true });
    const hostCatalog = (host.dynamicHost?.catalog as { id: string }[] | undefined) ?? [];
    expect(hostCatalog.some((item) => item.id === firstIndexedResId)).toBe(false);
    expect(hostCatalog.some((item) => item.id === overflowResId)).toBe(true);

    const readerInput = buildMainInput(snap, [], undefined, {
      delivery: 'direct',
      narrativeAudience: 'reader',
      excludeIndexedEntityCatalog: false,
    });
    expect(readerInput.catalog.some((item) => item.id === firstIndexedResId)).toBe(true);
  });

  test('[Cache Hygiene] 38-entity medium-large work fits entirely inside cached <entity_index> without leaking entity catalog into volatile host-dynamic', async () => {
    const { store } = await makeApp();
    const work = makeNativeWork(store, '동아리 38인 작품');

    for (let i = 1; i <= 38; i++) {
      createEntity(store, work.id, {
        slug: `member-${String(i).padStart(2, '0')}`,
        kind: i <= 33 ? 'character' : 'location',
        name: `부원${String(i).padStart(2, '0')} (Member ${i}) · "별명${i}"`,
        aliases: [`부원${i}`, `별명${i}`, `선배${i}`, `Member${i}`, `닉네임${i}`],
        summaryMd: `청남대학교 만화경 동아리 ${i}번 부원. 평소에는 차분하게 원고를 그리지만 마감 전날이면 누구보다 빠르게 톤을 붙이고 배경을 정리하며 동아리방 분위기를 살리는 핵심 멤버로 알려져 있다. 주변 부원들과의 호흡이 좋고 세심한 관찰력을 지녔다.`,
        canonDetailMd: `부원${i}의 상세 설정 문서.`,
        sortOrder: i,
      });
    }

    const chat = store.createChat('38인 동아리 테스트', { botId: work.id });
    const s1 = completedSource(store, chat.id, '동아리방 문이 열렸다.');
    const profile = store.profiles.snapshot(chat.id, 'main', s1.id);
    let snap = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: s1.id,
        settingsRevision: chat.settingsRevision,
        settings: chat.settings,
        request: '동아리방을 둘러본다.',
        history: store.history(s1.id),
        resources: store.profiles.resources(chat.id, profile),
        profile,
      },
      {
        purpose: 'preview-main',
        executionClock: () => ({ iso: '2026-12-17T06:00:00.000Z', unix: 1_797_487_200 }),
      }
    );
    snap = await prepareNativeRisuRun(snap, { preview: true });
    snap = compileSnapshotPrompt(snap);

    const indexedResourceIds = snap.narrative?.indexedEntityResourceIds ?? [];
    expect(indexedResourceIds).toHaveLength(38);
    expect(snap.narrative!.canonEntityIndexMd).not.toContain('knowledge.search로 조회 가능');

    const writerInput = buildMainInput(snap, [], undefined, { delivery: 'writer' });
    const host = buildSemanticHostContext(snap, writerInput, { hasCanonEntityIndex: true });
    const hostCatalog = (host.dynamicHost?.catalog as { id: string }[] | undefined) ?? [];
    expect(hostCatalog.filter((item) => item.id.startsWith(`entity:${work.id}:`))).toEqual([]);
  });
});
