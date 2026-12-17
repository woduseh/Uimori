import { isSafeRegex } from './safe-regex.js';
import { record } from './story-ui-scan.js';

export const MAX_ARRAY_INDEX = 10_000;
export const MAX_EXPRESSION_TEMPLATE_LENGTH = 10_000;
export const MAX_EXPRESSION_PARTS = 1_000;
export const MAX_EXPRESSION_DEPTH = 100;
export const MAX_DYNAMIC_VALUE_DEPTH = 1_000;
const MAX_DYNAMIC_EVAL_STEPS = 2_000;
const MAX_FORMAT_STRING_OUTPUT_CHARS = 65_536;
export const MAX_DYNAMIC_CHILD_LIST_SIZE = 10_000;

type EvalBudget = { steps: number };

function parseStrictFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}
export const MAX_FUNCTION_CALL_ARGS = 50;
const MAX_FORMAT_CACHE_SIZE = 256;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function setSafeOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (FORBIDDEN_KEYS.has(key)) return;
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}
const NUMERIC_SEGMENT = /^(?:0|[1-9]\d*)$/;
const NUMBER_LITERAL = /^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;
const XID_CONTINUE = /^\p{XID_Continue}$/u;
const DEFAULT_LOCALE = 'en-US';

export type ExpressionPart =
  | string
  | number
  | boolean
  | { path: string }
  | { call: string; args: Record<string, ExpressionPart>; returnType: 'any' };

export type ValidationResult = {
  valid: boolean;
  message?: string;
  code?: string;
  severity?: 'error' | 'warning' | 'info';
};

export type DynamicContext = {
  data: Record<string, unknown>;
  basePath: string;
  allowRegex?: boolean;
};

export type ResolvedActionEvent = {
  name: string;
  context: Record<string, unknown>;
  userMessage?: string;
};

export function normalizePointer(path: string): string {
  const segments = path.split('/').filter((segment) => segment.length > 0);
  return segments.length === 0 ? '/' : `/${segments.join('/')}`;
}

export function parsePointer(path: string): string[] {
  return path
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((raw) => {
      const segment = raw.replace(/~([01])/g, (_, code) => (code === '1' ? '/' : '~'));
      if (FORBIDDEN_KEYS.has(segment)) {
        throw new Error(`Forbidden path segment '${segment}' in path '${path}'.`);
      }
      return segment;
    });
}

export function resolvePointer(path: string, basePath?: string): string {
  if (path.startsWith('/')) return normalizePointer(path);
  if (!basePath || basePath === '/') return normalizePointer(`/${path}`);
  const prefix = basePath.endsWith('/') ? basePath : `${basePath}/`;
  return normalizePointer(`${prefix}${path}`);
}

export function getPointer(root: unknown, path: string): unknown {
  if (path === '/' || path === '') return root;
  const segments = parsePointer(path);
  let current: unknown = root;
  for (const segment of segments) {
    if (current === undefined || current === null || typeof current !== 'object') {
      return undefined;
    }
    if (Array.isArray(current)) {
      if (!NUMERIC_SEGMENT.test(segment)) return undefined;
      const index = Number.parseInt(segment, 10);
      if (index < 0 || index >= current.length) return undefined;
      current = current[index];
    } else {
      if (!Object.hasOwn(current, segment)) return undefined;
      current = (current as Record<string, unknown>)[segment];
    }
  }
  return current;
}

export class StoryUiDataModel {
  private data: Record<string, unknown>;
  private version = 0;
  private listeners = new Set<() => void>();

  constructor(initialData: Record<string, unknown> = {}) {
    this.data = initialData;
  }

  getVersion = (): number => this.version;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  get(path: string): unknown {
    return getPointer(this.data, path);
  }

  root(): Record<string, unknown> {
    return this.data;
  }

  set(path: string, value: unknown): this {
    const segments = parsePointer(path);
    if (segments.length === 0) {
      this.data = record(value) ? value : {};
      this.notify();
      return this;
    }
    const lastSegment = segments.pop()!;
    const removes = value === undefined || value === null;
    if (removes && this.get(path) === undefined) return this;
    if (this.data === undefined || this.data === null) this.data = {};
    // Validate the full path before mutating any intermediate containers.
    let probe: unknown = this.data;
    let probeIsArray = Array.isArray(probe);
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i]!;
      const nextSegment = i < segments.length - 1 ? segments[i + 1]! : lastSegment;
      if (probeIsArray) {
        if (!NUMERIC_SEGMENT.test(segment)) {
          throw new Error(
            `Cannot use non-numeric segment '${segment}' on an array in path '${path}'.`
          );
        }
        const index = Number.parseInt(segment, 10);
        if (index > MAX_ARRAY_INDEX) {
          throw new Error(
            `Array index '${segment}' exceeds maximum supported index (${MAX_ARRAY_INDEX}).`
          );
        }
        const existing = Array.isArray(probe) ? probe[index] : undefined;
        if (existing !== undefined && existing !== null && typeof existing !== 'object') {
          throw new Error(`Cannot set path '${path}': segment '${segment}' is a primitive value.`);
        }
        if (existing === undefined || existing === null) {
          if (NUMERIC_SEGMENT.test(nextSegment)) {
            if (Number.parseInt(nextSegment, 10) > MAX_ARRAY_INDEX) {
              throw new Error(
                `Array index '${nextSegment}' exceeds maximum supported index (${MAX_ARRAY_INDEX}).`
              );
            }
            probe = undefined;
            probeIsArray = true;
          } else {
            probe = undefined;
            probeIsArray = false;
          }
        } else {
          probe = existing;
          probeIsArray = Array.isArray(existing);
        }
      } else {
        const existing =
          probe && typeof probe === 'object' && Object.hasOwn(probe, segment)
            ? (probe as Record<string, unknown>)[segment]
            : undefined;
        if (existing !== undefined && existing !== null && typeof existing !== 'object') {
          throw new Error(`Cannot set path '${path}': segment '${segment}' is a primitive value.`);
        }
        if (existing === undefined || existing === null) {
          if (NUMERIC_SEGMENT.test(nextSegment)) {
            if (Number.parseInt(nextSegment, 10) > MAX_ARRAY_INDEX) {
              throw new Error(
                `Array index '${nextSegment}' exceeds maximum supported index (${MAX_ARRAY_INDEX}).`
              );
            }
            probe = undefined;
            probeIsArray = true;
          } else {
            probe = undefined;
            probeIsArray = false;
          }
        } else {
          probe = existing;
          probeIsArray = Array.isArray(existing);
        }
      }
    }
    if (probeIsArray) {
      if (!NUMERIC_SEGMENT.test(lastSegment)) {
        throw new Error(
          `Cannot use non-numeric segment '${lastSegment}' on an array in path '${path}'.`
        );
      }
      if (Number.parseInt(lastSegment, 10) > MAX_ARRAY_INDEX) {
        throw new Error(
          `Array index '${lastSegment}' exceeds maximum supported index (${MAX_ARRAY_INDEX}).`
        );
      }
    }
    let current: Record<string, unknown> | unknown[] = this.data;
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      const nextSegment = i < segments.length - 1 ? segments[i + 1] : lastSegment;
      if (Array.isArray(current)) {
        if (!NUMERIC_SEGMENT.test(segment)) {
          throw new Error(
            `Cannot use non-numeric segment '${segment}' on an array in path '${path}'.`
          );
        }
        const index = Number.parseInt(segment, 10);
        if (index > MAX_ARRAY_INDEX) {
          throw new Error(
            `Array index '${segment}' exceeds maximum supported index (${MAX_ARRAY_INDEX}).`
          );
        }
        const existing = current[index];
        if (existing !== undefined && existing !== null && typeof existing !== 'object') {
          throw new Error(`Cannot set path '${path}': segment '${segment}' is a primitive value.`);
        }
        if (existing === undefined || existing === null) {
          if (NUMERIC_SEGMENT.test(nextSegment)) {
            if (Number.parseInt(nextSegment, 10) > MAX_ARRAY_INDEX) {
              throw new Error(
                `Array index '${nextSegment}' exceeds maximum supported index (${MAX_ARRAY_INDEX}).`
              );
            }
            current[index] = [];
          } else {
            current[index] = {};
          }
        }
        current = current[index] as Record<string, unknown> | unknown[];
      } else {
        const hasOwn = Object.hasOwn(current, segment);
        if (hasOwn) {
          const existing = current[segment];
          if (existing !== undefined && existing !== null && typeof existing !== 'object') {
            throw new Error(
              `Cannot set path '${path}': segment '${segment}' is a primitive value.`
            );
          }
        }
        if (!hasOwn || current[segment] === undefined || current[segment] === null) {
          if (NUMERIC_SEGMENT.test(nextSegment)) {
            if (Number.parseInt(nextSegment, 10) > MAX_ARRAY_INDEX) {
              throw new Error(
                `Array index '${nextSegment}' exceeds maximum supported index (${MAX_ARRAY_INDEX}).`
              );
            }
            current[segment] = [];
          } else {
            current[segment] = {};
          }
        }
        current = current[segment] as Record<string, unknown> | unknown[];
      }
    }
    if (Array.isArray(current)) {
      if (!NUMERIC_SEGMENT.test(lastSegment)) {
        throw new Error(
          `Cannot use non-numeric segment '${lastSegment}' on an array in path '${path}'.`
        );
      }
      const index = Number.parseInt(lastSegment, 10);
      if (index > MAX_ARRAY_INDEX) {
        throw new Error(
          `Array index '${lastSegment}' exceeds maximum supported index (${MAX_ARRAY_INDEX}).`
        );
      }
      if (removes) {
        if (index < current.length) current[index] = undefined;
      } else {
        current[index] = value;
      }
    } else if (removes) {
      delete current[lastSegment];
    } else {
      current[lastSegment] = value;
    }
    this.notify();
    return this;
  }

  private notify(): void {
    this.version += 1;
    for (const listener of [...this.listeners]) listener();
  }
}

class Scanner {
  readonly input: string;
  pos = 0;

  constructor(input: string) {
    this.input = input;
  }

  isAtEnd(): boolean {
    return this.pos >= this.input.length;
  }

  peek(offset = 0): string {
    const target = this.pos + offset;
    if (target >= this.input.length) return '\0';
    const cp = this.input.codePointAt(target);
    return cp === undefined ? '\0' : String.fromCodePoint(cp);
  }

  advance(count?: number): string {
    const step = count ?? (this.peek() === '\0' ? 1 : this.peek().length);
    const out = this.input.substring(this.pos, this.pos + step);
    this.pos += step;
    return out;
  }

  match(expected: string): boolean {
    if (this.peek() === expected) {
      this.advance();
      return true;
    }
    return false;
  }

  matches(expected: string): boolean {
    return this.input.startsWith(expected, this.pos);
  }

  matchesKeyword(keyword: string): boolean {
    if (this.input.startsWith(keyword, this.pos)) {
      if (!isIdContinue(this.peek(keyword.length))) {
        this.advance(keyword.length);
        return true;
      }
    }
    return false;
  }

  skipWhitespace(): void {
    while (!this.isAtEnd() && /\s/.test(this.peek())) this.advance();
  }
}

function isIdContinue(char: string): boolean {
  return [...char].length === 1 && XID_CONTINUE.test(char);
}

function isDigit(char: string): boolean {
  return char >= '0' && char <= '9';
}

function extractInterpolationContent(scanner: Scanner): string {
  const start = scanner.pos;
  let balance = 1;
  while (!scanner.isAtEnd() && balance > 0) {
    const ch = scanner.advance();
    if (ch === '{') balance += 1;
    else if (ch === '}') balance -= 1;
    else if (ch === "'" || ch === '"') {
      const quote = ch;
      while (!scanner.isAtEnd()) {
        const inner = scanner.advance();
        if (inner === '\\') scanner.advance();
        else if (inner === quote) break;
      }
    }
  }
  if (balance > 0) throw new Error("Unclosed interpolation: missing '}'");
  return scanner.input.substring(start, scanner.pos - 1);
}

function parseExpressionStringLiteral(scanner: Scanner): string {
  const quote = scanner.advance();
  let result = '';
  let closed = false;
  while (!scanner.isAtEnd()) {
    const ch = scanner.advance();
    if (ch === '\\') {
      if (scanner.isAtEnd()) break;
      const next = scanner.advance();
      if (next === 'n') result += '\n';
      else if (next === 't') result += '\t';
      else if (next === 'r') result += '\r';
      else result += next;
    } else if (ch === quote) {
      closed = true;
      break;
    } else {
      result += ch;
    }
  }
  if (!closed) throw new Error(`Unclosed string literal: missing closing ${quote}`);
  return result;
}

function isNumberStart(scanner: Scanner): boolean {
  const offset = scanner.peek() === '-' || scanner.peek() === '+' ? 1 : 0;
  if (isDigit(scanner.peek(offset))) return true;
  return scanner.peek(offset) === '.' && isDigit(scanner.peek(offset + 1));
}

function parseExpressionNumberLiteral(scanner: Scanner): number {
  const start = scanner.pos;
  if (scanner.peek() === '-' || scanner.peek() === '+') scanner.advance();
  while (!scanner.isAtEnd() && (isDigit(scanner.peek()) || scanner.peek() === '.')) {
    scanner.advance();
  }
  if (!scanner.isAtEnd() && (scanner.peek() === 'e' || scanner.peek() === 'E')) {
    scanner.advance();
    if (!scanner.isAtEnd() && (scanner.peek() === '+' || scanner.peek() === '-')) {
      scanner.advance();
    }
    while (!scanner.isAtEnd() && isDigit(scanner.peek())) scanner.advance();
  }
  const text = scanner.input.substring(start, scanner.pos);
  if (!NUMBER_LITERAL.test(text)) throw new Error(`Invalid number literal: '${text}'`);
  const value = Number(text);
  if (!Number.isFinite(value)) throw new Error(`Number literal is out of range: '${text}'`);
  return value === 0 ? 0 : value;
}

function scanPathOrIdentifier(scanner: Scanner): string {
  const start = scanner.pos;
  if (scanner.peek() === '@') {
    const next = scanner.peek(1);
    if (!next || !/[A-Za-z_]/.test(next)) {
      throw new Error("Invalid identifier starting with '@' in expression");
    }
    scanner.advance();
    while (!scanner.isAtEnd() && /[A-Za-z0-9_]/.test(scanner.peek())) scanner.advance();
    return scanner.input.substring(start, scanner.pos);
  }
  while (!scanner.isAtEnd()) {
    const ch = scanner.peek();
    if (isIdContinue(ch) || ch === '/' || ch === '.' || ch === '-') scanner.advance();
    else break;
  }
  return scanner.input.substring(start, scanner.pos);
}

function scanExpressionIdentifier(scanner: Scanner): string {
  const start = scanner.pos;
  while (!scanner.isAtEnd() && isIdContinue(scanner.peek())) scanner.advance();
  return scanner.input.substring(start, scanner.pos);
}

function parseExpressionInternal(scanner: Scanner, depth: number): ExpressionPart {
  if (depth > MAX_EXPRESSION_DEPTH) throw new Error('Max recursion depth reached in parse');
  scanner.skipWhitespace();
  if (scanner.isAtEnd()) return '';
  if (scanner.matches('${')) {
    scanner.advance(2);
    return parseSingleExpression(extractInterpolationContent(scanner), depth + 1);
  }
  if (scanner.peek() === "'" || scanner.peek() === '"') {
    return parseExpressionStringLiteral(scanner);
  }
  if (isNumberStart(scanner)) return parseExpressionNumberLiteral(scanner);
  if (scanner.matchesKeyword('true')) return true;
  if (scanner.matchesKeyword('false')) return false;
  if (scanner.matchesKeyword('null')) return '';
  const token = scanPathOrIdentifier(scanner);
  scanner.skipWhitespace();
  if (scanner.peek() === '(') {
    if (!token) throw new Error('Expected function name before "("');
    scanner.match('(');
    scanner.skipWhitespace();
    const args: Record<string, ExpressionPart> = {};
    while (!scanner.isAtEnd() && scanner.peek() !== ')') {
      const argName = scanExpressionIdentifier(scanner);
      if (!argName) {
        throw new Error(`Expected argument name in function '${token}'`);
      }
      if (FORBIDDEN_KEYS.has(argName)) {
        throw new Error(`Forbidden argument name '${argName}' in function '${token}'`);
      }
      scanner.skipWhitespace();
      if (!scanner.match(':')) {
        throw new Error(`Expected ':' after argument name '${argName}' in function '${token}'`);
      }
      scanner.skipWhitespace();
      if (scanner.isAtEnd() || scanner.peek() === ',' || scanner.peek() === ')') {
        throw new Error(`Expected argument value for '${argName}' in function '${token}'`);
      }
      setSafeOwnProperty(args, argName, parseExpressionInternal(scanner, depth + 1));
      scanner.skipWhitespace();
      if (scanner.peek() === ',') {
        scanner.advance();
        scanner.skipWhitespace();
      } else if (scanner.peek() !== ')') {
        throw new Error(`Expected ',' or ')' after argument '${argName}' in function '${token}'`);
      }
    }
    if (!scanner.match(')')) {
      throw new Error(`Expected ')' after function arguments for '${token}'`);
    }
    return { call: token, args, returnType: 'any' };
  }
  if (token.startsWith('@')) {
    throw new Error(`Expected '(' after function name '${token}'`);
  }
  return token ? { path: token } : '';
}

function parseSingleExpression(expr: string, depth: number): ExpressionPart {
  const trimmed = expr.trim();
  if (!trimmed) return '';
  const scanner = new Scanner(trimmed);
  const result = parseExpressionInternal(scanner, depth);
  if (!scanner.isAtEnd()) {
    throw new Error(
      `Unexpected characters at end of expression: '${scanner.input.substring(scanner.pos)}'`
    );
  }
  return result;
}

export function parseStoryUiExpression(input: string, depth = 0): ExpressionPart[] {
  if (depth > MAX_EXPRESSION_DEPTH) throw new Error('Max recursion depth reached in parse');
  if (input && input.length > MAX_EXPRESSION_TEMPLATE_LENGTH) {
    throw new Error(
      `Expression template length (${input.length}) exceeds maximum limit (${MAX_EXPRESSION_TEMPLATE_LENGTH})`
    );
  }
  if (!input) return [];
  if (!input.includes('${')) return [input];
  const parts: ExpressionPart[] = [];
  const scanner = new Scanner(input);
  while (!scanner.isAtEnd()) {
    if (parts.length >= MAX_EXPRESSION_PARTS) {
      throw new Error(`Expression parts count exceeds maximum limit (${MAX_EXPRESSION_PARTS})`);
    }
    if (scanner.matches('${')) {
      scanner.advance(2);
      const parsed = parseSingleExpression(extractInterpolationContent(scanner), depth + 1);
      parts.push(parsed);
    } else if (scanner.peek() === '\\' && scanner.peek(1) === '$' && scanner.peek(2) === '{') {
      scanner.advance();
      parts.push('${');
      scanner.advance(2);
    } else {
      const start = scanner.pos;
      while (!scanner.isAtEnd()) {
        if (scanner.matches('${')) break;
        if (scanner.peek() === '\\' && scanner.peek(1) === '$' && scanner.peek(2) === '{') break;
        scanner.advance();
      }
      parts.push(scanner.input.substring(start, scanner.pos));
    }
  }
  return parts.filter((part) => part !== '');
}

export function isSafeStoryUiRegex(pattern: string): boolean {
  return isSafeRegex(pattern, { maxLength: 256 });
}

function coerceToString(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function isTruthyOrValid(value: unknown): boolean {
  if (record(value) && typeof value.valid === 'boolean') return value.valid;
  return Boolean(value);
}

function normalizeDecimals(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.min(20, Math.max(0, Math.trunc(value)));
}

function setBoundedCache<T>(cache: Map<string, T>, key: string, value: T): T {
  if (cache.size >= MAX_FORMAT_CACHE_SIZE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
  return value;
}

const numberFormatCache = new Map<string, Intl.NumberFormat>();
function getNumberFormat(
  decimals: number | undefined,
  grouping: boolean | undefined
): Intl.NumberFormat {
  const key = `${decimals ?? 'undef'}:${grouping ?? 'true'}`;
  let formatter = numberFormatCache.get(key);
  if (!formatter) {
    formatter = setBoundedCache(
      numberFormatCache,
      key,
      new Intl.NumberFormat(DEFAULT_LOCALE, {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
        useGrouping: grouping,
      })
    );
  }
  return formatter;
}

function adaptExpressionPart(part: ExpressionPart): unknown {
  if (typeof part !== 'object' || part === null) return part;
  if ('path' in part) return { '@path': part.path };
  const args: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(part.args)) {
    setSafeOwnProperty(args, key, adaptExpressionPart(value));
  }
  return { '@call': part.call, args };
}

function resolveBaseIndex(basePath: string): number | undefined {
  const segments = basePath.split('/').filter(Boolean);
  for (let i = segments.length - 1; i >= 0; i--) {
    if (NUMERIC_SEGMENT.test(segments[i])) return Number.parseInt(segments[i], 10);
  }
  return undefined;
}

export function evaluateStoryUiFunction(
  name: string,
  args: Record<string, unknown>,
  ctx: DynamicContext,
  depth: number,
  budget: EvalBudget = { steps: 0 }
): unknown {
  if (++budget.steps > MAX_DYNAMIC_EVAL_STEPS) return undefined;
  switch (name) {
    case 'required': {
      const val = args.value;
      const valid = !(
        val === null ||
        val === undefined ||
        (typeof val === 'string' && val === '') ||
        (Array.isArray(val) && val.length === 0)
      );
      return valid ? { valid: true } : { valid: false, message: 'This field is required.' };
    }
    case 'regex': {
      if (ctx.allowRegex === false) return undefined;
      const pattern = args.pattern;
      if (typeof pattern !== 'string' || !isSafeStoryUiRegex(pattern)) return undefined;
      const valid = new RegExp(pattern).test(String(args.value ?? ''));
      return valid
        ? { valid: true }
        : { valid: false, message: 'Value does not match required pattern.' };
    }
    case 'length': {
      const val = args.value;
      const len = typeof val === 'string' || Array.isArray(val) ? val.length : 0;
      const min = typeof args.min === 'number' ? args.min : undefined;
      const max = typeof args.max === 'number' ? args.max : undefined;
      if (min !== undefined && !Number.isNaN(min) && len < min) {
        return { valid: false, message: `Minimum length is ${min}.` };
      }
      if (max !== undefined && !Number.isNaN(max) && len > max) {
        return { valid: false, message: `Maximum length is ${max}.` };
      }
      return { valid: true };
    }
    case 'numeric': {
      const num = parseStrictFiniteNumber(args.value);
      if (num === null) return { valid: false, message: 'Value must be a valid number.' };
      const min = typeof args.min === 'number' ? args.min : undefined;
      const max = typeof args.max === 'number' ? args.max : undefined;
      if (min !== undefined && !Number.isNaN(min) && num < min) {
        return { valid: false, message: `Minimum value is ${min}.` };
      }
      if (max !== undefined && !Number.isNaN(max) && num > max) {
        return { valid: false, message: `Maximum value is ${max}.` };
      }
      return { valid: true };
    }
    case 'formatString': {
      if (typeof args.value !== 'string') return '';
      try {
        const parts = parseStoryUiExpression(args.value);
        let out = '';
        for (const part of parts) {
          if (
            budget.steps >= MAX_DYNAMIC_EVAL_STEPS ||
            out.length >= MAX_FORMAT_STRING_OUTPUT_CHARS
          ) {
            break;
          }
          const chunk =
            typeof part !== 'object' || part === null
              ? coerceToString(part)
              : coerceToString(
                  resolveDynamicValue(adaptExpressionPart(part), ctx, depth + 1, budget)
                );
          if (out.length + chunk.length > MAX_FORMAT_STRING_OUTPUT_CHARS) {
            out += chunk.slice(0, MAX_FORMAT_STRING_OUTPUT_CHARS - out.length);
            break;
          }
          out += chunk;
        }
        return out;
      } catch {
        return '';
      }
    }
    case 'formatNumber': {
      const num = parseStrictFiniteNumber(args.value);
      if (num === null) return '';
      const decimals = normalizeDecimals(args.decimals);
      const grouping = typeof args.grouping === 'boolean' ? args.grouping : undefined;
      try {
        return getNumberFormat(decimals, grouping).format(num);
      } catch {
        return String(num);
      }
    }
    case 'and': {
      if (!Array.isArray(args.values) || args.values.length < 2) return false;
      return args.values.every(isTruthyOrValid);
    }
    case 'or': {
      if (!Array.isArray(args.values) || args.values.length < 2) return false;
      return args.values.some(isTruthyOrValid);
    }
    case 'not':
      return !isTruthyOrValid(args.value);
    case '@index': {
      const index = resolveBaseIndex(ctx.basePath);
      if (index === undefined) return undefined;
      const offset =
        typeof args.offset === 'number' && Number.isFinite(args.offset) ? args.offset : 0;
      return index + offset;
    }
    default:
      return undefined;
  }
}

export function isDataBinding(value: unknown): value is { '@path': string } {
  return record(value) && typeof value['@path'] === 'string' && !('componentId' in value);
}

export function isFunctionCall(
  value: unknown
): value is { '@call': string; args?: Record<string, unknown> } {
  return record(value) && typeof value['@call'] === 'string';
}

export function resolveDynamicValue(
  value: unknown,
  ctx: DynamicContext,
  depth = 0,
  budget: EvalBudget = { steps: 0 }
): unknown {
  if (depth > MAX_DYNAMIC_VALUE_DEPTH || ++budget.steps > MAX_DYNAMIC_EVAL_STEPS) return undefined;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => resolveDynamicValue(item, ctx, depth + 1, budget));
  }
  if (isDataBinding(value)) {
    try {
      return getPointer(ctx.data, resolvePointer(value['@path'], ctx.basePath));
    } catch {
      return undefined;
    }
  }
  if (isFunctionCall(value)) {
    const rawArgs = record(value.args) ? value.args : {};
    const keys = Object.keys(rawArgs);
    if (keys.length > MAX_FUNCTION_CALL_ARGS) return undefined;
    const resolvedArgs: Record<string, unknown> = {};
    for (const key of keys) {
      setSafeOwnProperty(
        resolvedArgs,
        key,
        resolveDynamicValue(rawArgs[key], ctx, depth + 1, budget)
      );
    }
    return evaluateStoryUiFunction(value['@call'], resolvedArgs, ctx, depth, budget);
  }
  const resolved: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const cleanKey = key.startsWith('@@') ? key.slice(1) : key;
    setSafeOwnProperty(resolved, cleanKey, resolveDynamicValue(entry, ctx, depth + 1, budget));
  }
  return resolved;
}

export function evaluateChecks(
  checks: unknown,
  ctx: DynamicContext
): { isValid: boolean; validationErrors: string[] } {
  if (!Array.isArray(checks) || checks.length === 0) {
    return { isValid: true, validationErrors: [] };
  }
  const errors: string[] = [];
  for (const rule of checks) {
    const ruleObj = record(rule) ? rule : undefined;
    const condition = ruleObj && ruleObj.condition !== undefined ? ruleObj.condition : rule;
    const ruleMessage = typeof ruleObj?.message === 'string' ? ruleObj.message : undefined;
    const pathBound = isDataBinding(condition) && !isFunctionCall(condition);
    const explicitMessage = pathBound ? undefined : ruleMessage;
    const fallbackMessage = ruleMessage ?? 'Validation failed';
    const raw = resolveDynamicValue(condition, ctx);
    let valid: boolean;
    let message: string;
    let severity: 'error' | 'warning' | 'info' = 'error';
    if (record(raw) && 'valid' in raw) {
      valid = Boolean(raw.valid);
      if (raw.severity === 'warning' || raw.severity === 'info') severity = raw.severity;
      message =
        explicitMessage !== undefined
          ? explicitMessage
          : raw.message !== undefined && raw.message !== null
            ? String(raw.message)
            : fallbackMessage;
    } else {
      valid = Boolean(raw);
      message = explicitMessage ?? fallbackMessage;
    }
    if (!valid && severity === 'error') errors.push(message);
  }
  return { isValid: errors.length === 0, validationErrors: errors };
}

export function resolveAction(
  action: unknown,
  ctx: DynamicContext
): ResolvedActionEvent | undefined {
  if (!record(action)) return undefined;
  if (record(action.functionCall)) {
    resolveDynamicValue(action.functionCall, ctx);
    return undefined;
  }
  const ev = record(action.event) ? action.event : undefined;
  if (!ev || typeof ev.name !== 'string' || !ev.name) return undefined;
  const context: Record<string, unknown> = {};
  if (record(ev.context)) {
    for (const [key, value] of Object.entries(ev.context)) {
      setSafeOwnProperty(context, key, resolveDynamicValue(value, ctx));
    }
  }
  const result: ResolvedActionEvent = { name: ev.name, context };
  if (ev.userMessage !== undefined) {
    const message = resolveDynamicValue(ev.userMessage, ctx);
    if (typeof message !== 'string') return undefined;
    result.userMessage = message;
  }
  return result;
}
