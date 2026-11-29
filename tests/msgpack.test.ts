import { expect, test } from 'vitest';
import { MessagePackError, pack, unpack } from '../core/msgpack.js';

test('round-trips nil, booleans, integers, bigints, floats, strings, binary, arrays and maps', () => {
  const cases: unknown[] = [
    null,
    true,
    false,
    0,
    1,
    127,
    128,
    255,
    256,
    65535,
    65536,
    2147483647,
    4294967295,
    4294967296,
    Number.MAX_SAFE_INTEGER,
    -1,
    -32,
    -33,
    -128,
    -129,
    -32768,
    -32769,
    -2147483648,
    -2147483649,
    Number.MIN_SAFE_INTEGER,
    0.5,
    -0.125,
    Math.PI,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    '',
    'hello',
    '한글과 이모지 ✍️📖',
    [],
    [1, 'two', true, false, null, -32],
    {},
    { a: 1, nested: { list: [1, 2, 3], flag: true, empty: null } },
  ];

  for (const value of cases) {
    expect(unpack(pack(value))).toEqual(value);
  }
  expect(Number.isNaN(unpack(pack(Number.NaN)))).toBe(true);
});

test('uses canonical wire headers across integer, string, binary, array and map size boundaries', () => {
  expect([...pack(0)]).toEqual([0x00]);
  expect([...pack(127)]).toEqual([0x7f]);
  expect([...pack(128)]).toEqual([0xcc, 0x80]);
  expect([...pack(255)]).toEqual([0xcc, 0xff]);
  expect([...pack(256)]).toEqual([0xcd, 0x01, 0x00]);
  expect([...pack(65535)]).toEqual([0xcd, 0xff, 0xff]);
  expect([...pack(65536)]).toEqual([0xce, 0x00, 0x01, 0x00, 0x00]);
  expect([...pack(4294967295)]).toEqual([0xce, 0xff, 0xff, 0xff, 0xff]);
  expect(pack(4294967296)[0]).toBe(0xcb);

  expect([...pack(-1)]).toEqual([0xff]);
  expect([...pack(-32)]).toEqual([0xe0]);
  expect([...pack(-33)]).toEqual([0xd0, 0xdf]);
  expect([...pack(-128)]).toEqual([0xd0, 0x80]);
  expect([...pack(-129)]).toEqual([0xd1, 0xff, 0x7f]);
  expect([...pack(-32768)]).toEqual([0xd1, 0x80, 0x00]);
  expect([...pack(-32769)]).toEqual([0xd2, 0xff, 0xff, 0x7f, 0xff]);
  expect([...pack(-2147483648)]).toEqual([0xd2, 0x80, 0x00, 0x00, 0x00]);
  expect(pack(-2147483649)[0]).toBe(0xcb);

  for (const [len, firstByte] of [
    [0, 0xa0],
    [31, 0xbf],
    [32, 0xd9],
    [255, 0xd9],
    [256, 0xda],
    [65535, 0xda],
    [65536, 0xdb],
  ] as const) {
    const str = 'x'.repeat(len);
    const encoded = pack(str);
    expect(encoded[0]).toBe(firstByte);
    expect(unpack(encoded)).toBe(str);
  }

  for (const [len, firstByte] of [
    [0, 0xc4],
    [255, 0xc4],
    [256, 0xc5],
    [65535, 0xc5],
    [65536, 0xc6],
  ] as const) {
    const bin = new Uint8Array(len);
    for (let i = 0; i < len; i++) bin[i] = i & 0xff;
    const encoded = pack(bin);
    expect(encoded[0]).toBe(firstByte);
    const decoded = unpack(encoded);
    expect(decoded).toBeInstanceOf(Uint8Array);
    expect(decoded).toEqual(bin);
  }

  for (const [len, firstByte] of [
    [0, 0x90],
    [15, 0x9f],
    [16, 0xdc],
    [65535, 0xdc],
    [65536, 0xdd],
  ] as const) {
    const arr = Array.from({ length: len }, (_, i) => i & 1);
    const encoded = pack(arr);
    expect(encoded[0]).toBe(firstByte);
    expect(unpack(encoded)).toEqual(arr);
  }

  for (const [len, firstByte] of [
    [0, 0x80],
    [15, 0x8f],
    [16, 0xde],
  ] as const) {
    const map = Object.fromEntries(Array.from({ length: len }, (_, i) => [`k${i}`, i]));
    const encoded = pack(map);
    expect(encoded[0]).toBe(firstByte);
    expect(unpack(encoded)).toEqual(map);
  }

  const map32Count = 65536;
  const largeMap = Object.fromEntries(Array.from({ length: map32Count }, (_, i) => [`k${i}`, 1]));
  const encodedMap32 = pack(largeMap);
  expect(encodedMap32[0]).toBe(0xdf);
  expect(unpack(encodedMap32)).toEqual(largeMap);
});

test('decodes float32, uint64, int64 and Buffer/subarray binary payloads accurately', () => {
  const f32 = new Uint8Array(5);
  f32[0] = 0xca;
  new DataView(f32.buffer).setFloat32(1, 1.5, false);
  expect(unpack(f32)).toBe(1.5);

  expect(unpack(pack(0n))).toBe(0);
  expect(unpack(pack(BigInt(Number.MAX_SAFE_INTEGER)))).toBe(Number.MAX_SAFE_INTEGER);
  expect(unpack(pack(BigInt(Number.MIN_SAFE_INTEGER)))).toBe(Number.MIN_SAFE_INTEGER);

  const aboveSafe = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
  const maxUint64 = 0xffffffffffffffffn;
  const belowSafe = BigInt(Number.MIN_SAFE_INTEGER) - 1n;
  const minInt64 = -0x8000000000000000n;
  expect(pack(maxUint64)[0]).toBe(0xcf);
  expect(pack(minInt64)[0]).toBe(0xd3);
  expect(unpack(pack(aboveSafe))).toBe(aboveSafe);
  expect(unpack(pack(maxUint64))).toBe(maxUint64);
  expect(unpack(pack(belowSafe))).toBe(belowSafe);
  expect(unpack(pack(minInt64))).toBe(minInt64);

  expect(() => pack(maxUint64 + 1n)).toThrow(MessagePackError);
  expect(() => pack(minInt64 - 1n)).toThrow(MessagePackError);

  const backing = new Uint8Array([0xaa, 0xbb, ...pack({ bin: Buffer.from([1, 2, 3, 4]) }), 0xcc]);
  const sliced = backing.subarray(2, backing.length - 1);
  const decoded = unpack(sliced) as { bin: Uint8Array };
  expect(decoded.bin).toEqual(new Uint8Array([1, 2, 3, 4]));
  backing.fill(0);
  expect(decoded.bin).toEqual(new Uint8Array([1, 2, 3, 4]));
});

test('omits undefined object fields, packs array undefined as null, and allows shared DAG nodes', () => {
  expect(unpack(pack({ keep: 1, drop: undefined }))).toEqual({ keep: 1 });
  expect(unpack(pack([1, undefined, 2]))).toEqual([1, null, 2]);
  expect(unpack(pack(undefined))).toBeNull();

  const shared = { tag: 'reused' };
  expect(unpack(pack([shared, shared]))).toEqual([{ tag: 'reused' }, { tag: 'reused' }]);

  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  expect(() => pack(cyclic)).toThrow('MSGPACK_CIRCULAR_REFERENCE');

  for (const unsupported of [new Date(), new Map(), new Set(), () => {}, Symbol('x')]) {
    expect(() => pack(unsupported)).toThrow('MSGPACK_UNSUPPORTED_TYPE');
  }
});

test('rejects malformed, truncated, trailing, oversized, too-deep, non-string-key and __proto__ inputs', () => {
  expect(() => unpack(new Uint8Array([]))).toThrow('MSGPACK_TRUNCATED');
  expect(() => unpack(new Uint8Array([0xcc]))).toThrow('MSGPACK_TRUNCATED');
  expect(() => unpack(new Uint8Array([0xa3, 0x61, 0x62]))).toThrow('MSGPACK_TRUNCATED');
  expect(() => unpack(new Uint8Array([0xc4, 0x04, 0x01, 0x02]))).toThrow('MSGPACK_TRUNCATED');
  expect(() => unpack(new Uint8Array([0x01, 0x02]))).toThrow('MSGPACK_TRAILING_BYTES');
  expect(() => unpack(new Uint8Array([0xc1]))).toThrow('MSGPACK_UNSUPPORTED_TYPE');

  for (const extTag of [0xc7, 0xc8, 0xc9, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8]) {
    expect(() => unpack(new Uint8Array([extTag, 0x00, 0x00, 0x00, 0x00, 0x00]))).toThrow(
      'MSGPACK_UNSUPPORTED_TYPE'
    );
  }

  expect(() => unpack(new Uint8Array([0xa1, 0xff]))).toThrow('MSGPACK_INVALID_UTF8');
  expect(() => unpack(new Uint8Array([0x81, 0xa1, 0xff, 0x01]))).toThrow('MSGPACK_INVALID_UTF8');
  expect(() => unpack(new Uint8Array([0x81, 0x01, 0x02]))).toThrow('MSGPACK_INVALID_KEY');

  expect(() => unpack(new Uint8Array([0xdd, 0xff, 0xff, 0xff, 0xff]))).toThrow(
    'MSGPACK_LIMIT_EXCEEDED'
  );
  expect(() => unpack(new Uint8Array([0xdf, 0xff, 0xff, 0xff, 0xff]))).toThrow(
    'MSGPACK_LIMIT_EXCEEDED'
  );

  const depth128 = new Uint8Array(129);
  depth128.fill(0x91, 0, 128);
  depth128[128] = 0xc0;
  expect(() => unpack(depth128)).not.toThrow();

  const depth129 = new Uint8Array(130);
  depth129.fill(0x91, 0, 129);
  depth129[129] = 0xc0;
  expect(() => unpack(depth129)).toThrow('MSGPACK_MAX_DEPTH');
  expect(() => pack([[[null]]], { maxDepth: 2 })).toThrow('MSGPACK_MAX_DEPTH');
  expect(unpack(pack([[null]], { maxDepth: 2 }), { maxDepth: 2 })).toEqual([[null]]);

  expect(() => unpack(pack([1, 2, 3, 4]), { maxNodes: 4 })).toThrow('MSGPACK_LIMIT_EXCEEDED');
  expect(() => unpack(pack('hello'), { maxByteLength: 3 })).toThrow('MSGPACK_TOO_LARGE');

  const protoMap = Buffer.concat([
    Buffer.from([0x81, 0xa9]),
    Buffer.from('__proto__'),
    Buffer.from([0x81, 0xa7]),
    Buffer.from('pollute'),
    Buffer.from([0xc3]),
  ]);
  expect(() => unpack(protoMap)).toThrow('MSGPACK_FORBIDDEN_KEY');
  expect(({} as Record<string, unknown>).pollute).toBeUndefined();

  const nullProtoWithForbiddenKey = Object.create(null) as Record<string, unknown>;
  Object.defineProperty(nullProtoWithForbiddenKey, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    writable: true,
    configurable: true,
  });
  expect(() => pack(nullProtoWithForbiddenKey)).toThrow('MSGPACK_FORBIDDEN_KEY');

  const ownSpecialKeys = unpack(pack({ constructor: 'safe', toString: 'value' })) as Record<
    string,
    unknown
  >;
  expect(Object.getPrototypeOf(ownSpecialKeys)).toBe(Object.prototype);
  expect(Object.hasOwn(ownSpecialKeys, 'constructor')).toBe(true);
  expect(ownSpecialKeys.constructor).toBe('safe');
  expect(ownSpecialKeys.toString).toBe('value');
});
