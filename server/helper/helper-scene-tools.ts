import {
  DEFAULT_READ_FIT,
  DEFAULT_TEXT_PAGE_CHARS,
  fitTextPageEnd,
  type HelperReadFit,
} from './helper-read-fit.js';
import { runSceneRegexSearchWorker, type RegexMatchSpan } from './scene-regex-worker.js';
import { splitsSurrogatePair, textPageEnd } from '../../core/text-pages.js';
import { sha256Hex } from '../../core/sha256.js';
import { SOURCE_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import { displayTranslationJob } from '../../core/translation-display.js';
import { latestTranslation, sourceVersions } from '../chat/source-editing.js';
import { HelperToolError } from '../app-errors.js';
import { HttpError, choice, fields, number, record, text } from '../request-validation.js';
import type { Job, Source, Store } from '../store.js';
import { matchHelperText, type HelperTextNormalization } from './helper-resource-editing.js';
import { compileEditedSourceText } from '../story/story-ui-assets.js';
import { setSceneTitle } from '../chat/scene-titles.js';
import { buildSceneTreeResolver } from '../chat/scene-tree.js';
import { isSceneOnActiveBranch } from '../chat/scene-branch-ops.js';

export function helperSceneSource(
  store: Store,
  chatId: string,
  id: string,
  requiredAncestry?: ReadonlySet<string>
) {
  store.chat(chatId);
  let source: Source;
  try {
    source = store.source(id);
  } catch {
    throw new HttpError(404, 'Scene is not in the current chat ancestry');
  }
  if (source.chatId !== chatId) {
    throw new HttpError(404, 'Scene is not in the current chat ancestry');
  }
  if (requiredAncestry && !requiredAncestry.has(id)) {
    throw new HttpError(404, 'Scene is not in the current chat ancestry');
  }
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
    : args.target === undefined
      ? 'original'
      : choice(args.target, ['original', 'translation'], 'scene target');
  const source = knownOwned ? store.source(id) : helperSceneSource(store, chatId, id);
  const current = sourceSnapshot(
    chatId,
    source,
    selected,
    selected === 'translation' ? latestTranslation(store, id, source.hash) : null
  );
  if (!current) throw new HttpError(409, 'Scene has no usable completed translation');
  return current;
}
type SearchSource = Pick<Source, 'id' | 'hash' | 'editRevision'> & { text?: string | null };

function sourceSnapshot<T extends SearchSource>(
  chatId: string,
  source: T,
  selected: 'original' | 'translation',
  latest: Job | null
) {
  const id = source.id;
  const displayed = latest ? displayTranslationJob(source, latest) : undefined;
  const content = selected === 'original' ? source.text : displayed?.result?.text;
  if (typeof content !== 'string') return null;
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
      expectedTextHash: sha256Hex(content),
    },
  };
}

// Match latestTranslation's current-hash preference before falling back to a stale
// revision. JobStore supplies the previous successful result for a failed replacement.
export function sceneTranslations(store: Store, sources: readonly SearchSource[]) {
  const bySource = new Map<string, Job>();
  if (!sources.length) return bySource;
  const ids = store
    .stmt(`WITH targets(id,hash) AS (
      SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?)
    )
    SELECT COALESCE(
      (SELECT j.id FROM jobs j WHERE j.source_revision=t.id AND j.kind='translation'
       AND j.source_hash=t.hash ORDER BY j.revision DESC LIMIT 1),
      (SELECT j.id FROM jobs j WHERE j.source_revision=t.id AND j.kind='translation'
       ORDER BY j.revision DESC LIMIT 1)
    ) AS jobId FROM targets t`)
    .all(JSON.stringify(sources.map(({ id, hash }) => [id, hash])))
    .flatMap((row) => (typeof row.jobId === 'string' ? [row.jobId] : []));
  for (const job of store.jobsBatch(ids, 'reader').values()) bySource.set(job.sourceRevision, job);
  return bySource;
}

export function sceneTranslationState(
  source: { id: string; hash: string },
  latest: Job | undefined
): 'none' | 'current' | 'stale' | 'pending' | 'failed' {
  if (!latest) return 'none';
  if (typeof displayTranslationJob(source, latest)?.result?.text === 'string') return 'current';
  if (latest.sourceHash !== source.hash || latest.status === 'stale') return 'stale';
  return latest.status === 'queued' || latest.status === 'running' ? 'pending' : 'failed';
}
function checkGuards(
  args: Record<string, unknown>,
  expected: { expectedRevision: number; expectedSourceHash: string }
) {
  if (args.expectedRevision !== undefined) {
    const rev = number(args.expectedRevision, 'scene revision', 0);
    if (rev !== expected.expectedRevision)
      throw new HttpError(409, 'Scene changed; read the current scene again');
  }
  if (args.expectedSourceHash !== undefined) {
    const sourceHash = text(args.expectedSourceHash, 'source hash', 64);
    if (sourceHash !== expected.expectedSourceHash)
      throw new HttpError(409, 'Scene changed; read the current scene again');
  }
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
  const textHash = sha256Hex(content);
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

export type HelperSceneToolOptions = {
  schedulePlacement?: boolean;
  onOriginalEdit?: (sourceId: string, hash: string) => void;
};

export type HelperSceneAction = 'read' | 'versions' | 'patch' | 'patch_many' | 'restore';

function prepareSceneSearch(store: Store, chatId: string, args: Record<string, unknown>) {
  fields(args, [
    'includeDisabled',
    'includeBranches',
    'regex',
    'searchHash',
    'sourceId',
    'expectedRevision',
    'expectedSourceHash',
    'target',
    'patterns',
    'context',
    'offset',
    'limit',
    'expectedTextHash',
  ]);
  if (args.regex !== undefined && typeof args.regex !== 'boolean')
    throw new HttpError(400, 'Invalid regex option');
  const regex = args.regex === true;
  const raw = args.patterns;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 32)
    throw new HttpError(400, 'Invalid search patterns');
  const patterns = raw.map((value) => text(value, 'search pattern', 256));
  if (regex) {
    for (const pattern of patterns) {
      try {
        RegExp(pattern, 'gu');
      } catch {
        throw new HelperToolError(
          400,
          'SCENE_REGEX_INVALID_PATTERN',
          `Invalid regex pattern: ${pattern}`
        );
      }
    }
  }
  const context = args.context === undefined ? 80 : number(args.context, 'search context', 0, 500);
  const offset = args.offset === undefined ? 0 : number(args.offset, 'match offset', 0);
  const limit = args.limit === undefined ? 10 : number(args.limit, 'match limit', 1, 100);
  const options = { patterns, regex, context, offset, limit };
  if (args.sourceId !== undefined) {
    if (
      args.searchHash !== undefined ||
      args.includeDisabled !== undefined ||
      args.includeBranches !== undefined
    )
      throw new HttpError(400, 'Chat-wide search parameters require omitted sourceId');
    const current = snapshot(store, chatId, args);
    checkGuards(args, current.editTarget);
    if (
      args.expectedTextHash !== undefined &&
      args.expectedTextHash !== current.editTarget.expectedTextHash
    )
      throw new HttpError(409, 'Scene text changed; restart search');
    return {
      ...options,
      snapshots: [
        {
          ...current,
          activeBranch: isSceneOnActiveBranch(store, chatId, current.source.id),
        },
      ],
      single: current,
      chat: null,
    };
  }

  const target =
    args.target === undefined
      ? 'original'
      : choice(args.target, ['original', 'translation'], 'scene target');
  const includeDisabled = args.includeDisabled === true;
  if (args.includeDisabled !== undefined && typeof args.includeDisabled !== 'boolean')
    throw new HttpError(400, 'Invalid includeDisabled');
  const includeBranches = args.includeBranches === true;
  if (args.includeBranches !== undefined && typeof args.includeBranches !== 'boolean')
    throw new HttpError(400, 'Invalid includeBranches');
  const chat = store.chat(chatId);
  const snapshots: (Pick<ReturnType<typeof snapshot>, 'content' | 'editTarget'> & {
    activeBranch?: boolean;
  })[] = [];
  let unmatchedTranslations = 0;
  const resolver = includeBranches ? buildSceneTreeResolver(store, chatId) : null;
  const ids = resolver
    ? store
        .stmt('SELECT id FROM sources WHERE chat_id=? ORDER BY created_at,id')
        .all(chatId)
        .map((row) => String(row.id))
        .sort((a, b) => resolver(a).readingOrder - resolver(b).readingOrder)
    : store.historyMeta(chat.headRevision).map((entry) => entry.revision);
  const totalCandidateScenes = ids.length;
  // Preserve the traversal order used by searchHash. Translation searches need
  // the original hash, but not a second copy of every original or its layout.
  const sources = store
    .stmt(`SELECT s.id, COALESCE(e.hash,s.hash) AS hash, COALESCE(e.revision,0) AS editRevision,
        ${target === 'original' ? 'COALESCE(e.text,s.text)' : 'NULL'} AS text
      FROM json_each(?) branch CROSS JOIN sources s ON s.id=branch.value
      LEFT JOIN source_edits e ON e.source_id=s.id
        AND e.revision=(SELECT MAX(revision) FROM source_edits WHERE source_id=s.id)
      LEFT JOIN scene_context c ON c.source_id=s.id
      WHERE s.chat_id=? AND (? OR c.scene_enabled IS NOT 0)
      ORDER BY branch.key`)
    .all(JSON.stringify(ids), chatId, Number(includeDisabled)) as SearchSource[];
  const translations = target === 'translation' ? sceneTranslations(store, sources) : null;
  for (const source of sources) {
    const current = sourceSnapshot(chatId, source, target, translations?.get(source.id) ?? null);
    if (current)
      snapshots.push({
        content: current.content,
        editTarget: current.editTarget,
        activeBranch: resolver ? resolver(source.id).activeBranch : true,
      });
    else unmatchedTranslations++;
  }
  const searchHash = sha256Hex(
    JSON.stringify({
      chatHead: chat.headRevision,
      target,
      regex,
      includeDisabled,
      includeBranches,
      patterns,
      scenes: snapshots.map((item) => item.editTarget),
    })
  );
  if (offset > 0 && args.searchHash === undefined)
    throw new HelperToolError(400, 'SCENE_SEARCH_GUARDS_REQUIRED', 'Copy nextSearch or restart');
  if (args.searchHash !== undefined && args.searchHash !== searchHash)
    throw new HttpError(409, 'Scene search changed; restart search');
  return {
    ...options,
    snapshots,
    single: null,
    chat: {
      target,
      includeDisabled,
      includeBranches,
      searchHash,
      excludedScenes: totalCandidateScenes - snapshots.length - unmatchedTranslations,
      unmatchedTranslations,
    },
  };
}

export async function invokeHelperSceneSearch(
  store: Store,
  chatId: string,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<unknown> {
  const { patterns, regex, context, offset, limit, snapshots, single, chat } =
    store.readTransaction(() => prepareSceneSearch(store, chatId, args));
  const matches: Record<string, unknown>[] = [];
  const counts = patterns.map((pattern) => ({ pattern, count: 0 }));
  let totalMatches = 0;
  let matchedScenes = 0;
  // Both scans emit all hits for one scene before moving to the next.
  let lastScene = -1;
  function onMatch(contentIndex: number, patternIndex: number, start: number, end: number) {
    if (contentIndex !== lastScene) {
      lastScene = contentIndex;
      matchedScenes++;
    }
    counts[patternIndex]!.count++;
    totalMatches++;
    if (totalMatches <= offset || matches.length >= limit) return;
    const { content, editTarget, activeBranch } = snapshots[contentIndex]!;
    let beforeStart = Math.max(0, start - context);
    let afterEnd = Math.min(content.length, end + context);
    if (splitsSurrogatePair(content, beforeStart)) beforeStart--;
    if (splitsSurrogatePair(content, afterEnd)) afterEnd++;
    const rawMatch = content.slice(start, end);
    const previewEnd = textPageEnd(rawMatch, 0, 1000);
    matches.push({
      ...(chat
        ? {
            editTarget,
            ...(chat.includeBranches ? { activeBranch: activeBranch === true } : {}),
          }
        : {}),
      patternIndex,
      start,
      end,
      match: rawMatch.slice(0, previewEnd),
      ...(rawMatch.length > previewEnd ? { truncated: true } : {}),
      before: content.slice(beforeStart, start),
      after: content.slice(end, afterEnd),
    });
  }

  if (regex) {
    let spans: RegexMatchSpan[];
    try {
      spans = await runSceneRegexSearchWorker(
        snapshots.map((item) => item.content),
        patterns,
        { signal }
      );
    } catch (error) {
      if (error instanceof Error && error.message === 'SCENE_REGEX_TIMEOUT')
        throw new HelperToolError(
          408,
          'SCENE_REGEX_TIMEOUT',
          'Regex search timed out. Simplify the regex pattern or narrow the search scope.'
        );
      throw error;
    }
    for (const { contentIndex, patternIndex, start, end } of spans)
      onMatch(contentIndex, patternIndex, start, end);
  } else {
    for (const [contentIndex, { content }] of snapshots.entries()) {
      for (const [patternIndex, pattern] of patterns.entries()) {
        for (
          let start = content.indexOf(pattern);
          start !== -1;
          start = content.indexOf(pattern, start + 1)
        )
          onMatch(contentIndex, patternIndex, start, start + pattern.length);
      }
    }
  }

  const nextOffset = offset + matches.length < totalMatches ? offset + matches.length : null;
  const mode = regex ? { regex: true } : {};
  const scope = single
    ? { editTarget: single.editTarget, ...mode, totalLength: single.content.length, counts }
    : {
        chatId,
        target: chat.target,
        ...mode,
        searchHash: chat.searchHash,
        scannedScenes: snapshots.length,
        excludedScenes: chat.excludedScenes,
        unmatchedTranslations: chat.unmatchedTranslations,
        matchedScenes,
      };
  return {
    ...scope,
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
              ...(single ? single.editTarget : { chatId, target: chat.target }),
              patterns,
              ...mode,
              ...(chat
                ? {
                    includeDisabled: chat.includeDisabled,
                    ...(chat.includeBranches ? { includeBranches: true } : {}),
                  }
                : {}),
              context,
              ...(chat ? { searchHash: chat.searchHash } : {}),
              offset: nextOffset,
              limit,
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
  const readOnly = action === 'read' || action === 'versions';
  const body = () => {
    const original = action === 'versions' || action === 'restore';
    const common = ['sourceId', 'expectedRevision', 'expectedSourceHash'];
    if (action === 'read')
      fields(args, [...common, 'sourceIds', 'target', 'offset', 'limit', 'expectedTextHash']);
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
        helperSceneSource(store, chatId, sid);
        const currentItem = snapshot(store, chatId, { sourceId: sid, target }, false, true);
        const head = {
          chatId,
          activeBranch: ancestry.has(sid),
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
    const activeBranch = isSceneOnActiveBranch(store, chatId, source.id);
    if (action === 'read') {
      const head = {
        chatId,
        activeBranch,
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
    checkGuards(args, editTarget);
    if (
      args.expectedTextHash !== undefined &&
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
      checkGuards(patch, translated.editTarget);
      if (
        patch.expectedTextHash !== undefined &&
        patch.expectedTextHash !== translated.editTarget.expectedTextHash
      )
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
      if (saved.hash !== source.hash) options.onOriginalEdit?.(source.id, saved.hash);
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
      activeBranch,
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
        expectedTextHash: sha256Hex(savedText),
      },
      ...(translationEdit
        ? {
            translationEditTarget: {
              chatId,
              sourceId: source.id,
              target: 'translation',
              expectedRevision: translationRevision ?? translationEdit.revision,
              expectedSourceHash: sourceHash,
              expectedTextHash: sha256Hex(translationEdit.content),
            },
          }
        : {}),
    };
  };
  return readOnly ? store.readTransaction(body) : store.transaction(body);
}

export function appendHelperScene(
  store: Store,
  chatId: string,
  args: Record<string, unknown>,
  options: HelperSceneToolOptions = {}
) {
  fields(args, [
    'text',
    'requestText',
    'translationText',
    'parentRevision',
    'advanceHead',
    'isOpening',
    'title',
    'expectedHeadRevision',
  ]);
  const rawText = text(args.text, 'scene text', SOURCE_TEXT_MAX_CHARS);
  if (!rawText.trim()) throw new HttpError(400, 'Scene text must not be blank');
  const requestText =
    args.requestText === undefined || args.requestText === null
      ? args.requestText
      : text(args.requestText, 'request text', SOURCE_TEXT_MAX_CHARS, true);
  const parentRevision =
    args.parentRevision === undefined || args.parentRevision === null
      ? (args.parentRevision as null | undefined)
      : text(args.parentRevision, 'parent revision', 100);
  if (args.advanceHead !== undefined && typeof args.advanceHead !== 'boolean')
    throw new HttpError(400, 'Invalid advanceHead option');
  const advanceHead = typeof args.advanceHead === 'boolean' ? args.advanceHead : undefined;
  if (args.isOpening !== undefined && typeof args.isOpening !== 'boolean')
    throw new HttpError(400, 'Invalid isOpening option');
  const isOpening = typeof args.isOpening === 'boolean' ? args.isOpening : undefined;
  const title =
    args.title === undefined || args.title === null ? args.title : text(args.title, 'title', 200);
  const translationText =
    args.translationText === undefined
      ? undefined
      : text(args.translationText, 'translation text', SOURCE_TEXT_MAX_CHARS);

  return store.transaction(() => {
    const chat = store.writableChat(chatId);
    if (args.expectedHeadRevision !== undefined && args.expectedHeadRevision !== chat.headRevision)
      throw new HttpError(409, 'Chat head changed; read current head again');
    let created = store.sources.createStandaloneInTransaction(chatId, {
      text: rawText,
      ...(requestText !== undefined ? { requestText } : {}),
      ...(parentRevision !== undefined ? { parentRevision } : {}),
      ...(advanceHead !== undefined ? { advanceHead } : {}),
      ...(isOpening !== undefined ? { isOpening } : {}),
    });
    const compiled = compileEditedSourceText(store, created.id, rawText);
    if (compiled.text !== rawText) {
      const nextHash = sha256Hex(compiled.text);
      store
        .stmt('UPDATE sources SET text=?, hash=? WHERE id=?')
        .run(compiled.text, nextHash, created.id);
      created = store.source(created.id);
    }
    if (typeof title === 'string' && title.trim().length > 0) {
      setSceneTitle(store, created.id, { title: title.trim(), expectedTitle: '' });
    }
    let translationRevision: number | undefined;
    if (typeof translationText === 'string' && translationText.trim().length > 0) {
      translationRevision =
        store.editTranslation(
          created.id,
          { text: translationText, expectedSourceHash: created.hash },
          options
        ).revision ?? 0;
    }
    return {
      changed: true,
      standalone: true,
      chatId,
      sourceId: created.id,
      parentRevision: created.parentRevision,
      headRevision: store.chat(chatId).headRevision,
      sourceHash: created.hash,
      ...(compiled.failures.length ? { storyUiFailures: compiled.failures } : {}),
      ...(translationRevision !== undefined ? { translationRevision } : {}),
      editTarget: {
        chatId,
        sourceId: created.id,
        target: 'original' as const,
        expectedRevision: 0,
        expectedSourceHash: created.hash,
        expectedTextHash: sha256Hex(created.text),
      },
    };
  });
}
