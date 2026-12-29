import { describe, expect, test } from 'vitest';
import { canonicalJson } from '../core/canonical-json.js';
import { canonicalJson as creativePresetCanonicalJson } from '../core/creative-preset.js';

describe('canonicalJson consolidation', () => {
  test('creative-preset re-exports the single canonicalJson implementation', () => {
    expect(creativePresetCanonicalJson).toBe(canonicalJson);
  });

  test('sorts nested object keys deterministically and omits undefined properties', () => {
    expect(
      canonicalJson({
        z: 1,
        a: { d: true, b: undefined, c: [3, { y: 'ok', x: null }] },
        m: undefined,
      })
    ).toBe('{"a":{"c":[3,{"x":null,"y":"ok"}],"d":true},"z":1}');
  });
});
