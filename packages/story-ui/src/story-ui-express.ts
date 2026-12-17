import type { z } from 'zod';
import {
  arrayElementSchema,
  isDynamicSchema,
  objectShape,
  STORY_UI_CATALOG_ID,
  STORY_UI_LEGACY_ONLY_FUNCTIONS,
  schemaAcceptsNumber,
  schemaEnumValues,
  schemaExpectsOptionObjects,
  schemaIsNumberCheckType,
  schemaSlotKind,
  storyUiCatalog,
  unionOptionSchemas,
  unwrapSchema,
} from './story-ui-catalog.js';
import { MAX_ARRAY_INDEX } from './story-ui-expression.js';
import type { StoryUiComponentRecord, StoryUiMessage } from './story-ui-scan.js';

const MAX_PARSE_DEPTH = 64;
const ARRAY_INDEX_RE = /^(?:0|[1-9][0-9]*)$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UAX31_IDENT_RE = /^[\p{XID_Start}_][\p{XID_Continue}]*$/u;
const XID_START_RE = /^[\p{XID_Start}_]$/u;
const XID_CONTINUE_RE = /^\p{XID_Continue}$/u;
const PATH_CHAR_RE = /^[a-zA-Z0-9_/]$/;
const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const EVENT_KEYWORDS = new Set(['userMessage', 'context']);

type ExpressNode =
  | { kind: 'call'; name: string; args: ExpressValue[]; kwargs: Record<string, ExpressValue> }
  | { kind: 'map'; entries: Record<string, ExpressValue> }
  | { kind: 'path'; path: string }
  | { kind: 'check'; name: string; args: ExpressValue[] }
  | { kind: 'variable'; name: string }
  | { kind: 'skipped' };

type ExpressValue = ExpressNode | ExpressValue[] | string | number | boolean | null;
type ExpressStatement =
  | { kind: 'assign'; target: string; value: ExpressValue }
  | { kind: 'expr'; value: ExpressValue };

type TokenKind =
  | 'ident'
  | 'path'
  | 'check'
  | 'string'
  | 'number'
  | 'boolean'
  | 'null'
  | 'skipped'
  | 'punct'
  | 'eof';

type Token = {
  kind: TokenKind;
  value: string | number | boolean | null;
  line: number;
  col: number;
};

function isNode<K extends ExpressNode['kind']>(
  val: ExpressValue | undefined,
  kind: K
): val is Extract<ExpressNode, { kind: K }> {
  return typeof val === 'object' && val !== null && !Array.isArray(val) && val.kind === kind;
}

function setOwnEntry(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function unescapeString(val: string): string {
  return val.replace(/\\([\s\S])/gu, (match, char) => {
    switch (char) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case '\\':
        return '\\';
      case '"':
        return '"';
      default:
        return match;
    }
  });
}

const OPEN_SENTINEL_RE = /<a2ui(?:\s[^>]*)?>/iy;
const CLOSE_SENTINEL_RE = /<\/a2ui\s*>/iy;

function matchSentinelAt(
  text: string,
  pos: number
): { kind: 'open' | 'close'; end: number } | undefined {
  if (text[pos] !== '<') return undefined;
  OPEN_SENTINEL_RE.lastIndex = pos;
  if (OPEN_SENTINEL_RE.exec(text)) return { kind: 'open', end: OPEN_SENTINEL_RE.lastIndex };
  CLOSE_SENTINEL_RE.lastIndex = pos;
  if (CLOSE_SENTINEL_RE.exec(text)) return { kind: 'close', end: CLOSE_SENTINEL_RE.lastIndex };
  return undefined;
}

function advanceStringInScan(text: string, pos: number): number | undefined {
  const n = text.length;
  let isRaw = false;
  let qPos = pos;
  if (
    (text[pos] === 'r' || text[pos] === 'R') &&
    pos + 1 < n &&
    text[pos + 1] === '"' &&
    (pos === 0 || !/[a-zA-Z0-9_]/.test(text[pos - 1]))
  ) {
    isRaw = true;
    qPos = pos + 1;
  } else if (text[pos] !== '"') {
    return undefined;
  }
  const triple = text.startsWith('"""', qPos);
  let i = qPos + (triple ? 3 : 1);
  while (i < n) {
    if (!isRaw && text[i] === '\\') {
      i += 2;
      continue;
    }
    if (triple && text.startsWith('"""', i)) return i + 3;
    if (!triple && text[i] === '"') return i + 1;
    i += 1;
  }
  return n;
}

function advanceCommentInScan(text: string, pos: number): number | undefined {
  const n = text.length;
  if (text.startsWith('//', pos) || text[pos] === '#' || text.startsWith('--', pos)) {
    const nl = text.indexOf('\n', pos);
    const end = nl < 0 ? n : nl;
    let j = pos + (text[pos] === '#' ? 1 : 2);
    while (j < end) {
      if (text[j] === '<' && matchSentinelAt(text, j)?.kind === 'close') return j;
      j += 1;
    }
    return end;
  }
  if (text.startsWith('/*', pos)) {
    const end = text.indexOf('*/', pos + 2);
    return end < 0 ? n : end + 2;
  }
  return undefined;
}

function stripSentinelTags(dslText: string): string {
  const n = dslText.length;
  let hasOpen = false;
  for (let scan = 0; scan < n; ) {
    const strEnd = advanceStringInScan(dslText, scan);
    if (strEnd !== undefined) {
      scan = strEnd;
      continue;
    }
    const cmtEnd = advanceCommentInScan(dslText, scan);
    if (cmtEnd !== undefined) {
      scan = cmtEnd;
      continue;
    }
    if (matchSentinelAt(dslText, scan)?.kind === 'open') {
      hasOpen = true;
      break;
    }
    scan += 1;
  }
  const out: string[] = [];
  let inside = !hasOpen;
  let segStart = inside ? 0 : -1;
  for (let i = 0; i < n; ) {
    const strEnd = advanceStringInScan(dslText, i);
    if (strEnd !== undefined) {
      i = strEnd;
      continue;
    }
    const cmtEnd = advanceCommentInScan(dslText, i);
    if (cmtEnd !== undefined) {
      i = cmtEnd;
      continue;
    }
    const m = matchSentinelAt(dslText, i);
    if (m) {
      if (inside && segStart >= 0) out.push(dslText.slice(segStart, i));
      if (m.kind === 'open') {
        inside = true;
        segStart = m.end;
      } else {
        inside = false;
        segStart = -1;
      }
      i = m.end;
      continue;
    }
    i += 1;
  }
  if (inside && segStart >= 0 && segStart < n) out.push(dslText.slice(segStart));
  return out.join('');
}

const IDENT_START = 'a-zA-Z_';
const IDENT_CHARS = 'a-zA-Z0-9_';
const IDENTIFIER_PAT = `[${IDENT_START}][${IDENT_CHARS}]*`;
const TOKEN_OR_COMMENT_RE =
  /([rR]"""[\s\S]*?"""|[rR]"[^\r\n"]*"|"""(?:\\[\s\S]|[^\\])*?"""|"(?:\\[\s\S]|[^\\])*?"|(?:#|\/\/)[^\r\n]*|\/\*[\s\S]*?\*\/)|--([^\r\n]*)/g;
const DECLARED_LHS_RE = new RegExp(`^[ \\t]*(${IDENTIFIER_PAT})[ \\t]*=(?!=)`, 'gm');
const SPLIT_LHS_RE = new RegExp(
  `^([ \\t]*${IDENTIFIER_PAT})[ \\t]*(\\r?\\n)[ \\t]*([${IDENT_CHARS}]+)(?=[ \\t]*=(?!=))`,
  'gm'
);
const SPLIT_DATA_PATH_RE = new RegExp(
  `(\\$[${IDENT_CHARS}/]*/)[ \\t]*(\\r?\\n)[ \\t]*([${IDENT_CHARS}/]+)`,
  'g'
);
const IDENT_ONLY_RE = new RegExp(`^${IDENTIFIER_PAT}$`);
const ASSIGN_EQUALS_RE = /^[ \t]*=(?!=)/;
const SPLIT_ARG_IDENT_RE = new RegExp(
  `([([,:=][ \\t]*\\r?\\n?[ \\t]*|[([,:=][ \\t]*)(${IDENTIFIER_PAT})[ \\t]*(\\r?\\n)[ \\t]*([${IDENT_CHARS}]+)(?=[ \\t]*[,)\\]}]|\\s*\\r?\\n)`,
  'g'
);

function normalizeExpressSource(source: string): string {
  const segments: { isTok: boolean; text: string }[] = [];
  let pos = 0;
  for (const m of source.matchAll(TOKEN_OR_COMMENT_RE)) {
    const idx = m.index ?? 0;
    if (idx > pos) segments.push({ isTok: false, text: source.slice(pos, idx) });
    segments.push({ isTok: true, text: m[1] !== undefined ? m[1] : `//${m[2] ?? ''}` });
    pos = idx + m[0].length;
  }
  if (pos < source.length) segments.push({ isTok: false, text: source.slice(pos) });

  let depth = 0;
  const segDepths: number[][] = [];
  for (const seg of segments) {
    if (seg.isTok) {
      segDepths.push([]);
      continue;
    }
    const depths: number[] = [];
    for (let i = 0; i < seg.text.length; i++) {
      const ch = seg.text[i];
      depths.push(depth);
      if (ch === '(' || ch === '[' || ch === '{') depth += 1;
      else if ((ch === ')' || ch === ']' || ch === '}') && depth > 0) depth -= 1;
    }
    segDepths.push(depths);
  }

  const splitP2Starts = new Set<string>();
  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const seg = segments[segIdx];
    if (seg.isTok) continue;
    const depths = segDepths[segIdx];
    for (const m of seg.text.matchAll(SPLIT_LHS_RE)) {
      const fullIdx = m.index ?? 0;
      if (depths[fullIdx] === 0) {
        splitP2Starts.add(`${segIdx}:${fullIdx + m[0].length - m[3].length}`);
      }
    }
  }

  const directDeclared = new Set<string>();
  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const seg = segments[segIdx];
    if (seg.isTok) continue;
    const depths = segDepths[segIdx];
    for (const m of seg.text.matchAll(DECLARED_LHS_RE)) {
      const fullIdx = m.index ?? 0;
      const identOffset = fullIdx + m[0].indexOf(m[1]);
      if (depths[identOffset] === 0 && !splitP2Starts.has(`${segIdx}:${identOffset}`)) {
        directDeclared.add(m[1]);
      }
    }
  }

  const declared = new Set(directDeclared);
  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const seg = segments[segIdx];
    if (seg.isTok) continue;
    const depths = segDepths[segIdx];
    for (const m of seg.text.matchAll(SPLIT_LHS_RE)) {
      const fullIdx = m.index ?? 0;
      if (depths[fullIdx] === 0) {
        const p1 = m[1].trim();
        const p2 = m[3];
        if (!directDeclared.has(p1) && !directDeclared.has(p2)) declared.add(p1 + p2);
      }
    }
  }

  return segments
    .map((seg) => {
      if (seg.isTok) return seg.text;
      let text = seg.text.replace(SPLIT_DATA_PATH_RE, (full, p1, nl, p2, offset, whole) => {
        const rest = whole.slice(offset + full.length);
        if (IDENT_ONLY_RE.test(p2) && ASSIGN_EQUALS_RE.test(rest)) return full;
        return `${p1}${p2}${nl}`;
      });
      text = text.replace(SPLIT_LHS_RE, (full, p1Raw, nl, p2) => {
        const p1 = p1Raw.trim();
        return !directDeclared.has(p1) && !directDeclared.has(p2) ? `${p1Raw}${p2}${nl}` : full;
      });
      text = text.replace(SPLIT_ARG_IDENT_RE, (full, prefix, p1, nl, p2) => {
        const joined = p1 + p2;
        return declared.has(joined) && !declared.has(p1) && !declared.has(p2)
          ? `${prefix}${joined}${nl}`
          : full;
      });
      return text;
    })
    .join('');
}

function charAtCodePoint(text: string, pos: number): string {
  const cp = text.codePointAt(pos);
  return cp === undefined ? '' : String.fromCodePoint(cp);
}

function tokenizeExpress(source: string): Token[] {
  const tokens: Token[] = [];
  const n = source.length;
  let pos = 0;
  let line = 1;
  let col = 0;

  const advance = (count = 1) => {
    for (let k = 0; k < count && pos < n; k++) {
      if (source[pos] === '\n') {
        line += 1;
        col = 0;
      } else {
        col += 1;
      }
      pos += 1;
    }
  };

  while (pos < n) {
    const ch = source[pos];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === ';') {
      advance();
      continue;
    }
    if (ch === '#' || source.startsWith('//', pos) || source.startsWith('--', pos)) {
      while (pos < n && source[pos] !== '\n') advance();
      continue;
    }
    if (source.startsWith('/*', pos)) {
      const startLine = line;
      const startCol = col;
      advance(2);
      let closed = false;
      while (pos < n) {
        if (source.startsWith('*/', pos)) {
          advance(2);
          closed = true;
          break;
        }
        advance();
      }
      if (!closed) {
        throw new Error(`Syntax error at line ${startLine}:${startCol}: unclosed block comment`);
      }
      continue;
    }

    const startLine = line;
    const startCol = col;

    if ('=[],{}:()'.includes(ch)) {
      tokens.push({ kind: 'punct', value: ch, line: startLine, col: startCol });
      advance();
      continue;
    }

    // Raw strings: r"""...""" / R"""...""" / r"..." / R"..."
    if ((ch === 'r' || ch === 'R') && source[pos + 1] === '"') {
      const triple = source.startsWith('"""', pos + 1);
      advance(triple ? 4 : 2);
      const start = pos;
      let closed = false;
      while (pos < n) {
        if (triple && source.startsWith('"""', pos)) {
          const val = source.slice(start, pos);
          advance(3);
          tokens.push({ kind: 'string', value: val, line: startLine, col: startCol });
          closed = true;
          break;
        }
        if (!triple && (source[pos] === '\r' || source[pos] === '\n')) {
          throw new Error(`Syntax error at line ${startLine}:${startCol}: unterminated raw string`);
        }
        if (!triple && source[pos] === '"') {
          const val = source.slice(start, pos);
          advance();
          tokens.push({ kind: 'string', value: val, line: startLine, col: startCol });
          closed = true;
          break;
        }
        advance();
      }
      if (!closed) {
        throw new Error(`Syntax error at line ${startLine}:${startCol}: unterminated raw string`);
      }
      continue;
    }

    // Standard / triple strings: """...""" or "..."
    if (ch === '"') {
      const triple = source.startsWith('"""', pos);
      advance(triple ? 3 : 1);
      const start = pos;
      let closed = false;
      while (pos < n) {
        if (source[pos] === '\\') {
          if (pos + 1 >= n) break;
          advance(2);
          continue;
        }
        if (triple && source.startsWith('"""', pos)) {
          const raw = source.slice(start, pos);
          advance(3);
          tokens.push({
            kind: 'string',
            value: unescapeString(raw),
            line: startLine,
            col: startCol,
          });
          closed = true;
          break;
        }
        if (!triple && source[pos] === '"') {
          const raw = source.slice(start, pos).replace(/^[\r\n]+|[\r\n]+$/g, '');
          advance();
          tokens.push({
            kind: 'string',
            value: unescapeString(raw),
            line: startLine,
            col: startCol,
          });
          closed = true;
          break;
        }
        advance();
      }
      if (!closed) {
        throw new Error(
          `Syntax error at line ${startLine}:${startCol}: unterminated string literal`
        );
      }
      continue;
    }

    // Data binding path: $[a-zA-Z0-9_/]*
    if (ch === '$') {
      advance();
      const start = pos;
      while (pos < n && PATH_CHAR_RE.test(source[pos])) advance();
      tokens.push({
        kind: 'path',
        value: source.slice(start, pos),
        line: startLine,
        col: startCol,
      });
      continue;
    }

    // Check expression: ?identifier
    if (ch === '?') {
      advance();
      const start = pos;
      const first = charAtCodePoint(source, pos);
      if (!first || !XID_START_RE.test(first)) {
        throw new Error(
          `Syntax error at line ${startLine}:${startCol}: expected check name after '?'`
        );
      }
      advance(first.length);
      while (pos < n) {
        const next = charAtCodePoint(source, pos);
        if (!next || !XID_CONTINUE_RE.test(next)) break;
        advance(next.length);
      }
      tokens.push({
        kind: 'check',
        value: source.slice(start, pos),
        line: startLine,
        col: startCol,
      });
      continue;
    }

    // Number literal
    if (
      (ch >= '0' && ch <= '9') ||
      ((ch === '-' || ch === '+') &&
        ((source[pos + 1] >= '0' && source[pos + 1] <= '9') ||
          (source[pos + 1] === '.' && source[pos + 2] >= '0' && source[pos + 2] <= '9'))) ||
      (ch === '.' && source[pos + 1] >= '0' && source[pos + 1] <= '9')
    ) {
      const start = pos;
      if (ch === '-' || ch === '+') advance();
      while (pos < n && source[pos] >= '0' && source[pos] <= '9') advance();
      if (pos < n && source[pos] === '.') {
        advance();
        while (pos < n && source[pos] >= '0' && source[pos] <= '9') advance();
      }
      if (pos < n && (source[pos] === 'e' || source[pos] === 'E')) {
        advance();
        if (pos < n && (source[pos] === '+' || source[pos] === '-')) advance();
        while (pos < n && source[pos] >= '0' && source[pos] <= '9') advance();
      }
      const raw = source.slice(start, pos);
      if (!NUMBER_RE.test(raw)) {
        throw new Error(`Syntax error at line ${startLine}:${startCol}: invalid number '${raw}'`);
      }
      const num = Number(raw);
      if (!Number.isFinite(num)) {
        throw new Error(`Number literal ${raw} is out of range.`);
      }
      tokens.push({ kind: 'number', value: num, line: startLine, col: startCol });
      continue;
    }

    // Identifier / keywords / skipped '_'
    const first = charAtCodePoint(source, pos);
    if (first && XID_START_RE.test(first)) {
      const start = pos;
      advance(first.length);
      while (pos < n) {
        const next = charAtCodePoint(source, pos);
        if (!next || !XID_CONTINUE_RE.test(next)) break;
        advance(next.length);
      }
      const text = source.slice(start, pos);
      if (text === '_') {
        tokens.push({ kind: 'skipped', value: '_', line: startLine, col: startCol });
      } else if (text === 'true' || text === 'false') {
        tokens.push({ kind: 'boolean', value: text === 'true', line: startLine, col: startCol });
      } else if (text === 'null') {
        tokens.push({ kind: 'null', value: null, line: startLine, col: startCol });
      } else {
        tokens.push({ kind: 'ident', value: text, line: startLine, col: startCol });
      }
      continue;
    }

    throw new Error(
      `Syntax error at line ${startLine}:${startCol}: token recognition error at: '${ch}'`
    );
  }

  tokens.push({ kind: 'eof', value: null, line, col });
  return tokens;
}

class ExpressAstParser {
  private readonly tokens: Token[];
  private index = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  private peek(offset = 0): Token {
    return this.tokens[this.index + offset] ?? this.tokens[this.tokens.length - 1];
  }

  private consume(): Token {
    const tok = this.peek();
    if (tok.kind !== 'eof') this.index += 1;
    return tok;
  }

  private expectPunct(punct: string): void {
    const tok = this.peek();
    if (tok.kind !== 'punct' || tok.value !== punct) {
      throw new Error(
        `Syntax error at line ${tok.line}:${tok.col}: expected '${punct}', got ${tok.kind === 'eof' ? 'EOF' : `'${String(tok.value)}'`}`
      );
    }
    this.consume();
  }

  parseProgram(): ExpressStatement[] {
    const statements: ExpressStatement[] = [];
    while (this.peek().kind !== 'eof') {
      statements.push(this.parseStatement());
    }
    return statements;
  }

  private parseStatement(): ExpressStatement {
    const cur = this.peek();
    const next = this.peek(1);
    if (
      (cur.kind === 'ident' || cur.kind === 'path') &&
      next.kind === 'punct' &&
      next.value === '='
    ) {
      const target = cur.kind === 'path' ? `$${String(cur.value)}` : String(cur.value);
      this.consume();
      this.consume();
      return { kind: 'assign', target, value: this.parseExpression(0) };
    }
    return { kind: 'expr', value: this.parseExpression(0) };
  }

  private parseExpression(depth: number): ExpressValue {
    if (depth > MAX_PARSE_DEPTH) throw new Error('Expression exceeds maximum nesting depth.');
    const tok = this.peek();
    if (tok.kind === 'punct' && tok.value === '[') return this.parseArray(depth + 1);
    if (tok.kind === 'punct' && tok.value === '{') return this.parseMap(depth + 1);
    if (tok.kind === 'path') {
      this.consume();
      return { kind: 'path', path: String(tok.value) };
    }
    if (tok.kind === 'check') return this.parseCheck(depth + 1);
    if (tok.kind === 'ident') {
      const next = this.peek(1);
      if (next.kind === 'punct' && next.value === '(') return this.parseCall(depth + 1);
      this.consume();
      return { kind: 'variable', name: String(tok.value) };
    }
    if (tok.kind === 'skipped') {
      this.consume();
      return { kind: 'skipped' };
    }
    if (
      tok.kind === 'string' ||
      tok.kind === 'number' ||
      tok.kind === 'boolean' ||
      tok.kind === 'null'
    ) {
      this.consume();
      return tok.value;
    }
    throw new Error(
      `Syntax error at line ${tok.line}:${tok.col}: unexpected token '${String(tok.value ?? tok.kind)}'`
    );
  }

  private parseArray(depth: number): ExpressValue[] {
    this.expectPunct('[');
    const items: ExpressValue[] = [];
    while (!(this.peek().kind === 'punct' && this.peek().value === ']')) {
      items.push(this.parseExpression(depth));
      if (this.peek().kind === 'punct' && this.peek().value === ',') {
        this.consume();
      } else {
        break;
      }
    }
    this.expectPunct(']');
    return items;
  }

  private parseMap(depth: number): ExpressNode {
    this.expectPunct('{');
    const entries: Record<string, ExpressValue> = {};
    while (!(this.peek().kind === 'punct' && this.peek().value === '}')) {
      const keyTok = this.peek();
      if (keyTok.kind !== 'ident' && keyTok.kind !== 'string') {
        throw new Error(
          `Syntax error at line ${keyTok.line}:${keyTok.col}: expected map key, got '${String(keyTok.value ?? keyTok.kind)}'`
        );
      }
      this.consume();
      this.expectPunct(':');
      setOwnEntry(entries, String(keyTok.value), this.parseExpression(depth));
      if (this.peek().kind === 'punct' && this.peek().value === ',') {
        this.consume();
      } else {
        break;
      }
    }
    this.expectPunct('}');
    return { kind: 'map', entries };
  }

  private parseCheck(depth: number): ExpressNode {
    const tok = this.consume();
    const args: ExpressValue[] = [];
    if (this.peek().kind === 'punct' && this.peek().value === '(') {
      this.consume();
      while (!(this.peek().kind === 'punct' && this.peek().value === ')')) {
        args.push(this.parseExpression(depth));
        if (this.peek().kind === 'punct' && this.peek().value === ',') {
          this.consume();
        } else {
          break;
        }
      }
      this.expectPunct(')');
    }
    return { kind: 'check', name: String(tok.value), args };
  }

  private parseCall(depth: number): ExpressNode {
    const nameTok = this.consume();
    this.expectPunct('(');
    const args: ExpressValue[] = [];
    const kwargs: Record<string, ExpressValue> = {};
    while (!(this.peek().kind === 'punct' && this.peek().value === ')')) {
      const cur = this.peek();
      const next = this.peek(1);
      if (cur.kind === 'ident' && next.kind === 'punct' && next.value === '=') {
        this.consume();
        this.consume();
        setOwnEntry(kwargs, String(cur.value), this.parseExpression(depth));
      } else {
        args.push(this.parseExpression(depth));
      }
      if (this.peek().kind === 'punct' && this.peek().value === ',') {
        this.consume();
      } else {
        break;
      }
    }
    this.expectPunct(')');
    return { kind: 'call', name: String(nameTok.value), args, kwargs };
  }
}

function stripPathPrefix(pathStr: string): string {
  if (pathStr.startsWith('$/')) return pathStr.slice(2);
  if (pathStr.startsWith('$')) return pathStr.slice(1);
  return pathStr;
}

function parseArrayIndex(segment: string, pathStr: string): number {
  if (!ARRAY_INDEX_RE.test(segment)) {
    throw new Error(
      `Cannot use non-numeric segment '${segment}' on an array in path '${pathStr}'.`
    );
  }
  const idx = Number.parseInt(segment, 10);
  if (idx > MAX_ARRAY_INDEX) {
    throw new Error(
      `Cannot set path '${pathStr}': array index '${segment}' exceeds maximum supported index (${MAX_ARRAY_INDEX}).`
    );
  }
  return idx;
}

function setNestedPath(target: Record<string, unknown>, pathStr: string, val: unknown): void {
  const cleanPath = stripPathPrefix(pathStr);
  if (!cleanPath) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      throw new Error(`Cannot set root data model '${pathStr}' to a non-map value.`);
    }
    for (const key of Object.keys(target)) delete target[key];
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k)) throw new Error(`Forbidden key '${k}' in path '${pathStr}'.`);
      setOwnEntry(target, k, v);
    }
    return;
  }
  const keys = cleanPath.split('/');
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key))
      throw new Error(`Forbidden path segment '${key}' in path '${pathStr}'.`);
  }
  let current: Record<string, unknown> | unknown[] = target;
  for (let i = 0; i < keys.length - 1; i++) {
    const seg = keys[i];
    const nextIsIdx = ARRAY_INDEX_RE.test(keys[i + 1]);
    if (!Array.isArray(current)) {
      const existing = Object.hasOwn(current, seg) ? current[seg] : undefined;
      if (existing === undefined || existing === null) {
        const created: Record<string, unknown> | unknown[] = nextIsIdx ? [] : {};
        setOwnEntry(current, seg, created);
        current = created;
      } else if (typeof existing === 'object') {
        current = existing as Record<string, unknown> | unknown[];
      } else {
        throw new Error(`Cannot set path '${pathStr}': segment '${seg}' is a primitive value.`);
      }
    } else {
      const idx = parseArrayIndex(seg, pathStr);
      while (current.length <= idx) current.push(null);
      const existing = current[idx];
      if (existing === undefined || existing === null) {
        const created: Record<string, unknown> | unknown[] = nextIsIdx ? [] : {};
        current[idx] = created;
        current = created;
      } else if (typeof existing === 'object') {
        current = existing as Record<string, unknown> | unknown[];
      } else {
        throw new Error(`Cannot set path '${pathStr}': segment '${seg}' is a primitive value.`);
      }
    }
  }
  const last = keys[keys.length - 1];
  if (!Array.isArray(current)) {
    setOwnEntry(current, last, val);
  } else {
    const idx = parseArrayIndex(last, pathStr);
    while (current.length <= idx) current.push(null);
    current[idx] = val;
  }
}

function isCheckExpression(val: ExpressValue): boolean {
  if (isNode(val, 'check')) return true;
  if (Array.isArray(val) && val.length > 0) return val.every(isCheckExpression);
  return false;
}

function resolvesToPath(node: ExpressValue, rawSymbols: Record<string, ExpressValue>): boolean {
  const seen = new Set<string>();
  let current = node;
  while (isNode(current, 'variable')) {
    if (seen.has(current.name) || !Object.hasOwn(rawSymbols, current.name)) return false;
    seen.add(current.name);
    current = rawSymbols[current.name];
  }
  return isNode(current, 'path');
}

function resolveItemSchema(schema: z.ZodType | undefined): z.ZodType | undefined {
  return schema ? arrayElementSchema(schema) : undefined;
}

function resolvePropertySchema(
  schema: z.ZodType | undefined,
  propName: string
): z.ZodType | undefined {
  if (!schema) return undefined;
  const { inner } = unwrapSchema(schema);
  if (inner.def.type === 'object') {
    const shape = objectShape(inner);
    return Object.hasOwn(shape, propName) ? shape[propName] : undefined;
  }
  const options = unionOptionSchemas(inner);
  if (options) {
    for (const opt of options) {
      const found = resolvePropertySchema(opt, propName);
      if (found) return found;
    }
  }
  return undefined;
}

type CompileCtx = {
  extraComponents: StoryUiComponentRecord[];
  generatedIds: Set<string>;
  inlineCounter: number;
  activeBoundPaths: Map<string, { '@path': string }>;
  resolving: Set<string>;
  allowRegex: boolean;
};

type InlineCtx = { parentId: string; property: string; index?: number };

function checkDataBindings(
  compName: string,
  topLevelProp: string,
  val: ExpressValue,
  schema: z.ZodType | undefined,
  rawSymbols: Record<string, ExpressValue>
): void {
  const walk = (v: ExpressValue, s: z.ZodType | undefined, seen: Set<string>): void => {
    if (isNode(v, 'path')) {
      if (s && !isDynamicSchema(s)) {
        throw new Error(
          `Property '${topLevelProp}' on component '${compName}' does not accept data bindings.`
        );
      }
      return;
    }
    if (isNode(v, 'variable')) {
      if (!seen.has(v.name) && Object.hasOwn(rawSymbols, v.name)) {
        walk(rawSymbols[v.name], s, new Set([...seen, v.name]));
      }
      return;
    }
    if (Array.isArray(v)) {
      const itemSchema = resolveItemSchema(s);
      for (const item of v) walk(item, itemSchema, seen);
      return;
    }
    if (isNode(v, 'map')) {
      for (const [k, sub] of Object.entries(v.entries)) {
        walk(sub, resolvePropertySchema(s, k), seen);
      }
    }
  };
  walk(val, schema, new Set());
}

function getComponentMeta(compName: string) {
  const entry = storyUiCatalog.components.get(compName);
  if (!entry) throw new Error(`Unknown component '${compName}'.`);
  const shape = objectShape(entry.schema);
  const properties = Object.keys(shape);
  const required = properties.filter((key) => !unwrapSchema(shape[key]).optional);
  const checkPropName = properties.find((key) => schemaSlotKind(shape[key]) === 'CheckRuleList');
  return { shape, properties, required, checkPropName };
}

function getFunctionMeta(fnName: string) {
  const entry = storyUiCatalog.functions.get(fnName);
  if (!entry) throw new Error(`Unknown function '${fnName}'.`);
  const shape = objectShape(entry.argsSchema);
  const properties = Object.keys(shape);
  return { shape, properties };
}

function compileFunctionCall(
  call: Extract<ExpressNode, { kind: 'call' }>,
  rawSymbols: Record<string, ExpressValue>,
  compIds: Map<string, string>,
  ctx: CompileCtx,
  isAction: boolean
): { '@call': string; args: Record<string, unknown> } {
  const fnName = call.name;
  if (!ctx.allowRegex && STORY_UI_LEGACY_ONLY_FUNCTIONS.has(fnName)) {
    throw new Error(`Function '${fnName}' is not allowed in Native Work Story UI.`);
  }
  const rawKwargs = { ...call.kwargs };
  if ('catalogId' in rawKwargs) {
    if (rawKwargs.catalogId !== STORY_UI_CATALOG_ID) {
      throw new Error(`Unknown catalog '${String(rawKwargs.catalogId)}' on function '${fnName}'.`);
    }
    delete rawKwargs.catalogId;
  }
  const { properties: fnProps } = getFunctionMeta(fnName);
  const compiledArgs: Record<string, unknown> = {};
  for (let i = 0; i < call.args.length; i++) {
    const arg = call.args[i];
    if (i < fnProps.length) {
      if (isNode(arg, 'skipped')) continue;
      const compiled = compileValue(arg, rawSymbols, compIds, ctx, isAction);
      if (compiled !== undefined && compiled !== null) {
        compiledArgs[fnProps[i]] = compiled;
      }
    }
  }
  for (const [k, v] of Object.entries(rawKwargs)) {
    if (!fnProps.includes(k)) {
      throw new Error(
        `Invalid parameter '${k}' for function '${fnName}'. Valid parameters: ${fnProps.join(', ')}.`
      );
    }
    if (Object.hasOwn(compiledArgs, k)) {
      throw new Error(`Duplicate parameter '${k}' for function '${fnName}'.`);
    }
    if (isNode(v, 'skipped')) continue;
    const compiled = compileValue(v, rawSymbols, compIds, ctx, isAction);
    if (compiled !== undefined && compiled !== null) compiledArgs[k] = compiled;
  }
  return { '@call': fnName, args: compiledArgs };
}

function compileCheckCall(
  rc: Extract<ExpressNode, { kind: 'check' }>,
  rawSymbols: Record<string, ExpressValue>,
  compIds: Map<string, string>,
  ctx: CompileCtx,
  isAction: boolean
): { condition: { '@call': string; args: Record<string, unknown> }; message: string } {
  const checkName = rc.name;
  const remainingArgs: ExpressValue[] = [];
  for (const arg of rc.args) {
    if (isNode(arg, 'map') && Object.hasOwn(arg.entries, 'catalogId')) {
      const otherKeys = Object.keys(arg.entries).filter((k) => k !== 'catalogId');
      if (otherKeys.length > 0) {
        throw new Error(
          `Unsupported key(s) in check options for '?${checkName}': ${otherKeys.join(', ')}.`
        );
      }
      if (arg.entries.catalogId !== STORY_UI_CATALOG_ID) {
        throw new Error(
          `Unknown catalog '${String(arg.entries.catalogId)}' on check '?${checkName}'.`
        );
      }
      continue;
    }
    remainingArgs.push(arg);
  }
  const { shape: fnShape, properties: fnProps } = getFunctionMeta(checkName);
  let messageVal = `${checkName.charAt(0).toUpperCase()}${checkName.slice(1)} check failed`;
  const callArgs: ExpressValue[] = [];
  let injected = false;
  if (fnProps.length > 0) {
    const first = fnProps[0];
    const firstIsPath = remainingArgs.length > 0 && isNode(remainingArgs[0], 'path');
    if (!firstIsPath) {
      const bound = ctx.activeBoundPaths.get(first);
      if (bound) {
        callArgs.push({ kind: 'path', path: bound['@path'] });
        injected = true;
      }
    }
  }
  const startPropIdx = injected ? 1 : 0;
  for (let i = 0; i < remainingArgs.length; i++) {
    const arg = remainingArgs[i];
    const targetIdx = i + startPropIdx;
    if (targetIdx < fnProps.length) {
      const propName = fnProps[targetIdx];
      const propSchema = fnShape[propName];
      if (typeof arg === 'string' && propSchema && schemaIsNumberCheckType(propSchema)) {
        messageVal = arg;
        break;
      }
      callArgs.push(arg);
    } else if (typeof arg === 'string') {
      messageVal = arg;
    }
  }
  const condition = compileFunctionCall(
    { kind: 'call', name: checkName, args: callArgs, kwargs: {} },
    rawSymbols,
    compIds,
    ctx,
    isAction
  );
  return { condition, message: messageVal };
}

function compileEventCall(
  call: Extract<ExpressNode, { kind: 'call' }>,
  rawSymbols: Record<string, ExpressValue>,
  compIds: Map<string, string>,
  ctx: CompileCtx
): { event: Record<string, unknown> } {
  if (call.args.length > 2) {
    throw new Error(
      `Event accepts at most 2 positional arguments (name, context), got ${call.args.length}.`
    );
  }
  for (const key of Object.keys(call.kwargs)) {
    if (!EVENT_KEYWORDS.has(key)) {
      throw new Error(`Invalid parameter '${key}' for Event.`);
    }
  }
  if (call.args.length === 2 && Object.hasOwn(call.kwargs, 'context')) {
    throw new Error("Duplicate parameter 'context' for Event.");
  }
  const name =
    call.args.length > 0 ? compileValue(call.args[0], rawSymbols, compIds, ctx, false) : '';
  const event: Record<string, unknown> = { name };
  if (Object.hasOwn(call.kwargs, 'userMessage')) {
    const msg = compileValue(call.kwargs.userMessage, rawSymbols, compIds, ctx, false);
    const isDynamic =
      msg !== null &&
      typeof msg === 'object' &&
      !Array.isArray(msg) &&
      (Object.hasOwn(msg, '@path') || Object.hasOwn(msg, '@call'));
    if (typeof msg !== 'string' && !isDynamic) {
      throw new Error(
        'Event userMessage must be a string, a $path data binding or a function call.'
      );
    }
    event.userMessage = msg;
  }
  const contextNode = call.args.length === 2 ? call.args[1] : call.kwargs.context;
  if (contextNode !== undefined) {
    const rawContext = compileValue(contextNode, rawSymbols, compIds, ctx, false);
    const compiledContext: Record<string, unknown> = {};
    const merge = (source: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(source)) setOwnEntry(compiledContext, k, v);
    };
    if (rawContext && typeof rawContext === 'object') {
      if (Array.isArray(rawContext)) {
        for (const item of rawContext) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            merge(item as Record<string, unknown>);
          }
        }
      } else {
        merge(rawContext as Record<string, unknown>);
      }
    }
    event.context = compiledContext;
  }
  return { event };
}

function compileTemplateHelper(
  args: ExpressValue[],
  rawSymbols: Record<string, ExpressValue>,
  compIds: Map<string, string>,
  ctx: CompileCtx,
  isAction: boolean
): { path: string; componentId: unknown } {
  if (args.length < 2) {
    throw new Error('_template helper requires exactly 2 arguments: path and templateComponent.');
  }
  const pathVal = compileValue(args[0], rawSymbols, compIds, ctx, isAction);
  if (
    !pathVal ||
    typeof pathVal !== 'object' ||
    Array.isArray(pathVal) ||
    !Object.hasOwn(pathVal, '@path')
  ) {
    throw new Error('The first argument to _template must be a dynamic data binding path ($...).');
  }
  const componentId = compileValue(
    args[1],
    rawSymbols,
    compIds,
    ctx,
    isAction,
    undefined,
    true,
    false
  );
  return {
    path: String((pathVal as Record<string, unknown>)['@path']),
    componentId,
  };
}

function compileInlineComponent(
  call: Extract<ExpressNode, { kind: 'call' }>,
  rawSymbols: Record<string, ExpressValue>,
  compIds: Map<string, string>,
  ctx: CompileCtx,
  inlineCtx: InlineCtx | undefined
): string {
  ctx.inlineCounter += 1;
  const inlineId = inlineCtx
    ? inlineCtx.index !== undefined
      ? `${inlineCtx.parentId}_${inlineCtx.property}_${inlineCtx.index}`
      : `${inlineCtx.parentId}_${inlineCtx.property}`
    : `_inline_${ctx.inlineCounter}`;
  const explicitId =
    typeof call.kwargs.id === 'string' && call.kwargs.id ? call.kwargs.id : inlineId;
  if (
    Object.hasOwn(rawSymbols, explicitId) ||
    [...compIds.values()].includes(explicitId) ||
    ctx.generatedIds.has(explicitId)
  ) {
    throw new Error(`Component ID '${explicitId}' collides with another component.`);
  }
  ctx.generatedIds.add(explicitId);
  const insertAt = ctx.extraComponents.length;
  const compiled = compileComponentNode(inlineId, call, rawSymbols, compIds, ctx);
  if (compiled) {
    ctx.extraComponents.splice(insertAt, 0, compiled);
    return compiled.id;
  }
  return inlineId;
}

function compileValue(
  val: ExpressValue,
  rawSymbols: Record<string, ExpressValue>,
  compIds: Map<string, string>,
  ctx: CompileCtx,
  isAction = false,
  inlineCtx?: InlineCtx,
  allowComponentRef = false,
  allowListComponentRefs = false,
  slot?: z.ZodType
): unknown {
  if (Array.isArray(val)) {
    const itemSchema = resolveItemSchema(slot);
    const itemKind = itemSchema ? schemaSlotKind(itemSchema) : undefined;
    const itemIsAction = isAction || itemKind === 'Action';
    return val.map((item, index) =>
      compileValue(
        item,
        rawSymbols,
        compIds,
        ctx,
        itemIsAction,
        inlineCtx ? { ...inlineCtx, index } : undefined,
        allowListComponentRefs || itemKind === 'Child',
        itemKind === 'ChildList' && Array.isArray(item),
        itemSchema
      )
    );
  }
  if (isNode(val, 'map')) {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val.entries)) {
      const propSchema = resolvePropertySchema(slot, k);
      const propKind = propSchema ? schemaSlotKind(propSchema) : undefined;
      const entryIsAction = isAction || propKind === 'Action';
      setOwnEntry(
        result,
        k,
        compileValue(
          v,
          rawSymbols,
          compIds,
          ctx,
          entryIsAction,
          undefined,
          propKind === 'Child',
          propKind === 'ChildList' && Array.isArray(v),
          propSchema
        )
      );
    }
    return result;
  }
  if (isNode(val, 'path')) return { '@path': val.path };
  if (isNode(val, 'variable')) {
    if (compIds.has(val.name)) return compIds.get(val.name);
    if (Object.hasOwn(rawSymbols, val.name)) {
      if (ctx.resolving.has(val.name)) {
        throw new Error(`Variable '${val.name}' refers to itself through its own value.`);
      }
      ctx.resolving.add(val.name);
      try {
        return compileValue(
          rawSymbols[val.name],
          rawSymbols,
          compIds,
          ctx,
          isAction,
          undefined,
          allowComponentRef,
          allowListComponentRefs,
          slot
        );
      } finally {
        ctx.resolving.delete(val.name);
      }
    }
    if (!allowComponentRef) {
      throw new Error(`Variable '${val.name}' is not assigned in surface.`);
    }
    return val.name;
  }
  if (isNode(val, 'skipped')) {
    throw new Error("'_' can only stand in for an argument.");
  }
  if (isNode(val, 'check')) {
    return compileCheckCall(val, rawSymbols, compIds, ctx, isAction).condition;
  }
  if (isNode(val, 'call')) {
    if (val.name === '_template') {
      return compileTemplateHelper(val.args, rawSymbols, compIds, ctx, isAction);
    }
    if (val.name === 'Event') {
      return compileEventCall(val, rawSymbols, compIds, ctx);
    }
    if (storyUiCatalog.components.has(val.name)) {
      return compileInlineComponent(val, rawSymbols, compIds, ctx, inlineCtx);
    }
    const compiledFn = compileFunctionCall(val, rawSymbols, compIds, ctx, false);
    return isAction ? { functionCall: compiledFn } : compiledFn;
  }
  return val;
}

function compileComponentNode(
  varName: string,
  ast: ExpressValue,
  rawSymbols: Record<string, ExpressValue>,
  compIds: Map<string, string>,
  ctx: CompileCtx
): StoryUiComponentRecord | null {
  if (!isNode(ast, 'call')) return null;
  const compName = ast.name;
  const rawKwargs = { ...ast.kwargs };
  const explicitCatalogId = rawKwargs.catalogId;
  delete rawKwargs.catalogId;
  const explicitId = rawKwargs.id;
  delete rawKwargs.id;
  if (explicitId !== undefined) {
    if (typeof explicitId !== 'string' || !explicitId) {
      throw new Error(`id on component '${compName}' must be a non-empty string.`);
    }
    if (!UAX31_IDENT_RE.test(explicitId)) {
      throw new Error(`Component id '${explicitId}' on '${compName}' is not a valid identifier.`);
    }
  }
  if (explicitCatalogId !== undefined && explicitCatalogId !== STORY_UI_CATALOG_ID) {
    throw new Error(`Unknown catalog '${String(explicitCatalogId)}' on component '${compName}'.`);
  }
  if (
    !storyUiCatalog.components.has(compName) &&
    (compName === 'Event' ||
      compName === '_template' ||
      compName === 'surface' ||
      compName === 'deleteSurface' ||
      storyUiCatalog.functions.has(compName))
  ) {
    return null;
  }
  const { shape, properties, required, checkPropName } = getComponentMeta(compName);
  const compId = (explicitId as string | undefined) ?? compIds.get(varName) ?? varName;
  const compDict: Record<string, unknown> = { id: compId, component: compName };
  const nonCheckProps = checkPropName
    ? properties.filter((prop) => prop !== checkPropName)
    : properties;

  const rawChecks: Extract<ExpressNode, { kind: 'check' }>[] = [];
  const posArgs: ExpressValue[] = [];
  for (const arg of ast.args) {
    if (isCheckExpression(arg)) {
      if (Array.isArray(arg)) {
        for (const item of arg) if (isNode(item, 'check')) rawChecks.push(item);
      } else if (isNode(arg, 'check')) {
        rawChecks.push(arg);
      }
      continue;
    }
    posArgs.push(arg);
  }

  const propArgPairs: [string, ExpressValue][] = [];
  let propIdx = 0;
  for (let argIdx = 0; argIdx < posArgs.length; argIdx++) {
    const arg = posArgs[argIdx];
    if (propIdx >= nonCheckProps.length) {
      throw new Error(
        `${compName} takes at most ${nonCheckProps.length} positional arguments (${nonCheckProps.join(', ')}), but component '${compId}' passes ${posArgs.length}.`
      );
    }
    if (typeof arg === 'number' && !schemaAcceptsNumber(shape[nonCheckProps[propIdx]])) {
      let moved = false;
      if (argIdx === posArgs.length - 1) {
        const numericLater: number[] = [];
        for (let laterIdx = propIdx + 1; laterIdx < nonCheckProps.length; laterIdx++) {
          const laterProp = nonCheckProps[laterIdx];
          if (!(laterProp in rawKwargs) && schemaAcceptsNumber(shape[laterProp])) {
            numericLater.push(laterIdx);
          }
        }
        if (numericLater.length === 1) {
          const targetIdx = numericLater[0];
          let allOptionalEnums = true;
          for (let idx = propIdx; idx < targetIdx; idx++) {
            const skipped = nonCheckProps[idx];
            if (required.includes(skipped) || !schemaEnumValues(shape[skipped])?.length) {
              allOptionalEnums = false;
              break;
            }
          }
          if (allOptionalEnums) {
            propIdx = targetIdx;
            moved = true;
          }
        }
      }
      if (!moved && !required.includes(nonCheckProps[propIdx])) {
        throw new Error(
          `Positional argument ${argIdx + 1} for component '${compName}' is a number, which is not valid for optional property '${nonCheckProps[propIdx]}'.`
        );
      }
    }
    propArgPairs.push([nonCheckProps[propIdx], arg]);
    propIdx += 1;
  }

  for (const [k, v] of Object.entries(rawKwargs)) {
    if (isCheckExpression(v)) {
      if (Array.isArray(v)) {
        for (const item of v) if (isNode(item, 'check')) rawChecks.push(item);
      } else if (isNode(v, 'check')) {
        rawChecks.push(v);
      }
      continue;
    }
    propArgPairs.push([k, v]);
  }

  const seen = new Set<string>();
  const boundPaths = new Map<string, { '@path': string }>();
  for (const [propName, arg] of propArgPairs) {
    if (!properties.includes(propName)) {
      throw new Error(
        `Unknown property '${propName}' on component '${compName}'. Allowed: ${properties.join(', ')}.`
      );
    }
    if (seen.has(propName)) {
      throw new Error(`Duplicate property '${propName}' on component '${compName}'.`);
    }
    seen.add(propName);
    if (isNode(arg, 'skipped')) {
      compDict[propName] = null;
      continue;
    }
    const propSchema = shape[propName];
    const slotKind = schemaSlotKind(propSchema);
    const isAction = slotKind === 'Action';
    let mapped = compileValue(
      arg,
      rawSymbols,
      compIds,
      ctx,
      isAction,
      { parentId: compId, property: propName },
      slotKind === 'Child',
      slotKind === 'ChildList' && Array.isArray(arg),
      propSchema
    );
    if (!isDynamicSchema(propSchema)) {
      checkDataBindings(compName, propName, arg, propSchema, rawSymbols);
      if (Array.isArray(mapped) && schemaExpectsOptionObjects(propSchema)) {
        mapped = mapped.map((opt) => (typeof opt === 'string' ? { label: opt, value: opt } : opt));
      }
    }
    const enumVals = schemaEnumValues(propSchema);
    if (enumVals && !(mapped && typeof mapped === 'object') && !enumVals.includes(String(mapped))) {
      throw new Error(
        `Value '${String(mapped)}' is not a valid enum choice for property '${propName}' of component '${compName}'.`
      );
    }
    compDict[propName] = mapped;
    if (
      resolvesToPath(arg, rawSymbols) &&
      mapped &&
      typeof mapped === 'object' &&
      '@path' in mapped
    ) {
      boundPaths.set(propName, mapped as { '@path': string });
    }
  }

  for (const req of required) {
    if (!seen.has(req)) {
      throw new Error(`Missing required property '${req}' on component '${compName}'.`);
    }
  }

  ctx.activeBoundPaths = boundPaths;
  if (rawChecks.length > 0) {
    if (!checkPropName) {
      throw new Error(`Component '${compName}' does not accept checks.`);
    }
    compDict[checkPropName] = rawChecks.map((rc) =>
      compileCheckCall(rc, rawSymbols, compIds, ctx, false)
    );
  }
  ctx.activeBoundPaths = new Map();

  const result: StoryUiComponentRecord = { id: compId, component: compName };
  for (const [k, v] of Object.entries(compDict)) {
    if (v !== null && v !== undefined) result[k] = v;
  }
  return result;
}

export type CompileStoryUiExpressOptions = {
  allowRegex?: boolean;
};

export function compileStoryUiExpress(
  dslText: string,
  options?: CompileStoryUiExpressOptions
): StoryUiMessage[] {
  const body = stripSentinelTags(dslText);
  const tokens = tokenizeExpress(normalizeExpressSource(body));
  const statements = new ExpressAstParser(tokens).parseProgram();

  let surfaceId = 'main';
  let sawSurface = false;
  const rawSymbols: Record<string, ExpressValue> = {};
  const dataPathAssignments: Record<string, ExpressValue> = {};

  for (const stmt of statements) {
    if (stmt.kind === 'expr') {
      if (isNode(stmt.value, 'call')) {
        if (stmt.value.name === 'surface') {
          if (sawSurface) throw new Error('A block must define exactly one surface.');
          sawSurface = true;
          const sid = stmt.value.args[0];
          if (typeof sid !== 'string' || sid !== 'main') {
            throw new Error("A block must use the default surface 'main'.");
          }
          if (stmt.value.kwargs.update === true) {
            throw new Error('A block may only create its surface.');
          }
          const cid = stmt.value.args[1] ?? stmt.value.kwargs.catalogId;
          if (cid !== undefined && cid !== STORY_UI_CATALOG_ID) {
            throw new Error('A block must use the story catalog.');
          }
          surfaceId = sid;
        } else if (stmt.value.name === 'deleteSurface') {
          throw new Error('A block may only create its surface.');
        } else {
          throw new Error('Standalone function calls are not allowed in a story UI block.');
        }
      }
      continue;
    }
    if (stmt.target.startsWith('$')) {
      delete dataPathAssignments[stmt.target];
      setOwnEntry(dataPathAssignments, stmt.target, stmt.value);
    } else {
      setOwnEntry(rawSymbols, stmt.target, stmt.value);
    }
  }

  const compIds = new Map<string, string>();
  const seenIds = new Set<string>();
  for (const [varName, ast] of Object.entries(rawSymbols)) {
    if (!isNode(ast, 'call')) continue;
    const explicitId = ast.kwargs.id;
    if (explicitId !== undefined) {
      if (typeof explicitId !== 'string' || !explicitId) {
        throw new Error(`id on component '${ast.name}' must be a non-empty string.`);
      }
      if (!UAX31_IDENT_RE.test(explicitId)) {
        throw new Error(`Component id '${explicitId}' on '${ast.name}' is not a valid identifier.`);
      }
    }
    if (storyUiCatalog.components.has(ast.name)) {
      const resolvedId = (explicitId as string | undefined) ?? varName;
      if (seenIds.has(resolvedId)) {
        throw new Error(`Component '${resolvedId}' is defined twice.`);
      }
      seenIds.add(resolvedId);
      compIds.set(varName, resolvedId);
    }
  }

  const ctx: CompileCtx = {
    extraComponents: [],
    generatedIds: new Set(),
    inlineCounter: 0,
    activeBoundPaths: new Map(),
    resolving: new Set(),
    allowRegex: options?.allowRegex !== false,
  };

  const compiledComponents: StoryUiComponentRecord[] = [];
  for (const [varName, ast] of Object.entries(rawSymbols)) {
    const comp = compileComponentNode(varName, ast, rawSymbols, compIds, ctx);
    if (comp) compiledComponents.push(comp);
  }
  compiledComponents.push(...ctx.extraComponents);
  ctx.extraComponents = [];

  if (!compiledComponents.some((c) => c.id === 'root')) {
    throw new Error("A block needs a component named 'root'.");
  }

  const dataModel: Record<string, unknown> = {};
  for (const [pathName, astVal] of Object.entries(dataPathAssignments)) {
    const compiled = compileValue(astVal, rawSymbols, compIds, ctx, false);
    setNestedPath(dataModel, pathName, compiled);
  }

  return [
    {
      version: '1.0',
      createSurface: {
        surfaceId,
        catalogId: STORY_UI_CATALOG_ID,
        components: compiledComponents,
        ...(Object.keys(dataModel).length > 0 ? { dataModel } : {}),
      },
    },
  ];
}
