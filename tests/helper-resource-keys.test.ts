import { expect, test } from 'vitest';
import { createEmptyNativeWork } from '../core/native-work.js';
import { createEmptyNativePersona } from '../core/native-persona.js';
import { patchHelperResource } from '../server/helper/helper-resource-editing.js';
import { readHelperResource } from '../server/helper/helper-resource-reading.js';
import {
  createEntity,
  createRelation,
  readNarrativeGraph,
} from '../server/library/narrative-graph-store.js';
import { measureSql } from '../server/db/sql-metrics.js';
import { createTestStore } from './fixtures/story.js';

function fixture() {
  const store = createTestStore();
  const { id } = store.product.content({
    kind: 'bot',
    format: 'native-work-v1',
    title: '갈림길',
    description: '',
    work: {
      ...createEmptyNativeWork(),
      openings: [
        { id: '1', title: '첫 번째', textMd: 'FIRST' },
        { id: '2', title: '두 번째', textMd: 'SECOND' },
        { id: 'final', title: '세 번째', textMd: 'THIRD' },
      ],
    },
  });
  const read = (path: string) => readHelperResource(store, 'content', id, { path });
  const patch = (...changes: unknown[]) =>
    patchHelperResource(store, 'content', id, undefined, changes);
  return { store, id, read, patch };
}

test('reading individual fields does not load the graph summary', () => {
  const { store, id } = fixture();
  const fields = () => {
    const usage = { statements: 0, elapsedMs: 0 };
    const read = (args: object) =>
      measureSql(usage, () => readHelperResource(store, 'content', id, { ...args }));
    expect(read({ path: '/title' })).toMatchObject({ text: '갈림길' });
    expect(read({ paths: ['/title', '/openings/0/title'] })).toMatchObject({
      items: [{ text: '갈림길' }, { text: '첫 번째' }],
    });
    return usage.statements;
  };
  const empty = fields();
  createEntity(store, id, { kind: 'character', slug: 'alice', name: '앨리스' });
  expect(fields()).toBe(empty);
  expect(readHelperResource(store, 'content', id, {})).toMatchObject({
    narrativeGraphSummary: { entityCount: 1 },
  });
});

test('a display name cannot redirect a graph slug or ID, including a patch creating a nested field', () => {
  const { store, id, read, patch } = fixture();
  const alice = createEntity(store, id, {
    kind: 'character',
    slug: 'alice',
    name: 'bob',
    summaryMd: 'A',
    sortOrder: 0,
  }).entity;
  const bob = createEntity(store, id, {
    kind: 'character',
    slug: 'bob',
    name: 'Bobby',
    summaryMd: 'B',
    sortOrder: 1,
  }).entity;

  expect(read('/entities/bob/summaryMd')).toMatchObject({ text: 'B' });
  expect(read('/entities/Bobby')).toMatchObject({ exists: false });
  patch(
    { op: 'replaceText', path: '/entities/bob/summaryMd', oldText: 'B', newText: 'updated' },
    { op: 'set', path: '/entities/bob/projection/translation/registerMd', value: 'polite' }
  );
  expect(read('/entities/' + bob.id + '/summaryMd')).toMatchObject({ text: 'updated' });
  const graph = readNarrativeGraph(store.db, id);
  expect(graph.entities[0]).toMatchObject({ id: alice.id, summaryMd: 'A', projection: {} });
  expect(graph.entities[1]).toMatchObject({
    id: bob.id,
    projection: { translation: { registerMd: 'polite' } },
  });
  patch({ op: 'remove', path: '/entities/bob' });
  expect(readNarrativeGraph(store.db, id).entities.map((e) => e.id)).toEqual([alice.id]);
});

test('ambiguous graph IDs and slugs require an indexed path and never remap stored references', () => {
  const { store, id, read, patch } = fixture();
  const first = createEntity(store, id, {
    kind: 'character',
    slug: 'first',
    name: 'A',
    sortOrder: 0,
  }).entity;
  const second = createEntity(store, id, {
    kind: 'character',
    slug: first.id,
    name: 'B',
    sortOrder: 1,
  }).entity;
  createRelation(store, id, {
    fromEntityId: first.id,
    toEntityId: second.id,
    relationKind: '친구',
  });
  const ambiguous = '/entities/' + first.id;
  expect(() => read(ambiguous)).toThrow(/ambiguous/i);
  expect(() => patch({ op: 'remove', path: ambiguous })).toThrow(/ambiguous/i);
  expect(read('/entities')).toMatchObject({
    items: [{ idPath: '/entities/first' }, { idPath: '/entities/' + second.id }],
  });
  patch({ op: 'set', path: '/entities/1/summaryMd', value: 'revised' });
  expect(readNarrativeGraph(store.db, id).relations[0]?.fromEntityId).toBe(first.id);
  patch({ op: 'remove', path: '/entities/first' });
  expect(readNarrativeGraph(store.db, id).relations).toEqual([]);
});

test('numeric IDs never advertise a misleading idPath and indexes keep positional semantics', () => {
  const { read, patch } = fixture();
  const list = read('/openings') as { items: { path: string; idPath?: string }[] };
  expect(list.items.map((item) => item.idPath)).toEqual([
    undefined,
    undefined,
    '/work/openings/final',
  ]);
  expect(read(list.items[0]!.path + '/textMd')).toMatchObject({ text: 'FIRST' });
  expect(read('/openings/1/textMd')).toMatchObject({ text: 'SECOND' });
  patch(
    { op: 'set', path: '/openings/1/textMd', value: 'revised' },
    { op: 'move', from: '/openings/1', path: '/openings/final' }
  );
  expect(read('/openings/2/textMd')).toMatchObject({ text: 'revised' });
  expect(read('/openings/0/textMd')).toMatchObject({ text: 'FIRST' });
});

test('profile names cannot shadow IDs on reads, whole-item updates, moves or removals', () => {
  const store = createTestStore();
  const { id } = store.product.content({
    kind: 'persona',
    format: 'native-persona-v1',
    title: '페르소나',
    description: '',
    persona: {
      ...createEmptyNativePersona(),
      appearanceProfiles: [
        { id: 'first', name: 'second', appearance: 'A' },
        { id: 'second', name: 'third', appearance: 'B' },
        { id: 'third', name: 'last', appearance: 'C' },
      ],
    },
  });
  const profiles = '/appearanceProfiles';
  patchHelperResource(store, 'content', id, undefined, [
    { op: 'set', path: profiles + '/second', value: { name: 'third', appearance: 'revised' } },
    { op: 'move', from: profiles + '/second', path: profiles + '/third' },
    { op: 'remove', path: profiles + '/third' },
  ]);
  expect(
    readHelperResource(store, 'content', id, { path: profiles, includeBodies: true })
  ).toMatchObject({
    count: 2,
    items: [
      { value: { id: 'first', name: 'second', appearance: 'A' } },
      { value: { id: 'second', name: 'third', appearance: 'revised' } },
    ],
  });
});
