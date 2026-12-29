import { narrativeOperations } from '#contracts/operations';
import { expect, test } from 'vitest';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import {
  createEntity,
  createEpistemic,
  createVoiceSeed,
  deleteEpistemicHolder,
  readNarrativeGraph,
  updateVoiceSeed,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { diffGraphFields } from '../web/features/library/graph-edit-diff.js';
import { createTestStore } from './fixtures/story.js';

function fixture() {
  const store = createTestStore();
  const { id } = store.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title: '서점',
    description: '골목의 서점',
    work: { ...createEmptyNativeWork(), premiseMd: '하나뿐인 책' },
  });
  const { entity } = createEntity(store, id, { slug: 'mina', name: '미나', kind: 'character' });
  const { epistemic } = createEpistemic(store, id, {
    slug: 'secret',
    title: '책의 비밀',
    truthMd: '표지가 두 겹이다.',
  });
  return { store, id, entityId: entity.id, epistemicId: epistemic.id };
}

test('editing a voice example preserves a concurrent restriction and detects a competing visibility edit', () => {
  const { store, id, entityId, epistemicId } = fixture();
  const original = createVoiceSeed(store, id, { entityId, textMd: '처음' }).voiceSeed;
  const visibility = { kind: 'requires-secret', secretId: epistemicId } as const;
  const remote = updateVoiceSeed(store, id, original.id, { visibility }).voiceSeed;
  expect(remote.updatedAt > original.updatedAt).toBe(true);

  const { patch, baseFields } = diffGraphFields(original, {
    ...original,
    visibility: structuredClone(original.visibility),
    textMd: '수정',
  });
  expect(patch).toEqual({ textMd: '수정' });
  expect(baseFields).toEqual({ textMd: '처음' });
  const request = {
    id,
    seedId: original.id,
    ...patch,
    expectedUpdatedAt: original.updatedAt,
    baseFields,
  };
  expect(narrativeOperations.updateVoiceSeed.input.safeParse(request).success).toBe(true);
  const saved = updateVoiceSeed(store, id, original.id, request);
  expect(saved.voiceSeed).toMatchObject({ visibility, textMd: '수정' });
  expect(() =>
    updateVoiceSeed(store, id, original.id, {
      visibility: { kind: 'author-only' },
      expectedUpdatedAt: original.updatedAt,
      baseFields: { visibility: original.visibility },
    })
  ).toThrowError(
    expect.objectContaining({
      code: 'NARRATIVE_GRAPH_CONFLICT',
      params: expect.objectContaining({
        kind: 'voiceSeed',
        conflictingFields: ['visibility'],
        latest: saved.voiceSeed,
      }),
    })
  );
  expect(readNarrativeGraph(store.db, id).voiceSeeds).toEqual([saved.voiceSeed]);
});

test('holder patches merge different fields, protect the same field and keep legacy upserts', () => {
  const { store, id, entityId, epistemicId } = fixture();
  const ids = { id, epistemicId, holderEntityId: entityId };
  const schema = narrativeOperations.upsertEpistemicHolder.input;
  expect(schema.safeParse({ ...ids, state: 'unaware' }).success).toBe(true);
  expect(schema.safeParse({ ...ids, perceivedMd: '인물' }).success).toBe(false);
  const original = upsertEpistemicHolder(store, id, epistemicId, entityId, {
    state: 'unaware',
    perceivedMd: '원본',
  }).holder;
  const remote = upsertEpistemicHolder(store, id, epistemicId, entityId, {
    state: 'knows',
    coverStoryMd: '새 설명',
  }).holder;
  expect(remote.updatedAt > original.updatedAt).toBe(true);
  const change = {
    expectedUpdatedAt: original.updatedAt,
    perceivedMd: '첫 편집',
    baseFields: { perceivedMd: '원본' },
  };
  expect(schema.safeParse({ ...ids, ...change }).success).toBe(true);
  const saved = upsertEpistemicHolder(store, id, epistemicId, entityId, change);
  expect(saved.holder).toMatchObject({
    state: 'knows',
    perceivedMd: '첫 편집',
    coverStoryMd: '새 설명',
  });
  expect(() =>
    upsertEpistemicHolder(store, id, epistemicId, entityId, { ...change, perceivedMd: '다른 편집' })
  ).toThrowError(
    expect.objectContaining({
      code: 'NARRATIVE_GRAPH_CONFLICT',
      params: expect.objectContaining({
        kind: 'holder',
        conflictingFields: ['perceivedMd'],
        latest: saved.holder,
      }),
    })
  );
  expect(readNarrativeGraph(store.db, id).epistemics[0]?.holders).toEqual([saved.holder]);
});

test('a guarded holder add cannot erase a concurrent add and an edit cannot recreate a deleted row', () => {
  const { store, id, entityId, epistemicId } = fixture();
  const first = upsertEpistemicHolder(store, id, epistemicId, entityId, {
    expectedUpdatedAt: null,
    state: 'knows',
    perceivedMd: '단서',
  }).holder;
  expect(() =>
    upsertEpistemicHolder(store, id, epistemicId, entityId, {
      expectedUpdatedAt: null,
      state: 'unaware',
    })
  ).toThrowError(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
  expect(readNarrativeGraph(store.db, id).epistemics[0]?.holders).toEqual([first]);
  deleteEpistemicHolder(store, id, epistemicId, entityId);
  expect(() =>
    upsertEpistemicHolder(store, id, epistemicId, entityId, {
      expectedUpdatedAt: first.updatedAt,
      state: 'suspects',
    })
  ).toThrowError(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
  expect(readNarrativeGraph(store.db, id).epistemics[0]?.holders).toEqual([]);
});
