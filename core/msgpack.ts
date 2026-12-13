const MAX_UINT8 = 0xff;
const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;
const MIN_INT8 = -0x80;
const MIN_INT16 = -0x8000;
const MIN_INT32 = -0x80000000;
const MAX_UINT64 = 0xffffffffffffffffn;
const MIN_INT64 = -0x8000000000000000n;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

const DEFAULT_MAX_DEPTH = 128;
const DEFAULT_MAX_NODES = 200_000;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export class MessagePackError extends Error {
  readonly code: string;

  constructor(code: string, message = code) {
    super(message);
    this.code = code;
    this.name = 'MessagePackError';
  }
}

export type PackOptions = {
  maxDepth?: number;
};

export type UnpackOptions = {
  maxDepth?: number;
  maxNodes?: number;
  maxByteLength?: number;
};

function checkedLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new MessagePackError('MSGPACK_INVALID_LIMIT');
  }
  return value;
}

export function pack(value: unknown, options?: PackOptions): Uint8Array {
  const maxDepth = checkedLimit(options?.maxDepth, DEFAULT_MAX_DEPTH);
  let buffer = new Uint8Array(256);
  let view = new DataView(buffer.buffer);
  let offset = 0;
  const active = new Set<object>();

  const ensure = (extra: number) => {
    const needed = offset + extra;
    if (needed <= buffer.byteLength) return;
    let capacity = buffer.byteLength;
    while (capacity < needed) capacity *= 2;
    const grown = new Uint8Array(capacity);
    grown.set(buffer.subarray(0, offset));
    buffer = grown;
    view = new DataView(buffer.buffer);
  };

  const writeUint8 = (byte: number) => {
    ensure(1);
    buffer[offset++] = byte;
  };

  const writeString = (text: string) => {
    const encoded = utf8Encoder.encode(text);
    const length = encoded.byteLength;
    if (length <= 31) {
      ensure(1 + length);
      buffer[offset++] = 0xa0 | length;
    } else if (length <= MAX_UINT8) {
      ensure(2 + length);
      buffer[offset++] = 0xd9;
      buffer[offset++] = length;
    } else if (length <= MAX_UINT16) {
      ensure(3 + length);
      buffer[offset++] = 0xda;
      view.setUint16(offset, length, false);
      offset += 2;
    } else if (length <= MAX_UINT32) {
      ensure(5 + length);
      buffer[offset++] = 0xdb;
      view.setUint32(offset, length, false);
      offset += 4;
    } else {
      throw new MessagePackError('MSGPACK_TOO_LARGE');
    }
    buffer.set(encoded, offset);
    offset += length;
  };

  const writeBinary = (bytes: Uint8Array) => {
    const length = bytes.byteLength;
    if (length <= MAX_UINT8) {
      ensure(2 + length);
      buffer[offset++] = 0xc4;
      buffer[offset++] = length;
    } else if (length <= MAX_UINT16) {
      ensure(3 + length);
      buffer[offset++] = 0xc5;
      view.setUint16(offset, length, false);
      offset += 2;
    } else if (length <= MAX_UINT32) {
      ensure(5 + length);
      buffer[offset++] = 0xc6;
      view.setUint32(offset, length, false);
      offset += 4;
    } else {
      throw new MessagePackError('MSGPACK_TOO_LARGE');
    }
    buffer.set(bytes, offset);
    offset += length;
  };

  const writeNumber = (num: number) => {
    if (Number.isInteger(num)) {
      if (num >= 0) {
        if (num <= 0x7f) {
          writeUint8(num);
          return;
        }
        if (num <= MAX_UINT8) {
          ensure(2);
          buffer[offset++] = 0xcc;
          buffer[offset++] = num;
          return;
        }
        if (num <= MAX_UINT16) {
          ensure(3);
          buffer[offset++] = 0xcd;
          view.setUint16(offset, num, false);
          offset += 2;
          return;
        }
        if (num <= MAX_UINT32) {
          ensure(5);
          buffer[offset++] = 0xce;
          view.setUint32(offset, num, false);
          offset += 4;
          return;
        }
      } else {
        if (num >= -32) {
          writeUint8(num & 0xff);
          return;
        }
        if (num >= MIN_INT8) {
          ensure(2);
          buffer[offset++] = 0xd0;
          view.setInt8(offset++, num);
          return;
        }
        if (num >= MIN_INT16) {
          ensure(3);
          buffer[offset++] = 0xd1;
          view.setInt16(offset, num, false);
          offset += 2;
          return;
        }
        if (num >= MIN_INT32) {
          ensure(5);
          buffer[offset++] = 0xd2;
          view.setInt32(offset, num, false);
          offset += 4;
          return;
        }
      }
    }
    ensure(9);
    buffer[offset++] = 0xcb;
    view.setFloat64(offset, num, false);
    offset += 8;
  };

  const writeBigInt = (num: bigint) => {
    if (num >= 0n && num <= MAX_UINT64) {
      ensure(9);
      buffer[offset++] = 0xcf;
      view.setBigUint64(offset, num, false);
      offset += 8;
      return;
    }
    if (num >= MIN_INT64 && num < 0n) {
      ensure(9);
      buffer[offset++] = 0xd3;
      view.setBigInt64(offset, num, false);
      offset += 8;
      return;
    }
    throw new MessagePackError('MSGPACK_INTEGER_OVERFLOW');
  };

  const encode = (current: unknown, depth: number) => {
    if (depth > maxDepth) throw new MessagePackError('MSGPACK_MAX_DEPTH');
    if (current === null || current === undefined) {
      writeUint8(0xc0);
      return;
    }
    switch (typeof current) {
      case 'boolean':
        writeUint8(current ? 0xc3 : 0xc2);
        return;
      case 'number':
        writeNumber(current);
        return;
      case 'bigint':
        writeBigInt(current);
        return;
      case 'string':
        writeString(current);
        return;
      case 'object':
        break;
      default:
        throw new MessagePackError('MSGPACK_UNSUPPORTED_TYPE');
    }

    if (current instanceof Uint8Array) {
      writeBinary(current);
      return;
    }

    if (active.has(current)) throw new MessagePackError('MSGPACK_CIRCULAR_REFERENCE');

    if (Array.isArray(current)) {
      active.add(current);
      try {
        const length = current.length;
        if (length <= 15) {
          writeUint8(0x90 | length);
        } else if (length <= MAX_UINT16) {
          ensure(3);
          buffer[offset++] = 0xdc;
          view.setUint16(offset, length, false);
          offset += 2;
        } else if (length <= MAX_UINT32) {
          ensure(5);
          buffer[offset++] = 0xdd;
          view.setUint32(offset, length, false);
          offset += 4;
        } else {
          throw new MessagePackError('MSGPACK_TOO_LARGE');
        }
        for (let i = 0; i < length; i++) {
          encode(current[i], depth + 1);
        }
      } finally {
        active.delete(current);
      }
      return;
    }

    const prototype = Object.getPrototypeOf(current);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new MessagePackError('MSGPACK_UNSUPPORTED_TYPE');
    }

    active.add(current);
    try {
      const entries: [string, unknown][] = [];
      for (const [key, entryValue] of Object.entries(current as Record<string, unknown>)) {
        if (key === '__proto__') throw new MessagePackError('MSGPACK_FORBIDDEN_KEY');
        if (entryValue !== undefined) entries.push([key, entryValue]);
      }
      const count = entries.length;
      if (count <= 15) {
        writeUint8(0x80 | count);
      } else if (count <= MAX_UINT16) {
        ensure(3);
        buffer[offset++] = 0xde;
        view.setUint16(offset, count, false);
        offset += 2;
      } else if (count <= MAX_UINT32) {
        ensure(5);
        buffer[offset++] = 0xdf;
        view.setUint32(offset, count, false);
        offset += 4;
      } else {
        throw new MessagePackError('MSGPACK_TOO_LARGE');
      }
      for (const [key, entryValue] of entries) {
        writeString(key);
        encode(entryValue, depth + 1);
      }
    } finally {
      active.delete(current);
    }
  };

  encode(value, 0);
  return offset === buffer.byteLength ? buffer : buffer.slice(0, offset);
}

export function unpack(input: Uint8Array, options?: UnpackOptions): unknown {
  if (!(input instanceof Uint8Array)) {
    throw new MessagePackError('MSGPACK_INVALID_INPUT');
  }
  const maxDepth = checkedLimit(options?.maxDepth, DEFAULT_MAX_DEPTH);
  const maxNodes = checkedLimit(options?.maxNodes, DEFAULT_MAX_NODES);
  if (options?.maxByteLength !== undefined) {
    const maxByteLength = checkedLimit(options.maxByteLength, 0);
    if (input.byteLength > maxByteLength) {
      throw new MessagePackError('MSGPACK_TOO_LARGE');
    }
  }
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  let offset = 0;
  let nodes = 0;

  const take = (length: number): number => {
    if (length < 0 || length > input.byteLength - offset) {
      throw new MessagePackError('MSGPACK_TRUNCATED');
    }
    const start = offset;
    offset += length;
    return start;
  };

  const readString = (length: number): string => {
    const start = take(length);
    try {
      return utf8Decoder.decode(input.subarray(start, start + length));
    } catch {
      throw new MessagePackError('MSGPACK_INVALID_UTF8');
    }
  };

  const readBinary = (length: number): Uint8Array => {
    const start = take(length);
    return input.slice(start, start + length);
  };

  const readKey = (depth: number): string => {
    if (depth > maxDepth) throw new MessagePackError('MSGPACK_MAX_DEPTH');
    if (++nodes > maxNodes) throw new MessagePackError('MSGPACK_LIMIT_EXCEEDED');
    const token = input[take(1)];
    let key: string;
    if (token >= 0xa0 && token <= 0xbf) {
      key = readString(token - 0xa0);
    } else if (token === 0xd9) {
      key = readString(input[take(1)]);
    } else if (token === 0xda) {
      key = readString(view.getUint16(take(2), false));
    } else if (token === 0xdb) {
      key = readString(view.getUint32(take(4), false));
    } else {
      throw new MessagePackError('MSGPACK_INVALID_KEY');
    }
    if (key === '__proto__') {
      throw new MessagePackError('MSGPACK_FORBIDDEN_KEY');
    }
    return key;
  };

  const readArray = (count: number, depth: number): unknown[] => {
    if (count > input.byteLength - offset || count > maxNodes - nodes) {
      throw new MessagePackError('MSGPACK_LIMIT_EXCEEDED');
    }
    const result: unknown[] = [];
    for (let i = 0; i < count; i++) {
      result.push(readValue(depth + 1));
    }
    return result;
  };

  const readMap = (count: number, depth: number): Record<string, unknown> => {
    if (count * 2 > input.byteLength - offset || count * 2 > maxNodes - nodes) {
      throw new MessagePackError('MSGPACK_LIMIT_EXCEEDED');
    }
    const result: Record<string, unknown> = {};
    for (let i = 0; i < count; i++) {
      const key = readKey(depth + 1);
      const value = readValue(depth + 1);
      Object.defineProperty(result, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return result;
  };

  const readValue = (depth: number): unknown => {
    if (depth > maxDepth) throw new MessagePackError('MSGPACK_MAX_DEPTH');
    if (++nodes > maxNodes) throw new MessagePackError('MSGPACK_LIMIT_EXCEEDED');
    const token = input[take(1)];
    if (token <= 0x7f) return token;
    if (token >= 0x80 && token <= 0x8f) return readMap(token - 0x80, depth);
    if (token >= 0x90 && token <= 0x9f) return readArray(token - 0x90, depth);
    if (token >= 0xa0 && token <= 0xbf) return readString(token - 0xa0);
    if (token >= 0xe0) return token - 256;
    switch (token) {
      case 0xc0:
        return null;
      case 0xc2:
        return false;
      case 0xc3:
        return true;
      case 0xc4:
        return readBinary(input[take(1)]);
      case 0xc5:
        return readBinary(view.getUint16(take(2), false));
      case 0xc6:
        return readBinary(view.getUint32(take(4), false));
      case 0xca:
        return view.getFloat32(take(4), false);
      case 0xcb:
        return view.getFloat64(take(8), false);
      case 0xcc:
        return input[take(1)];
      case 0xcd:
        return view.getUint16(take(2), false);
      case 0xce:
        return view.getUint32(take(4), false);
      case 0xcf: {
        const value = view.getBigUint64(take(8), false);
        return value <= MAX_SAFE_BIGINT ? Number(value) : value;
      }
      case 0xd0:
        return view.getInt8(take(1));
      case 0xd1:
        return view.getInt16(take(2), false);
      case 0xd2:
        return view.getInt32(take(4), false);
      case 0xd3: {
        const value = view.getBigInt64(take(8), false);
        return value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT ? Number(value) : value;
      }
      case 0xd9:
        return readString(input[take(1)]);
      case 0xda:
        return readString(view.getUint16(take(2), false));
      case 0xdb:
        return readString(view.getUint32(take(4), false));
      case 0xdc:
        return readArray(view.getUint16(take(2), false), depth);
      case 0xdd:
        return readArray(view.getUint32(take(4), false), depth);
      case 0xde:
        return readMap(view.getUint16(take(2), false), depth);
      case 0xdf:
        return readMap(view.getUint32(take(4), false), depth);
      default:
        throw new MessagePackError('MSGPACK_UNSUPPORTED_TYPE');
    }
  };

  const result = readValue(0);
  if (offset !== input.byteLength) {
    throw new MessagePackError('MSGPACK_TRAILING_BYTES');
  }
  return result;
}
