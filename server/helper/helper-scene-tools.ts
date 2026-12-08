import {
  DEFAULT_READ_FIT,
  DEFAULT_TEXT_PAGE_CHARS,
  fitTextPageEnd,
  type HelperReadFit,
} from './helper-read-fit.js';
import { runSceneRegexSearchWorker, type RegexMatchSpan } from './scene-regex-worker.js';
import { splitsSurrogatePair, textPageEnd } from '../../core/text-pages.js';
import { createHash } from 'node:crypto';
import { SOURCE_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import { displayTranslationJob } from '../../core/translation-display.js';
import { latestTranslation, sourceVersions } from '../chat/source-editing.js';
import { HelperToolError } from '../app-errors.js';
import { HttpError, choice, fields, number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';
import { matchHelperText, type HelperTextNormalization } from './helper-resource-editing.js';
import { compileEditedSourceText } from '../story/story-ui-assets.js';
import type { HelperTaskResultTarget } from '../../core/helper.js';
import { sceneTitle } from '../chat/scene-titles.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export function helperSceneSource(
  store: Store,
  chatId: string,
  id: string,
  ancestry?: ReadonlySet<string>
) {
  const inAncestry = ancestry
    ? ancestry.has(id)
    : store.history(store.chat(chatId).headRevision).some((item) => item.revision === id);
  if (!inAncestry) throw new HttpError(404, 'Scene is not in the current chat ancestry');
  const source = store.source(id);
  if (source.chatId !== chatId) throw new HttpError(409, 'Scene belongs to another chat');
  return source;
}
function snapshot(
  store: Store,
  chatId: string,
  args: Record<string, unknown>,
  original = false,
  knownOwned = false
) {
  const id = text(args.sourceId, 'source ID', 100);
  const selected = original
    ? 'original'
    : choice(args.target, ['original', 'translation'], 'scene target');
  const source = knownOwned ? store.source(id) : helperSceneSource(store, chatId, id);
  const latest = selected === 'translation' ? latestTranslation(store, id) : null;
  const displayed = latest ? displayTranslationJob(source, latest) : undefined;
  if (selected === 'translation' && typeof displayed?.result?.text !== 'string')
    throw new HttpError(409, 'Scene has no usable completed translation');
  const content = selected === 'original' ? source.text : displayed!.result!.text!;
  return {
    source,
    latest,
    displayed,
    target: selected,
    content,
    editTarget: {
      chatId,
      sourceId: id,
      target: selected,
      expectedRevision:
        selected === 'original' ? (source.editRevision ?? 0) : (latest!.revision ?? 0),
      expectedSourceHash: source.hash,
      expectedTextHash: digest(content),
    },
  };
}
export function helperSceneEditTarget(store: Store, chatId: string, sourceId: string) {
  return snapshot(store, chatId, { sourceId }, true).editTarget;
}
export function sceneTranslationState(
  store: Store,
  source: { id: string; hash: string }
): 'none' | 'current' | 'stale' | 'pending' | 'failed' {
  const latest = latestTranslation(store, source.id);
  if (!latest) return 'none';
  if (typeof displayTranslationJob(source, latest)?.result?.text === 'string') return 'current';
  if (latest.sourceHash !== source.hash || latest.status === 'stale') return 'stale';
  return latest.status === 'queued' || latest.status === 'running' ? 'pending' : 'failed';
}
function checkGuards(
  args: Record<string, unknown>,
  expected: { expectedRevision: number; expectedSourceHash: string },
  required = false
) {
  if (!required && args.expectedRevision === undefined && args.expectedSourceHash === undefined)
    return;
  const rev = number(args.expectedRevision, 'scene revision', 0);
  const sourceHash = text(args.expectedSourceHash, 'source hash', 64);
  if (rev !== expected.expectedRevision || sourceHash !== expected.expectedSourceHash)
    throw new HttpError(409, 'Scene changed; read the current scene again');
}
function page(
  content: string,
  args: Record<string, unknown>,
  editTarget: ReturnType<typeof snapshot>['editTarget'],
  readArgs: Record<string, unknown>,
  chatId: string,
  action: 'read' | 'versions',
  fits: HelperReadFit
) {
  const offset =
    args.offset === undefined ? 0 : number(args.offset, 'text offset', 0, SOURCE_TEXT_MAX_CHARS);
  const limit =
    args.limit === undefined
      ? DEFAULT_TEXT_PAGE_CHARS
      : number(args.limit, 'text limit', 1, Math.max(DEFAULT_TEXT_PAGE_CHARS, 200_000));
  checkGuards(args, editTarget);
  const textHash = digest(content);
  if (args.expectedTextHash !== undefined && args.expectedTextHash !== textHash)
    throw new HttpError(409, 'Scene text changed; restart paging');
  if (offset > content.length) throw new HttpError(400, 'Text offset exceeds scene length');
  if (splitsSurrogatePair(content, offset))
    throw new HttpError(400, 'Text offset splits a Unicode character');
  const maxEnd = textPageEnd(content, offset, limit);
  const build = (to: number) => {
    const nextOffset = to < content.length ? to : null;
    return {
      text: content.slice(offset, to),
      offset,
      totalLength: content.length,
      textHash,
      nextOffset,
      nextRead:
        nextOffset === null
          ? null
          : {
              name: 'story_edit',
              arguments: {
                action,
                ...readArgs,
                ...editTarget,
                chatId,
                offset: nextOffset,
                ...(args.limit === undefined ? {} : { limit }),
                expectedTextHash: textHash,
              },
            },
    };
  };
  let end = fitTextPageEnd(content, offset, maxEnd, (to) => fits(build(to)));
  if (end === offset && offset < content.length) {
    end = Math.min(content.length, offset + 2);
    if (splitsSurrogatePair(content, end)) end--;
  }
  return build(end);
}
function compileSceneRegexes(patterns: readonly string[]): RegExp[] {
  return patterns.map((pattern) => {
    try {
      return new RegExp(pattern, 'gu');
    } catch {
      throw new HelperToolError(
        400,
        'SCENE_REGEX_INVALID_PATTERN',
        `Invalid regex pattern: ${pattern}`
      );
    }
  });
}

function findPatternMatches(
  content: string,
  patterns: readonly string[],
  regex: boolean,
  onMatch: (patternIndex: number, start: number, end: number, rawMatch: string) => void
) {
  if (!regex) {
    for (const [patternIndex, pattern] of patterns.entries()) {
      for (
        let start = content.indexOf(pattern);
        start !== -1;
        start = content.indexOf(pattern, start + 1)
      )
        onMatch(patternIndex, start, start + pattern.length, pattern);
    }
    return;
  }
  const expressions = compileSceneRegexes(patterns);
  for (const [patternIndex, expression] of expressions.entries()) {
    expression.lastIndex = 0;
    while (true) {
      const match = expression.exec(content);
      if (!match) break;
      if (!match[0].length) {
        expression.lastIndex =
          match.index + ((content.codePointAt(match.index) ?? 0) > 0xffff ? 2 : 1);
        continue;
      }
      onMatch(patternIndex, match.index, match.index + match[0].length, match[0]);
    }
  }
}

function sceneSearch(current: ReturnType<typeof snapshot>, args: Record<string, unknown>) {
  const raw = args.patterns;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 8)
    throw new HttpError(400, 'Invalid search patterns');
  const patterns = raw.map((value) => text(value, 'search pattern', 256));
  const regex = args.regex === true;
  const context = args.context === undefined ? 80 : number(args.context, 'search context', 0, 500);
  const offset = args.offset === undefined ? 0 : number(args.offset, 'match offset', 0);
  const limit = args.limit === undefined ? 10 : number(args.limit, 'match limit', 1, 100);
  checkGuards(args, current.editTarget);
  if (
    args.expectedTextHash !== undefined &&
    args.expectedTextHash !== current.editTarget.expectedTextHash
  )
    throw new HttpError(409, 'Scene text changed; restart search');
  const content = current.content;
  const matches: {
    patternIndex: number;
    start: number;
    end: number;
    match: string;
    truncated?: boolean;
    before: string;
    after: string;
  }[] = [];
  const counts = patterns.map((pattern) => ({ pattern, count: 0 }));
  let totalMatches = 0;
  findPatternMatches(content, patterns, regex, (patternIndex, start, end, rawMatch) => {
    if (totalMatches >= offset && matches.length < limit) {
      let beforeStart = Math.max(0, start - context);
      let afterEnd = Math.min(content.length, end + context);
      if (splitsSurrogatePair(content, beforeStart)) beforeStart--;
      if (splitsSurrogatePair(content, afterEnd)) afterEnd++;
      let previewEnd = Math.min(rawMatch.length, 1000);
      if (previewEnd < rawMatch.length && splitsSurrogatePair(rawMatch, previewEnd)) previewEnd--;
      matches.push({
        patternIndex,
        start,
        end,
        match: rawMatch.slice(0, previewEnd),
        ...(rawMatch.length > previewEnd ? { truncated: true } : {}),
        before: content.slice(beforeStart, start),
        after: content.slice(end, afterEnd),
      });
    }
    counts[patternIndex]!.count++;
    totalMatches++;
  });
  const nextOffset = offset + matches.length < totalMatches ? offset + matches.length : null;
  return {
    editTarget: current.editTarget,
    ...(regex ? { regex: true } : {}),
    totalLength: content.length,
    counts,
    totalMatches,
    offset,
    matches,
    nextOffset,
    nextSearch:
      nextOffset === null
        ? null
        : {
            name: 'story_edit',
            arguments: {
              action: 'search',
              ...current.editTarget,
              patterns,
              ...(regex ? { regex: true } : {}),
              context,
              offset: nextOffset,
              limit,
            },
          },
  };
}

function searchChatScenes(store: Store, chatId: string, args: Record<string, unknown>) {
  const raw = args.patterns;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 8)
    throw new HttpError(400, 'Invalid search patterns');
  const patterns = raw.map((value) => text(value, 'search pattern', 256));
  const regex = args.regex === true;
  if (regex) compileSceneRegexes(patterns);
  const target =
    args.target === undefined
      ? 'original'
      : choice(args.target, ['original', 'translation'], 'scene target');
  const includeDisabled = args.includeDisabled === true;
  if (args.includeDisabled !== undefined && typeof args.includeDisabled !== 'boolean')
    throw new HttpError(400, 'Invalid includeDisabled');
  const context = args.context === undefined ? 80 : number(args.context, 'search context', 0, 500);
  const offset = args.offset === undefined ? 0 : number(args.offset, 'match offset', 0);
  const limit = args.limit === undefined ? 10 : number(args.limit, 'match limit', 1, 100);
  const chat = store.chat(chatId);
  const history = store.history(chat.headRevision);
  const candidates = history.filter(
    (entry) =>
      (includeDisabled || entry.sceneContext?.sceneEnabled !== false) &&
      store.source(entry.revision).chatId === chatId
  );
  const snapshots = candidates.flatMap((entry) => {
    try {
      return [snapshot(store, chatId, { sourceId: entry.revision, target }, false, true)];
    } catch (error) {
      if (
        target === 'translation' &&
        error instanceof HttpError &&
        error.statusCode === 409 &&
        error.message === 'Scene has no usable completed translation'
      )
        return [];
      throw error;
    }
  });
  const searchHash = digest(
    JSON.stringify({
      chatHead: chat.headRevision,
      target,
      regex,
      includeDisabled,
      patterns,
      scenes: snapshots.map((item) => item.editTarget),
    })
  );
  if (offset > 0 && args.searchHash === undefined)
    throw new HelperToolError(400, 'SCENE_SEARCH_GUARDS_REQUIRED', 'Copy nextSearch or restart');
  if (args.searchHash !== undefined && args.searchHash !== searchHash)
    throw new HttpError(409, 'Scene search changed; restart search');
  const matches: Record<string, unknown>[] = [];
  let totalMatches = 0;
  let matchedScenes = 0;
  for (const current of snapshots) {
    const content = current.content;
    let sceneMatched = false;
    findPatternMatches(content, patterns, regex, (patternIndex, start, end, rawMatch) => {
      sceneMatched = true;
      if (totalMatches >= offset && matches.length < limit) {
        let beforeStart = Math.max(0, start - context);
        let afterEnd = Math.min(content.length, end + context);
        if (splitsSurrogatePair(content, beforeStart)) beforeStart--;
        if (splitsSurrogatePair(content, afterEnd)) afterEnd++;
        let previewEnd = Math.min(rawMatch.length, 1000);
        if (previewEnd < rawMatch.length && splitsSurrogatePair(rawMatch, previewEnd)) previewEnd--;
        matches.push({
          editTarget: current.editTarget,
          patternIndex,
          start,
          end,
          match: rawMatch.slice(0, previewEnd),
          ...(rawMatch.length > previewEnd ? { truncated: true } : {}),
          before: content.slice(beforeStart, start),
          after: content.slice(end, afterEnd),
        });
      }
      totalMatches++;
    });
    if (sceneMatched) matchedScenes++;
  }
  const nextOffset = offset + matches.length < totalMatches ? offset + matches.length : null;
  return {
    chatId,
    target,
    ...(regex ? { regex: true } : {}),
    searchHash,
    scannedScenes: snapshots.length,
    excludedScenes: history.length - candidates.length,
    unmatchedTranslations: candidates.length - snapshots.length,
    matchedScenes,
    totalMatches,
    offset,
    matches,
    nextOffset,
    nextSearch:
      nextOffset === null
        ? null
        : {
            name: 'story_edit',
            arguments: {
              action: 'search',
              chatId,
              target,
              patterns,
              ...(regex ? { regex: true } : {}),
              includeDisabled,
              context,
              searchHash,
              offset: nextOffset,
              limit,
            },
          },
  };
}

type SceneTextMatch = { changeIndex: number; normalization: HelperTextNormalization };
function replacement(content: string, args: Record<string, unknown>) {
  if ((args.text === undefined) === (args.changes === undefined))
    throw new HttpError(400, 'Supply either complete text or literal changes');
  const normalizations: SceneTextMatch[] = [];
  if (args.text !== undefined)
    return { content: text(args.text, 'scene text', SOURCE_TEXT_MAX_CHARS), normalizations };
  if (!Array.isArray(args.changes) || args.changes.length < 1 || args.changes.length > 100)
    throw new HttpError(400, 'Invalid scene changes');
  const changes = args.changes
    .flatMap((value, changeIndex) => {
      const change = record(value);
      fields(change, ['oldText', 'newText', 'expectedCount']);
      const oldText = text(change.oldText, 'old text', SOURCE_TEXT_MAX_CHARS, true);
      if (oldText.length === 0) throw new HttpError(400, 'Invalid old text');
      const newText = text(change.newText, 'new text', SOURCE_TEXT_MAX_CHARS, true);
      const expectedCount =
        change.expectedCount === undefined
          ? 1
          : number(change.expectedCount, 'expected count', 1, 1_000_000);
      const match = matchHelperText(content, oldText, expectedCount);
      if (!match.ranges) throw new HttpError(409, 'Scene replacement count mismatch');
      if (match.normalization)
        normalizations.push({ changeIndex, normalization: match.normalization });
      return match.ranges.map((range) => ({ ...range, newText }));
    })
    .sort((a, b) => a.start - b.start);
  if (changes.some((item, index) => index > 0 && item.start < changes[index - 1]!.end))
    throw new HttpError(409, 'Scene changes overlap');
  let result = content;
  for (const change of changes.toReversed())
    result = result.slice(0, change.start) + change.newText + result.slice(change.end);
  return { content: text(result, 'scene text', SOURCE_TEXT_MAX_CHARS), normalizations };
}

type SceneReceipt = {
  changed?: boolean;
  target?: 'original' | 'translation';
  sourceId?: string;
  revision?: number;
  translationRevision?: number;
  items?: SceneReceipt[];
};

export function helperSceneResultTargets(
  store: Store,
  chatId: string,
  result: unknown,
  args?: { expectedRevision?: unknown; items?: unknown }
): { requested: number; targets: HelperTaskResultTarget[] } {
  const receipt = result as SceneReceipt;
  const items = receipt.items ?? [receipt];
  const inputs = (Array.isArray(args?.items) ? args.items : [args]) as (
    | { expectedRevision?: unknown }
    | undefined
  )[];
  const chatTitle = store.chat(chatId).title;
  return {
    requested: items.length,
    targets: items.flatMap((item, index) => {
      const sourceId = item.sourceId;
      if (!item.changed || !sourceId) return [];
      const target = (kind: 'scene' | 'translation', revision: number) => ({
        kind,
        id: sourceId,
        chatId,
        title: sceneTitle(store, sourceId) || chatTitle,
        revision,
      });
      const saved = item.revision ?? 0;
      return [
        ...(saved !== inputs[index]?.expectedRevision
          ? [target(item.target === 'translation' ? 'translation' : 'scene', saved)]
          : []),
        ...(item.translationRevision !== undefined
          ? [target('translation', item.translationRevision)]
          : []),
      ];
    }),
  };
}

export type HelperSceneToolOptions = {
  schedulePlacement?: boolean;
};

export type HelperSceneAction = 'read' | 'search' | 'versions' | 'patch' | 'patch_many' | 'restore';

function buildSingleSceneSearchResult(
  current: ReturnType<typeof snapshot>,
  patterns: string[],
  regex: boolean,
  context: number,
  offset: number,
  limit: number,
  spans: readonly Pick<RegexMatchSpan, 'patternIndex' | 'start' | 'end'>[]
) {
  const content = current.content;
  const matches: {
    patternIndex: number;
    start: number;
    end: number;
    match: string;
    truncated?: boolean;
    before: string;
    after: string;
  }[] = [];
  const counts = patterns.map((pattern) => ({ pattern, count: 0 }));
  let totalMatches = 0;
  for (const { patternIndex, start, end } of spans) {
    const rawMatch = content.slice(start, end);
    if (totalMatches >= offset && matches.length < limit) {
      let beforeStart = Math.max(0, start - context);
      let afterEnd = Math.min(content.length, end + context);
      if (splitsSurrogatePair(content, beforeStart)) beforeStart--;
      if (splitsSurrogatePair(content, afterEnd)) afterEnd++;
      let previewEnd = Math.min(rawMatch.length, 1000);
      if (previewEnd < rawMatch.length && splitsSurrogatePair(rawMatch, previewEnd)) previewEnd--;
      matches.push({
        patternIndex,
        start,
        end,
        match: rawMatch.slice(0, previewEnd),
        ...(rawMatch.length > previewEnd ? { truncated: true } : {}),
        before: content.slice(beforeStart, start),
        after: content.slice(end, afterEnd),
      });
    }
    counts[patternIndex]!.count++;
    totalMatches++;
  }
  const nextOffset = offset + matches.length < totalMatches ? offset + matches.length : null;
  return {
    editTarget: current.editTarget,
    ...(regex ? { regex: true } : {}),
    totalLength: content.length,
    counts,
    totalMatches,
    offset,
    matches,
    nextOffset,
    nextSearch:
      nextOffset === null
        ? null
        : {
            name: 'story_edit',
            arguments: {
              action: 'search',
              ...current.editTarget,
              patterns,
              ...(regex ? { regex: true } : {}),
              context,
              offset: nextOffset,
              limit,
            },
          },
  };
}

export async function invokeHelperSceneSearch(
  store: Store,
  chatId: string,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<unknown> {
  if (args.regex !== true) {
    return invokeHelperSceneAction(store, chatId, 'search', args);
  }
  const prepared = store.readTransaction(() => {
    const common = ['sourceId', 'expectedRevision', 'expectedSourceHash'];
    fields(args, [
      'includeDisabled',
      'regex',
      'searchHash',
      ...common,
      'target',
      'patterns',
      'context',
      'offset',
      'limit',
      'expectedTextHash',
    ]);
    const raw = args.patterns;
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > 8)
      throw new HttpError(400, 'Invalid search patterns');
    const patterns = raw.map((value) => text(value, 'search pattern', 256));
    compileSceneRegexes(patterns);
    const context =
      args.context === undefined ? 80 : number(args.context, 'search context', 0, 500);
    const offset = args.offset === undefined ? 0 : number(args.offset, 'match offset', 0);
    const limit = args.limit === undefined ? 10 : number(args.limit, 'match limit', 1, 100);

    if (args.sourceId !== undefined) {
      if (args.searchHash !== undefined || args.includeDisabled !== undefined)
        throw new HttpError(400, 'Chat-wide search parameters require omitted sourceId');
      const current = snapshot(store, chatId, args, false);
      checkGuards(args, current.editTarget);
      if (
        args.expectedTextHash !== undefined &&
        args.expectedTextHash !== current.editTarget.expectedTextHash
      )
        throw new HttpError(409, 'Scene text changed; restart search');
      return {
        kind: 'single' as const,
        current,
        patterns,
        context,
        offset,
        limit,
      };
    }

    const target =
      args.target === undefined
        ? 'original'
        : choice(args.target, ['original', 'translation'], 'scene target');
    const includeDisabled = args.includeDisabled === true;
    if (args.includeDisabled !== undefined && typeof args.includeDisabled !== 'boolean')
      throw new HttpError(400, 'Invalid includeDisabled');
    const chat = store.chat(chatId);
    const history = store.history(chat.headRevision);
    const candidates = history.filter(
      (entry) =>
        (includeDisabled || entry.sceneContext?.sceneEnabled !== false) &&
        store.source(entry.revision).chatId === chatId
    );
    const snapshots = candidates.flatMap((entry) => {
      try {
        return [snapshot(store, chatId, { sourceId: entry.revision, target }, false, true)];
      } catch (error) {
        if (
          target === 'translation' &&
          error instanceof HttpError &&
          error.statusCode === 409 &&
          error.message === 'Scene has no usable completed translation'
        )
          return [];
        throw error;
      }
    });
    const searchHash = digest(
      JSON.stringify({
        chatHead: chat.headRevision,
        target,
        regex: true,
        includeDisabled,
        patterns,
        scenes: snapshots.map((item) => item.editTarget),
      })
    );
    if (offset > 0 && args.searchHash === undefined)
      throw new HelperToolError(400, 'SCENE_SEARCH_GUARDS_REQUIRED', 'Copy nextSearch or restart');
    if (args.searchHash !== undefined && args.searchHash !== searchHash)
      throw new HttpError(409, 'Scene search changed; restart search');
    return {
      kind: 'chat' as const,
      target,
      includeDisabled,
      historyLength: history.length,
      candidateLength: candidates.length,
      snapshots,
      searchHash,
      patterns,
      context,
      offset,
      limit,
    };
  });

  const contents =
    prepared.kind === 'single'
      ? [prepared.current.content]
      : prepared.snapshots.map((item) => item.content);
  let spans: RegexMatchSpan[];
  try {
    spans = await runSceneRegexSearchWorker(contents, prepared.patterns, { signal });
  } catch (error) {
    if (error instanceof Error && error.message === 'SCENE_REGEX_TIMEOUT') {
      throw new HelperToolError(
        408,
        'SCENE_REGEX_TIMEOUT',
        'Regex search timed out. Simplify the regex pattern or narrow the search scope.'
      );
    }
    throw error;
  }

  if (prepared.kind === 'single') {
    return buildSingleSceneSearchResult(
      prepared.current,
      prepared.patterns,
      true,
      prepared.context,
      prepared.offset,
      prepared.limit,
      spans
    );
  }

  const matches: Record<string, unknown>[] = [];
  let totalMatches = 0;
  const matchedSceneIndices = new Set<number>();
  for (const { contentIndex, patternIndex, start, end } of spans) {
    const current = prepared.snapshots[contentIndex]!;
    const content = current.content;
    const rawMatch = content.slice(start, end);
    matchedSceneIndices.add(contentIndex);
    if (totalMatches >= prepared.offset && matches.length < prepared.limit) {
      let beforeStart = Math.max(0, start - prepared.context);
      let afterEnd = Math.min(content.length, end + prepared.context);
      if (splitsSurrogatePair(content, beforeStart)) beforeStart--;
      if (splitsSurrogatePair(content, afterEnd)) afterEnd++;
      let previewEnd = Math.min(rawMatch.length, 1000);
      if (previewEnd < rawMatch.length && splitsSurrogatePair(rawMatch, previewEnd)) previewEnd--;
      matches.push({
        editTarget: current.editTarget,
        patternIndex,
        start,
        end,
        match: rawMatch.slice(0, previewEnd),
        ...(rawMatch.length > previewEnd ? { truncated: true } : {}),
        before: content.slice(beforeStart, start),
        after: content.slice(end, afterEnd),
      });
    }
    totalMatches++;
  }
  const nextOffset =
    prepared.offset + matches.length < totalMatches ? prepared.offset + matches.length : null;
  return {
    chatId,
    target: prepared.target,
    regex: true,
    searchHash: prepared.searchHash,
    scannedScenes: prepared.snapshots.length,
    excludedScenes: prepared.historyLength - prepared.candidateLength,
    unmatchedTranslations: prepared.candidateLength - prepared.snapshots.length,
    matchedScenes: matchedSceneIndices.size,
    totalMatches,
    offset: prepared.offset,
    matches,
    nextOffset,
    nextSearch:
      nextOffset === null
        ? null
        : {
            name: 'story_edit',
            arguments: {
              action: 'search',
              chatId,
              target: prepared.target,
              patterns: prepared.patterns,
              regex: true,
              includeDisabled: prepared.includeDisabled,
              context: prepared.context,
              searchHash: prepared.searchHash,
              offset: nextOffset,
              limit: prepared.limit,
            },
          },
  };
}

export function invokeHelperSceneAction(
  store: Store,
  chatId: string,
  action: HelperSceneAction,
  args: Record<string, unknown>,
  fits: HelperReadFit = DEFAULT_READ_FIT,
  options: HelperSceneToolOptions = {}
): unknown {
  const readOnly = action === 'read' || action === 'search' || action === 'versions';
  const body = () => {
    const original = action === 'versions' || action === 'restore';
    const common = ['sourceId', 'expectedRevision', 'expectedSourceHash'];
    if (action === 'read')
      fields(args, [...common, 'sourceIds', 'target', 'offset', 'limit', 'expectedTextHash']);
    else if (action === 'search')
      fields(args, [
        'includeDisabled',
        'regex',
        'searchHash',
        ...common,
        'target',
        'patterns',
        'context',
        'offset',
        'limit',
        'expectedTextHash',
      ]);
    else if (action === 'patch')
      fields(args, [...common, 'target', 'text', 'changes', 'translation', 'expectedTextHash']);
    else if (action === 'patch_many') {
      fields(args, ['items']);
      if (!Array.isArray(args.items) || args.items.length < 1 || args.items.length > 64)
        throw new HttpError(400, 'Invalid scene batch');
      const seen = new Set<string>();
      const items = args.items.map((value) => {
        const item = record(value);
        fields(item, [
          ...common,
          'chatId',
          'target',
          'text',
          'changes',
          'translation',
          'expectedTextHash',
        ]);
        if (item.chatId !== undefined && item.chatId !== chatId)
          throw new HttpError(409, 'Scene batch chat mismatch');
        const id = text(item.sourceId, 'source ID', 100);
        if (seen.has(id)) throw new HttpError(400, 'Duplicate scene sourceId in batch');
        seen.add(id);
        return item;
      });
      const results = items.map((item, index) => {
        try {
          const { chatId: _itemChatId, ...patch } = item;
          return invokeHelperSceneAction(store, chatId, 'patch', patch, fits, options);
        } catch (error) {
          throw new HttpError(
            error instanceof HttpError ? error.statusCode : 500,
            `Scene batch item ${index} (${item.sourceId}): ${error instanceof Error ? error.message : 'failed'}`
          );
        }
      });
      const receipts = results as { changed: boolean; sourceId: string }[];
      return {
        changed: receipts.some((item) => item.changed),
        sourceIds: receipts.filter((item) => item.changed).map((item) => item.sourceId),
        items: results,
      };
    } else if (action === 'versions')
      fields(args, [...common, 'versionRevision', 'offset', 'limit', 'expectedTextHash']);
    else {
      fields(args, [...common, 'target', 'versionRevision', 'expectedTextHash']);
      if (args.target !== undefined) choice(args.target, ['original'], 'restore target');
    }
    if (action === 'search' && args.regex !== undefined && typeof args.regex !== 'boolean')
      throw new HttpError(400, 'Invalid regex option');
    if (action === 'search' && args.sourceId === undefined)
      return searchChatScenes(store, chatId, args);
    if (
      action === 'search' &&
      (args.searchHash !== undefined || args.includeDisabled !== undefined)
    )
      throw new HttpError(400, 'Chat-wide search parameters require omitted sourceId');
    if (action === 'read' && args.sourceIds !== undefined) {
      if (
        args.sourceId !== undefined ||
        args.offset !== undefined ||
        args.expectedRevision !== undefined ||
        args.expectedSourceHash !== undefined ||
        args.expectedTextHash !== undefined
      )
        throw new HttpError(
          400,
          'Pass sourceId or sourceIds, not both, and omit single-scene guards/offset with sourceIds'
        );
      if (!Array.isArray(args.sourceIds) || args.sourceIds.length < 1 || args.sourceIds.length > 64)
        throw new HttpError(400, 'sourceIds must list 1 to 64 scene IDs');
      const rawSourceIds = args.sourceIds;
      const target =
        args.target === undefined
          ? 'original'
          : choice(args.target, ['original', 'translation'], 'scene target');
      const ancestry = new Set(
        store.history(store.chat(chatId).headRevision).map((item) => item.revision)
      );
      const items: Record<string, unknown>[] = [];
      for (const [requestIndex, rawId] of rawSourceIds.entries()) {
        const sid = text(rawId, 'source ID', 100);
        if (!ancestry.has(sid))
          throw new HttpError(404, 'Scene is not in the current chat ancestry');
        const currentItem = snapshot(store, chatId, { sourceId: sid, target }, false, true);
        const head = {
          chatId,
          editTarget: currentItem.editTarget,
          representation: 'editable-stored-text',
          ...(currentItem.displayed
            ? {
                displayedTranslation: {
                  jobId: currentItem.displayed.id,
                  revision: currentItem.displayed.revision,
                  latestJobId: currentItem.latest!.id,
                  latestStatus: currentItem.latest!.status,
                },
              }
            : {}),
        };
        const paged = {
          ...head,
          ...page(
            currentItem.content,
            { limit: args.limit },
            currentItem.editTarget,
            { sourceId: currentItem.source.id, target: currentItem.target },
            chatId,
            'read',
            (part) =>
              fits({
                chatId,
                target,
                items: [...items, { ...head, ...(part as object) }],
                nextIndex: requestIndex + 1 < rawSourceIds.length ? requestIndex + 1 : null,
              })
          ),
        };
        const candidate = {
          chatId,
          target,
          items: [...items, paged],
          nextIndex: requestIndex + 1 < rawSourceIds.length ? requestIndex + 1 : null,
        };
        if (!fits(candidate)) {
          if (!items.length)
            throw new HelperToolError(413, 'HELPER_READ_TOO_LARGE', 'Read a narrower range');
          break;
        }
        items.push(paged);
      }
      return {
        chatId,
        target,
        items,
        nextIndex: items.length < rawSourceIds.length ? items.length : null,
      };
    }
    const current = snapshot(store, chatId, args, original);
    const { source, editTarget } = current;
    if (action === 'read') {
      const head = {
        chatId,
        editTarget,
        representation: 'editable-stored-text',
        ...(current.displayed
          ? {
              displayedTranslation: {
                jobId: current.displayed.id,
                revision: current.displayed.revision,
                latestJobId: current.latest!.id,
                latestStatus: current.latest!.status,
              },
            }
          : {}),
      };
      return {
        ...head,
        ...page(
          current.content,
          args,
          editTarget,
          { sourceId: source.id, target: current.target },
          chatId,
          'read',
          (paged) => fits({ ...head, ...(paged as object) })
        ),
      };
    }
    if (action === 'search') return sceneSearch(current, args);
    if (action === 'versions') {
      checkGuards(args, editTarget);
      const retained = sourceVersions(store, source.id);
      if (args.versionRevision === undefined)
        return {
          chatId,
          editTarget,
          versions: retained.versions.map(({ revision, createdAt, text: content }) => ({
            revision,
            createdAt,
            length: content.length,
            current: revision === retained.currentRevision,
          })),
        };
      const version = retained.versions.find(
        (item) => item.revision === number(args.versionRevision, 'version revision', 0)
      );
      if (!version) throw new HttpError(404, 'Original version is no longer retained');
      const paged = page(
        version.text,
        args,
        editTarget,
        {
          sourceId: source.id,
          versionRevision: version.revision,
        },
        chatId,
        'versions',
        (result) =>
          fits({ chatId, editTarget, versionRevision: version.revision, ...(result as object) })
      );
      if (paged.nextRead) delete (paged.nextRead.arguments as Record<string, unknown>).target;
      return { chatId, editTarget, versionRevision: version.revision, ...paged };
    }
    checkGuards(args, editTarget, true);
    if (
      (action === 'patch' || args.expectedTextHash !== undefined) &&
      args.expectedTextHash !== editTarget.expectedTextHash
    )
      throw new HttpError(409, 'Scene text changed; read the current scene again');
    let content: string;
    let matches: SceneTextMatch[] = [];
    if (action === 'restore') {
      const version = number(args.versionRevision, 'version revision', 0);
      const retained = sourceVersions(store, source.id).versions.find(
        (item) => item.revision === version
      );
      if (!retained) throw new HttpError(404, 'Original version is no longer retained');
      content = retained.text;
    } else ({ content, normalizations: matches } = replacement(current.content, args));
    let translationEdit:
      | { content: string; changed: boolean; revision: number; matches: SceneTextMatch[] }
      | undefined;
    if (action === 'patch' && args.translation !== undefined) {
      if (current.target !== 'original')
        throw new HttpError(400, 'Translation co-edit requires original target');
      const patch = record(args.translation);
      fields(patch, [...common, 'chatId', 'target', 'text', 'changes', 'expectedTextHash']);
      if (
        patch.sourceId !== source.id ||
        (patch.chatId !== undefined && patch.chatId !== chatId) ||
        patch.target !== 'translation'
      )
        throw new HttpError(400, 'Translation co-edit must target the same scene');
      const translated = snapshot(store, chatId, patch, false, true);
      checkGuards(patch, translated.editTarget, true);
      if (patch.expectedTextHash !== translated.editTarget.expectedTextHash)
        throw new HttpError(409, 'Scene translation changed; read it again');
      const replaced = replacement(translated.content, patch);
      translationEdit = {
        content: replaced.content,
        changed: replaced.content !== translated.content,
        revision: translated.editTarget.expectedRevision,
        matches: replaced.normalizations,
      };
    }
    const changed = content !== current.content;
    let savedRevision = editTarget.expectedRevision;
    let sourceHash = source.hash;
    let savedText = content;
    let storyUiFailures: string[] = [];
    if (changed && current.target === 'original') {
      const compiled = compileEditedSourceText(store, source.id, content);
      storyUiFailures = compiled.failures;
      const saved = store.editSource(source.id, {
        text: compiled.text,
        expectedRevision: editTarget.expectedRevision,
      });
      savedRevision = saved.editRevision ?? 0;
      sourceHash = saved.hash;
      savedText = saved.text;
    } else if (changed && !translationEdit) {
      savedRevision =
        store.editTranslation(
          source.id,
          {
            text: content,
            expectedRevision: editTarget.expectedRevision,
            expectedSourceHash: source.hash,
          },
          options
        ).revision ?? 0;
    }
    let translationRevision: number | undefined;
    if (translationEdit && (changed || translationEdit.changed)) {
      translationRevision =
        store.editTranslation(
          source.id,
          {
            text: translationEdit.content,
            expectedRevision: translationEdit.revision,
            expectedSourceHash: sourceHash,
          },
          options
        ).revision ?? 0;
    }
    return {
      changed: changed || translationEdit?.changed === true,
      target: current.target,
      sourceId: source.id,
      chatId,
      revision: savedRevision,
      sourceHash,
      translationInvalidated: changed && current.target === 'original' && !translationEdit,
      ...(translationRevision !== undefined ? { translationRevision } : {}),
      ...(matches.length ? { matches } : {}),
      ...(storyUiFailures.length ? { storyUiFailures } : {}),
      ...(translationEdit?.matches.length ? { translationMatches: translationEdit.matches } : {}),
      editTarget: {
        ...editTarget,
        expectedRevision: savedRevision,
        expectedSourceHash: sourceHash,
        expectedTextHash: digest(savedText),
      },
      ...(translationEdit
        ? {
            translationEditTarget: {
              chatId,
              sourceId: source.id,
              target: 'translation',
              expectedRevision: translationRevision ?? translationEdit.revision,
              expectedSourceHash: sourceHash,
              expectedTextHash: digest(translationEdit.content),
            },
          }
        : {}),
    };
  };
  return readOnly ? store.readTransaction(body) : store.transaction(body);
}
