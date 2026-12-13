type CharSummary =
  | 'any'
  | 'word'
  | 'non-word'
  | 'digit'
  | 'non-digit'
  | 'space'
  | 'non-space'
  | { kind: 'set'; chars: Set<string>; negated: boolean };

const WORD_CHAR = /[A-Za-z0-9_]/u;
const DIGIT_CHAR = /[0-9]/u;
const SPACE_CHAR = /\s/u;

function charMatchesClass(
  ch: string,
  kind: 'word' | 'non-word' | 'digit' | 'non-digit' | 'space' | 'non-space'
): boolean {
  if (kind === 'word') return WORD_CHAR.test(ch);
  if (kind === 'non-word') return !WORD_CHAR.test(ch);
  if (kind === 'digit') return DIGIT_CHAR.test(ch);
  if (kind === 'non-digit') return !DIGIT_CHAR.test(ch);
  if (kind === 'space') return SPACE_CHAR.test(ch);
  return !SPACE_CHAR.test(ch);
}

function summariesOverlap(a: CharSummary, b: CharSummary): boolean {
  if (a === 'any' || b === 'any') return true;
  if (typeof a === 'string' && typeof b === 'string') {
    if (a === b) return true;
    if (
      (a === 'word' && b === 'non-word') ||
      (a === 'non-word' && b === 'word') ||
      (a === 'digit' && b === 'non-digit') ||
      (a === 'non-digit' && b === 'digit') ||
      (a === 'space' && b === 'non-space') ||
      (a === 'non-space' && b === 'space')
    )
      return false;
    if (
      (a === 'word' && b === 'space') ||
      (a === 'space' && b === 'word') ||
      (a === 'digit' && b === 'space') ||
      (a === 'space' && b === 'digit') ||
      (a === 'digit' && b === 'non-word') ||
      (a === 'non-word' && b === 'digit')
    )
      return false;
    return true;
  }
  if (typeof a === 'string' && typeof b === 'object') {
    if (b.negated) return true;
    for (const ch of b.chars) if (charMatchesClass(ch, a)) return true;
    return false;
  }
  if (typeof a === 'object' && typeof b === 'string') return summariesOverlap(b, a);
  const left = a as { kind: 'set'; chars: Set<string>; negated: boolean };
  const right = b as { kind: 'set'; chars: Set<string>; negated: boolean };
  if (left.negated && right.negated) return true;
  if (left.negated && !right.negated) {
    for (const ch of right.chars) if (!left.chars.has(ch)) return true;
    return false;
  }
  if (!left.negated && right.negated) {
    for (const ch of left.chars) if (!right.chars.has(ch)) return true;
    return false;
  }
  for (const ch of left.chars) if (right.chars.has(ch)) return true;
  return false;
}

function escapeSummary(ch: string, isHexEscape = false): CharSummary {
  if (ch === 'w') return 'word';
  if (ch === 'W') return 'non-word';
  if (ch === 'd') return 'digit';
  if (ch === 'D') return 'non-digit';
  if (ch === 's') return 'space';
  if (ch === 'S') return 'non-space';
  if (ch === 'n') return { kind: 'set', chars: new Set(['\n']), negated: false };
  if (ch === 'r') return { kind: 'set', chars: new Set(['\r']), negated: false };
  if (ch === 't') return { kind: 'set', chars: new Set(['\t']), negated: false };
  if (ch === 'f') return { kind: 'set', chars: new Set(['\f']), negated: false };
  if (ch === 'v') return { kind: 'set', chars: new Set(['\v']), negated: false };
  if (ch === '0') return { kind: 'set', chars: new Set(['\0']), negated: false };
  if (isHexEscape || ch === 'c') return 'any';
  return { kind: 'set', chars: new Set([ch]), negated: false };
}

const HEX2 = /^[0-9a-fA-F]{2}/u;
const HEX4 = /^[0-9a-fA-F]{4}/u;
const ASCII_LETTER = /^[A-Za-z]/u;

function parseEscapeToken(
  pattern: string,
  index: number
): { advance: number; summary: CharSummary } {
  const next = pattern[index + 1];
  if (!next) return { advance: 1, summary: 'any' };
  if (next === 'x' && HEX2.test(pattern.slice(index + 2, index + 4))) {
    const ch = String.fromCharCode(Number.parseInt(pattern.slice(index + 2, index + 4), 16));
    return { advance: 4, summary: { kind: 'set', chars: new Set([ch]), negated: false } };
  }
  if (next === 'u' && HEX4.test(pattern.slice(index + 2, index + 6))) {
    const ch = String.fromCharCode(Number.parseInt(pattern.slice(index + 2, index + 6), 16));
    return { advance: 6, summary: { kind: 'set', chars: new Set([ch]), negated: false } };
  }
  if (next === 'c' && ASCII_LETTER.test(pattern.slice(index + 2, index + 3))) {
    const ch = String.fromCharCode(pattern.charCodeAt(index + 2) % 32);
    return { advance: 3, summary: { kind: 'set', chars: new Set([ch]), negated: false } };
  }
  return { advance: 2, summary: escapeSummary(next) };
}

function parseCharClassSummary(
  pattern: string,
  start: number
): { end: number; summary: CharSummary } {
  let i = start + 1;
  let negated = false;
  if (pattern[i] === '^') {
    negated = true;
    i++;
  }
  const chars = new Set<string>();
  let fallbackAny = false;
  let prevChar: string | null = null;

  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === ']') {
      return {
        end: i + 1,
        summary: fallbackAny
          ? 'any'
          : negated && chars.size === 0
            ? 'any'
            : { kind: 'set', chars, negated },
      };
    }
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (!next) return { end: i + 1, summary: 'any' };
      const parsed = parseEscapeToken(pattern, i);
      if (typeof parsed.summary === 'string') {
        fallbackAny = true;
        prevChar = null;
      } else {
        const only = [...parsed.summary.chars][0]!;
        chars.add(only);
        prevChar = only;
      }
      i += parsed.advance;
      continue;
    }
    if (ch === '-' && prevChar !== null && i + 1 < pattern.length && pattern[i + 1] !== ']') {
      let rangeEnd: string | null = null;
      let nextIndex = i + 2;
      if (pattern[i + 1] === '\\') {
        const esc = pattern[i + 2];
        if (!esc) {
          fallbackAny = true;
          i += 2;
          continue;
        }
        const parsed = parseEscapeToken(pattern, i + 1);
        if (typeof parsed.summary === 'object' && parsed.summary.chars.size === 1) {
          rangeEnd = [...parsed.summary.chars][0]!;
        } else {
          fallbackAny = true;
        }
        nextIndex = i + 1 + parsed.advance;
      } else {
        rangeEnd = pattern[i + 1]!;
      }
      if (rangeEnd !== null) {
        const from = prevChar.charCodeAt(0);
        const to = rangeEnd.charCodeAt(0);
        if (to >= from && to - from <= 128 && chars.size + (to - from) <= 256) {
          for (let code = from; code <= to; code++) chars.add(String.fromCharCode(code));
        } else {
          fallbackAny = true;
        }
      }
      prevChar = null;
      i = nextIndex;
      continue;
    }
    chars.add(ch);
    prevChar = ch;
    i++;
  }
  return { end: pattern.length, summary: 'any' };
}

type AtomInfo = {
  kind: 'simple' | 'group' | 'assertion';
  group?: GroupFrame;
  startSummary: CharSummary;
  endSummary: CharSummary;
  nullable: boolean;
  hasLeadingQuantified?: CharSummary[];
  hasTrailingQuantified?: CharSummary[];
};

type GroupFrame = {
  hasQuantifier: boolean;
  hasVariableQuantifier: boolean;
  hasAlternation: boolean;
  hasAmbiguousAlternation: boolean;
  hasWildcard: boolean;
  isLookaround: boolean;
  atBranchStart: boolean;
  hasEmptyBranch: boolean;
  branchNullable: boolean;
  anyBranchNullable: boolean;
  branchFirstSummary: CharSummary | null;
  branchLastSummary: CharSummary | null;
  startSummaries: CharSummary[];
  endSummaries: CharSummary[];
  leadingQuantified: CharSummary[];
  branchAtLeading: boolean;
  trailingQuantified: CharSummary[];
  allBranchTrailingQuantified: CharSummary[];
  separatedQuantified: { summary: CharSummary; degree: number }[];
};

function makeGroupFrame(isLookaround: boolean): GroupFrame {
  return {
    hasQuantifier: false,
    hasVariableQuantifier: false,
    hasAlternation: false,
    hasAmbiguousAlternation: false,
    hasWildcard: false,
    isLookaround,
    atBranchStart: true,
    hasEmptyBranch: false,
    branchNullable: true,
    anyBranchNullable: false,
    branchFirstSummary: null,
    branchLastSummary: null,
    startSummaries: [],
    endSummaries: [],
    leadingQuantified: [],
    branchAtLeading: true,
    trailingQuantified: [],
    allBranchTrailingQuantified: [],
    separatedQuantified: [],
  };
}

function mergeSummaries(list: readonly CharSummary[]): CharSummary {
  if (!list.length) return 'any';
  if (list.length === 1) return list[0]!;
  if (list.includes('any')) return 'any';
  const first = list[0]!;
  if (list.every((item) => item === first)) return first;
  const combined = new Set<string>();
  for (const item of list) {
    if (typeof item === 'string' || item.negated) return 'any';
    for (const ch of item.chars) combined.add(ch);
    if (combined.size > 256) return 'any';
  }
  return { kind: 'set', chars: combined, negated: false };
}

function hasOverlappingSummaries(list: readonly CharSummary[]): boolean {
  for (let a = 0; a < list.length; a++) {
    for (let b = a + 1; b < list.length; b++) {
      if (summariesOverlap(list[a]!, list[b]!)) return true;
    }
  }
  return false;
}

function finalizeBranch(frame: GroupFrame) {
  if (frame.atBranchStart) frame.hasEmptyBranch = true;
  if (frame.branchNullable) frame.anyBranchNullable = true;
  if (frame.branchFirstSummary) frame.startSummaries.push(frame.branchFirstSummary);
  if (frame.branchLastSummary) frame.endSummaries.push(frame.branchLastSummary);
  if (frame.trailingQuantified.length) {
    frame.allBranchTrailingQuantified.push(...frame.trailingQuantified);
  }
}

/**
 * Checks whether a regular expression pattern is safe from catastrophic or polynomial
 * backtracking (ReDoS). Rejects syntax errors, excessive length, backreferences,
 * nested quantifiers, quantified lookarounds, quantified ambiguous alternations,
 * and adjacent/overlapping variable quantifiers (e.g. `a*a*`, `.*.*`, `\w+b?\w+`).
 */
export function isSafeRegex(pattern: string, options?: { maxLength?: number }): boolean {
  if (typeof pattern !== 'string') return false;
  if (pattern.length === 0) return true;
  const maxLength = options?.maxLength ?? 256;
  if (pattern.length > maxLength) return false;
  try {
    new RegExp(pattern);
  } catch {
    return false;
  }

  const stack: GroupFrame[] = [makeGroupFrame(false)];
  let lastAtom: AtomInfo | null = null;

  const commitAtom = (
    frame: GroupFrame,
    atom: AtomInfo,
    quant: { min: number; max: number } | null
  ): boolean => {
    if (atom.kind === 'assertion') {
      if (quant) return false;
      return true;
    }

    const min = quant ? quant.min : atom.nullable ? 0 : 1;
    const max = quant ? quant.max : 1;
    const isVariableRepeat = quant !== null && max > 1 && max > min;
    const isVariableAny = quant !== null && max > min;
    const isRepeating = quant !== null && max > 1;
    const atomNullable = min === 0;

    if (
      quant &&
      quant.max !== Number.POSITIVE_INFINITY &&
      quant.max > 100 &&
      atom.kind === 'group'
    ) {
      return false;
    }

    if (isVariableAny) frame.hasVariableQuantifier = true;

    if (isRepeating) {
      frame.hasQuantifier = true;
      if (atom.kind === 'group' && atom.group) {
        const g = atom.group;
        if (g.hasQuantifier || g.hasVariableQuantifier || g.isLookaround) return false;
        if (g.hasAlternation) {
          if (
            g.hasEmptyBranch ||
            g.anyBranchNullable ||
            g.hasWildcard ||
            g.hasAmbiguousAlternation ||
            hasOverlappingSummaries(g.startSummaries)
          ) {
            return false;
          }
        }
      }
    }

    // Check overlap with previous trailing variable quantifiers in this branch.
    if (isVariableRepeat) {
      for (const prev of frame.trailingQuantified) {
        if (summariesOverlap(prev, atom.startSummary)) return false;
      }
      let nextDegree = 1;
      for (const sep of frame.separatedQuantified) {
        if (summariesOverlap(sep.summary, atom.startSummary)) {
          nextDegree = Math.max(nextDegree, sep.degree + 1);
        }
      }
      if (nextDegree >= 3) return false;
      if (frame.branchAtLeading) frame.leadingQuantified.push(atom.startSummary);
      if (atomNullable) {
        frame.trailingQuantified.push(atom.endSummary);
        frame.separatedQuantified.push({ summary: atom.endSummary, degree: nextDegree });
      } else {
        frame.trailingQuantified = [atom.endSummary];
        frame.separatedQuantified = [
          ...frame.separatedQuantified.filter((sep) =>
            summariesOverlap(sep.summary, atom.startSummary)
          ),
          { summary: atom.endSummary, degree: nextDegree },
        ];
        frame.branchNullable = false;
        frame.branchAtLeading = false;
      }
    } else if (atom.kind === 'group' && atom.group) {
      // Unquantified or fixed-count group: check its leading quantifiers against our trailing ones.
      for (const prev of frame.trailingQuantified) {
        for (const lead of atom.hasLeadingQuantified ?? []) {
          if (summariesOverlap(prev, lead)) return false;
        }
      }
      if (frame.branchAtLeading && atom.hasLeadingQuantified?.length) {
        frame.leadingQuantified.push(...atom.hasLeadingQuantified);
      }
      if (!atomNullable) {
        frame.branchNullable = false;
        frame.branchAtLeading = false;
        frame.separatedQuantified = frame.separatedQuantified.filter((sep) =>
          summariesOverlap(sep.summary, atom.startSummary)
        );
        frame.trailingQuantified = [...(atom.hasTrailingQuantified ?? [])];
      } else if (atom.hasTrailingQuantified?.length) {
        frame.trailingQuantified.push(...atom.hasTrailingQuantified);
      }
    } else if (!atomNullable) {
      // Non-nullable simple atom breaks adjacent overlap, while tracking separated overlap chains.
      frame.branchNullable = false;
      frame.branchAtLeading = false;
      frame.separatedQuantified = frame.separatedQuantified.filter((sep) =>
        summariesOverlap(sep.summary, atom.startSummary)
      );
      frame.trailingQuantified = [];
    }

    if (frame.atBranchStart) frame.atBranchStart = false;
    if (frame.branchFirstSummary === null) frame.branchFirstSummary = atom.startSummary;
    else if (frame.branchNullable)
      frame.branchFirstSummary = mergeSummaries([frame.branchFirstSummary, atom.startSummary]);
    frame.branchLastSummary =
      atomNullable && frame.branchLastSummary
        ? mergeSummaries([frame.branchLastSummary, atom.endSummary])
        : atom.endSummary;
    return true;
  };

  const flushLastAtom = (frame: GroupFrame): boolean => {
    if (!lastAtom) return true;
    const atom = lastAtom;
    lastAtom = null;
    return commitAtom(frame, atom, null);
  };

  const readQuantifier = (index: number): { end: number; min: number; max: number } | null => {
    const ch = pattern[index];
    if (ch === '+') {
      const end = pattern[index + 1] === '?' ? index + 2 : index + 1;
      return { end, min: 1, max: Number.POSITIVE_INFINITY };
    }
    if (ch === '*') {
      const end = pattern[index + 1] === '?' ? index + 2 : index + 1;
      return { end, min: 0, max: Number.POSITIVE_INFINITY };
    }
    if (ch === '?') {
      const end = pattern[index + 1] === '?' ? index + 2 : index + 1;
      return { end, min: 0, max: 1 };
    }
    if (ch === '{') {
      const match = /^\{(\d+)(?:,(\d*))?\}\??/u.exec(pattern.slice(index));
      if (!match) return null;
      const min = Number.parseInt(match[1]!, 10);
      const max =
        match[2] === undefined
          ? min
          : match[2] === ''
            ? Number.POSITIVE_INFINITY
            : Number.parseInt(match[2], 10);
      return { end: index + match[0].length, min, max };
    }
    return null;
  };

  for (let i = 0; i < pattern.length; ) {
    const ch = pattern[i]!;
    const current = stack[stack.length - 1]!;

    const quant = readQuantifier(i);
    if (quant) {
      if (!lastAtom) return false;
      const atom = lastAtom;
      lastAtom = null;
      if (!commitAtom(current, atom, quant)) return false;
      i = quant.end;
      continue;
    }

    if (!flushLastAtom(current)) return false;

    if (ch === '\\') {
      const next = pattern[i + 1];
      if (!next) return false;
      if ((next >= '1' && next <= '9') || next === 'k') return false;
      if (next === 'b' || next === 'B') {
        lastAtom = { kind: 'assertion', startSummary: 'any', endSummary: 'any', nullable: true };
        i += 2;
        continue;
      }
      const parsed = parseEscapeToken(pattern, i);
      lastAtom = {
        kind: 'simple',
        startSummary: parsed.summary,
        endSummary: parsed.summary,
        nullable: false,
      };
      i += parsed.advance;
      continue;
    }

    if (ch === '^' || ch === '$') {
      lastAtom = { kind: 'assertion', startSummary: 'any', endSummary: 'any', nullable: true };
      i += 1;
      continue;
    }

    if (ch === '[') {
      const parsed = parseCharClassSummary(pattern, i);
      lastAtom = {
        kind: 'simple',
        startSummary: parsed.summary,
        endSummary: parsed.summary,
        nullable: false,
      };
      i = parsed.end;
      continue;
    }

    if (ch === '(') {
      let isLookaround = false;
      let advance = 1;
      if (pattern[i + 1] === '?') {
        if (pattern[i + 2] === ':') {
          advance = 3;
        } else if (pattern[i + 2] === '=' || pattern[i + 2] === '!') {
          isLookaround = true;
          advance = 3;
        } else if (pattern[i + 2] === '<' && (pattern[i + 3] === '=' || pattern[i + 3] === '!')) {
          isLookaround = true;
          advance = 4;
        } else if (pattern[i + 2] === '<') {
          const close = pattern.indexOf('>', i + 3);
          advance = close >= 0 ? close - i + 1 : 2;
        }
      }
      stack.push(makeGroupFrame(isLookaround));
      i += advance;
      continue;
    }

    if (ch === ')') {
      if (stack.length <= 1) return false;
      finalizeBranch(current);
      const closed = stack.pop()!;
      const parent = stack[stack.length - 1]!;
      const closedAmbiguous =
        closed.hasAmbiguousAlternation ||
        (closed.hasAlternation &&
          (closed.hasEmptyBranch ||
            closed.anyBranchNullable ||
            closed.hasWildcard ||
            hasOverlappingSummaries(closed.startSummaries)));
      if (closed.hasQuantifier) parent.hasQuantifier = true;
      if (closed.hasVariableQuantifier) parent.hasVariableQuantifier = true;
      if (closed.hasWildcard) parent.hasWildcard = true;
      if (closed.hasAlternation) parent.hasAlternation = true;
      if (closedAmbiguous) parent.hasAmbiguousAlternation = true;
      if (closed.isLookaround) {
        lastAtom = {
          kind: 'group',
          group: closed,
          startSummary: 'any',
          endSummary: 'any',
          nullable: true,
        };
      } else {
        lastAtom = {
          kind: 'group',
          group: closed,
          startSummary: mergeSummaries(closed.startSummaries),
          endSummary: mergeSummaries(closed.endSummaries),
          nullable: closed.anyBranchNullable || closed.hasEmptyBranch,
          hasLeadingQuantified: closed.leadingQuantified,
          hasTrailingQuantified: closed.allBranchTrailingQuantified,
        };
      }
      i += 1;
      continue;
    }

    if (ch === '|') {
      finalizeBranch(current);
      current.hasAlternation = true;
      current.atBranchStart = true;
      current.branchNullable = true;
      current.branchFirstSummary = null;
      current.branchLastSummary = null;
      current.branchAtLeading = true;
      current.trailingQuantified = [];
      current.separatedQuantified = [];
      i += 1;
      continue;
    }

    if (ch === '.') current.hasWildcard = true;
    const summary: CharSummary =
      ch === '.' ? 'any' : { kind: 'set', chars: new Set([ch]), negated: false };
    lastAtom = { kind: 'simple', startSummary: summary, endSummary: summary, nullable: false };
    i += 1;
  }

  if (stack.length !== 1) return false;
  return flushLastAtom(stack[0]!);
}
