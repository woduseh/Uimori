import { expect, test } from 'vitest';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import {
  createEntity,
  createEpistemic,
  createVoiceSeed,
  updateVoiceSeed,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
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

test('partial edits preserve the other fields of a voice example and a holder', () => {
  const { store, id, entityId, epistemicId } = fixture();
  const visibility = { kind: 'requires-secret', secretId: epistemicId } as const;
  const seed = createVoiceSeed(store, id, { entityId, textMd: '처음', visibility }).voiceSeed;
  expect(updateVoiceSeed(store, id, seed.id, { textMd: '수정' }).voiceSeed).toMatchObject({
    textMd: '수정',
    visibility,
  });
  upsertEpistemicHolder(store, id, epistemicId, entityId, {
    state: 'knows',
    coverStoryMd: '원래 설명',
  });
  expect(
    upsertEpistemicHolder(store, id, epistemicId, entityId, { perceivedMd: '새 인식' }).holder
  ).toMatchObject({ state: 'knows', coverStoryMd: '원래 설명', perceivedMd: '새 인식' });
});
