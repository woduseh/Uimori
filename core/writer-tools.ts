import { sha256Hex } from './sha256.js';
import { botAssetsEnabled } from './chat-settings.js';
import { collectInlineBotAssets, type InlineBotAssetEntry } from './bot-asset-placement.js';
import { createKnowledgeBrowser } from './knowledge-browse.js';
import {
  ASSET_SEARCH_TOOL_NAME,
  KNOWLEDGE_ITEM_MAX_TOKENS,
  KNOWLEDGE_ITEM_TOKENS,
  KNOWLEDGE_READ_MAX_CHARS,
  KNOWLEDGE_SKILL_TOOLS,
  searchNativeVisualAssets,
  type NativeVisualSearchResultItem,
} from './read-tools.js';
import type { Resource, RunSnapshot, ToolEvent } from './types.js';
import { executeStoryRead, STORY_READ_NAMES } from './story-context.js';
import { countTextTokens, textTokenExcerpt } from './text-tokens.js';
import { isTokenizerProfileId } from './tokenizer-profiles.js';
import { candidateTerms, createCandidateSearch } from './candidate-search.js';
import {
  catalogSummary,
  KNOWLEDGE_READ_MAX_TOKENS,
  KNOWLEDGE_READ_TOKENS,
  roleResources,
  type ReadBudget,
} from './writer-input.js';

export {
  buildMainInput,
  CATALOG_SUMMARY_TOKENS,
  CATALOG_TOKENS,
  collectInlineBotAssets,
  collectRoleResources,
  KNOWLEDGE_ITEM_MAX_TOKENS,
  KNOWLEDGE_ITEM_TOKENS,
  KNOWLEDGE_READ_MAX_CHARS,
  KNOWLEDGE_READ_MAX_TOKENS,
  KNOWLEDGE_READ_TOKENS,
  pinnedSlotSources,
  resolveWriterImagePlacement,
  resourceCatalog,
  roleResources,
  type InlineBotAssetEntry,
  type MainInput,
  type MainReadOptions,
  type ReadBudget,
  type WriterImagePlacement,
} from './writer-input.js';

const ALLOWED_TOOLS = [...KNOWLEDGE_SKILL_TOOLS.map((tool) => tool.name), ASSET_SEARCH_TOOL_NAME];

export const KNOWLEDGE_SEARCH_TOKENS = 12_000;
const KNOWLEDGE_SEARCH_DEFAULT_LIMIT = 20;
const KNOWLEDGE_SEARCH_RELEVANT_DEFAULT_LIMIT = 10;
const KNOWLEDGE_SEARCH_EXCERPT_BEFORE_TOKENS = 20;
const KNOWLEDGE_SEARCH_EXCERPT_TOKENS = 80;
const KNOWLEDGE_SEARCH_START_SNAP_TOKENS = 30;
const knowledgeBrowsers = new WeakMap<
  RunSnapshot,
  Map<string, ReturnType<typeof createKnowledgeBrowser>>
>();

const metadata = ({ text: _text, chatId: _chatId, ...item }: Resource) => item;
const scopedMetadata = (item: Resource, allowedIds: Set<string>) => ({
  ...metadata(item),
  ...(item.relatedIds ? { relatedIds: item.relatedIds.filter((id) => allowedIds.has(id)) } : {}),
});

function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) throw Object.assign(new Error('Run cancelled'), { name: 'AbortError' });
}

function pageNumber(value: unknown, fallback: number, maximum: number) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > maximum)
    return null;
  return value as number;
}

function relevantBodyOffset(text: string, terms: readonly string[]): number | undefined {
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let normalized = '';
  const originalOffsets: number[] = [];
  for (const part of segmenter.segment(text)) {
    const value = part.segment.normalize('NFC').toLowerCase();
    normalized += value;
    for (let i = 0; i < value.length; i++) originalOffsets.push(part.index);
  }
  let earliest = Infinity;
  for (const term of terms) {
    const index = normalized.indexOf(term);
    if (index >= 0) earliest = Math.min(earliest, originalOffsets[index]!);
  }
  return Number.isFinite(earliest) ? earliest : undefined;
}

export type ToolAction = {
  callId: string;
  name: string;
  args: Record<string, unknown>;
};

export type KnowledgeReadResult = {
  source: Pick<Resource, 'id' | 'revision' | 'kind' | 'sourceKind'> & {
    hash: string;
    reference: string;
  };
  range: { start: number; end: number; unit: 'utf16-code-unit' };
  totalChars: number;
  nextOffset: number | null;
  text: string;
};
function readResourceRange(
  resource: Resource,
  offset: number,
  limit: number,
  role: string
): KnowledgeReadResult {
  const end = Math.min(resource.text.length, offset + limit);
  return {
    source: {
      id: resource.id,
      kind: resource.kind,
      ...(role === 'translation' && resource.sourceKind ? { sourceKind: resource.sourceKind } : {}),
      revision: resource.revision,
      hash: sha256Hex(resource.text),
      reference: `resource:${resource.id}@${resource.revision}#chars=${offset}-${end}`,
    },
    range: { start: offset, end, unit: 'utf16-code-unit' },
    totalChars: resource.text.length,
    text: resource.text.slice(offset, end),
    nextOffset: end < resource.text.length ? end : null,
  };
}
export function knowledgeReadResults(event: ToolEvent): KnowledgeReadResult[] {
  if (event.denied || event.name !== 'knowledge.read') return [];
  const data = event.result as { items?: unknown[] };
  if (!Array.isArray(data.items)) return [];
  return data.items.flatMap((item) => {
    const entry = item as { denied?: boolean; read?: KnowledgeReadResult };
    return entry.denied === false && entry.read ? [entry.read] : [];
  });
}

function matchInlineBotAssets(
  catalog: readonly InlineBotAssetEntry[],
  query: string
): InlineBotAssetEntry[] {
  const terms = query.trim().toLocaleLowerCase('en').split(/\s+/u).filter(Boolean);
  if (!terms.length) return [...catalog];
  const searchable = (entry: InlineBotAssetEntry) =>
    `${entry.name ?? ''} ${entry.title ?? ''} ${entry.description ?? ''} ${entry.tag ?? ''}`.toLocaleLowerCase(
      'en'
    );
  const exact = catalog.filter((entry) => {
    const hay = searchable(entry);
    return terms.every((term) => hay.includes(term));
  });
  if (exact.length > 0 || terms.length <= 1) return exact;
  return catalog
    .map((entry, index) => {
      const hay = searchable(entry);
      let score = 0;
      for (const term of terms) if (hay.includes(term)) score++;
      return { entry, score, index };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((item) => item.entry);
}

export function executeTool(
  snapshot: RunSnapshot,
  action: ToolAction,
  signal?: AbortSignal,
  role: 'main' | 'translation' = 'main',
  budget?: ReadBudget,
  offered?: readonly string[]
): ToolEvent {
  checkAbort(signal);
  const profile =
    budget?.tokenizer ??
    (snapshot.contextPlan && 'tokenizer' in snapshot.contextPlan.budget
      ? snapshot.contextPlan.budget.tokenizer
      : undefined) ??
    'openai-o200k';
  const readBudget: ReadBudget = budget ?? { tokens: KNOWLEDGE_READ_TOKENS, tokenizer: profile };
  if ((role === 'main' || role === 'translation') && STORY_READ_NAMES.includes(action.name))
    return executeStoryRead(snapshot, action);
  const denied = (code: string): ToolEvent => ({
    callId: action.callId,
    name: ALLOWED_TOOLS.includes(action.name) ? action.name : 'unapproved',
    args: {},
    result: { code },
    denied: true,
    ...([
      'INVALID_ARGUMENTS',
      'RESOURCE_UNAVAILABLE',
      'TOKEN_LIMIT_TOO_SMALL',
      'TOOL_NOT_ALLOWED',
    ].includes(code)
      ? { errorKind: 'recoverable' as const }
      : {}),
  });
  if (!ALLOWED_TOOLS.includes(action.name)) return denied('TOOL_NOT_ALLOWED');
  const { args } = action;
  if (action.name === ASSET_SEARCH_TOOL_NAME) {
    if (
      role !== 'main' ||
      !botAssetsEnabled(snapshot.settings) ||
      (offered && !offered.includes(ASSET_SEARCH_TOOL_NAME))
    )
      return denied('TOOL_NOT_ALLOWED');
    if (
      Object.keys(args).some((key) => !['query', 'offset', 'limit'].includes(key)) ||
      (args.query !== undefined && (typeof args.query !== 'string' || args.query.length > 200))
    )
      return denied('INVALID_ARGUMENTS');
    const query = typeof args.query === 'string' ? args.query : '';
    const offset = pageNumber(args.offset, 0, Number.MAX_SAFE_INTEGER);
    const limit = pageNumber(args.limit, 20, 50);
    if (offset === null || limit === null || limit === 0) return denied('INVALID_ARGUMENTS');
    if (snapshot.profile?.nativeWork) {
      const externalCatalog = collectInlineBotAssets(snapshot.profile, snapshot.narrative, {
        excludeNativeWork: true,
      });
      if (externalCatalog.length === 0) {
        const result = searchNativeVisualAssets(snapshot, { query, offset, limit });
        return {
          ...action,
          args: { query, offset, limit },
          denied: false,
          result,
        };
      }
      const nativeAll = searchNativeVisualAssets(snapshot, {
        query,
        offset: 0,
        limit: Number.MAX_SAFE_INTEGER,
      });
      const nativeFull =
        query.trim().length > 0
          ? searchNativeVisualAssets(snapshot, {
              query: '',
              offset: 0,
              limit: Number.MAX_SAFE_INTEGER,
            })
          : nativeAll;
      const nativeKeys = new Set<string>();
      for (const item of nativeFull.items) {
        if (item.name) nativeKeys.add(`name:${item.name.toLowerCase()}`);
        if (item.tag) nativeKeys.add(`tag:${item.tag.toLowerCase()}`);
      }
      const dedupedExternal = externalCatalog.filter((entry) => {
        const nameKey = entry.name ? `name:${entry.name.toLowerCase()}` : null;
        const tagKey = entry.tag ? `tag:${entry.tag.toLowerCase()}` : null;
        return !(nameKey && nativeKeys.has(nameKey)) && !(tagKey && nativeKeys.has(tagKey));
      });
      const externalMatches = matchInlineBotAssets(dedupedExternal, query);
      const combinedMatches: (NativeVisualSearchResultItem | InlineBotAssetEntry)[] = [
        ...nativeAll.items,
        ...externalMatches,
      ];
      const items = combinedMatches.slice(offset, offset + limit);
      return {
        ...action,
        args: { query, offset, limit },
        denied: false,
        result: {
          total: nativeAll.total + dedupedExternal.length,
          matched: combinedMatches.length,
          offset,
          limit,
          nextOffset: offset + items.length < combinedMatches.length ? offset + items.length : null,
          items,
        },
      };
    }
    const catalog = collectInlineBotAssets(snapshot.profile, snapshot.narrative);
    const matches = matchInlineBotAssets(catalog, query);
    const items = matches.slice(offset, offset + limit);
    return {
      ...action,
      args: { query, offset, limit },
      denied: false,
      result: {
        total: catalog.length,
        matched: matches.length,
        offset,
        limit,
        nextOffset: offset + items.length < matches.length ? offset + items.length : null,
        items,
      },
    };
  }
  const loreOnly =
    action.name === 'knowledge.search' && offered && !offered.includes('skills.load');
  const resources = () => {
    const all = roleResources(snapshot, role);
    return loreOnly ? all.filter((item) => item.kind !== 'skill') : all;
  };
  if (action.name === 'knowledge.search' && args.mode === 'browse') {
    let browsers = knowledgeBrowsers.get(snapshot);
    if (!browsers) knowledgeBrowsers.set(snapshot, (browsers = new Map()));
    const scopeKey = loreOnly ? `${role}:lore` : role;
    let browse = browsers.get(scopeKey);
    if (!browse) {
      browse = createKnowledgeBrowser(resources(), {
        chatId: snapshot.chatId,
        role,
        tokenizer: profile,
      });
      browsers.set(scopeKey, browse);
    }
    return browse(action);
  }
  const scope = resources();
  const tokenReadSize = (
    text: string,
    offset: number,
    limit: number | undefined,
    tokens: number
  ) => {
    let end = limit === undefined ? text.length : Math.min(text.length, offset + limit);
    if (
      end > offset &&
      end < text.length &&
      /[\uD800-\uDBFF]/u.test(text[end - 1]) &&
      /[\uDC00-\uDFFF]/u.test(text[end])
    )
      end--;
    return textTokenExcerpt(text.slice(offset, end), tokens, { marker: '', profile }).text.length;
  };

  if (action.name === 'knowledge.read') {
    if (
      !Number.isSafeInteger(readBudget.tokens) ||
      readBudget.tokens < KNOWLEDGE_READ_TOKENS ||
      readBudget.tokens > KNOWLEDGE_READ_MAX_TOKENS ||
      !isTokenizerProfileId(readBudget.tokenizer)
    )
      throw new Error('INVALID_KNOWLEDGE_READ_BUDGET');
    if (
      Object.keys(args).some((key) => !['ids', 'offset', 'limit', 'tokenLimit'].includes(key)) ||
      !Array.isArray(args.ids) ||
      args.ids.length < 1 ||
      args.ids.length > 16 ||
      args.ids.some((id) => typeof id !== 'string' || !id || id.length > 200) ||
      new Set(args.ids).size !== args.ids.length
    )
      return denied('INVALID_ARGUMENTS');

    const offset = pageNumber(args.offset, 0, Number.MAX_SAFE_INTEGER);
    const limit =
      args.limit === undefined
        ? undefined
        : pageNumber(args.limit, KNOWLEDGE_READ_MAX_CHARS, KNOWLEDGE_READ_MAX_CHARS);
    const defaultItemTokens =
      readBudget.tokens > KNOWLEDGE_ITEM_TOKENS
        ? Math.min(KNOWLEDGE_ITEM_MAX_TOKENS, readBudget.tokens)
        : KNOWLEDGE_ITEM_TOKENS;
    const tokenLimit = pageNumber(args.tokenLimit, defaultItemTokens, KNOWLEDGE_ITEM_MAX_TOKENS);
    if (offset === null || limit === null || limit === 0 || tokenLimit === null || tokenLimit === 0)
      return denied('INVALID_ARGUMENTS');
    const fits = () => countTextTokens(JSON.stringify(result()), profile) <= readBudget.tokens;

    const resolveEntityResourceId = (rawId: string): string => {
      const narrative = snapshot.narrative;
      if (!narrative) return rawId;
      if (
        narrative.entityResourceAliases &&
        Object.hasOwn(narrative.entityResourceAliases, rawId)
      ) {
        return narrative.entityResourceAliases[rawId]!;
      }
      if (rawId.startsWith('entity:') && narrative.visualEntities?.length) {
        const candidateSlug = rawId.slice('entity:'.length);
        if (candidateSlug && !candidateSlug.includes(':')) {
          const matched = narrative.visualEntities.find((entity) => entity.slug === candidateSlug);
          if (matched) return `entity:${narrative.workId}:${matched.id}`;
        }
      }
      return rawId;
    };

    const ids = args.ids;
    const frozenRanges = readBudget.ranges;
    if (
      frozenRanges &&
      (!Array.isArray(frozenRanges) ||
        !frozenRanges.length ||
        frozenRanges.length > ids.length ||
        frozenRanges.some((end) => end !== null && (!Number.isSafeInteger(end) || end < offset)))
    )
      throw new Error('INVALID_KNOWLEDGE_READ_BUDGET');
    const items: unknown[] = [];
    const result = () => ({
      items,
      total: ids.length,
      nextIndex: items.length < ids.length ? items.length : null,
    });
    for (const id of args.ids) {
      const resolvedId = resolveEntityResourceId(id);
      const resource = scope.find(
        (item) => (item.id === id || item.id === resolvedId) && item.kind === 'lore'
      );
      const entry = (size: number) =>
        !resource
          ? { id, denied: true, error: { code: 'RESOURCE_UNAVAILABLE' } }
          : offset > resource.text.length
            ? { id, denied: true, error: { code: 'INVALID_ARGUMENTS' } }
            : {
                id,
                denied: false,
                read: readResourceRange(
                  resource,
                  offset,
                  size > 0 &&
                    /[\uD800-\uDBFF]/u.test(resource.text[offset + size - 1] ?? '') &&
                    /[\uDC00-\uDFFF]/u.test(resource.text[offset + size] ?? '')
                    ? size - 1
                    : size,
                  role
                ),
              };
      const frozenEnd = frozenRanges?.[items.length];
      if (frozenRanges && items.length === frozenRanges.length) break;
      if (
        frozenRanges &&
        resource &&
        offset <= resource.text.length &&
        (frozenEnd === null ||
          frozenEnd === undefined ||
          frozenEnd > resource.text.length ||
          (limit !== undefined && frozenEnd > offset + limit))
      )
        throw new Error('INVALID_KNOWLEDGE_READ_BUDGET');
      if (frozenRanges && (!resource || offset > resource.text.length) && frozenEnd !== null)
        throw new Error('INVALID_KNOWLEDGE_READ_BUDGET');
      const size = frozenRanges
        ? (frozenEnd ?? offset) - offset
        : resource && offset <= resource.text.length
          ? tokenReadSize(resource.text, offset, limit, tokenLimit)
          : 0;
      if (!frozenRanges && resource && offset < resource.text.length && size === 0)
        return denied('TOKEN_LIMIT_TOO_SMALL');
      items.push(entry(size));
      if (frozenRanges || fits()) continue;
      items.pop();
      if (items.length) break;
      let low = 1;
      let high = size;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        items[0] = entry(middle);
        if (fits()) low = middle;
        else high = middle - 1;
      }
      items[0] = entry(low);
      if (!fits()) return denied('RESULT_METADATA_TOO_LARGE');
      break;
    }
    return {
      ...action,
      args: {
        ids: args.ids,
        offset,
        ...(limit === undefined ? {} : { limit }),
        tokenLimit,
      },
      denied: false,
      result: result(),
      readBudget: {
        ...readBudget,
        ranges: items.map(
          (item) => (item as { read?: KnowledgeReadResult }).read?.range.end ?? null
        ),
      },
    };
  }

  if (
    args.mode !== undefined &&
    (action.name !== 'knowledge.search' || !['search', 'relevant'].includes(args.mode as string))
  )
    return denied('INVALID_ARGUMENTS');
  const search = action.name === 'knowledge.search' || action.name === 'skills.list';
  if (
    Object.keys(args).some(
      (key) =>
        !(
          search
            ? action.name === 'knowledge.search'
              ? ['mode', 'query', 'offset', 'limit']
              : ['query', 'offset', 'limit']
            : ['id', 'offset', 'limit', 'tokenLimit']
        ).includes(key)
    )
  )
    return denied('INVALID_ARGUMENTS');

  if (search) {
    if (args.query !== undefined && (typeof args.query !== 'string' || args.query.length > 512))
      return denied('INVALID_ARGUMENTS');
    const query = typeof args.query === 'string' ? args.query : '';
    const relevant = action.name === 'knowledge.search' && args.mode === 'relevant';
    if (relevant && !query.trim()) return denied('INVALID_ARGUMENTS');
    const offset = pageNumber(args.offset, 0, Number.MAX_SAFE_INTEGER);
    const limit = pageNumber(
      args.limit,
      relevant ? KNOWLEDGE_SEARCH_RELEVANT_DEFAULT_LIMIT : KNOWLEDGE_SEARCH_DEFAULT_LIMIT,
      100
    );
    if (offset === null || limit === null || limit === 0) return denied('INVALID_ARGUMENTS');

    const terms = query.toLocaleLowerCase('en').split(/\s+/u).filter(Boolean);
    let matches = scope.filter((item) => {
      if (action.name === 'skills.list' && item.kind !== 'skill') return false;
      if (relevant) return true;
      if (!terms.length) return true;
      const metadataText = `${item.title} ${item.description}`.toLocaleLowerCase('en');
      const body = item.text.toLocaleLowerCase('en');
      return terms.every((term) => metadataText.includes(term) || body.includes(term));
    });
    const literalTerms = relevant
      ? query.normalize('NFC').toLowerCase().split(/\s+/u).filter(Boolean)
      : [];
    const relevantTerms = relevant ? [...new Set([...candidateTerms(query), ...literalTerms])] : [];
    if (relevant) {
      const byId = new Map(scope.map((item) => [item.id, item]));
      const ids = createCandidateSearch(
        scope.map((item) => ({
          id: item.id,
          title: item.title,
          text: `${item.id} ${item.description} ${item.text}`,
        }))
      ).rankMatched([{ text: query, weight: 1 }]);
      const ranked = new Set(ids);
      for (const item of scope) {
        if (ranked.has(item.id)) continue;
        const searchable = `${item.id} ${item.title} ${item.description} ${item.text}`
          .normalize('NFC')
          .toLowerCase();
        if (literalTerms.every((term) => searchable.includes(term))) ids.push(item.id);
      }
      const exact = query.trim().normalize('NFC').toLowerCase();
      matches = ids
        .map((id) => byId.get(id)!)
        .sort((a, b) => {
          const isExact = (item: Resource) =>
            [item.title, item.id].some(
              (value) => value.trim().normalize('NFC').toLowerCase() === exact
            );
          return Number(isExact(b)) - Number(isExact(a));
        });
    }
    const allowedIds = new Set(scope.map((item) => item.id));
    const patterns =
      action.name === 'knowledge.search'
        ? terms.map((term) => new RegExp(term.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'iu'))
        : [];
    const items: unknown[] = [];
    const result = () => ({
      items,
      total: matches.length,
      nextOffset: offset + items.length < matches.length ? offset + items.length : null,
    });
    for (const item of matches.slice(offset, offset + limit)) {
      const entry: Record<string, unknown> = scopedMetadata(item, allowedIds);
      const nextRead = {
        name: item.kind === 'skill' ? 'skills.load' : 'knowledge.read',
        arguments: {
          ...(item.kind === 'skill' ? { id: item.id } : { ids: [item.id] }),
          offset: 0,
          tokenLimit: KNOWLEDGE_ITEM_TOKENS,
        },
      };
      let index = relevant ? (relevantBodyOffset(item.text, relevantTerms) ?? Infinity) : Infinity;
      for (const pattern of patterns) {
        const found = pattern.exec(item.text);
        if (found) index = Math.min(index, found.index);
      }
      if (Number.isFinite(index)) {
        let start =
          countTextTokens(item.text.slice(0, index), profile) <= KNOWLEDGE_SEARCH_START_SNAP_TOKENS
            ? 0
            : index -
              textTokenExcerpt(item.text.slice(0, index), KNOWLEDGE_SEARCH_EXCERPT_BEFORE_TOKENS, {
                side: 'end',
                marker: '',
                profile,
              }).text.length;
        if (start && /[\uDC00-\uDFFF]/u.test(item.text[start]!)) start--;
        let end =
          start +
          textTokenExcerpt(item.text.slice(start), KNOWLEDGE_SEARCH_EXCERPT_TOKENS, {
            marker: '',
            profile,
          }).text.length;
        if (end < item.text.length && /[\uDC00-\uDFFF]/u.test(item.text[end]!)) end--;
        entry.match = {
          range: { start, end },
          totalChars: item.text.length,
          text: item.text.slice(start, end),
        };
        if (start > 0) {
          nextRead.arguments.offset = start;
          entry.nextRead = nextRead;
        }
      }
      if (
        action.name === 'knowledge.search' &&
        countTextTokens(JSON.stringify({ ...result(), items: [entry] }), profile) >
          KNOWLEDGE_SEARCH_TOKENS
      ) {
        const relatedIds = (entry.relatedIds ?? []) as string[];
        entry.description = catalogSummary(item.description, profile);
        if (relatedIds.length) entry.relatedIds = relatedIds.slice(0, 20);
        entry.metadataPreview = {
          description: {
            totalChars: item.description.length,
            returnedChars: String(entry.description).length,
          },
          relatedIds: { total: relatedIds.length, returned: Math.min(20, relatedIds.length) },
        };
        entry.nextRead = nextRead;
      }
      items.push(entry);
      if (
        action.name === 'knowledge.search' &&
        countTextTokens(JSON.stringify(result()), profile) > KNOWLEDGE_SEARCH_TOKENS
      ) {
        items.pop();
        if (!items.length) return denied('RESULT_METADATA_TOO_LARGE');
        break;
      }
    }
    return {
      ...action,
      args: { ...(relevant ? { mode: 'relevant' } : {}), query, offset, limit },
      denied: false,
      result: result(),
    };
  }

  if (typeof args.id !== 'string' || !args.id || args.id.length > 200)
    return denied('INVALID_ARGUMENTS');
  const resource = scope.find((item) => item.id === args.id && item.kind === 'skill');
  if (!resource) return denied('RESOURCE_UNAVAILABLE');

  const offset = pageNumber(args.offset, 0, resource.text.length);
  const limit =
    args.limit === undefined
      ? undefined
      : pageNumber(args.limit, KNOWLEDGE_READ_MAX_CHARS, KNOWLEDGE_READ_MAX_CHARS);
  const tokenLimit = pageNumber(args.tokenLimit, KNOWLEDGE_ITEM_TOKENS, KNOWLEDGE_ITEM_MAX_TOKENS);
  if (offset === null || limit === null || limit === 0 || tokenLimit === null || tokenLimit === 0)
    return denied('INVALID_ARGUMENTS');
  const size = tokenReadSize(resource.text, offset, limit, tokenLimit);
  if (offset < resource.text.length && size === 0) return denied('TOKEN_LIMIT_TOO_SMALL');
  return {
    ...action,
    args: { id: resource.id, offset, ...(limit === undefined ? {} : { limit }), tokenLimit },
    denied: false,
    result: readResourceRange(resource, offset, size, role),
  };
}
