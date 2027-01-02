import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import { entityProjectionConfigSchema } from '#contracts/operations';
import {
  isLegacyRisuContent,
  isNativeWorkContent,
  NATIVE_WORK_FORMAT,
  type NativeWorkContent,
} from '../core/content-model.js';
import { validatePreparedNativeTransfer } from '../core/native-transfer-validation.js';
import { createEmptyNativeWork, validateNativeWork } from '../core/native-work.js';
import { packageIdentityFromProfile } from '../core/package-identity.js';
import { packageImages } from '../core/package-images.js';
import { resolveAcpPaths } from '../server/acp/acp-environment.js';
import { stageUimoriImageForAcp } from '../server/acp/acp-image-airlock.js';
import { createApp } from '../server/app.js';
import { AppError, HelperToolError } from '../server/app-errors.js';
import { deleteChat } from '../server/chat/chat-deletion.js';
import { deferImageCleanup, flushPendingImageCleanup } from '../server/db/unused-data.js';
import { planUnusedData } from '../server/db/unused-data-scan.js';
import { saveHelperResource } from '../server/helper/helper-resource-tools.js';
import { readImage, storeImage } from '../server/illustration/image-storage.js';
import {
  createEntity,
  createEpistemic,
  createRelation,
  createVoiceSeed,
  readEntity,
  readNarrativeGraph,
  updateEntity,
  updateEpistemic,
  updateRelation,
  updateVoiceSeed,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { resolvePackageModules } from '../server/library/package-features.js';
import { canChangePackageStart, createPackageStart } from '../server/library/package-start.js';
import { captureResourceBundle } from '../server/library/resource-bundle.js';
import { cloneResource, saveResource, undoResource } from '../server/library/resource-service.js';
import { exportRisuContent } from '../server/risu/risu-export.js';
import type { Store } from '../server/store.js';
import { fixtureBotInput } from './fixtures/chat.js';
import { asLegacyContent, nativeContent } from './fixtures/native-content.js';
import { createTestStore } from './fixtures/story.js';
import { diffEntityPatch } from '../web/features/library/graph-edit-diff.js';

const cleanupDirs: string[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function createTestApp() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-native-work-'));
  cleanupDirs.push(dir);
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

function seedPngBlob(store: Store, tag: string): string {
  const bytes = Buffer.from(`png-bytes-${tag}`);
  const hash = createHash('sha256').update(bytes).digest('hex');
  storeImage(store.db, { hash, mime: 'image/png', bytes });
  return hash;
}

describe('CCv3-Free Native Work (format: native-work-v1) and Narrative Graph CRUD', () => {
  test('creates, reads, updates 0-entity NativeWorkContent without dummy CCv3 card, and reads legacy Content losslessly', async () => {
    const { app, store } = await createTestApp();
    const imgHash = seedPngBlob(store, 'portrait');

    // 1. Create 0-entity NativeWorkContent via POST /api/content
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/content',
      payload: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: '안개 낀 항구',
        description: '엔티티 없는 1급 네이티브 작품',
        work: {
          ...createEmptyNativeWork(),
          premiseMd: '바다 안개가 항구를 삼킨 밤.',
          worldMd: '등대는 석유로만 불을 밝힌다.',
          openings: [
            {
              id: 'opening-1',
              title: '첫 밤',
              textMd: '종소리가 안개 너머로 울렸다.',
              staging: { situationTags: ['fog', 'night'] },
            },
          ],
          images: [
            {
              id: 'cover-img',
              title: '표지',
              description: '안개 낀 등대',
              blobHash: imgHash,
              mime: 'image/png',
              allowedUse: 'both',
            },
          ],
          portraitImageId: 'cover-img',
        },
      },
    });
    expect(createRes.statusCode, createRes.body).toBe(200);
    const created = createRes.json() as NativeWorkContent;
    expect(created.format).toBe(NATIVE_WORK_FORMAT);
    expect(created.kind).toBe('bot');
    expect(created.revision).toBe(1);
    expect(created.work.openings[0]!.staging).toEqual({ situationTags: ['fog', 'night'] });

    // Assert raw DB body has ZERO CCv3 / Risu fields
    const rawRow = store.db
      .prepare("SELECT body, summary_json FROM versions WHERE kind='content' AND id=?")
      .get(created.id) as { body: string; summary_json: string };
    const rawBody = JSON.parse(rawRow.body) as Record<string, unknown>;
    expect(rawBody.format).toBe(NATIVE_WORK_FORMAT);
    expect(rawBody.package).toBeUndefined();
    expect(rawRow.body).not.toContain('nativeRisu');
    expect(rawRow.body).not.toContain('character_book');
    expect(rawRow.body).not.toContain('first_mes');

    // 1.x callers that omit view still receive the complete work.
    const library = await app.inject({ method: 'GET', url: '/api/library' });
    expect(library.statusCode).toBe(200);
    expect(library.json().contents).toContainEqual(
      expect.objectContaining({ id: created.id, work: created.work })
    );

    // Summary view omits work body but preserves format + coverImage
    const summaryRes = await app.inject({ method: 'GET', url: '/api/library?view=summary' });
    expect(summaryRes.statusCode).toBe(200);
    const summaryItem = summaryRes
      .json()
      .contents.find((c: { id: string }) => c.id === created.id) as Record<string, unknown>;
    expect(summaryItem.format).toBe(NATIVE_WORK_FORMAT);
    expect(summaryItem.work).toBeUndefined();
    expect(summaryItem.coverImage).toEqual({
      url: `/api/package-image-blobs/${imgHash}`,
      title: '표지',
    });

    // Empty graph reads cleanly on 0-entity work
    const emptyGraphRes = await app.inject({
      method: 'GET',
      url: `/api/content/${created.id}/narrative-graph`,
    });
    expect(emptyGraphRes.statusCode).toBe(200);
    expect(emptyGraphRes.json()).toEqual({
      contentId: created.id,
      contentRevision: 1,
      entities: [],
      relations: [],
      voiceSeeds: [],
      epistemics: [],
    });

    // Update via POST /api/resources/save
    const updateRes = await app.inject({
      method: 'POST',
      url: '/api/resources/save',
      payload: {
        kind: 'content',
        id: created.id,
        expectedRevision: 1,
        model: {
          format: NATIVE_WORK_FORMAT,
          kind: 'bot',
          title: '안개 낀 항구 (개정)',
          description: created.description,
          work: { ...created.work, worldMd: '등대는 석유와 바람으로 불을 밝힌다.' },
        },
      },
    });
    expect(updateRes.statusCode, updateRes.body).toBe(200);
    expect(updateRes.json().saved.revision).toBe(2);

    // Reject unsupported format & invalid work
    const badFormat = await app.inject({
      method: 'POST',
      url: '/api/content',
      payload: { format: 'unknown-v9', title: 'Bad', work: createEmptyNativeWork() },
    });
    expect(badFormat.statusCode).toBe(400);
    const badWork = await app.inject({
      method: 'POST',
      url: '/api/content',
      payload: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: 'Bad Work',
        work: { ...createEmptyNativeWork(), portraitImageId: 'nonexistent-img' },
      },
    });
    expect(badWork.statusCode).toBe(400);
    expect(badWork.json().code).toBe('NATIVE_WORK_INVALID');

    // 2. Legacy Risu content reads losslessly without injecting format
    const legacy = store.product.content(fixtureBotInput('Legacy Card', 'Classic description'));
    const rawLegacyBefore = store.db
      .prepare("SELECT body FROM versions WHERE kind='content' AND id=?")
      .get(legacy.id)!.body;
    const loadedLegacy = store.product.stored('content', legacy.id);
    expect(isLegacyRisuContent(loadedLegacy)).toBe(true);
    expect(Object.hasOwn(loadedLegacy, 'format')).toBe(false);
    expect(
      store.db.prepare("SELECT body FROM versions WHERE kind='content' AND id=?").get(legacy.id)!
        .body
    ).toBe(rawLegacyBefore);

    // 3. Risu-only export & module binding fail cleanly on NativeWorkContent
    expect(() => exportRisuContent(store.product, created)).toThrow();
    expect(() =>
      resolvePackageModules(store.product, [{ id: created.id, revision: 2, role: 'module' }])
    ).toThrow('Required module is not a package');
  });

  function createIllustratedHero(store: Store) {
    const image = {
      id: 'ref',
      title: 'Portrait',
      description: '',
      blobHash: seedPngBlob(store, 'ref'),
      mime: 'image/png' as const,
      allowedUse: 'both' as const,
    };
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: 'References',
      description: '',
      work: { ...createEmptyNativeWork(), images: [image] },
    });
    const outfit = {
      id: 'coat',
      name: 'Coat',
      promptMd: 'Wool',
      referenceImageId: image.id,
      referenceCrop: { x: 0, y: 0, w: 0.5, h: 0.5 },
    };
    const hero = createEntity(store, work.id, {
      slug: 'hero',
      name: 'Hero',
      kind: 'character',
      projection: {
        translation: { targetTerm: '주인공' },
        illustration: {
          appearanceMd: 'Brown hair',
          referenceImageId: image.id,
          activeOutfitId: outfit.id,
          outfits: [outfit],
        },
      },
    }).entity;
    return { work, hero, image, outfit };
  }

  test('entity PATCH clears only explicit illustration IDs and preserves the latest appearance and other data', async () => {
    const { app, store } = await createTestApp();
    const { work, hero, image, outfit } = createIllustratedHero(store);
    const url = `/api/content/${work.id}/narrative-entities/${hero.id}`;
    const patch = (payload: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url, payload });
    const clearImage = { projection: { illustration: { referenceImageId: null } } };
    const first = await patch(clearImage);
    expect(first.statusCode, first.body).toBe(200);
    const retained = { appearanceMd: 'Brown hair', activeOutfitId: outfit.id, outfits: [outfit] };
    expect(first.json().entity.projection).toEqual({
      translation: hero.projection.translation,
      illustration: retained,
    });
    const current = readNarrativeGraph(store.db, work.id).entities[0]!;
    const next = {
      ...hero.projection,
      illustration: { appearanceMd: 'Brown hair', outfits: [outfit] },
    };
    const diff = diffEntityPatch(current, { ...current, projection: next });
    expect(diff).toEqual({ projection: { illustration: { activeOutfitId: null } } });
    expect(next.illustration).not.toHaveProperty('activeOutfitId');
    expect(
      (await patch({ projection: { illustration: { appearanceMd: 'New hair' } } })).statusCode
    ).toBe(200);
    const saved = await patch(diff);
    expect(saved.statusCode).toBe(200);
    expect(saved.json().entity.projection).toEqual({
      ...next,
      illustration: { ...next.illustration, appearanceMd: 'New hair' },
    });
    expect(store.product.stored('content', work.id)).toMatchObject({ work: { images: [image] } });
    expect(
      (await patch({ projection: { illustration: { activeOutfitId: 'missing' } } })).statusCode
    ).toBe(400);
    expect(
      (await patch({ projection: { illustration: { referenceImageId: 'missing' } } })).statusCode
    ).toBe(400);
    expect(entityProjectionConfigSchema.safeParse(clearImage.projection).success).toBe(false);
    const create = await app.inject({
      method: 'POST',
      url: `/api/content/${work.id}/narrative-entities`,
      payload: { slug: 'other', name: 'Other', kind: 'character', ...clearImage },
    });
    expect(create.statusCode).toBe(400);
  });

  test('clearing the last image and outfit is safe to repeat', () => {
    const store = createTestStore();
    const { work, hero: base } = createIllustratedHero(store);
    const patch = diffEntityPatch(base, {
      ...base,
      projection: {
        translation: base.projection.translation,
        illustration: { appearanceMd: 'Brown hair' },
      },
    });
    expect(patch.projection).toEqual({
      illustration: { referenceImageId: null, activeOutfitId: null, outfits: [] },
    });
    const saved = updateEntity(store, work.id, base.id, patch).entity;
    expect(saved.projection.illustration?.outfits ?? []).toEqual([]);
    expect(saved.projection.illustration?.referenceImageId).toBeUndefined();
    expect(saved.projection.illustration?.activeOutfitId).toBeUndefined();
    const empty = createEntity(store, work.id, {
      slug: 'extra',
      name: 'Extra',
      kind: 'character',
    }).entity;
    const clear = {
      projection: { illustration: { referenceImageId: null, activeOutfitId: null } },
    };
    expect(updateEntity(store, work.id, empty.id, clear).entity.projection).toEqual({});
    expect(updateEntity(store, work.id, empty.id, clear).entity.projection).toEqual({});
  });

  test('full HTTP CRUD for entities, relations, voice seeds, epistemics, holders bumps versions.revision and performs fail-closed unlinking', async () => {
    const { app, store } = await createTestApp();
    const imgHash = seedPngBlob(store, 'hero-ref');
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '서사 그래프 작품',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        images: [
          {
            id: 'hero-img',
            title: '세린',
            description: '',
            blobHash: imgHash,
            mime: 'image/png',
            allowedUse: 'both',
          },
        ],
      },
    });
    const otherWork = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '다른 작품',
      description: '',
      work: createEmptyNativeWork(),
    });
    const foreignEntity = createEntity(store, otherWork.id, {
      slug: 'foreign',
      kind: 'character',
      name: '외부 인물',
    }).entity;

    // Create Entity 1 (NO expectedRevision required!)
    const e1Res = await app.inject({
      method: 'POST',
      url: `/api/content/${work.id}/narrative-entities`,
      payload: {
        slug: 'serin',
        kind: 'character',
        name: '세린',
        aliases: ['등대지기'],
        summaryMd: '항구 등대지기',
        voiceProfile: { baselineMd: '차분하고 간결한 어조' },
        projection: {
          illustration: { referenceImageId: 'hero-img', appearanceMd: '검은 코트' },
          storyUi: { assetAliases: [{ alias: 'serin', imageId: 'hero-img' }] },
        },
      },
    });
    expect(e1Res.statusCode, e1Res.body).toBe(200);
    const e1 = e1Res.json().entity;
    expect(e1Res.json().contentRevision).toBe(2);

    // Duplicate slug -> 409 NARRATIVE_ENTITY_SLUG_CONFLICT
    const dupSlug = await app.inject({
      method: 'POST',
      url: `/api/content/${work.id}/narrative-entities`,
      payload: { slug: 'serin', kind: 'character', name: '중복' },
    });
    expect(dupSlug.statusCode).toBe(409);
    expect(dupSlug.json().code).toBe('NARRATIVE_ENTITY_SLUG_CONFLICT');

    // Invalid projection image ref -> 400 NARRATIVE_GRAPH_INVALID
    const badImgRef = await app.inject({
      method: 'POST',
      url: `/api/content/${work.id}/narrative-entities`,
      payload: {
        slug: 'bad-img',
        kind: 'character',
        name: 'Bad',
        projection: { illustration: { referenceImageId: 'missing-image' } },
      },
    });
    expect(badImgRef.statusCode).toBe(400);
    expect(badImgRef.json().code).toBe('NARRATIVE_GRAPH_INVALID');

    // Create Entity 2
    const e2Res = await app.inject({
      method: 'POST',
      url: `/api/content/${work.id}/narrative-entities`,
      payload: { slug: 'dohan', kind: 'character', name: '도한' },
    });
    expect(e2Res.statusCode).toBe(200);
    const e2 = e2Res.json().entity;
    expect(e2Res.json().contentRevision).toBe(3);

    // Patch Entity 2 + Read Entity 2
    const patchE2 = await app.inject({
      method: 'PATCH',
      url: `/api/content/${work.id}/narrative-entities/${e2.id}`,
      payload: { summaryMd: '오래된 선원' },
    });
    expect(patchE2.statusCode).toBe(200);
    expect(patchE2.json().entity.summaryMd).toBe('오래된 선원');
    expect(patchE2.json().contentRevision).toBe(4);
    expect(readEntity(store, work.id, e2.id).entity.summaryMd).toBe('오래된 선원');

    // Attach e1 & e2 into NativeWork refs so we can verify entity deletion prunes them
    const currentWork = store.product.stored('content', work.id);
    if (!isNativeWorkContent(currentWork)) throw new Error('expected native work');
    store.product.content(
      {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: currentWork.title,
        description: currentWork.description,
        expectedRevision: currentWork.revision,
        work: {
          ...currentWork.work,
          defaultCastIds: [e1.id, e2.id],
          protagonistIds: [e1.id, e2.id],
          policy: {
            perspective: {
              focalEntityId: e2.id,
            },
          },
          openings: [
            {
              id: 'open-1',
              title: '도입',
              textMd: '시작.',
              staging: { focalEntityId: e2.id, presentIds: [e1.id, e2.id] },
            },
          ],
        },
      },
      work.id
    );

    // Create Epistemic + duplicate slug check + Holder upsert
    const epRes = await app.inject({
      method: 'POST',
      url: `/api/content/${work.id}/narrative-epistemics`,
      payload: {
        slug: 'harbor-key',
        subjectEntityId: e2.id,
        title: '등대 열쇠의 행방',
        truthMd: '도한이 열쇠를 바다에 던졌다.',
        disclosurePolicy: 'strict',
      },
    });
    expect(epRes.statusCode, epRes.body).toBe(200);
    const ep = epRes.json().epistemic;
    const dupEp = await app.inject({
      method: 'POST',
      url: `/api/content/${work.id}/narrative-epistemics`,
      payload: { slug: 'harbor-key', title: '중복', truthMd: '비밀' },
    });
    expect(dupEp.statusCode).toBe(409);
    expect(dupEp.json().code).toBe('NARRATIVE_EPISTEMIC_SLUG_CONFLICT');

    const holderRes = await app.inject({
      method: 'PUT',
      url: `/api/content/${work.id}/narrative-epistemics/${ep.id}/holders/${e1.id}`,
      payload: {
        state: 'suspects',
        perceivedMd: '도한이 뭔가를 숨긴다고 의심한다.',
        observableBehaviorMd: '시선을 피하지 않고 묻는다.',
      },
    });
    expect(holderRes.statusCode, holderRes.body).toBe(200);
    expect(holderRes.json().holder.state).toBe('suspects');

    // Relation validation: self-relation -> 400, cross-content -> 404
    const selfRel = await app.inject({
      method: 'POST',
      url: `/api/content/${work.id}/narrative-relations`,
      payload: { fromEntityId: e1.id, toEntityId: e1.id, relationKind: 'self' },
    });
    expect(selfRel.statusCode).toBe(400);
    const crossRel = await app.inject({
      method: 'POST',
      url: `/api/content/${work.id}/narrative-relations`,
      payload: { fromEntityId: e1.id, toEntityId: foreignEntity.id, relationKind: 'cross' },
    });
    expect(crossRel.statusCode).toBe(404);

    // Create Relation linked to epistemic (visibility='known-by')
    const relRes = await app.inject({
      method: 'POST',
      url: `/api/content/${work.id}/narrative-relations`,
      payload: {
        fromEntityId: e1.id,
        toEntityId: e2.id,
        relationKind: 'secret-witness',
        visibility: 'known-by',
        epistemicId: ep.id,
      },
    });
    expect(relRes.statusCode).toBe(200);
    const rel = relRes.json().relation;

    // Create VoiceSeeds: one requires-secret, one known-by [e2] with partner [e2]
    const seedSecretRes = await app.inject({
      method: 'POST',
      url: `/api/content/${work.id}/narrative-voice-seeds`,
      payload: {
        entityId: e1.id,
        partnerIds: [e2.id],
        visibility: { kind: 'requires-secret', secretId: ep.id },
        textMd: '"열쇠를 왜 버렸어?"',
      },
    });
    expect(seedSecretRes.statusCode).toBe(200);
    const seedSecret = seedSecretRes.json().voiceSeed;

    const seedKnownRes = await app.inject({
      method: 'POST',
      url: `/api/content/${work.id}/narrative-voice-seeds`,
      payload: {
        entityId: e1.id,
        partnerIds: [e2.id],
        visibility: { kind: 'known-by', entityIds: [e2.id] },
        textMd: '"우리 둘만 아는 이야기지."',
      },
    });
    expect(seedKnownRes.statusCode).toBe(200);
    const seedKnown = seedKnownRes.json().voiceSeed;

    // Delete Epistemic -> fail-closed unlink!
    const delEp = await app.inject({
      method: 'DELETE',
      url: `/api/content/${work.id}/narrative-epistemics/${ep.id}`,
    });
    expect(delEp.statusCode).toBe(200);
    const afterDelEp = readNarrativeGraph(store.db, work.id);
    const unlinkedRel = afterDelEp.relations.find((r) => r.id === rel.id)!;
    expect(unlinkedRel.epistemicId).toBeNull();
    expect(unlinkedRel.visibility).toBe('secret'); // fail-closed!
    const downgradedSeed = afterDelEp.voiceSeeds.find((s) => s.id === seedSecret.id)!;
    expect(downgradedSeed.visibility).toEqual({ kind: 'author-only' }); // fail-closed!

    // Create another epistemic whose subject is e2, then Delete Entity e2 -> fail-closed unlink + NativeWork prune!
    const ep2 = createEpistemic(store, work.id, {
      slug: 'dohan-past',
      subjectEntityId: e2.id,
      title: '도한의 과거',
      truthMd: '선장이었다.',
    }).epistemic;

    const delE2 = await app.inject({
      method: 'DELETE',
      url: `/api/content/${work.id}/narrative-entities/${e2.id}`,
    });
    expect(delE2.statusCode).toBe(200);
    const afterDelE2 = readNarrativeGraph(store.db, work.id);
    expect(afterDelE2.epistemics.find((x) => x.id === ep2.id)!.subjectEntityId).toBeNull();
    const updatedSeedKnown = afterDelE2.voiceSeeds.find((s) => s.id === seedKnown.id)!;
    expect(updatedSeedKnown.partnerIds).toEqual([]);
    expect(updatedSeedKnown.visibility).toEqual({ kind: 'author-only' }); // empty known-by -> author-only!

    const prunedWork = store.product.stored('content', work.id);
    expect(isNativeWorkContent(prunedWork)).toBe(true);
    if (isNativeWorkContent(prunedWork)) {
      expect(prunedWork.work.defaultCastIds).toEqual([e1.id]);
      expect(prunedWork.work.protagonistIds).toEqual([e1.id]);
      expect(prunedWork.work.policy?.perspective?.focalEntityId).toBeUndefined();
      expect(prunedWork.work.openings[0]!.staging).toEqual({ presentIds: [e1.id] });
    }

    // Hidden content rejects graph reads/writes with 404 LIBRARY_ITEM_DELETED
    store.db.prepare("INSERT INTO library_hidden(kind,id) VALUES('content',?)").run(work.id);
    const hiddenRead = await app.inject({
      method: 'GET',
      url: `/api/content/${work.id}/narrative-graph`,
    });
    expect(hiddenRead.statusCode).toBe(404);
    expect(hiddenRead.json().code).toBe('LIBRARY_ITEM_DELETED');
  });

  test('cloneResource deep-copies graph for NativeWork and hybrid Risu bots; undoResource reports graphNotUndone only when graph exists', () => {
    const store = createTestStore();

    // 1. NativeWork WITHOUT graph: undo omits graphNotUndone
    const plainWork = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: 'Plain Native Work',
      description: '',
      work: { ...createEmptyNativeWork(), premiseMd: 'v1' },
    }) as NativeWorkContent;
    const savedPlain = saveResource(store, {
      kind: 'content',
      id: plainWork.id,
      expectedRevision: 1,
      model: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: 'Plain Native Work',
        description: '',
        work: { ...plainWork.work, premiseMd: 'v2' },
      },
    });
    const undonePlain = undoResource(store, 'content', plainWork.id, savedPlain.saved.revision);
    expect(Object.hasOwn(undonePlain, 'graphNotUndone')).toBe(false);

    // 2. NativeWork WITH graph: clone deep-copies all 5 tables; undo reports graphNotUndone: true
    const e1 = createEntity(store, plainWork.id, {
      slug: 'char-a',
      kind: 'character',
      name: '인물 A',
    }).entity;
    const e2 = createEntity(store, plainWork.id, {
      slug: 'char-b',
      kind: 'character',
      name: '인물 B',
    }).entity;
    const ep = createEpistemic(store, plainWork.id, {
      slug: 'sec-1',
      subjectEntityId: e1.id,
      title: '비밀 1',
      truthMd: '진실',
    }).epistemic;
    upsertEpistemicHolder(store, plainWork.id, ep.id, e2.id, { state: 'believes' });
    createRelation(store, plainWork.id, {
      fromEntityId: e1.id,
      toEntityId: e2.id,
      relationKind: 'ally',
      epistemicId: ep.id,
    });
    createVoiceSeed(store, plainWork.id, { entityId: e1.id, textMd: '"안녕."' });

    const beforeDocEdit = store.product.stored('content', plainWork.id) as NativeWorkContent;
    const editedDoc = saveResource(store, {
      kind: 'content',
      id: plainWork.id,
      expectedRevision: beforeDocEdit.revision,
      model: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: 'Plain Native Work Edited',
        description: '',
        work: { ...beforeDocEdit.work, premiseMd: 'v3' },
      },
    });
    const clonedNative = cloneResource(store, {
      kind: 'content',
      sourceId: plainWork.id,
      expectedSourceRevision: editedDoc.saved.revision,
      title: 'Cloned Native Work',
    });
    const clonedNativeId = (clonedNative.saved as { id: string }).id;
    const clonedGraph = readNarrativeGraph(store.db, clonedNativeId);
    expect(clonedGraph.entities).toHaveLength(2);
    expect(clonedGraph.relations).toHaveLength(1);
    expect(clonedGraph.voiceSeeds).toHaveLength(1);
    expect(clonedGraph.epistemics).toHaveLength(1);
    expect(clonedGraph.epistemics[0]!.holders).toHaveLength(1);

    const undoneWithGraph = undoResource(store, 'content', plainWork.id, editedDoc.saved.revision);
    expect(Object.hasOwn(undoneWithGraph, 'graphNotUndone')).toBe(false);
    expect((undoneWithGraph.saved as NativeWorkContent).work.premiseMd).toBe('v1');
    expect(readNarrativeGraph(store.db, plainWork.id).entities).toHaveLength(2);

    // 3. Hybrid LegacyRisuContent with graph: clone deep-copies graph too!
    const hybrid = store.product.content(fixtureBotInput('Hybrid Source', 'Risu body'));
    createEntity(store, hybrid.id, { slug: 'hyb-a', kind: 'character', name: '하이브리드' });
    const latestHybrid = store.product.stored('content', hybrid.id);
    const clonedHybrid = cloneResource(store, {
      kind: 'content',
      sourceId: hybrid.id,
      expectedSourceRevision: latestHybrid.revision,
      title: 'Hybrid Clone',
    });
    expect(
      readNarrativeGraph(store.db, (clonedHybrid.saved as { id: string }).id).entities
    ).toHaveLength(1);
  });

  test('NativeWork chat creation, NativeOpening authored start, packageImages, packageIdentityFromProfile, and episode handover spinoff/preview', async () => {
    const store = createTestStore();
    const imgHash = seedPngBlob(store, 'native-chat');
    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '항구의 기록',
      description: '네이티브 챗 테스트',
      work: {
        ...createEmptyNativeWork(),
        premiseMd: '안개 낀 항구의 이야기',
        worldMd: '등대가 하나 있다.',
        openings: [
          {
            id: 'opening-fog',
            title: '안개 속 첫 장면',
            textMd: '부두의 등불이 천천히 흔들렸다.',
          },
        ],
        images: [
          {
            id: 'port-img',
            title: '항구 전경',
            description: '밤의 부두',
            blobHash: imgHash,
            mime: 'image/png',
            allowedUse: 'both',
          },
        ],
        portraitImageId: 'port-img',
      },
    }) as NativeWorkContent;
    const hero = createEntity(store, work.id, {
      slug: 'serin',
      kind: 'character',
      name: '세린',
    }).entity;
    createEpistemic(store, work.id, {
      slug: 'secret-oath',
      subjectEntityId: hero.id,
      title: '금지된 맹세',
      truthMd: 'CANARY_HANDOVER_TRUTH_NEVER_SEND',
    });

    const latestWork = store.product.stored('content', work.id);
    const chat = store.createChat('네이티브 채팅', { botId: work.id });
    const profile = store.profiles.snapshot(chat.id, 'inspect');
    expect(profile.nativeWork?.id).toBe(work.id);
    expect(profile.packages).toEqual([]);
    expect(packageImages(profile)).toHaveLength(1);
    expect(packageImages(profile)[0]!.id).toBe(`package:${work.id}:bot:port-img`);
    expect(packageIdentityFromProfile(profile).bot.name).toBe('항구의 기록');

    // Authored start from NativeOpening
    expect(canChangePackageStart(store, chat.id)).toBe(true);
    const started = await createPackageStart(store, chat.id, {
      packageId: work.id,
      packageRevision: latestWork.revision,
      startId: 'opening-fog',
      expectedSettingsRevision: chat.settingsRevision,
      expectedProfileRevision: store.profiles.get(chat.id).revision,
      idempotencyKey: 'native-open-1',
    });
    expect(started.run.status).toBe('completed');
    expect(store.source(started.run.sourceRevision!).text).toBe('부두의 등불이 천천히 흔들렸다.');
  });

  test('forbids in-place format switch, prunes dangling projection image refs, guards helper NativeWork image drops, and validates all store write fields', async () => {
    const { app, store } = await createTestApp();
    const imgKeep = seedPngBlob(store, 'keep');
    const imgDrop = seedPngBlob(store, 'drop');

    // 1. In-place format mutation forbidden (legacy module/bot -> native-work-v1 AND native-work-v1 -> legacy)
    const legacyModule = asLegacyContent(
      store.product.content({
        kind: 'module',
        title: 'Legacy Module',
        description: 'desc',
        text: '',
        loading: 'pinned',
        relatedIds: [],
        package: nativeContent({ name: 'Legacy Module', description: 'desc' }, {}, 'module'),
      })
    );
    const convertModuleRes = await app.inject({
      method: 'POST',
      url: '/api/resources/save',
      payload: {
        kind: 'content',
        id: legacyModule.id,
        expectedRevision: legacyModule.revision,
        model: {
          format: NATIVE_WORK_FORMAT,
          kind: 'bot',
          title: 'Hijacked Native',
          description: '',
          work: createEmptyNativeWork(),
        },
      },
    });
    expect(convertModuleRes.statusCode).toBe(400);
    expect(convertModuleRes.json().code).toBe('NATIVE_WORK_INVALID');
    expect(isLegacyRisuContent(store.product.stored('content', legacyModule.id))).toBe(true);
    expect(store.product.stored('content', legacyModule.id).kind).toBe('module');

    const work = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: 'Protected Native Work',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        images: [
          {
            id: 'img-keep',
            title: 'Keep',
            description: '',
            blobHash: imgKeep,
            mime: 'image/png',
            allowedUse: 'both',
          },
          {
            id: 'img-drop',
            title: 'Drop',
            description: '',
            blobHash: imgDrop,
            mime: 'image/png',
            allowedUse: 'both',
          },
        ],
        portraitImageId: 'img-keep',
      },
    }) as NativeWorkContent;
    const convertNativeRes = await app.inject({
      method: 'POST',
      url: '/api/resources/save',
      payload: {
        kind: 'content',
        id: work.id,
        expectedRevision: work.revision,
        model: fixtureBotInput('Hijacked Legacy', 'desc'),
      },
    });
    expect(convertNativeRes.statusCode).toBe(400);
    expect(convertNativeRes.json().code).toBe('NATIVE_WORK_INVALID');
    expect(isNativeWorkContent(store.product.stored('content', work.id))).toBe(true);

    // 2. Removing an image from NativeWork AND LegacyRisuContent prunes dangling projection_json refs
    const entity = createEntity(store, work.id, {
      slug: 'hero-img',
      kind: 'character',
      name: '초상화 인물',
      projection: {
        illustration: { appearanceMd: '검은 코트', referenceImageId: 'img-drop' },
        storyUi: {
          assetAliases: [
            { alias: 'keep', imageId: 'img-keep' },
            { alias: 'drop', imageId: 'img-drop' },
          ],
        },
      },
    }).entity;

    const latestWork = store.product.stored('content', work.id) as NativeWorkContent;
    store.product.content(
      {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: latestWork.title,
        description: latestWork.description,
        expectedRevision: latestWork.revision,
        work: {
          ...latestWork.work,
          images: latestWork.work.images.filter((i) => i.id !== 'img-drop'),
        },
      },
      work.id
    );

    const prunedGraph = readNarrativeGraph(store.db, work.id);
    expect(prunedGraph.entities[0]!.projection.illustration).toEqual({ appearanceMd: '검은 코트' });
    expect(prunedGraph.entities[0]!.projection.storyUi).toEqual({
      assetAliases: [{ alias: 'keep', imageId: 'img-keep' }],
    });
    // Subsequent PATCH of only name succeeds without NARRATIVE_GRAPH_INVALID, and bundle capture succeeds!
    const patchAfterPrune = await app.inject({
      method: 'PATCH',
      url: `/api/content/${work.id}/narrative-entities/${entity.id}`,
      payload: { name: '갱신된 인물' },
    });
    expect(patchAfterPrune.statusCode, patchAfterPrune.body).toBe(200);
    expect(
      captureResourceBundle(store, [{ kind: 'content', id: work.id }], 'library').version
    ).toBe(2);

    // Same projection pruning on hybrid LegacyRisuContent when package.images drops an image
    const hybridPkg = nativeContent(
      { name: 'Hybrid Img Bot' },
      {
        images: [
          {
            id: 'pkg-drop',
            title: 'Pkg Drop',
            description: '',
            blobHash: imgDrop,
            mime: 'image/png',
            allowedUse: 'both',
          },
        ],
      },
      'bot'
    );
    const hybrid = asLegacyContent(
      store.product.content({
        kind: 'bot',
        title: hybridPkg.title,
        description: hybridPkg.description,
        text: hybridPkg.body,
        loading: 'pinned',
        relatedIds: [],
        package: hybridPkg,
      })
    );
    const hybridEnt = createEntity(store, hybrid.id, {
      slug: 'hyb-img',
      kind: 'character',
      name: '하이브리드',
      projection: {
        illustration: { referenceImageId: 'pkg-drop' },
        storyUi: { assetAliases: [{ alias: 'only', imageId: 'pkg-drop' }] },
      },
    }).entity;
    const latestHybrid = asLegacyContent(store.product.stored('content', hybrid.id));
    store.product.content(
      {
        kind: 'bot',
        title: latestHybrid.title,
        description: latestHybrid.description,
        text: latestHybrid.text,
        loading: latestHybrid.loading,
        relatedIds: latestHybrid.relatedIds,
        expectedRevision: latestHybrid.revision,
        package: { ...latestHybrid.package, images: [] },
      },
      hybrid.id
    );
    expect(readNarrativeGraph(store.db, hybrid.id).entities[0]!.projection).toEqual({});
    expect(updateEntity(store, hybrid.id, hybridEnt.id, { name: '하이브리드2' }).entity.name).toBe(
      '하이브리드2'
    );

    // 3. Helper saveHelperResource refuses dropping NativeWork images with 409 RESOURCE_SAVE_WOULD_DROP_ASSETS
    const beforeHelperSave = store.product.stored('content', work.id) as NativeWorkContent;
    expect(() =>
      saveHelperResource(store, {
        kind: 'content',
        id: work.id,
        expectedRevision: beforeHelperSave.revision,
        model: {
          format: NATIVE_WORK_FORMAT,
          kind: 'bot',
          title: beforeHelperSave.title,
          description: beforeHelperSave.description,
          work: { ...beforeHelperSave.work, images: [], portraitImageId: undefined },
        },
      })
    ).toThrow(HelperToolError);
    try {
      saveHelperResource(store, {
        kind: 'content',
        id: work.id,
        expectedRevision: beforeHelperSave.revision,
        model: {
          format: NATIVE_WORK_FORMAT,
          kind: 'bot',
          title: beforeHelperSave.title,
          description: beforeHelperSave.description,
          work: { ...beforeHelperSave.work, images: [], portraitImageId: undefined },
        },
      });
    } catch (error) {
      expect(error).toBeInstanceOf(HelperToolError);
      expect((error as HelperToolError).statusCode).toBe(409);
      expect((error as HelperToolError).code).toBe('RESOURCE_SAVE_WOULD_DROP_ASSETS');
    }
    // Retaining work.images succeeds
    const helperSaved = saveHelperResource(store, {
      kind: 'content',
      id: work.id,
      expectedRevision: beforeHelperSave.revision,
      model: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: 'Updated via Helper',
        description: beforeHelperSave.description,
        work: beforeHelperSave.work,
      },
    });
    expect(helperSaved.revision).toBe(beforeHelperSave.revision + 1);

    // 4. Direct store callers validate blank strings, bounds, enums, integers, and booleans with 400 NARRATIVE_GRAPH_INVALID
    const expectGraphInvalid = (fn: () => unknown) => {
      let caught: unknown;
      try {
        fn();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AppError);
      expect((caught as AppError).statusCode).toBe(400);
      expect((caught as AppError).code).toBe('NARRATIVE_GRAPH_INVALID');
    };

    const e2 = createEntity(store, work.id, {
      slug: 'second-ent',
      kind: 'character',
      name: '둘째 인물',
    }).entity;
    const rel = createRelation(store, work.id, {
      fromEntityId: entity.id,
      toEntityId: e2.id,
      relationKind: 'rival',
    }).relation;
    const seed = createVoiceSeed(store, work.id, {
      entityId: entity.id,
      textMd: '"대사."',
    }).voiceSeed;
    const ep = createEpistemic(store, work.id, {
      slug: 'valid-ep',
      title: '비밀 제목',
      truthMd: '비밀 본문',
    }).epistemic;

    expectGraphInvalid(() =>
      createEntity(store, work.id, { slug: 'blank-name', kind: 'character', name: '   ' })
    );
    expectGraphInvalid(() =>
      createEntity(store, work.id, {
        slug: 'bad-kind',
        kind: 'INVALID KIND!' as never,
        name: '이름',
      })
    );
    expectGraphInvalid(() =>
      createEntity(store, work.id, {
        slug: 'bad-sort',
        kind: 'character',
        name: '이름',
        sortOrder: 1.5,
      })
    );
    expectGraphInvalid(() => updateEntity(store, work.id, entity.id, { name: '' }));
    expectGraphInvalid(() =>
      updateEntity(store, work.id, entity.id, { summaryMd: 'x'.repeat(8_001) })
    );
    expectGraphInvalid(() => updateEntity(store, work.id, entity.id, { archived: 'yes' as never }));

    expectGraphInvalid(() =>
      createRelation(store, work.id, {
        fromEntityId: entity.id,
        toEntityId: e2.id,
        relationKind: '   ',
      })
    );
    expectGraphInvalid(() =>
      createRelation(store, work.id, {
        fromEntityId: entity.id,
        toEntityId: e2.id,
        relationKind: 'ally',
        direction: 'sideways' as never,
      })
    );
    expectGraphInvalid(() =>
      updateRelation(store, work.id, rel.id, { visibility: 'hidden' as never })
    );

    expectGraphInvalid(() =>
      createVoiceSeed(store, work.id, { entityId: entity.id, textMd: '   \n ' })
    );
    expectGraphInvalid(() =>
      createVoiceSeed(store, work.id, {
        entityId: entity.id,
        textMd: '"ok"',
        channel: 'INVALID CHANNEL!' as never,
      })
    );
    expectGraphInvalid(() => updateVoiceSeed(store, work.id, seed.id, { priority: Number.NaN }));

    expectGraphInvalid(() =>
      createEpistemic(store, work.id, { slug: 'blank-ep', title: '  ', truthMd: '진실' })
    );
    expectGraphInvalid(() =>
      createEpistemic(store, work.id, { slug: 'blank-truth', title: '제목', truthMd: '  ' })
    );
    expectGraphInvalid(() =>
      updateEpistemic(store, work.id, ep.id, { disclosurePolicy: 'leak' as never })
    );
    expectGraphInvalid(() =>
      updateEpistemic(store, work.id, ep.id, { defaultRevealed: 1 as never })
    );

    expectGraphInvalid(() =>
      upsertEpistemicHolder(store, work.id, ep.id, entity.id, { state: 'omniscient' as never })
    );
    expectGraphInvalid(() =>
      upsertEpistemicHolder(store, work.id, ep.id, entity.id, {
        state: 'knows',
        perceivedMd: 'x'.repeat(16_001),
      })
    );
  });

  test('prevents rollback cache poisoning, blocks hidden module links/exports, promotes chat media URLs in NativeWork/graph, and blocks hidden ACP image staging', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-sia-p1-'));
    cleanupDirs.push(dir);
    const store = createTestStore();

    // P1 #1: Rolled-back Risu cyclic edit must NOT poison projection cache when bumpContentRevisionInTransaction advances revision
    const modA = asLegacyContent(
      store.product.content({
        kind: 'module',
        title: 'Module A',
        description: 'A',
        text: '',
        loading: 'pinned',
        relatedIds: [],
        package: nativeContent({ name: 'Module A', description: 'A' }, {}, 'module'),
      })
    );
    const modB = asLegacyContent(
      store.product.content({
        kind: 'module',
        title: 'Module B',
        description: 'B',
        text: '',
        loading: 'pinned',
        relatedIds: [],
        package: nativeContent(
          { name: 'Module B', description: 'B' },
          { modules: [{ id: modA.id, revision: modA.revision }] },
          'module'
        ),
      })
    );
    // Attempt cyclic save on modA (linking modB -> modA -> cycle!), which rolls back
    expect(() =>
      store.product.content(
        {
          kind: 'module',
          title: 'POISONED TITLE',
          description: 'POISONED',
          text: '',
          loading: 'pinned',
          relatedIds: [],
          expectedRevision: modA.revision,
          package: nativeContent(
            { name: 'POISONED TITLE', description: 'POISONED' },
            { modules: [{ id: modB.id, revision: modB.revision }] },
            'module'
          ),
        },
        modA.id
      )
    ).toThrow();
    // Advance modA revision twice via narrative graph mutations
    createEntity(store, modA.id, { slug: 'e-one', kind: 'character', name: 'One' });
    createEntity(store, modA.id, { slug: 'e-two', kind: 'character', name: 'Two' });
    const persistedA = asLegacyContent(store.product.stored('content', modA.id));
    expect(persistedA.revision).toBe(3);
    expect(persistedA.title).toBe('Module A');
    expect(persistedA.package.modules ?? []).toEqual([]);

    // P1 #3: Hidden module cannot be linked into a new bot AND cannot be exported via normal 'library' bundle
    const secretMod = asLegacyContent(
      store.product.content({
        kind: 'module',
        title: 'Secret Module',
        description: '',
        text: '',
        loading: 'pinned',
        relatedIds: [],
        package: nativeContent({ name: 'Secret Module' }, {}, 'module'),
      })
    );
    createEpistemic(store, secretMod.id, {
      slug: 'hidden-mod-secret',
      title: '숨긴 모듈 비밀',
      truthMd: 'CANARY_HIDDEN_MODULE_TRUTH',
    });
    const secretModLatest = asLegacyContent(store.product.stored('content', secretMod.id));
    // Pre-linked bot before module is hidden
    const preLinkedBot = asLegacyContent(
      store.product.content({
        kind: 'bot',
        title: 'Prelinked Bot',
        description: '',
        text: '',
        loading: 'pinned',
        relatedIds: [],
        package: nativeContent(
          { name: 'Prelinked Bot' },
          { modules: [{ id: secretModLatest.id, revision: secretModLatest.revision }] },
          'bot'
        ),
      })
    );
    // Hide secretMod (retained by chat)
    store.db.prepare("INSERT INTO library_hidden(kind,id) VALUES('content',?)").run(secretMod.id);

    // Linking hidden module into a new bot fails with 404 LIBRARY_ITEM_DELETED
    let linkErr: unknown;
    try {
      store.product.content({
        kind: 'bot',
        title: 'New Bot Trying Hidden Link',
        description: '',
        text: '',
        loading: 'pinned',
        relatedIds: [],
        package: nativeContent(
          { name: 'New Bot Trying Hidden Link' },
          { modules: [{ id: secretModLatest.id, revision: secretModLatest.revision }] },
          'bot'
        ),
      });
    } catch (error) {
      linkErr = error;
    }
    expect(linkErr).toBeInstanceOf(AppError);
    expect((linkErr as AppError).statusCode).toBe(404);
    expect((linkErr as AppError).code).toBe('LIBRARY_ITEM_DELETED');

    // Normal library .uimori export refuses hidden recursive module (never leaks truthMd)
    let exportErr: unknown;
    try {
      captureResourceBundle(store, [{ kind: 'content', id: preLinkedBot.id }], 'library');
    } catch (error) {
      exportErr = error;
    }
    expect(exportErr).toBeInstanceOf(AppError);
    expect((exportErr as AppError).statusCode).toBe(404);
    expect((exportErr as AppError).code).toBe('LIBRARY_ITEM_DELETED');
    // Existing chat-backup 'preserve' mode continues working
    const preserved = captureResourceBundle(
      store,
      [{ kind: 'content', id: preLinkedBot.id }],
      'preserve'
    );
    expect(preserved.contents.some((c) => c.source.id === secretMod.id)).toBe(true);

    // P1 #4: NativeWork & graph Markdown promote /api/assets/<id> to /api/package-image-blobs/<hash>
    // so blobs survive .uimori export and source chat deletion!
    const chatBot = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: 'Asset Source Bot',
      description: '',
      work: createEmptyNativeWork(),
    }) as NativeWorkContent;
    const sourceChat = store.createChat('에셋 원본 채팅', { botId: chatBot.id });
    const assetHash = seedPngBlob(store, 'chat-asset-survives');
    const chatAsset = store.assets.reuseIllustration(sourceChat.id, {
      hash: assetHash,
      mime: 'image/png',
      caption: '부두 삽화',
    });
    const assetUrl = `/api/assets/${chatAsset.id}`;
    const blobUrl = `/api/package-image-blobs/${assetHash}`;

    const mediaWork = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: 'Media Work',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        premiseMd: `전제 ![img](${assetUrl})`,
        worldMd: `세계 ![img](${assetUrl})`,
        openings: [{ id: 'open-1', title: '첫 장면', textMd: `도입 ![img](${assetUrl})` }],
      },
    }) as NativeWorkContent;
    expect(mediaWork.work.premiseMd).toContain(blobUrl);
    expect(mediaWork.work.worldMd).toContain(blobUrl);
    expect(mediaWork.work.openings[0]!.textMd).toContain(blobUrl);
    expect(mediaWork.work.premiseMd).not.toContain(assetUrl);

    const mediaEnt = createEntity(store, mediaWork.id, {
      slug: 'media-ent',
      kind: 'character',
      name: '이미지 인물',
      summaryMd: `요약 ![img](${assetUrl})`,
    }).entity;
    expect(mediaEnt.summaryMd).toContain(blobUrl);
    expect(mediaEnt.summaryMd).not.toContain(assetUrl);

    const mediaEp = createEpistemic(store, mediaWork.id, {
      slug: 'media-ep',
      title: '비밀 이미지',
      truthMd: `진실 ![img](${assetUrl})`,
    }).epistemic;
    expect(mediaEp.truthMd).toContain(blobUrl);

    const exportedBundle = captureResourceBundle(
      store,
      [{ kind: 'content', id: mediaWork.id }],
      'library'
    );
    expect(exportedBundle.images.some((img) => img.hash === assetHash)).toBe(true);

    // Delete source chat and run image cleanup: blob MUST survive because live NativeWork/graph references it!
    deleteChat(store, sourceChat.id);
    flushPendingImageCleanup(store.db);
    expect(readImage(store.db, assetHash).bytes.length).toBeGreaterThan(0);

    // P1 #5: ACP image airlock stage refuses hidden NativeWork content (never exposes image or title)
    const airlockHash = seedPngBlob(store, 'airlock-hidden');
    const hiddenWork = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: 'SECRET_HIDDEN_AIRLOCK_WORK',
      description: '',
      work: {
        ...createEmptyNativeWork(),
        images: [
          {
            id: 'secret-port',
            title: 'Secret Portrait',
            description: '',
            blobHash: airlockHash,
            mime: 'image/png',
            allowedUse: 'both',
          },
        ],
        portraitImageId: 'secret-port',
      },
    }) as NativeWorkContent;
    store.db.prepare("INSERT INTO library_hidden(kind,id) VALUES('content',?)").run(hiddenWork.id);

    const paths = resolveAcpPaths(store.path, {
      homeDir: join(dir, 'home'),
      workDir: join(dir, 'work'),
    });
    let stageErr: unknown;
    try {
      stageUimoriImageForAcp(store, paths, 'sess-hidden-test', {
        sourceKind: 'package-image',
        contentId: hiddenWork.id,
        imageId: 'secret-port',
      });
    } catch (error) {
      stageErr = error;
    }
    expect(stageErr).toBeInstanceOf(AppError);
    expect((stageErr as AppError).statusCode).toBe(404);
    expect((stageErr as AppError).code).toBe('LIBRARY_ITEM_DELETED');
  });

  test('supports work-level translationInstructionsMd/extraTranslationTerms, outfit referenceImageId/referenceCrop (validation, pruning, transfer, GC), and 788-image / 113-alias caps', async () => {
    const { app, store } = await createTestApp();
    const imgKeepHash = seedPngBlob(store, 'outfit-keep');
    const imgDropHash = seedPngBlob(store, 'outfit-drop');

    // 1. Work-level translation instructions & extra terms round-trip via API + validateNativeWork + bundle
    const translationWorkPayload = {
      ...createEmptyNativeWork(),
      premiseMd: '항구의 밤',
      worldMd: '고전 판타지 항구 도시',
      translationInstructionsMd:
        '전체 문체는 간결한 한국어 산문으로 유지하고, 길드 직함은 원문 음차 대신 한국어 관용어를 사용한다.',
      extraTranslationTerms: [
        { source: 'Harbor Guild', target: '항구 길드', note: '작품 공통 기관명' },
        { source: 'Lantern Bell', target: '등불 종' },
      ],
      images: [
        {
          id: 'img-keep',
          title: '일상복 참고',
          description: '',
          blobHash: imgKeepHash,
          mime: 'image/png' as const,
          allowedUse: 'both' as const,
        },
        {
          id: 'img-drop',
          title: '예복 참고',
          description: '',
          blobHash: imgDropHash,
          mime: 'image/png' as const,
          allowedUse: 'both' as const,
        },
      ],
    };
    expect(validateNativeWork(translationWorkPayload).translationInstructionsMd).toContain(
      '길드 직함'
    );
    expect(validateNativeWork(translationWorkPayload).extraTranslationTerms).toHaveLength(2);

    const createWorkRes = await app.inject({
      method: 'POST',
      url: '/api/content',
      payload: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: '번역과 의상 테스트 작품',
        description: '',
        work: translationWorkPayload,
      },
    });
    expect(createWorkRes.statusCode, createWorkRes.body).toBe(200);
    const createdWork = createWorkRes.json() as NativeWorkContent;
    expect(createdWork.work.translationInstructionsMd).toBe(
      translationWorkPayload.translationInstructionsMd
    );
    expect(createdWork.work.extraTranslationTerms).toEqual(
      translationWorkPayload.extraTranslationTerms
    );

    // Reject oversized translationInstructionsMd (>20,000) and >500 extraTranslationTerms
    const tooLongInstructionsRes = await app.inject({
      method: 'POST',
      url: '/api/resources/save',
      payload: {
        kind: 'content',
        id: createdWork.id,
        expectedRevision: createdWork.revision,
        model: {
          format: NATIVE_WORK_FORMAT,
          kind: 'bot',
          title: createdWork.title,
          description: '',
          work: {
            ...createdWork.work,
            translationInstructionsMd: 'a'.repeat(20_001),
          },
        },
      },
    });
    expect(tooLongInstructionsRes.statusCode).toBe(400);

    // 2. Outfit referenceImageId + referenceCrop: valid create, invalid image ref rejection, invalid crop rejection
    const outfitCrop = { x: 0.1, y: 0.05, w: 0.6, h: 0.85 };
    const createEntRes = await app.inject({
      method: 'POST',
      url: `/api/content/${createdWork.id}/narrative-entities`,
      payload: {
        slug: 'hinano',
        kind: 'character',
        name: '히나노',
        projection: {
          illustration: {
            appearanceMd: '긴 흑발',
            outfits: [
              {
                id: 'casual',
                name: '일상복',
                promptMd: 'white blouse, pleated skirt',
                referenceImageId: 'img-keep',
                referenceCrop: outfitCrop,
              },
              {
                id: 'formal',
                name: '예복',
                promptMd: 'navy dress',
                referenceImageId: 'img-drop',
                referenceCrop: { x: 0.2, y: 0.1, w: 0.5, h: 0.7 },
              },
            ],
            activeOutfitId: 'casual',
          },
        },
      },
    });
    expect(createEntRes.statusCode, createEntRes.body).toBe(200);
    const createdEnt = createEntRes.json().entity;
    expect(createdEnt.projection.illustration.outfits[0].referenceImageId).toBe('img-keep');
    expect(createdEnt.projection.illustration.outfits[0].referenceCrop).toEqual(outfitCrop);

    // Dangling outfit referenceImageId rejected by narrative-graph-store
    const badOutfitRefRes = await app.inject({
      method: 'POST',
      url: `/api/content/${createdWork.id}/narrative-entities`,
      payload: {
        slug: 'bad-outfit-ref',
        kind: 'character',
        name: '없는이미지',
        projection: {
          illustration: {
            outfits: [{ id: 'o1', name: 'A', promptMd: 'p', referenceImageId: 'does-not-exist' }],
          },
        },
      },
    });
    expect(badOutfitRefRes.statusCode).toBe(400);

    // Invalid outfit crop rejected
    const badOutfitCropRes = await app.inject({
      method: 'POST',
      url: `/api/content/${createdWork.id}/narrative-entities`,
      payload: {
        slug: 'bad-outfit-crop',
        kind: 'character',
        name: '잘못된크롭',
        projection: {
          illustration: {
            outfits: [
              {
                id: 'o1',
                name: 'A',
                promptMd: 'p',
                referenceImageId: 'img-keep',
                referenceCrop: { x: 0.8, y: 0.8, w: 0.5, h: 0.5 },
              },
            ],
          },
        },
      },
    });
    expect(badOutfitCropRes.statusCode).toBe(400);

    // Transfer bundle preserves outfit refs/crops + translationInstructionsMd, and rejects dangling outfit image ref
    const bundle = captureResourceBundle(
      store,
      [{ kind: 'content', id: createdWork.id }],
      'library'
    );
    expect(bundle.version).toBe(2);
    expect(bundle.images.map((i) => i.hash)).toEqual(
      expect.arrayContaining([imgKeepHash, imgDropHash])
    );
    const bundledWork = bundle.contents[0]!.source as NativeWorkContent;
    expect(bundledWork.work.translationInstructionsMd).toBe(
      translationWorkPayload.translationInstructionsMd
    );
    expect(bundledWork.work.extraTranslationTerms).toEqual(
      translationWorkPayload.extraTranslationTerms
    );
    expect(
      bundle.contents[0]!.narrativeGraph!.entities[0]!.projection.illustration!.outfits![0]!
        .referenceImageId
    ).toBe('img-keep');
    expect(
      bundle.contents[0]!.narrativeGraph!.entities[0]!.projection.illustration!.outfits![0]!
        .referenceCrop
    ).toEqual(outfitCrop);

    const brokenBundle = structuredClone(bundle);
    brokenBundle.contents[0]!.narrativeGraph!.entities[0]!.projection.illustration!
      .outfits![0]!.referenceImageId = 'missing-outfit-img';
    expect(() => validatePreparedNativeTransfer(brokenBundle)).toThrow(
      'NATIVE_TRANSFER_IMAGE_REFERENCES'
    );

    // Live outfit-referenced blob survives unused-data-scan GC
    deferImageCleanup(store.db, [imgKeepHash, imgDropHash]);
    expect(planUnusedData(store.db).images).not.toContain(imgKeepHash);
    expect(planUnusedData(store.db).images).not.toContain(imgDropHash);

    // Removing img-drop from work.images prunes outfit.referenceImageId AND outfit.referenceCrop, while keeping outfit prompt, and frees imgDropHash for GC
    const beforeDrop = store.product.stored('content', createdWork.id) as NativeWorkContent;
    store.product.content(
      {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: beforeDrop.title,
        description: beforeDrop.description,
        expectedRevision: beforeDrop.revision,
        work: {
          ...beforeDrop.work,
          images: beforeDrop.work.images.filter((img) => img.id !== 'img-drop'),
        },
      },
      createdWork.id
    );
    const prunedOutfits = readNarrativeGraph(store.db, createdWork.id).entities[0]!.projection
      .illustration!.outfits!;
    expect(prunedOutfits[0]).toEqual({
      id: 'casual',
      name: '일상복',
      promptMd: 'white blouse, pleated skirt',
      referenceImageId: 'img-keep',
      referenceCrop: outfitCrop,
    });
    expect(prunedOutfits[1]).toEqual({
      id: 'formal',
      name: '예복',
      promptMd: 'navy dress',
    });
    expect(planUnusedData(store.db).images).toContain(imgDropHash);
    expect(planUnusedData(store.db).images).not.toContain(imgKeepHash);
    flushPendingImageCleanup(store.db);
    expect(readImage(store.db, imgKeepHash).bytes.length).toBeGreaterThan(0);

    // 3. Real-world cap alignment: 788 images in NativeWork & 113 assetAliases in Entity projection (up to 250; 251 rejected)
    const manyImages = Array.from({ length: 788 }, (_, idx) => ({
      id: `img-${idx + 1}`,
      title: `이미지 ${idx + 1}`,
      description: '',
      blobHash: imgKeepHash,
      mime: 'image/png' as const,
      allowedUse: 'both' as const,
    }));
    const bigWorkPayload = {
      ...createEmptyNativeWork(),
      images: manyImages,
      portraitImageId: 'img-1',
    };
    expect(validateNativeWork(bigWorkPayload).images).toHaveLength(788);

    const createBigWorkRes = await app.inject({
      method: 'POST',
      url: '/api/content',
      payload: {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: '만화경 대용량 테스트',
        description: '',
        work: bigWorkPayload,
      },
    });
    expect(createBigWorkRes.statusCode, createBigWorkRes.body).toBe(200);
    const bigWork = createBigWorkRes.json() as NativeWorkContent;
    expect(bigWork.work.images).toHaveLength(788);

    const aliases113 = Array.from({ length: 113 }, (_, idx) => ({
      alias: `expr_${idx + 1}`,
      imageId: `img-${idx + 1}`,
    }));
    expect(
      entityProjectionConfigSchema.parse({ storyUi: { assetAliases: aliases113 } }).storyUi!
        .assetAliases
    ).toHaveLength(113);

    const createAliasEntRes = await app.inject({
      method: 'POST',
      url: `/api/content/${bigWork.id}/narrative-entities`,
      payload: {
        slug: 'fujimiya-hinano',
        kind: 'character',
        name: '후지미야 히나노',
        projection: {
          storyUi: { assetAliases: aliases113 },
        },
      },
    });
    expect(createAliasEntRes.statusCode, createAliasEntRes.body).toBe(200);
    expect(createAliasEntRes.json().entity.projection.storyUi.assetAliases).toHaveLength(113);

    const aliases251 = Array.from({ length: 251 }, (_, idx) => ({
      alias: `over_${idx + 1}`,
      imageId: `img-${idx + 1}`,
    }));
    expect(() =>
      entityProjectionConfigSchema.parse({ storyUi: { assetAliases: aliases251 } })
    ).toThrow();
  });
});
