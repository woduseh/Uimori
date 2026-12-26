import { sha256Hex } from './sha256.js';
import { sceneInContext } from './scene-context.js';
import {
  botAssetsEnabled,
  promptCacheOptimizePromptEnabled,
  webSearchEnabled,
} from './chat-settings.js';
import { resolveMainWebSearchTarget } from './helper-web-search.js';
import { BOT_ASSETS_DISABLED_CONTRACT } from './bot-assets.js';
import {
  collectInlineBotAssets,
  resolveWriterImagePlacement,
  type InlineBotAssetEntry,
  type WriterImagePlacement,
} from './bot-asset-placement.js';
import { createKnowledgeBrowser } from './knowledge-browse.js';
import { hasNativeWorkVisualAssets, NATIVE_VISUAL_SEARCH_TOOL_CONTRACT } from './native-visuals.js';
import {
  ASSET_SEARCH_TOOL_NAME,
  KNOWLEDGE_ITEM_MAX_TOKENS,
  KNOWLEDGE_ITEM_TOKENS,
  KNOWLEDGE_READ_MAX_CHARS,
  KNOWLEDGE_SKILL_TOOLS,
  searchNativeVisualAssets,
  WEB_SEARCH_TOOL_NAME,
  type NativeVisualSearchResultItem,
} from './read-tools.js';
import { readAccess, type ReadFamily, type ReadScope } from './read-access.js';
import {
  activeContextRevisions,
  conversationSummary,
  projectedLogicalHistory,
  selectLogicalHistory,
} from './context-projection.js';
import type { ModelInput, Resource, RunSnapshot, ToolEvent } from './types.js';
import { executeStoryRead, STORY_READ_NAMES } from './story-context.js';
import { visibleStoryHistory } from './narrative-visibility.js';
import { createIndexedEntityCatalogFilter } from './entity-projection.js';
import { validateSourceHistory } from './source-history.js';
import { projectStoryUiText } from '#story-ui';
import {
  compiledPackages,
  packageContextFromCompiled,
  type ResolvedPackage,
} from './package-context.js';
import {
  DEFAULT_LORE_CONTEXT,
  measureLoreText,
  retainsLoreBody,
  type LorePlacement,
} from './lore-context.js';
import { countTextTokens, textTokenExcerpt } from './text-tokens.js';
import { isTokenizerProfileId, type TokenizerProfileId } from './tokenizer-profiles.js';
import { AUTHOR_NOTE_GUIDANCE } from './notes.js';
import { PROMPT_COMPILER_VERSIONS } from './risu-prompt.js';
import { SEMANTIC_PROMPT_IR_VERSION } from './semantic-prompt-ir.js';
import { candidateTerms, createCandidateSearch } from './candidate-search.js';
import { ValidationError } from './validation-error.js';

const ALLOWED_TOOLS = [...KNOWLEDGE_SKILL_TOOLS.map((tool) => tool.name), ASSET_SEARCH_TOOL_NAME];
const MAIN_READ_FAMILIES: readonly ReadFamily[] = ['knowledge', 'skills', 'story'];
export const CATALOG_SUMMARY_TOKENS = 64;
export const CATALOG_TOKENS = 4_800;
export const KNOWLEDGE_READ_TOKENS = 6_000;
export const KNOWLEDGE_READ_MAX_TOKENS = 40_000;
export { KNOWLEDGE_ITEM_MAX_TOKENS, KNOWLEDGE_ITEM_TOKENS, KNOWLEDGE_READ_MAX_CHARS };
export type ReadBudget = {
  tokens: number;
  tokenizer: TokenizerProfileId;
  ranges?: (number | null)[];
};
const metadata = ({ text: _text, chatId: _chatId, ...item }: Resource) => item;
const scopedMetadata = (item: Resource, allowedIds: Set<string>) => ({
  ...metadata(item),
  ...(item.relatedIds ? { relatedIds: item.relatedIds.filter((id) => allowedIds.has(id)) } : {}),
});
const summary = (text: string, profile?: TokenizerProfileId) =>
  textTokenExcerpt(text, CATALOG_SUMMARY_TOKENS, { profile, marker: '…' }).text;
const catalogEntry = (
  item: Resource,
  allowedIds: Set<string>,
  profile?: TokenizerProfileId
): Omit<Resource, 'text' | 'chatId'> => {
  const relatedIds = item.relatedIds?.filter((id) => allowedIds.has(id));
  return {
    id: item.id,
    revision: item.revision,
    kind: item.kind,
    title: item.title,
    description: summary(item.description, profile),
    ...(item.sourceKind ? { sourceKind: item.sourceKind } : {}),
    ...(relatedIds?.length ? { relatedIds } : {}),
  };
};
function rankCatalog(
  resources: readonly Resource[],
  queries: { text: string; weight: number }[],
  mode: 'catalog' | 'hints'
): Resource[] {
  const byId = new Map(resources.map((item) => [item.id, item]));
  if (mode === 'hints') {
    const exact = byId.get(queries[0].text.trim());
    if (exact) return [exact];
  }
  return createCandidateSearch(
    resources.map(({ id, title, description }) => ({
      id,
      title,
      text: mode === 'hints' ? description : `${id} ${description}`,
    }))
  )
    .rankMatched(queries)
    .map((id) => byId.get(id)!);
}
export function resourceCatalog(
  resources: readonly Resource[],
  {
    tokenizer,
    skipOversized = false,
  }: {
    tokenizer?: TokenizerProfileId;
    skipOversized?: boolean;
  } = {}
) {
  const allowedIds = new Set(resources.map((item) => item.id));
  const catalog: MainInput['catalog'] = [];
  for (const resource of resources) {
    const entry = catalogEntry(resource, allowedIds, tokenizer);
    catalog.push(entry);
    if (countTextTokens(JSON.stringify(catalog), tokenizer) > CATALOG_TOKENS) {
      catalog.pop();
      if (skipOversized && countTextTokens(JSON.stringify([entry]), tokenizer) > CATALOG_TOKENS)
        continue;
      break;
    }
  }
  const listed = catalog.length;
  return {
    catalog,
    ...(listed < resources.length
      ? {
          catalogPage: {
            total: resources.length,
            listed,
            remaining: `Use ${[
              ...(resources.some((item) => item.kind !== 'skill') ? ['knowledge.search'] : []),
              ...(resources.some((item) => item.kind === 'skill') ? ['skills.list'] : []),
            ].join(' or ')} to browse remaining entries.`,
          },
        }
      : {}),
  };
}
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
export function roleResources(snapshot: RunSnapshot, role: 'main' | 'translation' = 'main') {
  const packageRole = role === 'translation' ? 'translation' : 'main';
  return collectRoleResources(snapshot, compiledPackages(snapshot, packageRole), {
    narrativeAudience: role === 'main' ? 'writer' : 'reader',
  });
}
export function collectRoleResources(
  snapshot: RunSnapshot,
  packages: readonly ResolvedPackage[],
  options: { narrativeAudience?: 'writer' | 'reader' } = {}
) {
  const resources = snapshot.resources.filter(
    (item) =>
      item.chatId === snapshot.chatId &&
      !(snapshot.profile?.packageAttachments?.length && item.id.startsWith('package:'))
  );
  const ids = new Set(resources.map((item) => item.id));
  for (const pack of packages)
    for (const item of pack.resources)
      if (!ids.has(item.id)) {
        resources.push(item);
        ids.add(item.id);
      }
  const narrativeResources =
    options.narrativeAudience === 'reader'
      ? (snapshot.narrative?.readerVisibleResources ?? snapshot.narrative?.visibleResources ?? [])
      : (snapshot.narrative?.visibleResources ?? []);
  for (const item of narrativeResources)
    if (!ids.has(item.id)) {
      resources.push(item);
      ids.add(item.id);
    }
  return resources;
}
export { collectInlineBotAssets, resolveWriterImagePlacement };
export type { InlineBotAssetEntry, WriterImagePlacement };

export type MainInput = ModelInput & {
  imagePlacement?: {
    owner: 'writer';
    catalog?: InlineBotAssetEntry[];
  };
  contextSummary?: NonNullable<ReturnType<typeof conversationSummary>>;
  pinnedSources?: {
    risuSource?: Resource['risuSource'];
    id: string;
    revision: number;
    kind: string;
    hash: string;
    text: string;
    loreContext?: LorePlacement;
    nativeRisuPosition?: import('./risu-native.js').NativeRisuLorePosition;
  }[];
  notes?: import('./notes.js').AuthorNote[];
  catalogPage?: { total: number; listed: number; remaining: string };
  matchingReferences?: Pick<Resource, 'id' | 'title'>[];
};
export function pinnedSlotSources(
  input: MainInput,
  slot: string
): NonNullable<MainInput['pinnedSources']> {
  const sources = (input.pinnedSources ?? []).filter((item) => !item.nativeRisuPosition);
  if (slot === 'references') return sources;
  if (slot === 'backgroundLore')
    return sources.filter((item) => item.loreContext?.placement !== 'scene');
  if (slot === 'sceneLore')
    return sources.filter((item) => item.loreContext?.placement === 'scene');
  if (slot === 'bot' || slot === 'description')
    return sources.filter((item) => item.kind === 'bot');
  if (slot === 'persona') return sources.filter((item) => item.kind === 'persona');
  if (slot === 'lore' || slot === 'lorebook')
    return sources.filter((item) => !['bot', 'persona', 'instruction'].includes(item.kind));
  return [];
}
export type MainReadOptions = {
  delivery?: 'writer' | 'direct';
  narrativeAudience?: 'writer' | 'reader';
  families?: readonly ReadFamily[];
  sentScenes?: (history: MainInput['history']) => ReadonlySet<string>;
  /** When true, omit entity:* entries already indexed in cached canon <entity_index> from volatile catalog JSON. */
  excludeIndexedEntityCatalog?: boolean;
};
function writerDeliveredReferences(
  snapshot: RunSnapshot,
  packages: readonly ResolvedPackage[],
  resources: readonly Resource[]
): string[] {
  if (snapshot.contextPlan?.status === 'pending') return [];
  const entries = snapshot.loreContext?.entries ?? [];
  const retained = new Set(entries.map((entry) => entry.id));
  return [
    ...packages
      .flatMap((pkg) => pkg.selectedLore)
      .filter((item) => !item.nativeRisuPosition && item.text)
      .map((item) => item.id),
    ...resources
      .filter(
        (resource) =>
          retained.has(resource.id) &&
          retainsLoreBody(entries, { ...resource, hash: sha256Hex(resource.text) })
      )
      .map((resource) => resource.id),
    ...(snapshot.narrative?.loadedResourceIds ?? []),
  ];
}
function mainReadScope(
  snapshot: RunSnapshot,
  input: MainInput,
  packages: readonly ResolvedPackage[],
  resources: readonly Resource[],
  reads: MainReadOptions
): ReadScope {
  const writer = (reads.delivery ?? 'writer') === 'writer';
  const isSemanticIr = snapshot.promptCompilation?.compilerVersion === SEMANTIC_PROMPT_IR_VERSION;
  const pinnedIds = new Set((input.pinnedSources ?? []).map((item) => item.id));
  const retainedIds = writer
    ? writerDeliveredReferences(snapshot, packages, resources).filter((id) => !pinnedIds.has(id))
    : [];
  return {
    references: resources,
    deliveredReferences: new Set([...pinnedIds, ...retainedIds]),
    ...((isSemanticIr || promptCacheOptimizePromptEnabled(snapshot.settings)) && retainedIds.length
      ? { retainedReferences: new Set(retainedIds) }
      : {}),
    scenes: visibleStoryHistory(snapshot),
    deliveredScenes:
      reads.sentScenes?.(input.history) ??
      new Set(
        writer && snapshot.promptCompilation
          ? snapshot.promptCompilation.messages.flatMap((message) =>
              message.role === 'assistant' &&
              message.provenance.origin !== 'prompt' &&
              message.provenance.sourceRevision
                ? [message.provenance.sourceRevision]
                : []
            )
          : input.history.map((entry) => entry.revision)
      ),
  };
}
export function buildMainInput(
  snapshot: RunSnapshot,
  results: readonly ToolEvent[] = [],
  packages?: readonly ResolvedPackage[],
  reads: MainReadOptions = {}
): MainInput {
  if (
    snapshot.promptCompilation &&
    !PROMPT_COMPILER_VERSIONS.has(snapshot.promptCompilation.compilerVersion)
  )
    throw new Error('PROMPT_INVALID_COMPILED');
  packages ??= compiledPackages(snapshot, 'main');
  const resources = collectRoleResources(snapshot, packages, {
    narrativeAudience: reads.narrativeAudience,
  });
  const input: MainInput = {
    role: 'main',
    contract: '',
    task: snapshot.nativeRisuExecution?.request ?? snapshot.request,
    facts: [],
    history: [],
    catalog: [],
    prefetch: [],
    tools: [],
    results: structuredClone([...results]),
  };
  const packageData = packageContextFromCompiled(packages);
  const allowBotAssets = botAssetsEnabled(snapshot.settings);
  const isNativeWork = Boolean(snapshot.profile?.nativeWork || snapshot.narrative?.isNativeWork);
  const nativeHasVisualAssets = snapshot.profile?.nativeWork
    ? hasNativeWorkVisualAssets(snapshot.profile.nativeWork.work)
    : Boolean(snapshot.narrative?.isNativeWork && snapshot.narrative.inlineBotAssets.length > 0);
  if (snapshot.profile && !allowBotAssets) {
    if (snapshot.profile.packages?.length || snapshot.profile.nativeWork)
      input.contract += `\n${BOT_ASSETS_DISABLED_CONTRACT}`;
  } else if (snapshot.profile) {
    // Native Work images are projected per-turn in Zone 5 Turn Frame + static assets.search;
    // NEVER dump the entire Native Work image catalog into staticHost.imagePlacement!
    // Legacy Risu bots (and any legacy Risu module attached to a chat) keep their existing path unchanged.
    const catalog = collectInlineBotAssets(snapshot.profile, snapshot.narrative, {
      excludeNativeWork: isNativeWork,
    });
    if (catalog.length) {
      input.imagePlacement = { owner: 'writer', catalog };
      input.contract +=
        '\nImages are optional. Follow authored image directions and use only existing images from imagePlacement.';
    }
  }
  if (packageData) {
    const pinned = [
      ...packageData.pinned.map((r) => ({
        id: r.id,
        revision: r.revision,
        kind: r.sourceKind ?? r.kind,
        text: r.text,
        ...(r.risuSource ? { risuSource: structuredClone(r.risuSource) } : {}),
        ...(r.loreContext ? { loreContext: structuredClone(r.loreContext) } : {}),
        ...(r.nativeRisuPosition
          ? { nativeRisuPosition: structuredClone(r.nativeRisuPosition) }
          : {}),
      })),
    ].map((r) => ({ ...r, hash: sha256Hex(r.text) }));
    input.pinnedSources = [...(input.pinnedSources ?? []), ...pinned];
    input.facts.push(...pinned.map((r) => r.text));
  }
  if (input.pinnedSources) {
    const seen = new Set<string>();
    input.pinnedSources = input.pinnedSources.filter((item) => {
      const key = `${item.id}@${item.revision}:${item.hash}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const policy =
      snapshot.loreContext?.policy ?? snapshot.profile?.loreContext ?? DEFAULT_LORE_CONTEXT;
    const used = input.pinnedSources.reduce(
      (sum, item) => sum + measureLoreText(item.text, countTextTokens),
      0
    );
    if (used > policy.maxPinnedTokens)
      throw new ValidationError(
        409,
        'LORE_PINNED_BUDGET_EXCEEDED',
        `Pinned sources use ${used} tokens, over the pinned-source limit of ${policy.maxPinnedTokens}; unpin sources or raise the limit.`
      );
    input.facts = input.pinnedSources
      .filter((item) => item.kind !== 'skill')
      .map((item) => item.text);
  }
  const isSemanticIr = snapshot.promptCompilation?.compilerVersion === SEMANTIC_PROMPT_IR_VERSION;
  if (snapshot.story?.notes.length) {
    input.notes = structuredClone(snapshot.story.notes);
  }
  if (isSemanticIr || snapshot.story?.notes.length) {
    input.contract += '\n' + AUTHOR_NOTE_GUIDANCE;
  }
  const validatedHistory = validateSourceHistory({
    chatId: snapshot.chatId,
    history: visibleStoryHistory(snapshot),
  });
  const retainedRevisions = activeContextRevisions(snapshot);
  input.history = validatedHistory
    .filter(
      (entry) =>
        sceneInContext(entry) && (!retainedRevisions || retainedRevisions.has(entry.revision))
    )
    .map(({ revision, text, contentHash }) => ({
      revision,
      text: projectStoryUiText(text),
      contentHash,
    }));
  if (snapshot.contextPlan) {
    input.contextSummary = conversationSummary(snapshot);
  }
  const isWriterDelivery = (reads.delivery ?? 'writer') === 'writer';
  const access = readAccess(
    mainReadScope(snapshot, input, packages, resources, reads),
    reads.families ?? MAIN_READ_FAMILIES,
    { sessionInvariantTools: isSemanticIr && isWriterDelivery }
  );
  input.tools = access.tools;
  if (isWriterDelivery) {
    if (isNativeWork && allowBotAssets && nativeHasVisualAssets) {
      // Static session-invariant tool registration for Native Work: independent of active cast/scene/secrets.
      if (!input.tools.includes(ASSET_SEARCH_TOOL_NAME)) {
        input.tools = [...input.tools, ASSET_SEARCH_TOOL_NAME];
      }
      input.contract += `\n${NATIVE_VISUAL_SEARCH_TOOL_CONTRACT}`;
    } else if (
      input.imagePlacement?.catalog?.length &&
      resolveWriterImagePlacement(snapshot, input)?.onDemand
    ) {
      if (!input.tools.includes(ASSET_SEARCH_TOOL_NAME)) {
        input.tools = [...input.tools, ASSET_SEARCH_TOOL_NAME];
      }
      input.contract +=
        '\nUse assets.search to find exact existing image names or tags before emitting images.';
    }
    if (webSearchEnabled(snapshot.settings) && resolveMainWebSearchTarget(snapshot.profile)) {
      if (!input.tools.includes(WEB_SEARCH_TOOL_NAME)) {
        input.tools = [...input.tools, WEB_SEARCH_TOOL_NAME];
      }
    }
  }
  const stable = promptCacheOptimizePromptEnabled(snapshot.settings);
  const indexedEntityFilter =
    (reads.excludeIndexedEntityCatalog ?? (isSemanticIr && isWriterDelivery))
      ? createIndexedEntityCatalogFilter(snapshot.narrative)
      : null;
  let catalogResources = indexedEntityFilter
    ? access.catalog.filter(indexedEntityFilter)
    : access.catalog;
  if (!stable) {
    const visibleHistory = projectedLogicalHistory(
      snapshot,
      selectLogicalHistory(snapshot, input.history),
      false
    );
    const ranked = rankCatalog(
      catalogResources,
      [
        { text: input.task, weight: 3 },
        ...visibleHistory.slice(-3).map((entry) => ({ text: entry.text, weight: 0.5 })),
        ...(input.contextSummary ? [{ text: input.contextSummary.text, weight: 0.5 }] : []),
      ],
      'catalog'
    );
    const matched = new Set(ranked);
    catalogResources = [...ranked, ...catalogResources.filter((item) => !matched.has(item))];
  }
  const tokenizer =
    snapshot.contextPlan && 'tokenizer' in snapshot.contextPlan.budget
      ? snapshot.contextPlan.budget.tokenizer
      : undefined;
  Object.assign(input, resourceCatalog(catalogResources, { skipOversized: true, tokenizer }));
  if (stable && input.catalogPage && reads.delivery !== 'direct' && input.task.trim()) {
    const listed = new Set(input.catalog.map((item) => item.id));
    const omitted = catalogResources.filter((item) => item.kind === 'lore' && !listed.has(item.id));
    const matches = rankCatalog(omitted, [{ text: input.task, weight: 1 }], 'hints');
    if (matches.length)
      input.matchingReferences = matches.slice(0, 3).map(({ id, title }) => ({
        id,
        title: summary(title, tokenizer),
      }));
  }
  return input;
}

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
        entry.description = summary(item.description, profile);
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
