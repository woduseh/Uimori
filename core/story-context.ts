import { visibleStoryHistory } from './narrative-visibility.js';
import { numberedContextScenes, sceneInContext } from './scene-context.js';
import { countTextTokens, textTokenExcerpt } from './text-tokens.js';
import {
  STORY_READ_DEFAULT_TOKENS,
  STORY_READ_MAX_CHARS,
  STORY_READ_MAX_TOKENS,
} from './source-history.js';
import { STORY_READ_TOOLS } from './story-read-tools.js';
import {
  readStorySource,
  searchStorySources,
  sourceHash,
  sourceSceneScope,
} from './source-history.js';
import type { RunSnapshot, ToolEvent } from './types.js';
import type { ToolAction } from './writer-tools.js';

export const STORY_READ_NAMES = STORY_READ_TOOLS.map((tool) => tool.name);
const LIST_PREVIEW_TOKENS = 80;
export const STORY_RESULT_MAX_TOKENS = 24_576;
export const STORY_RESULT_MAX_BYTES = 131_072;
const fits = (value: unknown) => {
  const serialized = JSON.stringify(value);
  return (
    Buffer.byteLength(serialized, 'utf8') <= STORY_RESULT_MAX_BYTES &&
    countTextTokens(serialized) <= STORY_RESULT_MAX_TOKENS
  );
};

function boundedRead<T>(start: number, desiredEnd: number, build: (end: number) => T): T {
  let result = build(desiredEnd);
  if (fits(result)) return result;
  let low = start;
  let high = desiredEnd;
  if (!fits(build(start))) throw new Error('RESULT_METADATA_TOO_LARGE');
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(build(middle))) low = middle;
    else high = middle - 1;
  }
  if (low === start && desiredEnd > start) throw new Error('RESULT_METADATA_TOO_LARGE');
  return build(low);
}

function boundedSearch(
  total: number,
  offset: number,
  candidates: unknown[],
  sceneScope: ReturnType<typeof sourceSceneScope>
) {
  const results: unknown[] = [];
  const result = () => ({
    sceneScope,
    results,
    total,
    nextOffset: offset + results.length < total ? offset + results.length : null,
    ...(results.length < candidates.length ? { diagnostics: ['RESULT_BUDGET_PAGE_LIMIT'] } : {}),
  });
  for (const candidate of candidates) {
    results.push(candidate);
    if (!fits(result())) {
      results.pop();
      break;
    }
  }
  while (results.length && !fits(result())) results.pop();
  if (candidates.length && !results.length) throw new Error('RESULT_METADATA_TOO_LARGE');
  return result();
}

function listStorySources(snapshot: RunSnapshot, scenes: ReturnType<typeof numberedContextScenes>) {
  const compacted = new Set(snapshot.contextPlan?.compacted.map((ref) => ref.revision) ?? []);
  return scenes.map(({ source, sceneNumber }) => ({
    sceneNumber,
    revision: source.revision,
    hash: source.contentHash ?? sourceHash(source.text),
    chars: source.text.length,
    preview: textTokenExcerpt(source.text.replace(/\s+/gu, ' ').trim(), LIST_PREVIEW_TOKENS).text,
    compacted: compacted.has(source.revision),
  }));
}

export function executeStoryRead(snapshot: RunSnapshot, action: ToolAction): ToolEvent {
  const denied = (code: string, recoverable = code === 'INVALID_ARGUMENTS'): ToolEvent => ({
    callId: action.callId,
    name: action.name,
    args: {},
    result: { code },
    denied: true,
    ...(recoverable ? { errorKind: 'recoverable' as const } : {}),
  });
  if (!STORY_READ_NAMES.includes(action.name)) return denied('TOOL_NOT_ALLOWED');

  const scope = { chatId: snapshot.chatId, history: visibleStoryHistory(snapshot) };
  const args = action.args;
  const search = action.name === 'story.search';
  const allowed = search
    ? ['query', 'offset', 'limit']
    : ['sceneNumber', 'offset', 'limit', 'maxTokens'];
  if (Object.keys(args).some((key) => !allowed.includes(key))) return denied('INVALID_ARGUMENTS');

  const offset = args.offset === undefined ? 0 : args.offset;
  const limit = args.limit === undefined ? (search ? 20 : 4096) : args.limit;
  const maxTokens = args.maxTokens === undefined ? STORY_READ_DEFAULT_TOKENS : args.maxTokens;
  if (
    !search &&
    (typeof maxTokens !== 'number' ||
      !Number.isSafeInteger(maxTokens) ||
      maxTokens < 1 ||
      maxTokens > STORY_READ_MAX_TOKENS)
  )
    return denied('INVALID_ARGUMENTS');
  if (
    typeof offset !== 'number' ||
    typeof limit !== 'number' ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > (search ? 100 : STORY_READ_MAX_CHARS)
  )
    return denied('INVALID_ARGUMENTS');

  try {
    if (search) {
      if (args.query !== undefined && (typeof args.query !== 'string' || args.query.length > 512))
        return denied('INVALID_ARGUMENTS');
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      const scenes = numberedContextScenes(scope.history);
      if (!query) {
        const listed = listStorySources(snapshot, scenes.slice(offset, offset + limit));
        return {
          ...action,
          args: { query: '', offset, limit },
          result: boundedSearch(scenes.length, offset, listed, sourceSceneScope(scope)),
          denied: false,
        };
      }

      const numbers = new Map(
        scenes.map(({ source, sceneNumber }) => [source.revision, sceneNumber])
      );
      const found = searchStorySources(
        {
          ...scope,
          history: scenes.map(({ source }) => ({
            ...source,
            requestText:
              source.sceneContext?.requestEnabled !== false
                ? (source.sceneContext?.requestText ?? null)
                : null,
          })),
        },
        { query, offset, limit }
      );
      return {
        ...action,
        args: { query, offset, limit },
        result: boundedSearch(
          found.total,
          offset,
          found.results.map(({ source: { quote: _quote, ...source }, ...item }) => ({
            ...item,
            sceneNumber: numbers.get(source.revision)!,
            source,
          })),
          sourceSceneScope(scope)
        ),
        denied: false,
      };
    }

    if (!Number.isSafeInteger(args.sceneNumber) || (args.sceneNumber as number) < 1)
      return denied('INVALID_ARGUMENTS');
    const numbered = scope.history[(args.sceneNumber as number) - 1];
    if (!numbered || !sceneInContext(numbered)) return denied('RESOURCE_UNAVAILABLE', true);
    if (offset > numbered.text.length) return denied('INVALID_ARGUMENTS');

    const readBudget =
      args.limit === undefined
        ? { maxTokens: maxTokens as number }
        : { limit, ...(args.maxTokens === undefined ? {} : { maxTokens: maxTokens as number }) };
    const page = readStorySource(
      { ...scope, history: scope.history.filter(sceneInContext) },
      {
        revision: numbered.revision,
        offset,
        ...readBudget,
      }
    );
    if (!page.text.length && offset < numbered.text.length) return denied('INVALID_ARGUMENTS');
    const { quote: _quote, ...source } = page.source;
    const sceneScope = sourceSceneScope(scope);
    const result = boundedRead(offset, page.source.end, (candidateEnd) => {
      let end = candidateEnd;
      if (
        end < page.source.end &&
        end > offset &&
        end < numbered.text.length &&
        /[\uD800-\uDBFF]/u.test(numbered.text[end - 1]) &&
        /[\uDC00-\uDFFF]/u.test(numbered.text[end])
      )
        end--;
      return {
        sceneNumber: args.sceneNumber,
        sceneScope,
        text: page.text.slice(0, end - offset),
        source: { ...source, end },
        totalChars: page.totalChars,
        nextOffset: end < page.totalChars ? end : null,
      };
    });
    return {
      ...action,
      args: { sceneNumber: args.sceneNumber, offset, ...readBudget },
      result,
      denied: false,
    };
  } catch {
    return denied('RESOURCE_UNAVAILABLE');
  }
}
