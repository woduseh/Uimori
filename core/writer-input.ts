import { sha256Hex } from './sha256.js';
import { sceneInContext } from './scene-context.js';
import {
  botAssetsEnabled,
  promptCacheOptimizePromptEnabled,
  webSearchEnabled,
} from './chat-settings.js';
import { resolveMainWebSearchTarget } from './web-search.js';
import { BOT_ASSETS_DISABLED_CONTRACT } from './bot-assets.js';
import {
  collectInlineBotAssets,
  resolveWriterImagePlacement,
  type InlineBotAssetEntry,
  type WriterImagePlacement,
} from './bot-asset-placement.js';
import { hasNativeWorkVisualAssets, NATIVE_VISUAL_SEARCH_TOOL_CONTRACT } from './native-visuals.js';
import {
  ASSET_SEARCH_TOOL_NAME,
  KNOWLEDGE_ITEM_MAX_TOKENS,
  KNOWLEDGE_ITEM_TOKENS,
  KNOWLEDGE_READ_MAX_CHARS,
  WEB_SEARCH_TOOL_NAME,
} from './read-tools.js';
import { readAccess, type ReadFamily, type ReadScope } from './read-access.js';
import {
  activeContextRevisions,
  conversationSummary,
  projectedLogicalHistory,
  selectLogicalHistory,
} from './context-projection.js';
import type { ModelInput, Resource, RunSnapshot, ToolEvent } from './types.js';
import { visibleStoryHistory } from './narrative-visibility.js';
import { createIndexedEntityCatalogFilter } from './entity-index.js';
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
import type { TokenizerProfileId } from './tokenizer-profiles.js';
import { USER_NOTES_GUIDANCE } from './user-notes.js';
import { PROMPT_COMPILER_VERSIONS } from './risu-prompt.js';
import { SEMANTIC_PROMPT_IR_VERSION } from './semantic-prompt-ir.js';
import { createCandidateSearch } from './candidate-search.js';
import { ValidationError } from './validation-error.js';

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

export const catalogSummary = (text: string, profile?: TokenizerProfileId) =>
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
    description: catalogSummary(item.description, profile),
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
  notes?: import('./user-notes.js').UserNote[];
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
    input.contract += '\n' + USER_NOTES_GUIDANCE;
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
        title: catalogSummary(title, tokenizer),
      }));
  }
  return input;
}
