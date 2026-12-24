import { expect, test } from 'vitest';
import { analyzeCbs } from '../core/cbs-analysis.js';
import type { RisuContentSource } from '../core/risu-native.js';
import {
  createNativeRisuCbs,
  createNativeRisuCbsSession,
  evaluateNativeRisuFields,
  nativeRisuCbsFunctionCatalog,
} from '../server/risu/risu-native-cbs.js';
import { trackNativeRisuEntropy } from '../server/risu/risu-native-entropy.js';
import { trackNativeRisuViewportDependency } from '../server/risu/risu-native-viewport.js';

const native: RisuContentSource = {
  version: 1,
  sourceHash: 'a'.repeat(64),
  card: {
    name: 'Guide',
    nickname: '안내인',
    description: '{{metadata::{{getvar::key}}}}',
    first_mes: '첫 만남',
    extensions: { risuai: { defaultVariables: 'key=mobile' } },
  },
  assets: [],
};

test('legacy #when picks one output but evaluates both branches in order', async () => {
  const result = await evaluateNativeRisuFields({
    native,
    context: { variables: {} },
    fields: {
      choice: '{{#when::1}}A{{setvar::route::A}}{{:else}}B{{setvar::route::B}}{{/when}}',
      next: '{{getvar::route}}',
    },
  });
  expect(result.fields).toEqual({ choice: 'A', next: 'B' });
  expect(result.variables).toEqual({ route: 'B' });
});

test('only evaluated tags contribute viewport and time dependencies across reused sessions', async () => {
  const session = createNativeRisuCbsSession();
  const read = (text: string, width: number) =>
    trackNativeRisuViewportDependency(() =>
      trackNativeRisuEntropy(() =>
        session.evaluate(text, {
          native,
          variables: {},
          now: 1234000,
          viewport: { width, height: 900 },
        })
      )
    );
  try {
    for (const width of [760, 761]) {
      expect(await read('{{description}}', width)).toEqual({
        value: { value: width === 760 ? '1' : '0', entropyUsed: false },
        viewportDependency: 'mobile',
      });
    }
    expect(await read('{{description}}/{{screen_width}}/{{unixtime}}', 390)).toEqual({
      value: { value: '1/390/1234', entropyUsed: true },
      viewportDependency: 'exact',
    });
    expect(await read('{{//{{time}}}}{{#if 0}}{{screenwidth}}{{/if}}{{char}}', 390)).toEqual({
      value: { value: '안내인', entropyUsed: false },
      viewportDependency: 'none',
    });
  } finally {
    await session.close();
  }
});

test('module and local lore lookups follow writes and asset visibility between fields', async () => {
  const card = {
    ...native,
    module: { namespace: 'scene', assets: [['sky', 'sky.png', 'png']] },
  };
  const local = JSON.stringify([{ content: 'local' }]);
  for (const disableAssets of [true, false]) {
    const result = await evaluateNativeRisuFields({
      native: card,
      context: { variables: {}, disableAssets },
      fields: {
        module: '{{moduleenabled::scene}}/{{moduleassetlist::scene}}',
        before: '{{lorebook}}',
        update: '{{setvar::__uimori_local_lore::' + local + '}}',
        after: '{{lorebook}}',
      },
    });
    expect(result.fields.module).toBe(disableAssets ? '1/[]' : '1/["sky"]');
    expect(result.fields.before).toBe('[]');
    expect(result.fields.after).toContain('local');
  }
});

test('a missing browser still reports the context keys requested by CBS', async () => {
  const result = await evaluateNativeRisuFields({
    native,
    context: { variables: {} },
    fields: { dimensions: '{{metadata::browserlang}}|{{screen_width}}|{{screen_height}}' },
  });
  expect(result.fields.dimensions).toBe('||');
  expect(result.issues).toEqual(['browserlanguage', 'screenwidth', 'screenheight']);
});

test('unrecognized calls stay literal and the static checker flags named calls', () => {
  const text = '{{unknown_tag::x}}';
  const cbs = createNativeRisuCbs({ native, variables: {} });
  expect(cbs.parse(text)).toBe(text);
  const analysis = analyzeCbs(text, { catalog: nativeRisuCbsFunctionCatalog() });
  expect(analysis.diagnostics).toContainEqual(
    expect.objectContaining({ code: 'cbs.unknown-function', name: 'unknown_tag' })
  );
});

test('a failed render discards pending writes and leaves the next call usable', () => {
  const variables = { previous: 'old' };
  const cbs = createNativeRisuCbs({ native, variables });
  expect(() => cbs.parse('{{setvar::previous}}{{setvar::new::v}}{{cbr::40000000}}x')).toThrow(
    'RISU_CBS_OUTPUT_LIMIT'
  );
  expect(variables).toEqual({ previous: 'old' });
  expect(cbs.parse('{{getvar::previous}}/{{getvar::new}}')).toBe('old/null');
});
