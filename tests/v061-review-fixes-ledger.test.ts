import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import type { NarrativeEntity } from '../core/narrative-entities.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { createApp } from '../server/app.js';
import { readerDetail } from '../server/chat/reader.js';
import {
  createEntity,
  createEpistemic,
  deleteEntity,
  deleteEpistemic,
  readNarrativeGraph,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { saveResource, undoResource } from '../server/library/resource-service.js';
import type { Store } from '../server/store.js';
import {
  diffEntityPatch,
  parseGraphConflictError,
  resolveEntityConflictVoiceProfile,
} from '../web/features/library/graph-edit-diff.js';
import { ApiError } from '../web/lib/api.js';
import { createFixtureChat, fixtureBotInput } from './fixtures/chat.js';
import { nativeContent } from './fixtures/native-content.js';
import { completedSource, createTestStore } from './fixtures/story.js';

const dirs: string[] = [];
const stores: Store[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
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
  const dir = mkdtempSync(join(tmpdir(), 'uimori-v061-review-ledger-'));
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
    description: 'v0.61 리뷰 수정 회귀 테스트 작품',
    work: {
      ...createEmptyNativeWork('novel'),
      premiseMd: '안개 낀 항구 마을의 등대 미스터리.',
    },
  }) as NativeWorkContent;

  const seoha = createEntity(store, work.id, {
    slug: 'seoha',
    kind: 'character',
    name: '서하',
    aliases: ['등대지기'],
    summaryMd: '초기 요약',
  }).entity;
  const yujin = createEntity(store, work.id, {
    slug: 'yujin',
    kind: 'character',
    name: '유진',
    aliases: ['윤 기자'],
    summaryMd: '항구 신문사 기자',
  }).entity;

  const secret = createEpistemic(store, work.id, {
    slug: 'burned-letter',
    subjectEntityId: seoha.id,
    title: '가로챈 편지',
    truthMd: 'CANARY_HIDDEN_SECRET_TRUTH_9911',
    revealConditionMd: 'CANARY_HIDDEN_CONDITION_9911',
    disclosurePolicy: 'strict',
    defaultRevealed: false,
  }).epistemic;
  upsertEpistemicHolder(store, work.id, secret.id, seoha.id, { state: 'knows' });
  upsertEpistemicHolder(store, work.id, secret.id, yujin.id, { state: 'unaware' });

  const chat = createFixtureChat(store, 'v0.61 리뷰 수정 테스트 채팅', { botId: work.id });
  return { work, seoha, yujin, secret, chat };
}

describe('v0.61 review fixes — Graph & Reader', () => {
  test('entity conflict resolution re-save preserves merged voiceProfile sub-fields from the other tab', async () => {
    const { app, store } = await makeApp();
    const { work, seoha } = seedWorkAndChat(store);

    const tabBRes = await app.inject({
      method: 'PATCH',
      url: `/api/content/${work.id}/narrative-entities/${seoha.id}`,
      payload: {
        summaryMd: 'B 탭 요약',
        voiceProfile: { avoidanceMd: 'B 탭 피할 표현' },
        expectedUpdatedAt: seoha.updatedAt,
        baseFields: { summaryMd: seoha.summaryMd, voiceProfile: seoha.voiceProfile },
      },
    });
    expect(tabBRes.statusCode, tabBRes.body).toBe(200);
    const serverAfterB = tabBRes.json().entity as NarrativeEntity;

    const tabALocalCandidate = {
      slug: seoha.slug,
      kind: seoha.kind,
      name: seoha.name,
      aliases: [...seoha.aliases],
      summaryMd: 'A 탭 요약',
      sceneBriefMd: seoha.sceneBriefMd,
      canonDetailMd: seoha.canonDetailMd,
      voiceProfile: { baselineMd: 'A 탭 기본 말투' },
      projection: seoha.projection,
      archived: seoha.archived,
    };
    const initialDiff = diffEntityPatch(seoha, tabALocalCandidate);
    const tabAConflictRes = await app.inject({
      method: 'PATCH',
      url: `/api/content/${work.id}/narrative-entities/${seoha.id}`,
      payload: {
        ...initialDiff.patch,
        expectedUpdatedAt: seoha.updatedAt,
        baseFields: initialDiff.baseFields,
      },
    });
    expect(tabAConflictRes.statusCode).toBe(409);
    const conflictJson = tabAConflictRes.json();
    expect(conflictJson.code).toBe('NARRATIVE_GRAPH_CONFLICT');
    expect(conflictJson.params.conflictingFields).toEqual(['summaryMd']);
    expect(conflictJson.params.mergedFields?.voiceProfile).toEqual({
      baselineMd: 'A 탭 기본 말투',
      avoidanceMd: 'B 탭 피할 표현',
    });

    const parsedConflict = parseGraphConflictError<NarrativeEntity>(
      new ApiError('conflict', 409, conflictJson.code, conflictJson.params),
      'entity'
    );
    expect(parsedConflict).not.toBeNull();
    const mergedVoice = resolveEntityConflictVoiceProfile(
      seoha.voiceProfile,
      parsedConflict!.latest.voiceProfile,
      tabALocalCandidate.voiceProfile,
      parsedConflict!.mergedFields
    );
    expect(mergedVoice).toEqual({
      baselineMd: 'A 탭 기본 말투',
      avoidanceMd: 'B 탭 피할 표현',
    });

    const resolvedCandidate = {
      ...tabALocalCandidate,
      summaryMd: 'A + B 통합 요약',
      voiceProfile: mergedVoice,
    };
    const retryDiff = diffEntityPatch(parsedConflict!.latest, resolvedCandidate);
    const retryRes = await app.inject({
      method: 'PATCH',
      url: `/api/content/${work.id}/narrative-entities/${seoha.id}`,
      payload: {
        ...retryDiff.patch,
        expectedUpdatedAt: parsedConflict!.latest.updatedAt,
        baseFields: retryDiff.baseFields,
      },
    });
    expect(retryRes.statusCode, retryRes.body).toBe(200);
    const finalEntity = retryRes.json().entity as NarrativeEntity;
    expect(finalEntity.summaryMd).toBe('A + B 통합 요약');
    expect(finalEntity.voiceProfile).toEqual({
      baselineMd: 'A 탭 기본 말투',
      avoidanceMd: 'B 탭 피할 표현',
    });
    expect(serverAfterB.updatedAt).not.toBe(finalEntity.updatedAt);
  });

  test('deleting an entity or epistemic prunes its ID from ALL resource_undo_entries snapshots even when current work no longer references it', () => {
    const store = makeStore();
    const { work, seoha, yujin, secret } = seedWorkAndChat(store);
    const currentWork = store.product.available('content', work.id) as NativeWorkContent;

    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex'
    );
    const imgHash = createHash('sha256').update(pngBytes).digest('hex');
    store.db
      .prepare('INSERT INTO image_blobs(hash,mime,bytes,byte_length) VALUES(?,?,?,?)')
      .run(imgHash, 'image/png', pngBytes, pngBytes.length);

    const withRefs: NativeWorkContent = {
      ...currentWork,
      work: {
        ...currentWork.work,
        defaultCastIds: [seoha.id, yujin.id],
        images: [
          {
            id: 'secret_cg',
            title: '비밀 장면',
            description: '비밀 장면 설명',
            blobHash: imgHash,
            mime: 'image/png',
            allowedUse: 'inline',
          },
        ],
        visuals: {
          assets: {
            secret_cg: {
              role: 'cg',
              visibility: { kind: 'requires-secret', secretId: secret.id },
            },
          },
        },
      },
    };
    const rev2 = saveResource(store, {
      kind: 'content',
      id: work.id,
      expectedRevision: currentWork.revision,
      model: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: withRefs.title,
        description: withRefs.description,
        work: withRefs.work,
      },
    }).saved as NativeWorkContent;

    const rev3 = saveResource(store, {
      kind: 'content',
      id: work.id,
      expectedRevision: rev2.revision,
      model: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: rev2.title,
        description: rev2.description,
        work: { ...rev2.work, defaultCastIds: [yujin.id] },
      },
    }).saved as NativeWorkContent;

    const rev4 = saveResource(store, {
      kind: 'content',
      id: work.id,
      expectedRevision: rev3.revision,
      model: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: rev3.title,
        description: '설명 수정',
        work: { ...rev3.work, premiseMd: '수정된 전제' },
      },
    }).saved as NativeWorkContent;
    expect(rev4.work.defaultCastIds).toEqual([yujin.id]);

    const delEntityRes = deleteEntity(store, work.id, seoha.id);
    const delEpistemicRes = deleteEpistemic(store, work.id, secret.id);

    const afterUndo1 = undoResource(store, 'content', work.id, delEpistemicRes.contentRevision)
      .saved as NativeWorkContent;
    expect(afterUndo1.work.defaultCastIds).toEqual([yujin.id]);
    expect(afterUndo1.work.visuals?.assets?.secret_cg?.visibility).toEqual({
      kind: 'requires-secret',
      secretId: secret.id,
    });
    expect(readNarrativeGraph(store.db, work.id).epistemics.some((ep) => ep.id === secret.id)).toBe(
      true
    );

    const afterUndo2 = undoResource(store, 'content', work.id, afterUndo1.revision)
      .saved as NativeWorkContent;
    expect(afterUndo2.work.defaultCastIds).toEqual([yujin.id]);
    expect(afterUndo2.work.defaultCastIds).not.toContain(seoha.id);
    expect(afterUndo2.work.visuals?.assets?.secret_cg?.visibility).toEqual({
      kind: 'requires-secret',
      secretId: secret.id,
    });
    expect(readNarrativeGraph(store.db, work.id).entities.some((e) => e.id === seoha.id)).toBe(
      true
    );
    expect(delEntityRes.deleted).toBe(true);
  });

  test('readerDetail exposes hasNarrativeGraph for Risu bots with a graph and native works with legacy Risu modules attached', () => {
    const store = makeStore();

    const plainRisu = store.product.content(fixtureBotInput('일반 리수 봇', '설명'));
    const plainChat = createFixtureChat(store, '일반 리수 채팅', { botId: plainRisu.id });
    completedSource(store, plainChat.id, '일반 장면');
    const plainReader = readerDetail(store, plainChat.id, {});
    expect(plainReader.reader.isNativeWork).toBeUndefined();
    expect(plainReader.reader.hasNarrativeGraph).toBeUndefined();

    const graphRisu = store.product.content(fixtureBotInput('그래프 리수 봇', '설명'));
    createEntity(store, graphRisu.id, {
      slug: 'hero',
      kind: 'character',
      name: '서하',
      summaryMd: '주인공',
    });
    const graphRisuChat = createFixtureChat(store, '그래프 리수 채팅', { botId: graphRisu.id });
    completedSource(store, graphRisuChat.id, '서하가 부두에 도착했다.');
    const graphRisuReader = readerDetail(store, graphRisuChat.id, {});
    expect(graphRisuReader.reader.isNativeWork).toBeUndefined();
    expect(graphRisuReader.reader.hasNarrativeGraph).toBe(true);

    const nativeWork = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '모듈 부착 네이티브 작품',
      description: '',
      work: createEmptyNativeWork('novel'),
    }) as NativeWorkContent;
    const baseModulePkg = nativeContent({}, { id: 'mod-legacy-1' }, 'module');
    const risuModule = store.product.content({
      kind: 'module',
      title: '레거시 리수 모듈',
      description: '',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: {
        ...baseModulePkg,
        nativeRisu: {
          ...baseModulePkg.nativeRisu,
          module: {
            id: 'mod-legacy-1',
            name: '레거시 리수 모듈',
            regex: [
              { comment: 'test', in: 'foo', out: 'bar', type: 'editdisplay', ableFlag: false },
            ],
          },
        },
      },
    });
    const hybridChat = createFixtureChat(store, '모듈 부착 네이티브 채팅', {
      botId: nativeWork.id,
    });
    const hybridProf = store.product.profile(hybridChat.id);
    store.product.updateProfile(hybridChat.id, {
      expectedRevision: hybridProf.revision,
      packageAttachments: [
        ...(hybridProf.packageAttachments ?? []),
        { id: risuModule.id, revision: risuModule.revision, role: 'module' },
      ],
    });
    completedSource(store, hybridChat.id, '네이티브 작품 장면');
    const hybridReader = readerDetail(store, hybridChat.id, {});
    expect(hybridReader.reader.isNativeWork).toBeUndefined();
    expect(hybridReader.reader.hasNarrativeGraph).toBe(true);
  });
});
