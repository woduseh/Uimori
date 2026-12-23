// SPDX-License-Identifier: GPL-3.0-only
// Snapshot of RisuAI (https://github.com/kwaroran/RisuAI) at commit cad8595aa39620df4246f56918f0962c2aa0263a.
// Upstream sources: src/ts/process/lorebook.svelte.ts:75-299,300-515,516-664
//   src/ts/storage/database.svelte.ts:73-78 (the two lorebook settings defaults, quoted below)
// Copyright (c) Kwaroran and the RisuAI contributors. Licensed under GPL-3.0-only; see ./LICENSE.
// Modifications for Uimori:
//   - `loadLoreBookV3Prompt` (lorebook.svelte.ts:75-664) becomes the pure `activateLore`. Its matching
//     rules, its query order, its recursion, its sort order, its greedy token filter and its inject
//     merge are copied statement for statement; only the app-state reads became parameters. The table
//     under `LoreActivationInput` / `LoreActivationDeps` names every one of them.
//   - The decorator switch (:300-515) is NOT copied here. ./lorebook.ts already owns it as the pure
//     `interpretLoreDecorators`, and this file reads its `LoreDecorators` record back into the upstream
//     locals (`pos`, `depth`, `scanDepth`, `role`, `priority`, `searchQueries`, `forceState`,
//     `itemRecursive`, `fullWordMatching`, `inject`, `activated`) with the formulas that file's header
//     documents. The two behaviours the record cannot carry are stated under "Known divergences".
//   - Upstream is `async` only because `tokenize` is. `deps.estimateTokens` is synchronous, so
//     `activateLore` is a synchronous, deterministic function: given the same input, deps and
//     `random()` sequence it returns the same result, and it touches nothing outside its arguments.
//   - The caller's entries are never mutated. Upstream clones with `safeStructuredClone`
//     (lorebook.svelte.ts:82) because the `mode:'child'` branch writes back onto the entry; the clone
//     is kept, from ./cbs-support.js.
//   - `matchLog` is not returned, so its `prompt` field - upstream's `\x01{{<name>}}:<text>\x01`
//     rendering at :121-135 - is dropped with everything that fed it: `DBState.db.username`,
//     `msg.name`, `findCharacterbyId(msg.saying)?.name` and `char.name`. Nothing observable depends on
//     it: both the plain search (:186,209) and the regex search (:156) read `m.data`, never `m.prompt`.
//     The `source` field survives because `matchedBy` is derived from it.
//   - `setChatVar` (:584,587) is reported as `result.variableWrites` instead of being performed. When
//     `deps.setChatVar` is supplied it is also called, in the same order, so a host that wants the
//     upstream side effect still gets it.
//   - The `console.log('loreinjectionLores', ...)` at :637 is dropped.
//   - Additions, none of which changes an activation decision: every returned lore carries the `index`
//     of the entry it came from, `matchedBy` says which upstream branch activated it, and `omitted`
//     lists the entries that did not survive with the reason they did not. Upstream returns neither.
//   - `matchTimes` (:251) is declared upstream and never read; it is not copied. `disabledUIPrompts`
//     (:250,483) is accumulated upstream and never read or returned by this function either, so
//     `@@disable_ui_prompt` is parsed and has no effect here, exactly as upstream.
//   - Typing-only changes, none of which changes a value: `inject` is `LoreInject | null` rather than
//     upstream's `null` assigned into a non-nullable type, `forceState` is a literal union rather than
//     `string`, `regexString.split('/').pop()` is narrowed by the `if(regexFlag)` guard upstream
//     already has, and the `act?.inject?.lore` filter at :627 is written as a type predicate.
//     No @ts-nocheck: this file type-checks under `strict`.
//   - Per-call precomputation pass: chat messages and recursive lore bodies are normalized once
//     (raw, lowercased + CBS-comment-stripped, space-stripped, and lazy space-split word Set for
//     `fullWordMatching`), entry decorators and plain search keys are parsed/normalized once per
//     entry (re-parsed only when `mode:'child'` promotes an entry with its parent's content),
//     activated entry indices are tracked in a typed boolean array, and regex key parsing,
//     `deps.isSafeRegex` validation, and `new RegExp` compilation are hoisted out of the message loop
//     and cached per call by `(pattern, flags)` without mutating the query keys array.
//
// Upstream behaviour worth stating explicitly, because it is surprising and is kept as-is:
//   - `keepActivateAfterMatch` / `dontActivateAfterMatch` (:252-253) are declared outside both loops
//     and never reset per entry. So once ONE entry carries `@@keep_activate_after_match` whose variable
//     is not yet 'true', EVERY entry activated after it - in that pass and every later pass - also gets
//     a `__internal_ka_<its own id>` write. Same for `@@dont_activate_after_match` and `__internal_da_`.
//     This is reproduced, not fixed.
//   - A regex key keeps its leading slash in the compiled pattern (:151-155). For `/foo/i`,
//     `regexFlag` is `i` and `regexString.replace('/i','')` strips the LAST `/i`, leaving `/foo`, which
//     is then compiled as `new RegExp('/foo','i')`. A regex key therefore matches text containing the
//     literal `/foo`. A key with no flags (`/foo/`) yields an empty `regexFlag`, which the `if(regexFlag)`
//     guard rejects, so it never matches anything.
//   - Entry case sensitivity is not read here. `loreBook.extentions.risu_case_sensitive` appears nowhere
//     in `loadLoreBookV3Prompt`; the plain search lowercases both sides unconditionally (:177-179,190,208)
//     and the regex search is case-sensitive unless the key's own `i` flag says otherwise (:155-156).
//   - `@@scan_depth x` stores `parseInt`'s NaN (:371). `messages.slice(len - NaN, len)` is
//     `slice(0, len)`, so a NaN scan depth scans the WHOLE chat rather than nothing.
//   - An `@@inject_lore` entry is merged into its target and then removed from the result (:627-633).
//     If no activated lore has `source === inject.location`, the entry is dropped silently. Such an
//     entry appears in neither `activated` nor `omitted`, because none of the four omission reasons
//     applies to it.
//
// Known divergences, both from reading `LoreDecorators` back instead of replaying the switch:
//   - `@@keep_activate_after_match` / `@@dont_activate_after_match` write the same `forceState` as
//     `@@activate` / `@@dont_activate`, and the record does not keep their relative order. Here the two
//     `after_match` variable lookups are applied first and an explicit `@@activate` / `@@dont_activate`
//     overrides them; when both `after_match` variables are already 'true', `dont_activate_after_match`
//     wins. Upstream the last decorator line of the four wins. Only an entry that carries two of them
//     at once can tell the difference.
//   - `@@additional_keys`, `@@exclude_keys` and `@@exclude_keys_all` are pushed onto `searchQueries` in
//     decorator order upstream (:439-460); the record groups them by kind, so they are pushed here in
//     the order additional, exclude, exclude_all, then the entry's own key and secondkey (:522-532).
//     Every query must pass for the entry to activate, so the activation decision is unchanged; only
//     which query short-circuits first, and therefore the match log behind `matchedBy`, can differ.

import { pickHashRand, safeStructuredClone } from './cbs-support.js';
import {
  type LoreDecoratorRole,
  type LoreDecorators,
  interpretLoreDecorators,
} from './lorebook.js';
import type { loreBook } from './types.js';

/* ------------------------------------------------------------------------------------------------ *
 * Injected dependencies
 * ------------------------------------------------------------------------------------------------ */

export type LoreActivationDeps = {
  /**
   * Replaces `await tokenize(...)` (lorebook.svelte.ts:576), which is the active model's tokenizer.
   * Uimori injects its own estimator. Only the token budget uses it.
   */
  estimateTokens(text: string): number;
  /**
   * Replaces `Math.random()` in the `@@probability` roll (lorebook.svelte.ts:489). A value in [0, 1).
   * It is consumed once per `@@probability` line, for every entry that is not yet activated, on every
   * recursion pass - so a seeded generator reproduces a run exactly.
   */
  random(): number;
  /**
   * Replaces `getChatVar` (lorebook.svelte.ts:328,338), which is chat-scoped storage with RisuAI's
   * default-variable fallback. Read for `__internal_ka_<id>` and `__internal_da_<id>` only. Return ''
   * for an unset key; only the exact string 'true' forces the entry's state.
   */
  getChatVar(key: string): string;
  /**
   * Optional mirror of `setChatVar` (lorebook.svelte.ts:584,587). The writes are returned as
   * `result.variableWrites` whether or not this is supplied; supply it only if the host wants the
   * upstream side effect performed here as well.
   */
  setChatVar?(key: string, value: string): void;
  /**
   * Replaces `risuChatParser(content, {chara: char})` (lorebook.svelte.ts:576), which upstream applies
   * ONLY to count tokens against the CBS-evaluated text. It is not applied to keys, to the returned
   * body, or to the text recursive scanning searches. Defaults to the identity function, which is what
   * tests use; a host that wants upstream's count passes its CBS evaluator with `runVar` off.
   */
  parseCbs?(text: string): string;
  /**
   * Optional ReDoS guard for lore regex keys. When supplied, unsafe patterns are skipped without
   * executing `RegExp.prototype.test`.
   */
  isSafeRegex?(pattern: string): boolean;
};

// No `now()`: `loadLoreBookV3Prompt` reads no clock. Its only non-determinism is `Math.random()`.

/* ------------------------------------------------------------------------------------------------ *
 * Input
 * ------------------------------------------------------------------------------------------------ */

/** One chat message. `data` is the text searched for keys; `role` only labels the match log. */
export type LoreActivationMessage = {
  /**
   * Upstream's `Message['role']` is `'user' | 'char'` and the branch at :122 is `role === 'user'`, so
   * `'system'` - which Uimori has and Risu does not - takes the non-user branch. The choice reaches
   * nothing but the dropped match-log prompt.
   */
  role: 'user' | 'char' | 'system';
  data: string;
};

/**
 * The lorebook settings. Upstream reads each as `char.loreSettings?.<field> ?? <fallback>`
 * (lorebook.svelte.ts:84-88); the fallback is named per field.
 */
export type LoreActivationSettings = {
  /** `?? DBState.db.loreBookDepth`, whose database default is 5 (database.svelte.ts:73-75). */
  scanDepth: number;
  /** `?? DBState.db.loreBookToken`, whose database default is 800 (database.svelte.ts:76-78). */
  tokenBudget: number;
  /** `?? true`. */
  recursiveScanning: boolean;
  /** `?? false`. */
  fullWordMatching: boolean;
};

export type LoreActivationInput = {
  /**
   * Replaces `safeStructuredClone(characterLore.concat(chatLore).concat(moduleLorebook))`
   * (lorebook.svelte.ts:79-82). The caller concatenates in that order - character lore, then chat lore,
   * then module lore - because order decides `mode:'child'` parents (:287) and every tie in the sort.
   * The array and its entries are cloned before use, so neither is modified.
   */
  entries: loreBook[];
  /**
   * Replaces `char.chats[page].message` (lorebook.svelte.ts:83). Oldest first, the current request
   * last. Upstream's `chatLength` is `messages.length + 1` (:87, "includes first message"), and that is
   * what `@@activate_only_after` and `@@activate_only_every` are compared against.
   */
  messages: LoreActivationMessage[];
  settings: LoreActivationSettings;
  /**
   * Replaces `char.chats[page].fmIndex` (lorebook.svelte.ts:379), the index of the chosen first
   * message. `@@is_greeting N` activates only when `(fmIndex ?? -1) + 1 === N`, so the default -1 makes
   * `@@is_greeting 0` the match for a chat with no chosen greeting.
   */
  fmIndex?: number;
};

/* ------------------------------------------------------------------------------------------------ *
 * Result
 * ------------------------------------------------------------------------------------------------ */

/** Upstream's `inject` local (lorebook.svelte.ts:265-270,391-434). */
export type LoreInject = {
  operation: 'append' | 'prepend' | 'replace';
  location: string;
  param: string;
  lore: boolean;
};

/**
 * Which branch activated the entry. Uimori addition - upstream records no such thing.
 *
 * - `constant`: `alwaysActive` (lorebook.svelte.ts:518), so no key search ran.
 * - `child`: a `mode:'child'` entry that took its parent's content (:285-298).
 * - `forced`: `forceState === 'activate'` (:558-560), from `@@activate` or a `__internal_ka_` variable.
 * - `key`: every search query passed, and every match came from a chat message.
 * - `recursive`: as `key`, but at least one positive query matched the content of an already activated
 *   lore instead of a message (:137-143).
 */
export type LoreActivationMatch = 'constant' | 'child' | 'forced' | 'key' | 'recursive';

/** One entry of upstream's returned `actives` (lorebook.svelte.ts:566-580,661-663). */
export type ActivatedLore = {
  /** Index into `input.entries`. Uimori addition. */
  index: number;
  /** Upstream's `prompt`: the entry content with its `@@` decorator block removed, trimmed. */
  body: string;
  /** Upstream's `pos`. `''`, `'depth'`, `'reverse_depth'`, `'after_desc'`, `'before_desc'`,
   *  `'personality'`, `'scenario'`, or a `pt_*` prompt-template slot. */
  position: string;
  /** Upstream's `depth`, 0 unless `@@depth` / `@@reverse_depth` / `@@end` set it. */
  depth: number;
  role: LoreDecoratorRole;
  /** The entry's `insertorder`. The returned array is already ordered by it, ascending. */
  order: number;
  /** `@@priority`, `-1000` for `@@ignore_on_max_context`, else the entry's `insertorder`. */
  priority: number;
  /** What `deps.estimateTokens` returned for this body; what the budget counted. */
  tokens: number;
  /** `comment || 'lorebook <index>'`. `@@inject_lore` targets a lore by this string. */
  source: string;
  inject: LoreInject | null;
  matchedBy: LoreActivationMatch;
};

export type LoreVariableWrite = { key: string; value: string };

export type OmittedLore = {
  index: number;
  /**
   * - `budget`: activated, then cut by the token budget (lorebook.svelte.ts:614-620).
   * - `probability`: the `@@probability` roll failed (:488-493).
   * - `decorator`: `@@activate_only_after`, `@@activate_only_every`, `@@is_greeting`, `@@dont_activate`
   *   or a `__internal_da_` variable turned it off.
   * - `inactive`: no key matched, or the entry has no key and is not always active (:260-262), or it is
   *   a `mode:'child'` entry with no usable parent (:285-298).
   */
  reason: 'budget' | 'probability' | 'decorator' | 'inactive';
};

export type LoreActivationResult = {
  /** Upstream's return value, in its order: ascending `order`, with `@@inject_lore` entries merged into
   *  their targets and removed. */
  activated: ActivatedLore[];
  /** Upstream's `setChatVar` calls, in the order it makes them. */
  variableWrites: LoreVariableWrite[];
  /** Every other entry, ascending by index. Uimori addition. */
  omitted: OmittedLore[];
};

/* ------------------------------------------------------------------------------------------------ *
 * src/ts/process/lorebook.svelte.ts - loadLoreBookV3Prompt
 * ------------------------------------------------------------------------------------------------ */

type ForceState = 'none' | 'activate' | 'deactivate';

type NormalizedText = {
  raw: string;
  normalized: string;
  noSpaces: string;
  wordSet: Set<string> | null;
};

type CompiledRegexStep =
  | { kind: 'abort' }
  | { kind: 'skip' }
  | { kind: 'regex'; regex: RegExp };

type PreparedSearchQuery = {
  negative: boolean;
  all: boolean;
  rawKeys: string[];
  lowerKeys: string[];
  noSpaceKeys: string[];
  regexSteps: (CompiledRegexStep | undefined)[] | null;
};

type PreparedEntry = {
  sourceContent: string;
  body: string;
  decorators: LoreDecorators;
  pos: string;
  depth: number;
  role: LoreDecoratorRole;
  scanDepth: number;
  priority: number;
  inject: LoreInject | null;
  fullWordMatching: boolean;
  itemRecursive: 'global' | true | false;
  dontSearchWhenRecursive: boolean;
  staticDeactivated: boolean;
  explicitForceState: ForceState;
  searchQueries: PreparedSearchQuery[];
};

const CBS_SLASH_COMMENT_RE = /\{\{\/\/(.+?)\}\}/g;
const CBS_COMMENT_RE = /\{\{comment:(.+?)\}\}/g;
const SPACE_RE = / /g;

const MATCH_NONE = 0;
const MATCH_MESSAGE = 1;
const MATCH_RECURSIVE = 2;

function createNormalizedText(raw: string): NormalizedText {
  const normalized = raw
    .toLocaleLowerCase()
    .replace(CBS_SLASH_COMMENT_RE, '')
    .replace(CBS_COMMENT_RE, '');
  return {
    raw,
    normalized,
    noSpaces: normalized.replace(SPACE_RE, ''),
    wordSet: null,
  };
}

function getWordSet(entry: NormalizedText): Set<string> {
  if (entry.wordSet === null) {
    entry.wordSet = new Set(entry.normalized.split(' '));
  }
  return entry.wordSet;
}

/**
 * Computes the exact start index of `Array.prototype.slice(len - searchDepth, len)` without
 * allocating a copy, preserving NaN, negative, and out-of-range `searchDepth` semantics.
 */
function resolveSliceStart(len: number, searchDepth: number): number {
  const raw = len - searchDepth;
  if (Number.isNaN(raw)) {
    return 0;
  }
  const intStart = Math.trunc(raw);
  if (intStart < 0) {
    return Math.max(len + intStart, 0);
  }
  return Math.min(intStart, len);
}

function prepareSearchQuery(
  keys: string[],
  negative: boolean,
  all: boolean,
  useRegex: boolean,
  fullWordMatching: boolean
): PreparedSearchQuery {
  const rawKeys: string[] = [];
  for (const key of keys) {
    const trimmed = key.trim();
    if (trimmed.length > 0) {
      rawKeys.push(trimmed);
    }
  }
  if (useRegex) {
    return {
      negative,
      all,
      rawKeys,
      lowerKeys: [],
      noSpaceKeys: [],
      regexSteps: null,
    };
  }
  if (fullWordMatching) {
    const lowerKeys: string[] = new Array(rawKeys.length);
    for (let i = 0; i < rawKeys.length; i++) {
      lowerKeys[i] = rawKeys[i]!.toLocaleLowerCase();
    }
    return {
      negative,
      all,
      rawKeys,
      lowerKeys,
      noSpaceKeys: [],
      regexSteps: null,
    };
  }
  const noSpaceKeys: string[] = new Array(rawKeys.length);
  for (let i = 0; i < rawKeys.length; i++) {
    noSpaceKeys[i] = rawKeys[i]!.toLocaleLowerCase().replace(SPACE_RE, '');
  }
  return {
    negative,
    all,
    rawKeys,
    lowerKeys: [],
    noSpaceKeys,
    regexSteps: null,
  };
}

/** `fullLore[i].id ?? pickHashRand(5555, fullLore[i].content).toString()` (lorebook.svelte.ts:328). */
function loreVarId(entry: loreBook): string {
  return entry.id ?? pickHashRand(5555, entry.content).toString();
}

/**
 * RisuAI's lorebook activation engine as a pure function: decides which entries are active for one
 * request, in which order, and where each one goes.
 */
export function activateLore(
  input: LoreActivationInput,
  deps: LoreActivationDeps
): LoreActivationResult {
  const parseCbs = deps.parseCbs ?? ((text: string) => text);

  // :79-88 - everything the upstream prologue reads out of DBState and the selected character.
  const fullLore = safeStructuredClone(input.entries);
  const currentChat = input.messages;
  const loreDepth = input.settings.scanDepth;
  const loreToken = input.settings.tokenBudget;
  const fullWordMatchingSetting = input.settings.fullWordMatching;
  const chatLength = currentChat.length + 1; //includes first message
  const recursiveScanning = input.settings.recursiveScanning;
  const fmIndex = input.fmIndex ?? -1;

  // Pre-normalize each chat message once up front.
  const normalizedMessages: NormalizedText[] = new Array(currentChat.length);
  for (let i = 0; i < currentChat.length; i++) {
    normalizedMessages[i] = createNormalizedText(currentChat[i]!.data);
  }
  const recursivePrompt: NormalizedText[] = [];

  // Per-call caches for regex safety checks and compiled RegExp objects.
  const safeRegexCache = new Map<string, boolean>();
  const compiledRegexCache = new Map<string, RegExp | null>();

  const compileRegexStep = (regexString: string): CompiledRegexStep => {
    if (!regexString.startsWith('/')) {
      return { kind: 'abort' };
    }
    const regexFlag = regexString.split('/').pop();
    if (!regexFlag) {
      return { kind: 'skip' };
    }
    const pattern = regexString.replace(`/${regexFlag}`, '');
    if (deps.isSafeRegex) {
      let safe = safeRegexCache.get(pattern);
      if (safe === undefined) {
        safe = deps.isSafeRegex(pattern);
        safeRegexCache.set(pattern, safe);
      }
      if (!safe) {
        return { kind: 'skip' };
      }
    }
    const cacheKey = `${regexFlag}\0${pattern}`;
    let compiled = compiledRegexCache.get(cacheKey);
    if (compiled === undefined) {
      try {
        compiled = new RegExp(pattern, regexFlag);
      } catch (_error) {
        compiled = null;
      }
      compiledRegexCache.set(cacheKey, compiled);
    }
    if (compiled === null) {
      return { kind: 'abort' };
    }
    return { kind: 'regex', regex: compiled };
  };

  // :100-230
  const searchMatch = (
    query: PreparedSearchQuery,
    searchDepth: number,
    useRegex: boolean,
    fullWordMatching: boolean,
    dontSearchWhenRecursive: boolean
  ): 0 | 1 | 2 => {
    const msgEnd = normalizedMessages.length;
    const startIndex = resolveSliceStart(msgEnd, searchDepth);
    const recEnd = dontSearchWhenRecursive ? 0 : recursivePrompt.length;

    // :145-172 - regex keys are tested against the raw text, before lowercasing.
    if (useRegex) {
      if (startIndex >= msgEnd && recEnd === 0) {
        return MATCH_NONE;
      }
      const keyCount = query.rawKeys.length;
      if (keyCount === 0) {
        return MATCH_NONE;
      }
      const steps =
        query.regexSteps ??
        (query.regexSteps = new Array<CompiledRegexStep | undefined>(keyCount));

      for (let m = startIndex; m < msgEnd; m++) {
        const raw = normalizedMessages[m]!.raw;
        for (let k = 0; k < keyCount; k++) {
          let step = steps[k];
          if (step === undefined) {
            step = compileRegexStep(query.rawKeys[k]!);
            steps[k] = step;
          }
          if (step.kind === 'abort') {
            return MATCH_NONE;
          }
          if (step.kind === 'skip') {
            continue;
          }
          step.regex.lastIndex = 0;
          if (step.regex.test(raw)) {
            return MATCH_MESSAGE;
          }
        }
      }
      for (let r = 0; r < recEnd; r++) {
        const raw = recursivePrompt[r]!.raw;
        for (let k = 0; k < keyCount; k++) {
          let step = steps[k];
          if (step === undefined) {
            step = compileRegexStep(query.rawKeys[k]!);
            steps[k] = step;
          }
          if (step.kind === 'abort') {
            return MATCH_NONE;
          }
          if (step.kind === 'skip') {
            continue;
          }
          step.regex.lastIndex = 0;
          if (step.regex.test(raw)) {
            return MATCH_RECURSIVE;
          }
        }
      }
      return MATCH_NONE;
    }

    // :174-224 - both sides are lowercased, and CBS comment tags are removed before matching.
    const allMode = query.all;
    if (fullWordMatching) {
      const keys = query.lowerKeys;
      const keyCount = keys.length;
      if (keyCount === 0) {
        return allMode ? MATCH_MESSAGE : MATCH_NONE;
      }
      let matchedRecursive = false;
      for (let m = startIndex; m < msgEnd; m++) {
        const words = getWordSet(normalizedMessages[m]!);
        for (let k = 0; k < keyCount; k++) {
          if (words.has(keys[k]!)) {
            if (!allMode) {
              return MATCH_MESSAGE;
            }
          } else if (allMode) {
            return MATCH_NONE;
          }
        }
      }
      for (let r = 0; r < recEnd; r++) {
        const words = getWordSet(recursivePrompt[r]!);
        for (let k = 0; k < keyCount; k++) {
          if (words.has(keys[k]!)) {
            matchedRecursive = true;
            if (!allMode) {
              return MATCH_RECURSIVE;
            }
          } else if (allMode) {
            return MATCH_NONE;
          }
        }
      }
      return allMode ? (matchedRecursive ? MATCH_RECURSIVE : MATCH_MESSAGE) : MATCH_NONE;
    }

    const keys = query.noSpaceKeys;
    const keyCount = keys.length;
    if (keyCount === 0) {
      return allMode ? MATCH_MESSAGE : MATCH_NONE;
    }
    let matchedRecursive = false;
    for (let m = startIndex; m < msgEnd; m++) {
      const noSpaces = normalizedMessages[m]!.noSpaces;
      for (let k = 0; k < keyCount; k++) {
        if (noSpaces.includes(keys[k]!)) {
          if (!allMode) {
            return MATCH_MESSAGE;
          }
        } else if (allMode) {
          return MATCH_NONE;
        }
      }
    }
    for (let r = 0; r < recEnd; r++) {
      const noSpaces = recursivePrompt[r]!.noSpaces;
      for (let k = 0; k < keyCount; k++) {
        if (noSpaces.includes(keys[k]!)) {
          matchedRecursive = true;
          if (!allMode) {
            return MATCH_RECURSIVE;
          }
        } else if (allMode) {
          return MATCH_NONE;
        }
      }
    }
    return allMode ? (matchedRecursive ? MATCH_RECURSIVE : MATCH_MESSAGE) : MATCH_NONE;
  };

  const prepareEntry = (entry: loreBook): PreparedEntry => {
    // :300-515 - the decorator switch, read back from ./lorebook.js.
    const interpreted = interpretLoreDecorators(entry.content);
    const decorators = interpreted.decorators;

    let pos = '';
    if (decorators.position !== null) {
      pos = decorators.position;
    } else if (decorators.reverse_depth !== null) {
      pos = 'reverse_depth';
    } else if (decorators.depth !== null) {
      pos = 'depth';
    }
    const depth = decorators.depth ?? decorators.reverse_depth ?? 0;

    const staticDeactivated =
      (decorators.activate_only_after !== null && chatLength < decorators.activate_only_after) ||
      (decorators.activate_only_every !== null && chatLength % decorators.activate_only_every !== 0) ||
      (decorators.is_greeting !== null && fmIndex + 1 !== decorators.is_greeting);

    const role: LoreDecoratorRole = decorators.role ?? 'system';
    const scanDepth = decorators.scan_depth !== null ? decorators.scan_depth : loreDepth;

    let inject: LoreInject | null = null;
    if (
      decorators.inject_lore !== null ||
      decorators.inject_at !== null ||
      decorators.inject_replace !== null ||
      decorators.inject_prepend !== null
    ) {
      inject = {
        operation:
          decorators.inject_replace !== null
            ? 'replace'
            : decorators.inject_prepend !== null
              ? 'prepend'
              : 'append',
        location: decorators.inject_lore ?? decorators.inject_at ?? '',
        param: decorators.inject_replace ?? decorators.inject_prepend ?? '',
        lore: decorators.inject_lore !== null,
      };
    }

    const priority = decorators.priority !== null ? decorators.priority : entry.insertorder;

    let fullWordMatching = fullWordMatchingSetting;
    if (decorators.match_full_word) {
      fullWordMatching = true;
    } else if (decorators.match_partial_word) {
      fullWordMatching = false;
    }

    let explicitForceState: ForceState = 'none';
    if (decorators.activate) {
      explicitForceState = 'activate';
    } else if (decorators.dont_activate) {
      explicitForceState = 'deactivate';
    }

    let itemRecursive: 'global' | true | false = 'global';
    if (decorators.unrecursive) {
      itemRecursive = false;
    } else if (decorators.recursive) {
      itemRecursive = true;
    }

    const dontSearchWhenRecursive = decorators.no_recursive_search;
    const useRegex = entry.useRegex ?? false;

    // :439-460,522-532 - grouped by kind, followed by the entry's own key and secondkey.
    const searchQueries: PreparedSearchQuery[] = [];
    for (const keys of decorators.additional_keys) {
      searchQueries.push(prepareSearchQuery(keys, false, false, useRegex, fullWordMatching));
    }
    for (const keys of decorators.exclude_keys) {
      searchQueries.push(prepareSearchQuery(keys, true, false, useRegex, fullWordMatching));
    }
    for (const keys of decorators.exclude_keys_all) {
      searchQueries.push(prepareSearchQuery(keys, true, true, useRegex, fullWordMatching));
    }
    if (entry.key) {
      searchQueries.push(
        prepareSearchQuery(entry.key.split(','), false, false, useRegex, fullWordMatching)
      );
    }
    if (entry.secondkey && entry.selective) {
      searchQueries.push(
        prepareSearchQuery(entry.secondkey.split(','), false, false, useRegex, fullWordMatching)
      );
    }

    return {
      sourceContent: entry.content,
      body: interpreted.body,
      decorators,
      pos,
      depth,
      role,
      scanDepth,
      priority,
      inject,
      fullWordMatching,
      itemRecursive,
      dontSearchWhenRecursive,
      staticDeactivated,
      explicitForceState,
      searchQueries,
    };
  };

  let matching = true;
  const actives: ActivatedLore[] = [];
  const activatedFlags = new Uint8Array(fullLore.length);
  const preparedEntries: (PreparedEntry | undefined)[] = new Array(fullLore.length);
  const variableWrites: LoreVariableWrite[] = [];
  const omittedReason = new Map<number, OmittedLore['reason']>();
  // :252-253 - declared outside both loops and never reset. See the header.
  let keepActivateAfterMatch = false;
  let dontActivateAfterMatch = false;

  while (matching) {
    matching = false;
    for (let i = 0; i < fullLore.length; i++) {
      if (activatedFlags[i]) {
        continue;
      }
      const entry = fullLore[i]!;
      if (!entry.alwaysActive && !entry.key) {
        // :260-262 - checked before the decorators, so `@@activate` cannot save a keyless entry.
        omittedReason.set(i, 'inactive');
        continue;
      }
      let activated = true;
      let reason: OmittedLore['reason'] | null = null;
      const deactivate = (why: OmittedLore['reason']) => {
        activated = false;
        reason ??= why;
      };
      const order = entry.insertorder;
      let forceState: ForceState = 'none';
      let childPromoted = false;

      // :285-298 - a child takes the content of the first earlier entry sharing its id, but only while
      // that parent is still inactive. `undefined === undefined` is true, so an id-less child adopts
      // the first id-less entry before it.
      if (entry.mode === 'child') {
        activated = false;
        for (let j = 0; j < i; j++) {
          if (fullLore[j]!.id === entry.id) {
            if (!activatedFlags[j]) {
              entry.comment = fullLore[j]!.comment;
              entry.content = fullLore[j]!.content;
              entry.alwaysActive = true;
              activated = true;
              childPromoted = true;
            }
            break;
          }
        }
      }

      let prepared = preparedEntries[i];
      if (!prepared || (childPromoted && prepared.sourceContent !== entry.content)) {
        prepared = prepareEntry(entry);
        preparedEntries[i] = prepared;
      }

      const content = prepared.body;
      const decorators = prepared.decorators;

      if (prepared.staticDeactivated) {
        deactivate('decorator');
      }
      // :327-336
      if (decorators.keep_activate_after_match) {
        const vara = deps.getChatVar(`__internal_ka_${loreVarId(entry)}`);
        if (vara === 'true') {
          forceState = 'activate';
        } else {
          keepActivateAfterMatch = true;
        }
      }
      // :337-346
      if (decorators.dont_activate_after_match) {
        const vara = deps.getChatVar(`__internal_da_${loreVarId(entry)}`);
        if (vara === 'true') {
          forceState = 'deactivate';
        } else {
          dontActivateAfterMatch = true;
        }
      }
      // :473-480
      if (prepared.explicitForceState !== 'none') {
        forceState = prepared.explicitForceState;
      }
      // :488-493 - one roll per entry per pass. A NaN argument never deactivates, because every
      // comparison with NaN is false.
      if (decorators.probability !== null && deps.random() * 100 > decorators.probability) {
        deactivate('probability');
      }

      let matchedRecursively = false;
      if (!activated || forceState !== 'none' || entry.alwaysActive) {
        //if the lore is not activated or force activated, skip the search
      } else {
        const useRegex = entry.useRegex ?? false;
        // :534-555 - every query must pass; the first failure stops the search.
        for (const query of prepared.searchQueries) {
          const result = searchMatch(
            query,
            prepared.scanDepth,
            useRegex,
            prepared.fullWordMatching,
            prepared.dontSearchWhenRecursive
          );
          if (query.negative) {
            if (result !== MATCH_NONE) {
              deactivate('inactive');
              break;
            }
          } else {
            if (result !== MATCH_NONE) {
              if (result === MATCH_RECURSIVE) {
                matchedRecursively = true;
              }
            } else {
              deactivate('inactive');
              break;
            }
          }
        }
      }

      // :558-563
      if (forceState === 'activate') {
        activated = true;
        reason = null;
      } else if (forceState === 'deactivate') {
        activated = false;
        reason = 'decorator';
      }

      if (activated) {
        actives.push({
          index: i,
          body: content,
          position: prepared.pos,
          depth: prepared.depth,
          role: prepared.role,
          order: order,
          // Count tokens against the CBS-evaluated text (e.g. {{#if}}, {{getglobalvar}})
          // so cutoff reflects what actually reaches the context, not the unevaluated source.
          // runVar is left false (matching the output path in index.svelte.ts), so this
          // evaluation has no side effects like setvar.
          tokens: deps.estimateTokens(parseCbs(content)),
          priority: prepared.priority,
          source: entry.comment || `lorebook ${i}`,
          inject: prepared.inject,
          matchedBy: childPromoted
            ? 'child'
            : entry.alwaysActive
              ? 'constant'
              : forceState === 'activate'
                ? 'forced'
                : matchedRecursively
                  ? 'recursive'
                  : 'key',
        });
        activatedFlags[i] = 1;
        omittedReason.delete(i);

        // :583-588 - both flags are sticky across entries and passes. See the header.
        if (keepActivateAfterMatch) {
          const write = { key: `__internal_ka_${loreVarId(entry)}`, value: 'true' };
          variableWrites.push(write);
          deps.setChatVar?.(write.key, write.value);
        }
        if (dontActivateAfterMatch) {
          const write = { key: `__internal_da_${loreVarId(entry)}`, value: 'true' };
          variableWrites.push(write);
          deps.setChatVar?.(write.key, write.value);
        }

        // :591-603 - an activated entry's body becomes searchable text for every later search, in this
        // pass and the next, and asks for another pass.
        let recursive = recursiveScanning;
        if (prepared.itemRecursive !== 'global') {
          recursive = prepared.itemRecursive;
        }

        if (recursive) {
          matching = true;
          recursivePrompt.push(createNormalizedText(content));
        }
      } else {
        omittedReason.set(i, reason ?? 'inactive');
      }
    }
  }

  // :608-610 - highest priority first, decided before the budget.
  const activesSorted = actives.sort((a, b) => {
    return b.priority - a.priority;
  });

  let usedTokens = 0;

  // :614-620 - greedy, not a cutoff: a cheap low-priority lore can still fit after an expensive one
  // was skipped.
  const activesFiltered = activesSorted.filter((act) => {
    if (usedTokens + act.tokens <= loreToken) {
      usedTokens += act.tokens;
      return true;
    }
    omittedReason.set(act.index, 'budget');
    return false;
  });

  let activesResorted = activesFiltered.sort((a, b) => {
    return b.order - a.order;
  });

  // :627-633
  const loreinjectionLores = activesResorted.filter(
    (act): act is ActivatedLore & { inject: LoreInject } => act.inject?.lore === true
  );

  activesResorted = activesResorted.filter((act) => {
    return !act?.inject?.lore;
  });

  //I know this will make token count wrong, but performance is more important here

  // :638-659
  for (const lore of loreinjectionLores) {
    const foundLoreIndex = activesResorted.findIndex((l) => {
      return l.source === lore.inject.location;
    });
    if (foundLoreIndex !== -1) {
      const foundLore = activesResorted[foundLoreIndex];
      switch (lore.inject.operation) {
        case 'append': {
          foundLore.body += ` ${lore.body}`;
          break;
        }
        case 'prepend': {
          foundLore.body = `${lore.body} ${foundLore.body}`;
          break;
        }
        case 'replace': {
          foundLore.body = foundLore.body.replace(lore.inject.param, lore.body);
          break;
        }
      }
    }
  }

  const omitted: OmittedLore[] = [...omittedReason]
    .map(([index, reason]) => ({ index, reason }))
    .sort((a, b) => a.index - b.index);

  // :661-663
  return {
    activated: activesResorted.reverse(),
    variableWrites,
    omitted,
  };
}
