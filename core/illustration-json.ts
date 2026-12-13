export type PartialJsonObjectScan = {
  fields: Record<string, unknown>;
  complete: boolean;
  truncated?: { key: string; raw: string };
};

export type PartialJsonArrayScan = {
  items: unknown[];
  complete: boolean;
  truncatedRaw: string | null;
};

function skipWhitespace(text: string, index: number): number {
  let i = index;
  while (i < text.length && /\s/u.test(text[i]!)) i++;
  return i;
}

function scanCompleteString(text: string, start: number): number {
  if (text[start] !== '"') return -1;
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\') {
      i += 2;
      if (i > text.length) return -1;
      continue;
    }
    if (ch === '"') return i + 1;
    i++;
  }
  return -1;
}

function scanCompleteContainer(
  text: string,
  start: number,
  open: '{' | '[',
  close: '}' | ']'
): number {
  if (text[start] !== open) return -1;
  let depth = 0;
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"') {
      const end = scanCompleteString(text, i);
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return -1;
}

function scanCompleteValue(text: string, start: number): number {
  if (start >= text.length) return -1;
  const ch = text[start]!;
  if (ch === '"') return scanCompleteString(text, start);
  if (ch === '{') return scanCompleteContainer(text, start, '{', '}');
  if (ch === '[') return scanCompleteContainer(text, start, '[', ']');
  let i = start;
  while (i < text.length && !/[\s,}\]]/u.test(text[i]!)) i++;
  const token = text.slice(start, i);
  if (!token) return -1;
  if (token === 'true' || token === 'false' || token === 'null') return i;
  // Numbers running right up to EOF may be cut mid-digit; require a following delimiter or whitespace.
  if (i < text.length && /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(token)) return i;
  return -1;
}

function stripLeadingFence(raw: string): string {
  return raw
    .replace(/^\uFEFF/u, '')
    .trimStart()
    .replace(/^```(?:json)?\s*\r?\n?/iu, '');
}

export function decodePartialJsonString(raw: string): string {
  const start = raw.indexOf('"');
  if (start < 0) return '';
  let out = '';
  let i = start + 1;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === '"') break;
    if (ch === '\\') {
      if (i + 1 >= raw.length) break;
      const esc = raw[i + 1]!;
      if (esc === '"' || esc === '\\' || esc === '/') {
        out += esc;
        i += 2;
      } else if (esc === 'b') {
        out += '\b';
        i += 2;
      } else if (esc === 'f') {
        out += '\f';
        i += 2;
      } else if (esc === 'n') {
        out += '\n';
        i += 2;
      } else if (esc === 'r') {
        out += '\r';
        i += 2;
      } else if (esc === 't') {
        out += '\t';
        i += 2;
      } else if (esc === 'u') {
        if (i + 6 > raw.length) break;
        const hex = raw.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/u.test(hex)) break;
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 6;
      } else {
        break;
      }
      continue;
    }
    out += ch;
    i++;
  }
  if (out.length > 0) {
    const lastCode = out.charCodeAt(out.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      out = out.slice(0, -1);
    }
  }
  return out;
}

export function trimPartialTagPrompt(raw: string): string {
  let text = raw.replace(/\r\n?/gu, '\n').trim();
  if (!text) return '';
  if (text.endsWith(',')) {
    text = text.replace(/[,\s]+$/u, '').trim();
  } else {
    const lastComma = text.lastIndexOf(',');
    if (lastComma > 0) {
      const before = text.slice(0, lastComma).trim();
      if (before.length >= 8) text = before;
    }
  }
  // Drop any dangling unclosed NovelAI weight opener like `1.2::foo` or `-1.5::`.
  text = text.replace(/(?:,\s*|^)[-+]?(?:\d+(?:\.\d*)?|\.\d+)::(?:(?!::)[\s\S])*$/u, '').trim();
  return text.replace(/[,\s]+$/u, '').trim();
}

export function scanPartialJsonObject(raw: string): PartialJsonObjectScan {
  const cleaned = stripLeadingFence(raw);
  const start = cleaned.indexOf('{');
  if (start < 0) return { fields: {}, complete: false };
  const fields: Record<string, unknown> = Object.create(null);
  let i = skipWhitespace(cleaned, start + 1);
  if (i >= cleaned.length) return { fields, complete: false };
  if (cleaned[i] === '}') return { fields, complete: true };

  while (i < cleaned.length) {
    i = skipWhitespace(cleaned, i);
    if (i >= cleaned.length) return { fields, complete: false };
    if (cleaned[i] === '}') return { fields, complete: true };
    const keyEnd = scanCompleteString(cleaned, i);
    if (keyEnd < 0) return { fields, complete: false };
    let key: string;
    try {
      const parsedKey: unknown = JSON.parse(cleaned.slice(i, keyEnd));
      if (typeof parsedKey !== 'string') return { fields, complete: false };
      key = parsedKey;
    } catch {
      return { fields, complete: false };
    }
    i = skipWhitespace(cleaned, keyEnd);
    if (i >= cleaned.length || cleaned[i] !== ':') return { fields, complete: false };
    i = skipWhitespace(cleaned, i + 1);
    if (i >= cleaned.length) {
      return { fields, complete: false, truncated: { key, raw: '' } };
    }
    const valueEnd = scanCompleteValue(cleaned, i);
    if (valueEnd < 0) {
      return { fields, complete: false, truncated: { key, raw: cleaned.slice(i) } };
    }
    let value: unknown;
    try {
      value = JSON.parse(cleaned.slice(i, valueEnd));
    } catch {
      return { fields, complete: false, truncated: { key, raw: cleaned.slice(i) } };
    }
    fields[key] = value;
    i = skipWhitespace(cleaned, valueEnd);
    if (i >= cleaned.length) return { fields, complete: false };
    if (cleaned[i] === '}') return { fields, complete: true };
    if (cleaned[i] === ',') {
      i++;
      continue;
    }
    return { fields, complete: false };
  }
  return { fields, complete: false };
}

export function scanPartialJsonArray(raw: string): PartialJsonArrayScan {
  const cleaned = stripLeadingFence(raw);
  const start = cleaned.indexOf('[');
  if (start < 0) return { items: [], complete: false, truncatedRaw: null };
  const items: unknown[] = [];
  let i = skipWhitespace(cleaned, start + 1);
  if (i >= cleaned.length) return { items, complete: false, truncatedRaw: null };
  if (cleaned[i] === ']') return { items, complete: true, truncatedRaw: null };

  while (i < cleaned.length) {
    i = skipWhitespace(cleaned, i);
    if (i >= cleaned.length) return { items, complete: false, truncatedRaw: null };
    if (cleaned[i] === ']') return { items, complete: true, truncatedRaw: null };
    const valueEnd = scanCompleteValue(cleaned, i);
    if (valueEnd < 0) {
      return { items, complete: false, truncatedRaw: cleaned.slice(i) };
    }
    let value: unknown;
    try {
      value = JSON.parse(cleaned.slice(i, valueEnd));
    } catch {
      return { items, complete: false, truncatedRaw: cleaned.slice(i) };
    }
    items.push(value);
    i = skipWhitespace(cleaned, valueEnd);
    if (i >= cleaned.length) return { items, complete: false, truncatedRaw: null };
    if (cleaned[i] === ']') return { items, complete: true, truncatedRaw: null };
    if (cleaned[i] === ',') {
      i++;
      continue;
    }
    return { items, complete: false, truncatedRaw: null };
  }
  return { items, complete: false, truncatedRaw: null };
}
