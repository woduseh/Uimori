import { describe, expect, test } from 'vitest';
import { canonicalJson, canonicalJsonOmitUndefined } from '../core/canonical-json.js';
import { canonicalJson as creativePresetCanonicalJson } from '../core/creative-preset.js';
import { assertAllowedObjectKeys, isPlainObject } from '../core/native-content-document.js';
import { asRecord, assertPlainRecord, isPlainRecord } from '../core/plain-record.js';
import { ValidationError } from '../core/validation-error.js';

describe('core/plain-record', () => {
  test('isPlainRecord accepts plain objects and null-prototype objects', () => {
    expect(isPlainRecord({})).toBe(true);
    expect(isPlainRecord({ a: 1, b: 'two' })).toBe(true);

    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.key = 'value';
    expect(isPlainRecord(nullProto)).toBe(true);
    expect(isPlainObject(nullProto)).toBe(true);
  });

  test('isPlainRecord rejects non-objects, arrays, class instances, builtins, and symbol keys', () => {
    class CustomBox {
      value = 1;
    }

    const withEnumSymbol: Record<PropertyKey, unknown> = { a: 1, [Symbol('enum')]: 2 };
    const withNonEnumSymbol: Record<PropertyKey, unknown> = { a: 1 };
    Object.defineProperty(withNonEnumSymbol, Symbol('hidden'), {
      value: 3,
      enumerable: false,
    });

    for (const candidate of [
      null,
      undefined,
      false,
      true,
      0,
      42,
      'str',
      Symbol('s'),
      () => {},
      [],
      [1, 2],
      new CustomBox(),
      new Date(),
      new Map(),
      new Set(),
      /abc/u,
      withEnumSymbol,
      withNonEnumSymbol,
    ]) {
      expect(isPlainRecord(candidate)).toBe(false);
      expect(isPlainObject(candidate)).toBe(false);
    }
  });

  test('assertPlainRecord returns valid plain objects and rejects unknown keys or non-plain values', () => {
    const valid = { id: 'a', label: 'A' };
    expect(assertPlainRecord(valid, ['id', 'label'], 400, 'NATIVE_WORK_INVALID', 'REASON')).toBe(
      valid
    );

    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { id: 'a' });
    expect(
      assertPlainRecord(nullProto, ['id', 'label'], 400, 'NARRATIVE_GRAPH_INVALID', 'REASON')
    ).toBe(nullProto);

    const expectValidationError = (
      fn: () => unknown,
      statusCode: 400 | 409,
      code: string,
      message: string
    ) => {
      try {
        fn();
        expect.unreachable('Expected ValidationError');
      } catch (err) {
        expect(err).toBeInstanceOf(ValidationError);
        const ve = err as ValidationError;
        expect(ve.statusCode).toBe(statusCode);
        expect(ve.code).toBe(code);
        expect(ve.message).toBe(message);
      }
    };

    expectValidationError(
      () =>
        assertPlainRecord(
          { id: 'a', extra: 1 },
          ['id'],
          400,
          'NATIVE_WORK_INVALID',
          'UNKNOWN_FIELD'
        ),
      400,
      'NATIVE_WORK_INVALID',
      'UNKNOWN_FIELD'
    );

    expectValidationError(
      () =>
        assertPlainRecord(
          { id: 'a', [Symbol('x')]: 1 },
          ['id'],
          400,
          'NARRATIVE_GRAPH_INVALID',
          'SYMBOL_KEY'
        ),
      400,
      'NARRATIVE_GRAPH_INVALID',
      'SYMBOL_KEY'
    );

    expectValidationError(
      () => assertPlainRecord(['id'], ['id'], 409, 'INVALID_REQUEST', 'NOT_OBJECT'),
      409,
      'INVALID_REQUEST',
      'NOT_OBJECT'
    );
  });

  test('assertAllowedObjectKeys delegates to isPlainRecord and preserves labeled error messages', () => {
    expect(() =>
      assertAllowedObjectKeys([], ['id'], 'persona', 'NATIVE_PERSONA_INVALID')
    ).toThrowError(
      new ValidationError(400, 'NATIVE_PERSONA_INVALID', 'persona must be a plain object.')
    );

    expect(() =>
      assertAllowedObjectKeys({ id: 'ok', nope: 1 }, ['id'], 'module', 'NATIVE_MODULE_INVALID')
    ).toThrowError(
      new ValidationError(400, 'NATIVE_MODULE_INVALID', 'module contains unknown field "nope".')
    );
  });

  test('asRecord returns non-array objects as-is and falls back to {} for non-objects', () => {
    const plain = { a: 1 };
    expect(asRecord(plain)).toBe(plain);

    class CustomBox {
      x = 2;
    }
    const instance = new CustomBox();
    expect(asRecord(instance)).toBe(instance);

    for (const nonObject of [null, undefined, false, 0, 'text', [], [1, 2]]) {
      expect(asRecord(nonObject)).toEqual({});
    }
  });
});

describe('core/canonical-json', () => {
  test('canonicalJsonOmitUndefined filters undefined object properties and sorts nested keys lexicographically', () => {
    const input = {
      z: 1,
      skip: undefined,
      a: {
        d: true,
        omit: undefined,
        b: [3, { y: 'yes', none: undefined, x: null }],
      },
      m: 'hello',
    };

    expect(canonicalJsonOmitUndefined(input)).toBe(
      '{"a":{"b":[3,{"x":null,"y":"yes"}],"d":true},"m":"hello","z":1}'
    );
  });

  test('canonicalJson and canonicalJsonOmitUndefined match on valid Json values and diverge on undefined object entries', () => {
    const validJson = {
      b: [1, 'two', null, { d: false, c: true }],
      a: 0,
    };
    expect(canonicalJsonOmitUndefined(validJson)).toBe(canonicalJson(validJson));

    const withUndefined = { b: 1, a: undefined } as unknown as Record<string, unknown>;
    expect(canonicalJsonOmitUndefined(withUndefined)).toBe('{"b":1}');
    expect(canonicalJson(withUndefined as never)).toBe('{"a":undefined,"b":1}');
  });

  test('core/creative-preset re-exports canonicalJsonOmitUndefined as canonicalJson', () => {
    expect(creativePresetCanonicalJson).toBe(canonicalJsonOmitUndefined);
    expect(creativePresetCanonicalJson({ b: 2, a: undefined, c: 1 })).toBe('{"b":2,"c":1}');
  });
});
