export type TextDiffMode = 'prose' | 'code';
export type TextDiffUnit = 'word' | 'line';
export type TextDiffSegment = { op: 'equal' | 'insert' | 'delete'; text: string };
export type TextDiffHunk = {
  beforeOffset: number;
  afterOffset: number;
  segments: TextDiffSegment[];
};
export type TextDiffOmission = 'size' | 'time';
export type TextDiff =
  | {
      mode: TextDiffMode;
      unit: TextDiffUnit;
      added: number;
      removed: number;
      hunks: TextDiffHunk[];
    }
  | { mode: TextDiffMode; unit: TextDiffUnit; omitted: TextDiffOmission };
export type TextDiffLimits = {
  maxInputLength: number;
  maxEdits: number;
  maxOutputLength: number;
  timeoutMs: number;
  context?: number;
  now?: () => number;
};

export const TEXT_DIFF_LIMITS: Readonly<TextDiffLimits> = {
  maxInputLength: 400_000,
  maxEdits: 2_000,
  maxOutputLength: 40_000,
  timeoutMs: 50,
};
const DEFAULT_CONTEXT: Record<TextDiffMode, number> = { prose: 8, code: 2 };

class DiffTimeout extends Error {}
type Step = TextDiffSegment['op'];
type Op = { op: Step; text: string; units: number };

const whitespace = (char: string | undefined) => char !== undefined && /\s/u.test(char);
const paragraphs = (text: string) => text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
const words = (text: string) => text.match(/\s+|\S+/gu) ?? [];
const wordCount = (text: string) => text.match(/\S+/gu)?.length ?? 0;

function intern(
  a: readonly string[],
  b: readonly string[]
): { a: Int32Array; b: Int32Array; vocabSize: number; anchorable: Uint8Array } {
  const ids = new Map<string, number>();
  const nonSpace: number[] = [];
  const id = (token: string) => {
    let value = ids.get(token);
    if (value === undefined) {
      value = ids.size;
      ids.set(token, value);
      nonSpace.push(/\S/u.test(token) ? 1 : 0);
    }
    return value;
  };
  const aIds = Int32Array.from(a, id);
  const bIds = Int32Array.from(b, id);
  return { a: aIds, b: bIds, vocabSize: ids.size, anchorable: Uint8Array.from(nonSpace) };
}

function findUniqueAnchors(
  a: Int32Array,
  aStart: number,
  aEnd: number,
  b: Int32Array,
  bStart: number,
  bEnd: number,
  vocabSize: number,
  anchorable: Uint8Array
): { aPos: Int32Array; bPos: Int32Array } | null {
  const posA = new Int32Array(vocabSize).fill(-1);
  const posB = new Int32Array(vocabSize).fill(-1);
  for (let i = aStart; i < aEnd; i++) {
    const token = a[i]!;
    if (!anchorable[token]) continue;
    posA[token] = posA[token] === -1 ? i : -2;
  }
  for (let j = bStart; j < bEnd; j++) {
    const token = b[j]!;
    if (!anchorable[token]) continue;
    posB[token] = posB[token] === -1 ? j : -2;
  }

  const pairA: number[] = [];
  const pairB: number[] = [];
  for (let i = aStart; i < aEnd; i++) {
    const token = a[i]!;
    if (posA[token] === i && posB[token]! >= 0) {
      pairA.push(i);
      pairB.push(posB[token]!);
    }
  }
  const count = pairA.length;
  if (!count) return null;

  const tails = new Int32Array(count);
  const tailIdx = new Int32Array(count);
  const prev = new Int32Array(count).fill(-1);
  let len = 0;

  for (let i = 0; i < count; i++) {
    const val = pairB[i]!;
    let lo = 0;
    let hi = len;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (tails[mid]! < val) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = val;
    tailIdx[lo] = i;
    if (lo > 0) prev[i] = tailIdx[lo - 1]!;
    if (lo === len) len++;
  }

  const aPos = new Int32Array(len);
  const bPos = new Int32Array(len);
  let cursor = tailIdx[len - 1]!;
  for (let k = len - 1; k >= 0; k--) {
    aPos[k] = pairA[cursor]!;
    bPos[k] = pairB[cursor]!;
    cursor = prev[cursor]!;
  }
  return { aPos, bPos };
}

function diffRange(
  a: Int32Array,
  aStart: number,
  aEnd: number,
  b: Int32Array,
  bStart: number,
  bEnd: number,
  vocabSize: number,
  anchorable: Uint8Array,
  maxEdits: number,
  deadline: number,
  now: () => number,
  out: Step[],
  depth: number
): boolean {
  let prefix = 0;
  const maxPrefix = Math.min(aEnd - aStart, bEnd - bStart);
  while (prefix < maxPrefix && a[aStart + prefix] === b[bStart + prefix]) prefix++;
  const innerAStart = aStart + prefix;
  const innerBStart = bStart + prefix;
  let suffix = 0;
  const maxSuffix = Math.min(aEnd - innerAStart, bEnd - innerBStart);
  while (suffix < maxSuffix && a[aEnd - 1 - suffix] === b[bEnd - 1 - suffix]) suffix++;
  const innerAEnd = aEnd - suffix;
  const innerBEnd = bEnd - suffix;

  for (let i = 0; i < prefix; i++) out.push('equal');

  const n = innerAEnd - innerAStart;
  const m = innerBEnd - innerBStart;
  if (!n && m) {
    for (let i = 0; i < m; i++) out.push('insert');
  } else if (n && !m) {
    for (let i = 0; i < n; i++) out.push('delete');
  } else if (n && m) {
    if (now() > deadline) throw new DiffTimeout();
    const anchors =
      n + m > 64 && depth < 12
        ? findUniqueAnchors(
            a,
            innerAStart,
            innerAEnd,
            b,
            innerBStart,
            innerBEnd,
            vocabSize,
            anchorable
          )
        : null;
    if (anchors && anchors.aPos.length > 0) {
      let curA = innerAStart;
      let curB = innerBStart;
      for (let i = 0; i < anchors.aPos.length; i++) {
        const ax = anchors.aPos[i]!;
        const bx = anchors.bPos[i]!;
        if (
          !diffRange(
            a,
            curA,
            ax,
            b,
            curB,
            bx,
            vocabSize,
            anchorable,
            maxEdits,
            deadline,
            now,
            out,
            depth + 1
          )
        )
          return false;
        out.push('equal');
        curA = ax + 1;
        curB = bx + 1;
      }
      if (
        !diffRange(
          a,
          curA,
          innerAEnd,
          b,
          curB,
          innerBEnd,
          vocabSize,
          anchorable,
          maxEdits,
          deadline,
          now,
          out,
          depth + 1
        )
      )
        return false;
    } else {
      const middle = myers(
        a.subarray(innerAStart, innerAEnd),
        b.subarray(innerBStart, innerBEnd),
        maxEdits,
        deadline,
        now
      );
      if (!middle) return false;
      for (let i = 0; i < middle.length; i++) out.push(middle[i]!);
    }
  }

  for (let i = 0; i < suffix; i++) out.push('equal');
  return true;
}

function diffTokens(
  before: readonly string[],
  after: readonly string[],
  maxEdits: number,
  deadline: number,
  now: () => number
): Step[] | null {
  const { a, b, vocabSize, anchorable } = intern(before, after);
  const out: Step[] = [];
  if (
    !diffRange(
      a,
      0,
      a.length,
      b,
      0,
      b.length,
      vocabSize,
      anchorable,
      maxEdits,
      deadline,
      now,
      out,
      0
    )
  )
    return null;
  return out;
}

function myers(
  a: Int32Array,
  b: Int32Array,
  maxEdits: number,
  deadline: number,
  now: () => number
): Step[] | null {
  const n = a.length;
  const m = b.length;
  if (!n && !m) return [];
  if (!n) return Array<Step>(m).fill('insert');
  if (!m) return Array<Step>(n).fill('delete');
  const limit = Math.min(n + m, maxEdits);
  const offset = limit + 1;
  const v = new Int32Array(2 * limit + 3);
  v[offset + 1] = 0;
  let traceCapacity = Math.min(4096, (limit + 1) * (limit + 3));
  let traceData = new Int32Array(traceCapacity);
  const traceStarts = new Int32Array(limit + 1);
  let traceCursor = 0;
  for (let d = 0; d <= limit; d++) {
    if ((d & 15) === 15 && now() > deadline) throw new DiffTimeout();
    const rowWidth = 2 * d + 3;
    if (traceCursor + rowWidth > traceCapacity) {
      while (traceCursor + rowWidth > traceCapacity) traceCapacity *= 2;
      const grown = new Int32Array(traceCapacity);
      grown.set(traceData.subarray(0, traceCursor));
      traceData = grown;
    }
    traceStarts[d] = traceCursor;
    traceData.set(v.subarray(offset - d - 1, offset + d + 2), traceCursor);
    traceCursor += rowWidth;
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
          ? v[offset + k + 1]!
          : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrack(traceData, traceStarts, d + 1, n, m);
    }
  }
  return null;
}

function backtrack(
  traceData: Int32Array,
  traceStarts: Int32Array,
  depth: number,
  n: number,
  m: number
): Step[] {
  const script: Step[] = [];
  let x = n;
  let y = m;
  for (let d = depth - 1; d >= 0; d--) {
    const rowStart = traceStarts[d]!;
    const at = (k: number) => traceData[rowStart + k + d + 1]!;
    const k = x - y;
    const previousK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const previousX = at(previousK);
    const previousY = previousX - previousK;
    while (x > previousX && y > previousY) {
      script.push('equal');
      x--;
      y--;
    }
    if (d > 0) {
      script.push(x === previousX ? 'insert' : 'delete');
      x = previousX;
      y = previousY;
    }
  }
  return script.reverse();
}

function scriptOps(
  before: readonly string[],
  after: readonly string[],
  script: readonly Step[],
  unitsOf: (token: string) => number
): Op[] {
  const ops: Op[] = [];
  let x = 0;
  let y = 0;
  for (const op of script) {
    const token = op === 'insert' ? after[y++]! : before[x++]!;
    if (op === 'equal') y++;
    const last = ops.at(-1);
    if (last?.op === op) {
      last.text += token;
      last.units += unitsOf(token);
    } else ops.push({ op, text: token, units: unitsOf(token) });
  }
  return ops;
}

function proseOps(
  before: string,
  after: string,
  maxEdits: number,
  deadline: number,
  now: () => number
): Op[] | null {
  const a = paragraphs(before);
  const b = paragraphs(after);
  const script = diffTokens(a, b, maxEdits, deadline, now);
  if (!script) return null;
  const ops: Op[] = [];
  const push = (op: Op) => {
    if (!op.text) return;
    const last = ops.at(-1);
    if (last?.op === op.op) {
      last.text += op.text;
      last.units += op.units;
    } else ops.push({ ...op });
  };
  let x = 0;
  let y = 0;
  for (let index = 0; index < script.length; ) {
    if (script[index] === 'equal') {
      push({ op: 'equal', text: a[x++]!, units: 0 });
      y++;
      index++;
      continue;
    }
    let removed = '';
    let added = '';
    while (index < script.length && script[index] !== 'equal') {
      if (script[index] === 'delete') removed += a[x++]!;
      else added += b[y++]!;
      index++;
    }
    const left = words(removed);
    const right = words(added);
    const refined = diffTokens(left, right, maxEdits, deadline, now);
    if (refined)
      for (const op of scriptOps(left, right, refined, (token) => wordCount(token))) push(op);
    else {
      push({ op: 'delete', text: removed, units: wordCount(removed) });
      push({ op: 'insert', text: added, units: wordCount(added) });
    }
  }
  return ops;
}

function headLength(text: string, units: number, mode: TextDiffMode): number {
  let index = 0;
  for (let count = 0; count < units; count++) {
    if (mode === 'code') {
      const newline = text.indexOf('\n', index);
      if (newline < 0) return text.length;
      index = newline + 1;
      continue;
    }
    while (index < text.length && whitespace(text[index])) index++;
    if (index >= text.length) return text.length;
    while (index < text.length && !whitespace(text[index])) index++;
  }
  return index;
}

function tailStart(text: string, units: number, mode: TextDiffMode): number {
  let index = text.length;
  for (let count = 0; count < units; count++) {
    if (index === 0) return 0;
    if (mode === 'code') {
      if (index <= 1) return 0;
      index = text.lastIndexOf('\n', index - 2) + 1;
      continue;
    }
    while (index > 0 && whitespace(text[index - 1])) index--;
    if (index === 0) return 0;
    while (index > 0 && !whitespace(text[index - 1])) index--;
  }
  return index;
}

function hunks(ops: readonly Op[], mode: TextDiffMode, context: number): TextDiffHunk[] {
  const result: TextDiffHunk[] = [];
  let current: TextDiffHunk | null = null;
  let beforeOffset = 0;
  let afterOffset = 0;
  const lastChange = ops.findLastIndex((op) => op.op !== 'equal');
  for (const [index, op] of ops.entries()) {
    if (op.op !== 'equal') {
      current ??= { beforeOffset, afterOffset, segments: [] };
      current.segments.push({ op: op.op, text: op.text });
      if (op.op === 'delete') beforeOffset += op.text.length;
      else afterOffset += op.text.length;
      continue;
    }
    const text = op.text;
    if (current && index < lastChange) {
      const head = headLength(text, context, mode);
      const tail = Math.max(head, tailStart(text, context, mode));
      if (tail - head > 0 && /\S/u.test(text.slice(head, tail))) {
        if (head > 0) current.segments.push({ op: 'equal', text: text.slice(0, head) });
        result.push(current);
        current = null;
      } else {
        current.segments.push({ op: 'equal', text });
        beforeOffset += text.length;
        afterOffset += text.length;
        continue;
      }
    } else if (current) {
      const head = headLength(text, context, mode);
      if (head > 0) current.segments.push({ op: 'equal', text: text.slice(0, head) });
      result.push(current);
      current = null;
      beforeOffset += text.length;
      afterOffset += text.length;
      continue;
    }
    if (index < lastChange) {
      const start = tailStart(text, context, mode);
      current = {
        beforeOffset: beforeOffset + start,
        afterOffset: afterOffset + start,
        segments: start < text.length ? [{ op: 'equal', text: text.slice(start) }] : [],
      };
    }
    beforeOffset += text.length;
    afterOffset += text.length;
  }
  if (current) result.push(current);
  return result;
}

export function diffText(
  before: string,
  after: string,
  mode: TextDiffMode,
  limits: TextDiffLimits = TEXT_DIFF_LIMITS
): TextDiff {
  const unit: TextDiffUnit = mode === 'prose' ? 'word' : 'line';
  if (before === after) return { mode, unit, added: 0, removed: 0, hunks: [] };
  if (before.length > limits.maxInputLength || after.length > limits.maxInputLength)
    return { mode, unit, omitted: 'size' };
  const now = limits.now ?? (() => performance.now());
  const deadline = now() + limits.timeoutMs;
  let ops: Op[] | null;
  try {
    if (mode === 'prose') ops = proseOps(before, after, limits.maxEdits, deadline, now);
    else {
      const a = paragraphs(before);
      const b = paragraphs(after);
      const script = diffTokens(a, b, limits.maxEdits, deadline, now);
      ops = script && scriptOps(a, b, script, () => 1);
    }
  } catch (error) {
    if (error instanceof DiffTimeout) return { mode, unit, omitted: 'time' };
    throw error;
  }
  if (!ops) return { mode, unit, omitted: 'size' };
  let added = 0;
  let removed = 0;
  for (const op of ops)
    if (op.op === 'insert') added += op.units;
    else if (op.op === 'delete') removed += op.units;
  const result = hunks(ops, mode, limits.context ?? DEFAULT_CONTEXT[mode]);
  let size = 0;
  for (const hunk of result) for (const segment of hunk.segments) size += segment.text.length;
  if (size > limits.maxOutputLength) return { mode, unit, omitted: 'size' };
  return { mode, unit, added, removed, hunks: result };
}

export function alignSequences(
  before: readonly string[],
  after: readonly string[],
  limits: TextDiffLimits = TEXT_DIFF_LIMITS
): ('equal' | 'insert' | 'delete')[] | null {
  const now = limits.now ?? (() => performance.now());
  try {
    return diffTokens(before, after, limits.maxEdits, now() + limits.timeoutMs, now);
  } catch (error) {
    if (error instanceof DiffTimeout) return null;
    throw error;
  }
}

const REWRITE_SHARE = 0.5;
const REWRITE_MIN_WORDS = 3;

export function rewriteAsBlocks(segments: readonly TextDiffSegment[]): TextDiffSegment[] {
  const first = segments.findIndex((segment) => segment.op !== 'equal');
  const last = segments.findLastIndex((segment) => segment.op !== 'equal');
  const span = segments.slice(first, last + 1);
  const count = (op: Step) =>
    span.reduce((sum, segment) => sum + (segment.op === op ? wordCount(segment.text) : 0), 0);
  const removed = count('delete');
  const added = count('insert');
  const kept = count('equal');
  if (
    first < 0 ||
    Math.max(removed, added) < REWRITE_MIN_WORDS ||
    (removed + added) / (removed + added + 2 * kept) <= REWRITE_SHARE
  )
    return [...segments];
  const before = span
    .flatMap((segment) => (segment.op === 'insert' ? [] : [segment.text]))
    .join('');
  const after = span.flatMap((segment) => (segment.op === 'delete' ? [] : [segment.text])).join('');
  return [
    ...segments.slice(0, first),
    ...(before ? [{ op: 'delete' as const, text: before }] : []),
    ...(after ? [{ op: 'insert' as const, text: after }] : []),
    ...segments.slice(last + 1),
  ];
}

const INTRALINE_TOKENS = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;
const INTRALINE_MAX_EDITS = 200;
const INTRALINE_TIMEOUT_MS = 5;
const INTRALINE_MAX_SHARE = 0.7;
const LINE_PAIR_SIMILARITY = 0.4;
const LINE_PAIR_WINDOW = 8;

export type IntralineDiff = { before: TextDiffSegment[]; after: TextDiffSegment[] };

function pushSegment(segments: TextDiffSegment[], op: Step, text: string) {
  if (!text) return;
  const last = segments.at(-1);
  if (last?.op === op) last.text += text;
  else segments.push({ op, text });
}

function absorbSpaces(segments: readonly TextDiffSegment[]): TextDiffSegment[] {
  const result: TextDiffSegment[] = [];
  for (const [index, segment] of segments.entries()) {
    const between =
      segment.op === 'equal' &&
      !/\S/u.test(segment.text) &&
      segments[index - 1] &&
      segments[index + 1] &&
      segments[index - 1]!.op !== 'equal' &&
      segments[index + 1]!.op !== 'equal';
    pushSegment(result, between ? segments[index - 1]!.op : segment.op, segment.text);
  }
  return result;
}

function affixDiff(before: string, after: string): IntralineDiff {
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix])
    prefix++;
  if (prefix > 0 && /[\uD800-\uDBFF]/u.test(before[prefix - 1]!)) prefix--;
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  )
    suffix++;
  if (suffix > 0 && /[\uDC00-\uDFFF]/u.test(before[before.length - suffix]!)) suffix--;
  const side = (text: string, op: Step) => {
    const segments: TextDiffSegment[] = [];
    pushSegment(segments, 'equal', text.slice(0, prefix));
    pushSegment(segments, op, text.slice(prefix, text.length - suffix));
    pushSegment(segments, 'equal', text.slice(text.length - suffix));
    return segments;
  };
  return { before: side(before, 'delete'), after: side(after, 'insert') };
}

const changedShare = (segments: readonly TextDiffSegment[], length: number) =>
  length
    ? segments.reduce(
        (sum, segment) => sum + (segment.op === 'equal' ? 0 : segment.text.length),
        0
      ) / length
    : 1;

export function intralineDiff(
  before: string,
  after: string,
  now: () => number = () => performance.now()
): IntralineDiff | null {
  if (before === after) return null;
  const a = before.match(INTRALINE_TOKENS) ?? [];
  const b = after.match(INTRALINE_TOKENS) ?? [];
  let script: Step[] | null = null;
  try {
    script = diffTokens(a, b, INTRALINE_MAX_EDITS, now() + INTRALINE_TIMEOUT_MS, now);
  } catch (error) {
    if (!(error instanceof DiffTimeout)) throw error;
  }
  let result: IntralineDiff;
  if (!script) result = affixDiff(before, after);
  else {
    const left: TextDiffSegment[] = [];
    const right: TextDiffSegment[] = [];
    let x = 0;
    let y = 0;
    for (const step of script) {
      if (step !== 'insert') pushSegment(left, step, a[x++]!);
      if (step !== 'delete') pushSegment(right, step, b[y++]!);
    }
    result = { before: absorbSpaces(left), after: absorbSpaces(right) };
  }
  if (
    changedShare(result.before, before.length) > INTRALINE_MAX_SHARE &&
    changedShare(result.after, after.length) > INTRALINE_MAX_SHARE
  )
    return null;
  return result;
}

type LineTokens = { counts: Map<string, number>; length: number };

function lineTokens(line: string): LineTokens {
  const counts = new Map<string, number>();
  let length = 0;
  for (const [token] of line.matchAll(/[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu)) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
    length++;
  }
  return { counts, length };
}

function lineSimilarity(a: LineTokens, b: LineTokens): number {
  if (!a.length || !b.length) return 0;
  let shared = 0;
  for (const [token, count] of b.counts) shared += Math.min(count, a.counts.get(token) ?? 0);
  return (2 * shared) / (a.length + b.length);
}

export function pairChangedLines(
  removed: readonly string[],
  added: readonly string[]
): [number, number][] {
  const pairs: [number, number][] = [];
  const left = new Map<number, LineTokens>();
  const right = new Map<number, LineTokens>();
  const tokens = (cache: Map<number, LineTokens>, lines: readonly string[], index: number) => {
    let found = cache.get(index);
    if (!found) cache.set(index, (found = lineTokens(lines[index]!)));
    return found;
  };
  let start = 0;
  for (let index = 0; index < removed.length && start < added.length; index++) {
    let best = -1;
    let score = LINE_PAIR_SIMILARITY;
    for (let candidate = start; candidate < added.length; candidate++) {
      if (candidate >= start + LINE_PAIR_WINDOW) break;
      const similarity = lineSimilarity(
        tokens(left, removed, index),
        tokens(right, added, candidate)
      );
      if (similarity > score) {
        best = candidate;
        score = similarity;
      }
    }
    if (best < 0) continue;
    pairs.push([index, best]);
    start = best + 1;
  }
  return pairs;
}
