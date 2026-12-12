import { expect, test } from 'vitest';
import type { RunSnapshot } from '../core/types.js';
import { sourceHash } from '../core/source-history.js';
import { executeStoryRead } from '../core/story-context.js';
import { translationReader } from '../core/translation-context.js';
import { sourceTimeContext } from '../server/library/product-auxiliary.js';

function manuscript(mask: number): RunSnapshot {
  const history = Array.from({ length: 6 }, (_, index) => ({
    revision: 'scene-' + (index + 1),
    text: 'common text ' + (index + 1),
    ...(mask & (1 << index)
      ? {
          sceneContext: {
            revision: 1,
            sceneEnabled: false,
            requestEnabled: true,
            requestText: null,
          },
        }
      : {}),
  }));
  return {
    chatId: 'story',
    history,
    parentRevision: 'scene-6',
    settingsRevision: 1,
    settings: { maxCalls: 3 },
    request: '',
    resources: [],
  };
}

test('story pages count visible matches but read by original scene number across every exclusion pattern', () => {
  for (let mask = 0; mask < 64; mask++) {
    const snapshot = manuscript(mask);
    const expected = [1, 2, 3, 4, 5, 6].filter((number) => !(mask & (1 << (number - 1))));
    for (const query of ['', 'common']) {
      for (const limit of [1, 2, 4]) {
        const seen: number[] = [];
        let offset: number | null = 0;
        do {
          const event = executeStoryRead(snapshot, {
            name: 'story.search',
            callId: 'search',
            args: { query, limit, offset },
          });
          expect(event.denied).toBe(false);
          const page = event.result as {
            results: { sceneNumber: number; revision: string }[];
            total: number;
            nextOffset: number | null;
          };
          expect(page.total).toBe(expected.length);
          expect(page.results.length).toBeLessThanOrEqual(limit);
          for (const item of page.results) {
            expect(item.revision).toBe('scene-' + item.sceneNumber);
            seen.push(item.sceneNumber);
          }
          if (page.nextOffset !== null) expect(page.nextOffset).toBeGreaterThan(offset);
          offset = page.nextOffset;
        } while (offset !== null);
        expect(seen).toEqual(expected);
      }
    }
    for (let sceneNumber = 1; sceneNumber <= 6; sceneNumber++) {
      const event = executeStoryRead(snapshot, {
        name: 'story.read',
        callId: 'read',
        args: { sceneNumber },
      });
      if (!expected.includes(sceneNumber))
        expect(event).toMatchObject({ denied: true, result: { code: 'RESOURCE_UNAVAILABLE' } });
      else
        expect(event.result).toMatchObject({
          sceneNumber,
          text: 'common text ' + sceneNumber,
          sceneScope: { headRevision: 'scene-6', numbering: 'source-ancestry-1-based' },
        });
    }
  }
});

test('translation context and lookup skip excluded originals and their translations', () => {
  const snapshot = manuscript(0b101000);
  expect(
    sourceTimeContext(snapshot, 'translation').previousSources.map((item) => item.revision)
  ).toEqual(['scene-3', 'scene-5']);
  const references = snapshot.history.map((item) => ({
    id: item.revision,
    revision: 1,
    sourceRevision: item.revision,
    sourceHash: sourceHash(item.text),
    text: 'translated ' + item.text,
    manual: false,
  }));
  for (const read of [
    translationReader(snapshot, references),
    translationReader(snapshot, () => references),
  ]) {
    expect(
      read({ name: 'translation.search', callId: 'search', args: { query: 'common' } }).result
    ).toMatchObject({ total: 4 });
    expect(
      read({ name: 'translation.read', callId: 'read', args: { id: 'scene-6' } })
    ).toMatchObject({ denied: true, result: { code: 'RESOURCE_UNAVAILABLE' } });
  }
});
