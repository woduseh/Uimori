import { describe, expect, it } from 'vitest';
import { isSafeRegex } from '../core/safe-regex.js';
import {
  type LoreActivationDeps,
  type LoreActivationMessage,
  type LoreActivationSettings,
  activateLore,
} from '../third_party/risuai/cad8595a/lore-activation.js';
import type { loreBook } from '../third_party/risuai/cad8595a/types.js';

function makeEntry(overrides: Partial<loreBook> & Pick<loreBook, 'key' | 'content'>): loreBook {
  return {
    secondkey: '',
    insertorder: 100,
    comment: '',
    mode: 'normal',
    alwaysActive: false,
    selective: false,
    useRegex: false,
    ...overrides,
  };
}

function makeDeps(overrides: Partial<LoreActivationDeps> = {}): LoreActivationDeps {
  return {
    estimateTokens: (text) => Math.max(1, Math.ceil(text.length / 4)),
    random: () => 0.5,
    getChatVar: () => '',
    isSafeRegex: (pattern) => isSafeRegex(pattern, { maxLength: 1024 }),
    ...overrides,
  };
}

const DEFAULT_SETTINGS: LoreActivationSettings = {
  scanDepth: 5,
  tokenBudget: 1000,
  recursiveScanning: true,
  fullWordMatching: false,
};

describe('activateLore precomputation equivalence and regression tests', () => {
  it('matches plain keys with partial/full-word rules, space stripping, case folding, and CBS comment stripping', () => {
    const messages: LoreActivationMessage[] = [
      {
        role: 'user',
        data: 'The {{// hidden_slash}} Silver   Harbor {{comment: hidden_comment}} awaits, hero!',
      },
    ];
    const entries: loreBook[] = [
      makeEntry({
        key: 'silverharbor',
        comment: 'partial-space-stripped',
        content: 'Partial match strips spaces from both message and key.',
        insertorder: 10,
      }),
      makeEntry({
        key: 'hidden_slash, hidden_comment',
        comment: 'comment-stripped',
        content: 'Must not match text inside CBS comments.',
        insertorder: 20,
      }),
      makeEntry({
        key: 'hero',
        comment: 'full-word-punctuation-miss',
        content: '@@match_full_word\nPunctuation stays attached to word.',
        insertorder: 30,
      }),
      makeEntry({
        key: 'hero!',
        comment: 'full-word-punctuation-hit',
        content: '@@match_full_word\nExact space-delimited token matches.',
        insertorder: 40,
      }),
      makeEntry({
        key: 'silver',
        secondkey: 'harbor',
        selective: true,
        comment: 'selective-both',
        content: 'Both primary and secondary keys match.',
        insertorder: 50,
      }),
      makeEntry({
        key: 'silver',
        secondkey: 'missing',
        selective: true,
        comment: 'selective-miss',
        content: 'Secondary key missing.',
        insertorder: 60,
      }),
    ];

    const result = activateLore(
      { entries, messages, settings: { ...DEFAULT_SETTINGS, recursiveScanning: false } },
      makeDeps()
    );

    expect(result.activated.map((a) => ({ source: a.source, matchedBy: a.matchedBy }))).toEqual([
      { source: 'partial-space-stripped', matchedBy: 'key' },
      { source: 'full-word-punctuation-hit', matchedBy: 'key' },
      { source: 'selective-both', matchedBy: 'key' },
    ]);
    expect(result.omitted).toEqual([
      { index: 1, reason: 'inactive' },
      { index: 2, reason: 'inactive' },
      { index: 5, reason: 'inactive' },
    ]);
  });

  it('preserves leading-slash regex semantics, multi-message matching, /g flag stability, and isSafeRegex rejection', () => {
    const messages: LoreActivationMessage[] = [
      { role: 'user', data: 'First message has no markers at all.' },
      { role: 'char', data: 'Second message contains /Harbor and /beacon!' },
      { role: 'user', data: 'Third message mentions plain harbor without slash.' },
    ];
    const entries: loreBook[] = [
      makeEntry({
        key: '/harbor/i',
        useRegex: true,
        comment: 'multi-msg-regex-hit',
        content: 'Triggered on message 2 -> leads to /citadel',
        insertorder: 10,
      }),
      makeEntry({
        key: '/beacon/gi',
        useRegex: true,
        comment: 'global-flag-regex-hit',
        content: 'Global flag must not retain stale lastIndex.',
        insertorder: 20,
      }),
      makeEntry({
        key: '/citadel/i',
        useRegex: true,
        comment: 'recursive-regex-hit',
        content: 'Matched via recursive lore body.',
        insertorder: 30,
      }),
      makeEntry({
        key: '/harbor/',
        useRegex: true,
        comment: 'empty-flag-skip',
        content: 'Empty regex flag is skipped per RisuAI semantics.',
        insertorder: 40,
      }),
      makeEntry({
        key: 'harbor/i',
        useRegex: true,
        comment: 'missing-leading-slash',
        content: 'Missing leading slash aborts match.',
        insertorder: 50,
      }),
      makeEntry({
        key: '/harbor/z',
        useRegex: true,
        comment: 'invalid-flag-abort',
        content: 'Invalid regex flag aborts cleanly without throwing.',
        insertorder: 60,
      }),
      makeEntry({
        key: '/a*a*a*a*a*b/i',
        useRegex: true,
        comment: 'unsafe-regex-rejected',
        content: 'Rejected by isSafeRegex.',
        insertorder: 70,
      }),
      makeEntry({
        key: '/a*a*a*a*a*b/i, /beacon/i',
        useRegex: true,
        comment: 'unsafe-then-safe',
        content: 'Unsafe first key skipped, safe second key matches.',
        insertorder: 80,
      }),
    ];

    const result = activateLore({ entries, messages, settings: DEFAULT_SETTINGS }, makeDeps());

    expect(result.activated.map((a) => ({ source: a.source, matchedBy: a.matchedBy }))).toEqual([
      { source: 'multi-msg-regex-hit', matchedBy: 'key' },
      { source: 'global-flag-regex-hit', matchedBy: 'key' },
      { source: 'recursive-regex-hit', matchedBy: 'recursive' },
      { source: 'unsafe-then-safe', matchedBy: 'key' },
    ]);
    expect(result.omitted).toEqual([
      { index: 3, reason: 'inactive' },
      { index: 4, reason: 'inactive' },
      { index: 5, reason: 'inactive' },
      { index: 6, reason: 'inactive' },
    ]);
  });

  it('calls deps.isSafeRegex at most once per unique regex pattern across multi-message, multi-pass runs', () => {
    const messages: LoreActivationMessage[] = Array.from({ length: 10 }, (_, idx) => ({
      role: idx % 2 === 0 ? 'user' : 'char',
      data: idx === 9 ? 'trigger_pass1 message text' : `filler message ${idx}`,
    }));

    const entries: loreBook[] = [
      makeEntry({
        key: 'trigger_pass1',
        comment: 'pass1',
        content: 'Unlocks trigger_pass2 in pass 2.',
        insertorder: 10,
      }),
      makeEntry({
        key: 'trigger_pass2',
        comment: 'pass2',
        content: 'Unlocks trigger_pass3 in pass 3.',
        insertorder: 20,
      }),
      makeEntry({
        key: '/never_matches_a/i',
        useRegex: true,
        comment: 'regex-a-1',
        content: 'Body A1',
        insertorder: 30,
      }),
      makeEntry({
        key: '/never_matches_a/m',
        useRegex: true,
        comment: 'regex-a-2-same-pattern-diff-flag',
        content: 'Body A2',
        insertorder: 40,
      }),
      makeEntry({
        key: '/never_matches_b/i',
        useRegex: true,
        comment: 'regex-b',
        content: 'Body B',
        insertorder: 50,
      }),
      makeEntry({
        key: '/a*a*a*a*a*b/i',
        useRegex: true,
        comment: 'regex-unsafe',
        content: 'Body unsafe',
        insertorder: 60,
      }),
    ];

    const callsByPattern = new Map<string, number>();
    const result = activateLore(
      {
        entries,
        messages,
        settings: {
          scanDepth: 10,
          tokenBudget: 1000,
          recursiveScanning: true,
          fullWordMatching: false,
        },
      },
      makeDeps({
        isSafeRegex: (pattern) => {
          callsByPattern.set(pattern, (callsByPattern.get(pattern) ?? 0) + 1);
          return isSafeRegex(pattern, { maxLength: 1024 });
        },
      })
    );

    expect(result.activated.map((a) => a.source)).toEqual(['pass1', 'pass2']);
    expect(callsByPattern.size).toBe(3);
    for (const [pattern, count] of callsByPattern) {
      expect(count, `expected at most 1 isSafeRegex call for ${pattern}`).toBe(1);
    }
  });

  it('preserves exact Array.prototype.slice scan_depth bounds including 0, NaN, negative, and out-of-range values', () => {
    const messages: LoreActivationMessage[] = [
      { role: 'user', data: 'alpha' }, // idx 0
      { role: 'char', data: 'beta' }, // idx 1
      { role: 'user', data: 'gamma' }, // idx 2
      { role: 'char', data: 'delta' }, // idx 3
      { role: 'user', data: 'epsilon' }, // idx 4
    ];

    const entries: loreBook[] = [
      makeEntry({
        key: 'alpha',
        comment: 'nan-scans-all',
        content: '@@scan_depth notanumber\nNaN scans whole chat.',
        insertorder: 10,
      }),
      makeEntry({
        key: 'epsilon',
        comment: 'zero-scans-none',
        content: '@@scan_depth 0\nZero scans no chat messages.',
        insertorder: 20,
      }),
      makeEntry({
        key: 'epsilon',
        comment: 'negative-scans-none',
        content: '@@scan_depth -2\nNegative scans no chat messages.',
        insertorder: 30,
      }),
      // messages.length = 5, scan_depth = 7 -> slice(5 - 7, 5) = slice(-2, 5) -> [delta, epsilon]
      makeEntry({
        key: 'gamma',
        comment: 'overflow-7-misses-gamma',
        content: '@@scan_depth 7\nslice(-2, 5) excludes gamma.',
        insertorder: 40,
      }),
      makeEntry({
        key: 'delta',
        comment: 'overflow-7-hits-delta',
        content: '@@scan_depth 7\nslice(-2, 5) includes delta.',
        insertorder: 50,
      }),
      // messages.length = 5, scan_depth = 12 -> slice(5 - 12, 5) = slice(-7, 5) -> all 5
      makeEntry({
        key: 'alpha',
        comment: 'overflow-12-hits-alpha',
        content: '@@scan_depth 12\nslice(-7, 5) includes alpha.',
        insertorder: 60,
      }),
    ];

    const result = activateLore(
      {
        entries,
        messages,
        settings: {
          scanDepth: 1,
          tokenBudget: 1000,
          recursiveScanning: false,
          fullWordMatching: false,
        },
      },
      makeDeps()
    );

    expect(result.activated.map((a) => a.source)).toEqual([
      'nan-scans-all',
      'overflow-7-hits-delta',
      'overflow-12-hits-alpha',
    ]);
    expect(result.omitted).toEqual([
      { index: 1, reason: 'inactive' },
      { index: 2, reason: 'inactive' },
      { index: 3, reason: 'inactive' },
    ]);
  });

  it('handles @@additional_keys, @@exclude_keys, and @@exclude_keys_all identically', () => {
    const messages: LoreActivationMessage[] = [
      { role: 'user', data: 'lantern moon' },
      { role: 'char', data: 'lantern star' },
    ];

    const entries: loreBook[] = [
      makeEntry({
        key: 'lantern',
        comment: 'additional-hit',
        content: '@@additional_keys star\nNeeds lantern and star.',
        insertorder: 10,
      }),
      makeEntry({
        key: 'lantern',
        comment: 'additional-miss',
        content: '@@additional_keys eclipse\nMissing eclipse.',
        insertorder: 20,
      }),
      makeEntry({
        key: 'lantern',
        comment: 'exclude-hit',
        content: '@@exclude_keys moon\nExcluded because moon is present.',
        insertorder: 30,
      }),
      makeEntry({
        key: 'lantern',
        comment: 'exclude-all-partial-not-excluded',
        // Both messages have 'lantern', only one has 'moon' -> exclude_keys_all does NOT exclude
        content: '@@exclude_keys_all lantern,moon\nNot every message has both.',
        insertorder: 40,
      }),
      makeEntry({
        key: 'lantern',
        comment: 'exclude-all-every-msg-excluded',
        // Every message has 'lantern' -> exclude_keys_all excludes
        content: '@@exclude_keys_all lantern\nEvery message has lantern.',
        insertorder: 50,
      }),
    ];

    const result = activateLore(
      {
        entries,
        messages,
        settings: {
          scanDepth: 5,
          tokenBudget: 1000,
          recursiveScanning: false,
          fullWordMatching: false,
        },
      },
      makeDeps()
    );

    expect(result.activated.map((a) => a.source)).toEqual([
      'additional-hit',
      'exclude-all-partial-not-excluded',
    ]);
  });

  it('consumes deps.random() once per unactivated @@probability entry on every recursion pass', () => {
    const messages: LoreActivationMessage[] = [{ role: 'user', data: 'spark' }];
    const entries: loreBook[] = [
      makeEntry({
        key: 'spark',
        comment: 'pass1-trigger',
        content: 'Emits ember for pass 2.',
        insertorder: 10,
      }),
      makeEntry({
        key: 'ember',
        comment: 'prob-entry',
        content: '@@probability 50\nNeeds roll <= 0.5 and ember.',
        insertorder: 20,
      }),
    ];

    // Pass 1: pass1-trigger activates (recursive -> pass 2); prob-entry rolls 0.8 (fails)
    // Pass 2: prob-entry rolls 0.2 (passes) and matches ember from recursivePrompt
    const rolls = [0.8, 0.2];
    let rollIndex = 0;
    const result = activateLore(
      { entries, messages, settings: DEFAULT_SETTINGS },
      makeDeps({
        random: () => rolls[rollIndex++] ?? 0.99,
      })
    );

    expect(rollIndex).toBe(2);
    expect(result.activated.map((a) => ({ source: a.source, matchedBy: a.matchedBy }))).toEqual([
      { source: 'pass1-trigger', matchedBy: 'key' },
      { source: 'prob-entry', matchedBy: 'recursive' },
    ]);
  });

  it('preserves sticky keep_activate_after_match / dont_activate_after_match and setChatVar order', () => {
    const messages: LoreActivationMessage[] = [{ role: 'user', data: 'alpha beta' }];
    const chatVars: Record<string, string> = {
      __internal_ka_forced_id: 'true',
      __internal_da_blocked_id: 'true',
    };
    const writes: { key: string; value: string }[] = [];

    const entries: loreBook[] = [
      makeEntry({
        id: 'forced_id',
        key: 'nomatch',
        comment: 'forced-by-ka',
        content: '@@keep_activate_after_match\nForced active by existing var.',
        insertorder: 10,
      }),
      makeEntry({
        id: 'blocked_id',
        key: 'alpha',
        comment: 'blocked-by-da',
        content: '@@dont_activate_after_match\nBlocked by existing var.',
        insertorder: 20,
      }),
      makeEntry({
        id: 'sticky_trigger',
        key: 'alpha',
        comment: 'sets-sticky-ka',
        content: '@@keep_activate_after_match\nTurns on sticky keepActivateAfterMatch.',
        insertorder: 30,
      }),
      makeEntry({
        id: 'after_sticky',
        key: 'beta',
        comment: 'inherits-sticky-ka',
        content: 'Also receives __internal_ka_ write because flag is sticky.',
        insertorder: 40,
      }),
    ];

    const result = activateLore(
      {
        entries,
        messages,
        settings: {
          scanDepth: 5,
          tokenBudget: 1000,
          recursiveScanning: false,
          fullWordMatching: false,
        },
      },
      makeDeps({
        getChatVar: (k) => chatVars[k] ?? '',
        setChatVar: (k, v) => {
          writes.push({ key: k, value: v });
          chatVars[k] = v;
        },
      })
    );

    expect(result.activated.map((a) => ({ source: a.source, matchedBy: a.matchedBy }))).toEqual([
      { source: 'forced-by-ka', matchedBy: 'forced' },
      { source: 'sets-sticky-ka', matchedBy: 'key' },
      { source: 'inherits-sticky-ka', matchedBy: 'key' },
    ]);
    expect(result.variableWrites).toEqual([
      { key: '__internal_ka_sticky_trigger', value: 'true' },
      { key: '__internal_ka_after_sticky', value: 'true' },
    ]);
    expect(writes).toEqual(result.variableWrites);
    expect(result.omitted).toEqual([{ index: 1, reason: 'decorator' }]);
  });

  it('re-parses decorators when mode:child promotes an entry and does not mutate caller entries', () => {
    const messages: LoreActivationMessage[] = [{ role: 'user', data: 'unrelated' }];
    const entries: loreBook[] = [
      makeEntry({
        id: 'parent-1',
        key: 'never-matches',
        comment: 'Parent Source',
        content: '@@priority 250\n@@depth 3\n@@role assistant\nParent body content.',
        insertorder: 20,
      }),
      makeEntry({
        id: 'parent-1',
        key: 'child-key',
        mode: 'child',
        comment: 'Child Original',
        content: '@@priority 10\nChild body.',
        insertorder: 10,
      }),
    ];
    const snapshot = structuredClone(entries);

    const result = activateLore(
      {
        entries,
        messages,
        settings: {
          scanDepth: 5,
          tokenBudget: 1000,
          recursiveScanning: false,
          fullWordMatching: false,
        },
      },
      makeDeps()
    );

    expect(entries).toEqual(snapshot);
    expect(result.activated).toHaveLength(1);
    expect(result.activated[0]).toMatchObject({
      index: 1,
      source: 'Parent Source',
      body: 'Parent body content.',
      priority: 250,
      depth: 3,
      position: 'depth',
      role: 'assistant',
      matchedBy: 'child',
    });
  });

  it('handles @@inject_lore operations, @@no_recursive_search, and greedy token budgets', () => {
    const messages: LoreActivationMessage[] = [{ role: 'user', data: 'base' }];
    const entries: loreBook[] = [
      makeEntry({
        key: 'base',
        comment: 'Target Lore',
        content: '@@priority 100\nHello WORLD from base.',
        insertorder: 10,
      }),
      makeEntry({
        key: 'base',
        comment: 'Append Injector',
        content: '@@inject_lore Target Lore\nAppended tail.',
        insertorder: 20,
      }),
      makeEntry({
        key: 'base',
        comment: 'Replace Injector',
        content: '@@inject_lore Target Lore\n@@inject_replace WORLD\nUNIVERSE',
        insertorder: 30,
      }),
      makeEntry({
        key: 'base',
        comment: 'Orphan Injector',
        content: '@@inject_lore Missing Target\nDropped silently.',
        insertorder: 40,
      }),
      makeEntry({
        key: 'UNIVERSE',
        comment: 'Blocked Recursive Search',
        content: '@@no_recursive_search\nMust not search recursive prompt.',
        insertorder: 50,
      }),
      makeEntry({
        key: 'base',
        comment: 'Expensive Entry',
        content: '@@priority 50\n' + 'x'.repeat(200),
        insertorder: 60,
      }),
      makeEntry({
        key: 'base',
        comment: 'Cheap Low Priority',
        content: '@@priority 10\nFits after expensive entry is skipped.',
        insertorder: 70,
      }),
    ];

    const result = activateLore(
      {
        entries,
        messages,
        settings: {
          scanDepth: 5,
          tokenBudget: 40,
          recursiveScanning: true,
          fullWordMatching: false,
        },
      },
      makeDeps({
        estimateTokens: (text) => Math.ceil(text.length / 4),
      })
    );

    expect(result.activated.map((a) => a.source)).toEqual(['Target Lore', 'Cheap Low Priority']);
    expect(result.activated[0]!.body).toBe('Hello UNIVERSE from base. Appended tail.');
    // Orphan injector is neither in activated nor omitted per RisuAI semantics;
    // Blocked Recursive Search is inactive; Expensive Entry is omitted due to budget.
    expect(result.omitted).toEqual([
      { index: 4, reason: 'inactive' },
      { index: 5, reason: 'budget' },
    ]);
  });
});
