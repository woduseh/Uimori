import { expect, test } from 'vitest';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { entityManageTool } from '../server/helper/actions/entity-actions.js';
import type { AgentActionContext } from '../server/helper/agent-action-types.js';
import { saveHelperResource } from '../server/helper/helper-resource-tools.js';
import { createTestStore } from './fixtures/story.js';

type Page = {
  entities: { id: string }[];
  epistemics: { id: string; truthMd?: string }[];
  totalEpistemics: number;
  nextRead?: { arguments: Record<string, unknown> };
};

function fixture() {
  const store = createTestStore();
  const { id } = saveHelperResource(store, {
    kind: 'content',
    model: {
      format: NATIVE_WORK_FORMAT,
      title: '비밀을 가진 두 인물',
      entities: [
        { id: 'a', name: '갑', slug: 'tower-a' },
        { id: 'b', name: '을', slug: 'tower-b' },
        { id: 'c', name: '병', slug: 'tower-c', kind: 'location' },
      ],
      epistemics: [
        { id: 's1', subjectEntityId: 'a' },
        { id: 's2', holders: [{ holderEntityId: 'a', state: 'knows' }] },
        { id: 's3', subjectEntityId: 'b' },
        { id: 's4', title: 'Tower key' },
        { id: 's5', subjectEntityId: 'c' },
        { id: 's6', truthMd: 'Hidden Tower' },
      ].map((ep) => ({ title: '비밀', slug: ep.id, truthMd: '진실', ...ep })),
    },
  });
  return (filters: Record<string, unknown>, maxItems = Infinity) => {
    const ctx = {
      mode: 'mcp',
      store,
      readFit: (value: unknown) => {
        const page = value as Page;
        return page.entities.length + page.epistemics.length <= maxItems;
      },
    } as AgentActionContext;
    const pages: Page[] = [];
    let args: Record<string, unknown> | undefined = {
      action: 'graph_read',
      contentId: id,
      limit: 1,
      ...filters,
    };
    while (args) {
      expect(pages.length).toBeLessThan(12);
      const page = entityManageTool.actions.graph_read.handler(
        entityManageTool.schema.parse(args),
        ctx,
        args
      ) as Page;
      pages.push(page);
      args = page.nextRead?.arguments;
    }
    return {
      entities: pages.flatMap((page) => page.entities.map((e) => e.id)),
      secrets: pages.flatMap((page) => page.epistemics.map((e) => e.id)),
      totals: [...new Set(pages.map((page) => page.totalEpistemics))],
      hasTruth: pages.some((page) => page.epistemics.some((e) => 'truthMd' in e)),
    };
  };
}

test('graph_read keeps subject and holder matches across its suggested secret pages', () => {
  const read = fixture();
  expect(read({ query: 'tower-a' })).toEqual({
    entities: ['a'],
    secrets: ['s1', 's2'],
    totals: [2],
    hasTruth: false,
  });
  expect(read({ query: 'tower', sections: ['epistemics'] })).toEqual({
    entities: [],
    secrets: ['s4'],
    totals: [1],
    hasTruth: false,
  });
});

test('entity and secret pages advance independently even when only one row fits', () => {
  const read = fixture();
  const filter = { query: 'Tower', kind: 'character', includeSecrets: true };
  const expected = {
    entities: ['a', 'b'],
    secrets: ['s1', 's2', 's3', 's4', 's6'],
    totals: [5],
    hasTruth: true,
  };
  expect(read(filter)).toEqual(expected);
  expect(read({ ...filter, limit: 9, secretLimit: 2 }, 1)).toEqual(expected);
  expect(read({ ...filter, offset: 1, secretOffset: 2 })).toEqual({
    ...expected,
    entities: ['b'],
    secrets: ['s3', 's4', 's6'],
  });
});

test('unfiltered graph_read never restarts the secret stream on the next entity page', () => {
  const read = fixture();
  expect(read({ secretLimit: 5 })).toEqual({
    entities: ['a', 'b', 'c'],
    secrets: ['s1', 's2', 's3', 's4', 's5', 's6'],
    totals: [6],
    hasTruth: false,
  });
});
