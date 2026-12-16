import { sceneInContext } from '../../core/scene-context.js';
import {
  computeDurableCardPolicyHash,
  isStoryGuideCardEligible,
  projectVisibleLogicalHistory,
  resolveVisibleHistoryBasis,
  visibleStoryHistory,
  type ProjectedScene,
} from '../../core/narrative-visibility.js';
import { sha256Hex } from '../../core/sha256.js';
import { createHash } from 'node:crypto';
import { contextBudgetForModel } from '../../core/context-budget.js';
import { generationFromModel, modelCapability } from '../../core/model-capabilities.js';
import { modelRequestFields } from '../../core/model-request-fields.js';
import {
  boundedWebSearch,
  storyGuideWebSearchCapability,
  type ProviderWebSearch,
} from '../../core/helper-web-search.js';
import { isGeminiProtocol, type ModelSnapshot, modelTimeoutMs } from '../../core/product.js';
import { AUTHOR_NOTE_GUIDANCE, modelAuthorNotes } from '../../core/notes.js';
import { buildMainInput, executeTool, type MainInput } from '../../core/provider.js';
import { MAIN_READ_TOOLS } from '../../core/read-tools.js';
import { CATALOG_READ_GUIDANCE } from '../../core/read-access.js';
import {
  matchCachedCharacterCards,
  renderCharacterCardsBrief,
  type StoryGuideBrief,
} from '../../core/story-guide.js';
import { countTextTokens, textTokenExcerpt } from '../../core/text-tokens.js';
import type { TokenizerProfileId } from '../../core/tokenizer-profiles.js';
import {
  executeProvider,
  transportConnection,
  type Json,
  type ProviderRequest,
  type ProviderResult,
  type ProviderTool,
} from '../../core/transport.js';
import { emptyUsage, type RunSnapshot, type ToolEvent, type Usage } from '../../core/types.js';
import { measureMainContext } from './context-planning.js';
import type { MainHooks } from '../execution/model-runner.js';
import { nativeCharacterExamples } from '../library/native-prompt-slots.js';

const GUIDE_OUTPUT_TOKENS = 16_384;
const GUIDE_RESERVE_TOKENS = 6_144;
const MAX_GUIDE_TOOL_ROUNDS = 8;
const MAX_WEB_SEARCH_SUBCALLS = 8;
const MAX_SEARCH_QUERY_CHARS = 500;
const MAX_SEARCH_SUMMARY_TOKENS = 6_000;

export const STORY_GUIDE_WEB_SEARCH_TOOL: ProviderTool = {
  name: 'web.search',
  description:
    'Search public web sources for original-work facts, character profiles, speech traits, relationships, and canon details within the spoiler boundary. Use whichever language yields the best official, primary, or wiki results (such as the original work language like Japanese or English, or Korean). Keep queries short and public; never quote private story, chat, card, or author-note text.',
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description:
          'Short public search query in the most effective language (e.g. original work language, English, or Korean).',
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
};

const SUB_SEARCH_CONTRACT = [
  'Use Google Search to gather accurate public facts for the query.',
  'Answer concisely with concrete facts, names, dates, speech/personality traits, and relationships.',
  'Use the language most natural for accurate factual notes; do not paste raw URLs into the answer because sources are tracked separately.',
].join('\n');

const GUIDE_SEARCH_CONTRACT = [
  'Web search is available for verifying public facts about the named work and edition within the spoiler boundary (never quote private story, chat, card, or author-note text in queries).',
  'Search in whichever language yields the strongest official, primary, or wiki results — such as the original work language (e.g. Japanese, English, Chinese) or whatever language is most effective — while writing the final brief in the requested/story language.',
  'Skip web search when cached character cards, supplied reference material, or existing context already cover what this scene needs; search only for missing, uncertain, or newly introduced details.',
  'Do not paste raw URLs into the brief text; sources are tracked separately.',
].join('\n');

const GUIDE_CONTRACT = `Prepare a focused, practical scene brief for the author and writer in the requested language (or the story language, defaulting to Korean). Clearly separate original-work facts, current-branch state, and scene-relevant notes or suggestions, focusing on details that actually affect this scene.
Cover relevant character speech register (honoric/casual level, pronouns, tone, mannerisms), relationships, and canon edition boundaries without mixing media-mix editions.
Stay strictly within the configured work, edition, and spoiler boundary; label uncertain memory clearly, distinguish reader knowledge from character knowledge, and respect original characters, branch divergences, and player agency without forcing canon railroading.
When cachedCharacterCards are supplied, reuse verified character details already covered there rather than repeating redundant lookup, and focus on missing details, newly introduced characters, or scene-specific canon context.
${AUTHOR_NOTE_GUIDANCE}`;

const GUIDE_READ_CONTRACT =
  'Use supplied material first, and call local read tools when a missing passage matters.';
const asJson = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;

export type StoryGuideHooks = Pick<
  MainHooks,
  | 'signal'
  | 'authorize'
  | 'resolveCredential'
  | 'executeCodex'
  | 'timeoutMs'
  | 'onAttemptStart'
  | 'onAttemptFinish'
  | 'onToolDiagnostic'
  | 'onToolStart'
  | 'initialUsage'
>;
export type StoryGuideOptions = {
  cachedBrief?: StoryGuideBrief | null;
  runId?: string;
  reserveCalls?: number;
  origin?: 'preview' | 'run';
  allowPreviewReuse?: boolean;
};
export type StoryGuideResult = {
  brief: StoryGuideBrief | null;
  usage: Usage;
  error: string | null;
  cached: boolean;
};
export class StoryGuideCancelledError extends Error {
  readonly usage: Usage;
  constructor(usage: Usage) {
    super('STORY_GUIDE_CANCELLED');
    this.usage = usage;
    this.name = 'AbortError';
  }
}

export function storyGuideReservedTokens(snapshot: RunSnapshot): number {
  if (!snapshot.storyGuide?.config.enabled) return 0;
  const limit =
    snapshot.contextPlan?.budget.inputTokenLimit ??
    (snapshot.profile?.models.main
      ? contextBudgetForModel(snapshot.profile.models.main).inputTokenLimit
      : undefined);
  return limit ? Math.min(GUIDE_RESERVE_TOKENS, Math.floor(limit * 0.15)) : GUIDE_RESERVE_TOKENS;
}

export function truncateStoryGuideBrief(
  text: string,
  maxTokens: number,
  tokenizer?: TokenizerProfileId
): string {
  const trimmed = text.trim();
  if (!trimmed || countTextTokens(trimmed, tokenizer) <= maxTokens) return trimmed;
  const marker = '\n\n…';
  const excerpt = textTokenExcerpt(trimmed, maxTokens, { profile: tokenizer, marker });
  if (!excerpt.truncated) return excerpt.text;
  const body = excerpt.text.endsWith(marker) ? excerpt.text.slice(0, -marker.length) : excerpt.text;
  const minParagraph = Math.floor(body.length * 0.5);
  const paragraphBreak = body.lastIndexOf('\n\n');
  if (paragraphBreak >= minParagraph) return `${body.slice(0, paragraphBreak).trimEnd()}${marker}`;
  const lineBreak = body.lastIndexOf('\n');
  if (lineBreak >= minParagraph) return `${body.slice(0, lineBreak).trimEnd()}${marker}`;
  const minWord = Math.floor(body.length * 0.7);
  const spaceBreak = Math.max(body.lastIndexOf(' '), body.lastIndexOf('\t'));
  if (spaceBreak >= minWord) return `${body.slice(0, spaceBreak).trimEnd()}…`;
  return `${body.trimEnd()}…`;
}

function guideHistory(snapshot: RunSnapshot, kept: MainInput['history']) {
  const revisions = new Set(kept.map((entry) => entry.revision));
  const raw = (
    snapshot.nativeRisuExecution?.history ??
    snapshot.logicalHistory ??
    kept.map((entry) => ({
      role: 'assistant' as const,
      text: entry.text,
      sourceRevision: entry.revision,
      sourceHash: entry.contentHash,
    }))
  )
    .filter((message) => !('current' in message && message.current))
    .filter((message) => !message.sourceRevision || revisions.has(message.sourceRevision))
    .map(({ role, text, sourceRevision, sourceHash }) => ({
      role,
      text,
      ...(sourceRevision ? { sourceRevision } : {}),
      ...(sourceHash ? { sourceHash } : {}),
    }));
  return projectVisibleLogicalHistory(snapshot, raw);
}

export function resolveStoryGuideModel(snapshot: RunSnapshot): ModelSnapshot | undefined {
  const profile = snapshot.profile;
  if (!profile) return undefined;
  const searchEnabled = snapshot.storyGuide?.config.webSearch === true;
  const candidates = [profile.scriptModel, profile.contextModel, profile.models.main];
  if (searchEnabled) {
    for (const candidate of candidates) {
      if (candidate && storyGuideWebSearchCapability(candidate.connection.protocol).supported)
        return candidate;
    }
    return profile.models.main;
  }
  return candidates.find((candidate): candidate is ModelSnapshot => Boolean(candidate));
}

function storyGuideWebSearchSubRequest(target: ModelSnapshot, query: string): ProviderRequest {
  const cap = modelCapability(target.connection.protocol, target.modelId);
  const baseGeneration = generationFromModel(target);
  return {
    role: 'main',
    webSearch: true,
    ...modelRequestFields(target),
    stable: {
      contract: SUB_SEARCH_CONTRACT,
      tools: [],
    },
    generation: {
      ...baseGeneration,
      maxOutputTokens: Math.min(cap?.maxOutputTokens ?? 16_384, 16_384),
      ...(cap?.thinkingLevels?.includes('MEDIUM')
        ? { thinkingLevel: 'MEDIUM' as const }
        : cap?.thinkingLevels?.includes('LOW')
          ? { thinkingLevel: 'LOW' as const }
          : {}),
    },
    contextBudget: contextBudgetForModel(target),
    input: {
      task: query,
      controls: { purpose: 'story-guide', inlineCitations: false },
    },
  };
}

function effectiveGuideVisibleHistory(snapshot: RunSnapshot): readonly ProjectedScene[] {
  if (snapshot.narrative?.visibleHistory) return snapshot.narrative.visibleHistory;
  return snapshot.history.map((entry) =>
    sceneInContext(entry)
      ? {
          kind: 'verbatim' as const,
          sourceId: entry.revision,
          sourceHash: entry.contentHash ?? sha256Hex(entry.text),
          text: entry.text,
        }
      : { kind: 'omitted' as const, sourceId: entry.revision }
  );
}

function guideRequest(
  snapshot: RunSnapshot,
  target: ModelSnapshot,
  reads: boolean,
  allowSearchTool: boolean
): { request: ProviderRequest; useSearchTool: boolean } {
  const search = snapshot.storyGuide!.config.webSearch === true;
  const gemini = isGeminiProtocol(target.connection.protocol);
  const buildInput = (withLocalReads: boolean) =>
    buildMainInput(snapshot, [], undefined, {
      delivery: 'direct',
      narrativeAudience: 'story-guide',
      excludeIndexedEntityCatalog: false,
      families: withLocalReads ? ['knowledge', 'story'] : [],
      sentScenes: (kept) =>
        new Set(
          guideHistory(snapshot, kept).flatMap((message) =>
            message.role === 'assistant' && message.sourceRevision ? [message.sourceRevision] : []
          )
        ),
    });
  const probe = buildInput(reads && !(search && !allowSearchTool && gemini));
  const probedLocalTools = MAIN_READ_TOOLS.filter((tool) => probe.tools.includes(tool.name));
  const policyHash =
    snapshot.narrative?.storyGuideVisibilityKey ?? snapshot.narrativeReceipt?.visibilityKey;
  const guidePolicyKey =
    snapshot.narrative?.storyGuidePolicyKey ?? snapshot.narrativeReceipt?.policyKey;
  const cardPolicyHash = guidePolicyKey
    ? computeDurableCardPolicyHash(guidePolicyKey, snapshot.narrative?.visibleHistory)
    : policyHash;
  const effectiveVisibleHistory = effectiveGuideVisibleHistory(snapshot);
  const rawCards = snapshot.storyGuide?.cards ?? [];
  const eligibleCards = rawCards.filter((card) =>
    isStoryGuideCardEligible(card, cardPolicyHash, effectiveVisibleHistory)
  );
  const hasCachedCards = eligibleCards.length > 0;
  const useSearchTool =
    search && allowSearchTool && gemini && (probedLocalTools.length > 0 || hasCachedCards);
  const nativeSearch = search && !useSearchTool;
  const input = nativeSearch && gemini && probedLocalTools.length > 0 ? buildInput(false) : probe;
  const localTools = MAIN_READ_TOOLS.filter((tool) => input.tools.includes(tool.name));
  const tools = useSearchTool ? [...localTools, STORY_GUIDE_WEB_SEARCH_TOOL] : localTools;
  const characterExamples = nativeCharacterExamples(snapshot);
  const history = guideHistory(snapshot, input.history);
  return {
    useSearchTool,
    request: {
      role: 'main',
      ...(nativeSearch ? { webSearch: true } : {}),
      ...modelRequestFields(target),
      stable: {
        contract: [
          GUIDE_CONTRACT,
          ...(search ? [GUIDE_SEARCH_CONTRACT] : []),
          ...(localTools.length ? [GUIDE_READ_CONTRACT] : []),
          ...(input.tools.includes('knowledge.read') ? [CATALOG_READ_GUIDANCE] : []),
        ].join('\n'),
        tools: structuredClone(tools),
      },
      generation: generationFromModel(target),
      contextBudget: contextBudgetForModel(target),
      input: {
        task: 'Prepare a guide to the original work and its characters for the current writing request.',
        controls: { purpose: 'story-guide', inlineCitations: false },
        source: asJson({
          config: snapshot.storyGuide!.config,
          configRevision: snapshot.storyGuide!.revision,
          parentRevision: snapshot.parentRevision,
          ...(policyHash ? { policyHash } : {}),
          request: input.task,
          history,
          contextSummary: input.contextSummary ?? null,
          pinnedSources: input.pinnedSources ?? [],
          ...(characterExamples ? { characterExamples } : {}),
          ...(eligibleCards.length ? { cachedCharacterCards: eligibleCards } : {}),
          ...(snapshot.profile?.authorNote
            ? {
                risuAuthorNote: {
                  kind: 'risu-author-note',
                  source: { chatId: snapshot.chatId },
                  text: snapshot.profile.authorNote,
                },
              }
            : {}),
          notes: modelAuthorNotes(input.notes ?? []),
          catalogPage: input.catalogPage ?? null,
        }),
        catalog: asJson(input.catalog),
        results: [],
      },
    },
  };
}

function fingerprint(target: ModelSnapshot, request: ProviderRequest): string {
  const { pricingSnapshot: _pricing, ...consumed } = request;
  return createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        connection: transportConnection(target.connection),
        request: consumed,
      })
    )
    .digest('hex');
}

function sourceHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

export function applyStoryGuide(snapshot: RunSnapshot, result: StoryGuideResult): RunSnapshot {
  if (!snapshot.storyGuide) return snapshot;
  const fixed = { ...snapshot, storyGuide: { ...snapshot.storyGuide } };
  if (snapshot.contextPlan) fixed.contextPlan = { ...snapshot.contextPlan };
  delete fixed.storyGuide.brief;
  delete fixed.storyGuide.error;
  if (result.brief) fixed.storyGuide.brief = structuredClone(result.brief);
  if (result.error) fixed.storyGuide.error = result.error;
  delete fixed.promptCompilation;
  const measured = measureMainContext(fixed);
  const budget = fixed.contextPlan?.budget ?? contextBudgetForModel(fixed.profile!.models.main!);
  const limit = budget.inputTokenLimit;
  if (result.brief && measured.estimatedInputTokens > limit) {
    const tokenizer = budget.estimator === 'model-local-v1' ? budget.tokenizer : undefined;
    const measureBriefTokens = (maxTokens: number) => {
      const trimmedText = truncateStoryGuideBrief(result.brief!.text, maxTokens, tokenizer);
      if (!trimmedText) return null;
      const candidate = {
        ...fixed,
        storyGuide: {
          ...fixed.storyGuide,
          brief: { ...structuredClone(result.brief!), text: trimmedText },
        },
      };
      delete candidate.promptCompilation;
      const checked = measureMainContext(candidate);
      return checked.estimatedInputTokens <= limit ? checked : null;
    };
    const minTokens = 512;
    let best = measureBriefTokens(minTokens);
    if (best) {
      let lo = minTokens;
      let hi = Math.min(countTextTokens(result.brief.text, tokenizer), limit);
      while (hi - lo > 64) {
        const mid = Math.floor((lo + hi) / 2);
        const fitted = measureBriefTokens(mid);
        if (fitted) {
          best = fitted;
          lo = mid;
        } else {
          hi = mid - 1;
        }
      }
      if (best.snapshot.contextPlan)
        best.snapshot.contextPlan.estimatedInputTokens = best.estimatedInputTokens;
      return best.snapshot;
    }
    delete fixed.storyGuide.brief;
    fixed.storyGuide.error = 'STORY_GUIDE_WRITER_CONTEXT_TOO_LARGE';
    return measureMainContext(fixed).snapshot;
  }
  if (measured.snapshot.contextPlan)
    measured.snapshot.contextPlan.estimatedInputTokens = measured.estimatedInputTokens;
  return measured.snapshot;
}

export async function prepareStoryGuide(
  snapshot: RunSnapshot,
  hooks: StoryGuideHooks,
  options: StoryGuideOptions = {}
): Promise<StoryGuideResult> {
  const usage = emptyUsage();
  const origin = options.origin ?? 'run';
  const sceneControls = snapshot.history.flatMap(({ revision, sceneContext }) =>
    sceneContext?.revision ? [[revision, sceneContext.revision]] : []
  );
  const sceneContextKey = sceneControls.length
    ? createHash('sha256').update(JSON.stringify(sceneControls)).digest('hex')
    : undefined;
  const policyHash =
    snapshot.narrative?.storyGuideVisibilityKey ?? snapshot.narrativeReceipt?.visibilityKey;
  const guidePolicyKey =
    snapshot.narrative?.storyGuidePolicyKey ?? snapshot.narrativeReceipt?.policyKey;
  const cardPolicyHash = guidePolicyKey
    ? computeDurableCardPolicyHash(guidePolicyKey, snapshot.narrative?.visibleHistory)
    : policyHash;
  const effectiveVisibleHistory = effectiveGuideVisibleHistory(snapshot);
  const cardBasis = resolveVisibleHistoryBasis(effectiveVisibleHistory);
  const finish = (
    error: string | null,
    brief: StoryGuideBrief | null = null,
    cached = false
  ): StoryGuideResult => ({
    brief: brief
      ? {
          ...brief,
          ...(origin === 'preview' && sceneContextKey ? { sceneContextKey } : {}),
          ...(policyHash ? { policyHash } : {}),
          ...(cardPolicyHash ? { cardPolicyHash } : {}),
          ...(cardBasis ? { cardBasis } : {}),
        }
      : null,
    usage: structuredClone(usage),
    error,
    cached,
  });
  const checkAbort = () => {
    if (hooks.signal.aborted) throw new StoryGuideCancelledError(structuredClone(usage));
  };
  checkAbort();
  if (!snapshot.storyGuide?.config.enabled) return finish(null);
  const target = resolveStoryGuideModel(snapshot);
  if (!target) return finish('STORY_GUIDE_MODEL_REQUIRED');
  const searchEnabled = snapshot.storyGuide.config.webSearch === true;
  if (searchEnabled && !storyGuideWebSearchCapability(target.connection.protocol).supported)
    return finish('STORY_GUIDE_WEB_SEARCH_UNSUPPORTED');
  const availableCalls =
    snapshot.settings.maxCalls -
    (hooks.initialUsage?.modelCalls ?? 0) -
    (options.reserveCalls ?? 0);
  const allowSearchTool =
    searchEnabled && isGeminiProtocol(target.connection.protocol) && availableCalls >= 3;
  let request: ProviderRequest;
  let useSearchTool = false;
  let initialFingerprint: string;
  try {
    const built = guideRequest(snapshot, target, true, allowSearchTool);
    request = built.request;
    useSearchTool = built.useSearchTool;
    initialFingerprint = fingerprint(target, request);
    if (availableCalls < 2) {
      const reduced = guideRequest(snapshot, target, false, false);
      request = reduced.request;
      useSearchTool = reduced.useSearchTool;
    }
  } catch {
    return finish('STORY_GUIDE_INPUT_UNAVAILABLE');
  }
  const cached = options.cachedBrief;
  if (
    options.allowPreviewReuse !== false &&
    cached?.origin === 'preview' &&
    cached.sceneContextKey === sceneContextKey &&
    cached.policyHash === policyHash &&
    cached.parentRevision === snapshot.parentRevision &&
    cached.configRevision === snapshot.storyGuide.revision
  ) {
    return finish(
      null,
      {
        ...structuredClone(cached),
        origin,
        ...(options.runId ? { runId: options.runId } : {}),
      },
      true
    );
  }
  const cachedCards = snapshot.storyGuide.cards ?? [];
  const eligibleCards = cachedCards.filter((card) =>
    isStoryGuideCardEligible(card, cardPolicyHash, effectiveVisibleHistory)
  );
  if (
    options.allowPreviewReuse !== false &&
    eligibleCards.length > 0 &&
    !snapshot.storyGuide.config.followCanon &&
    !searchEnabled
  ) {
    const recentText = [
      snapshot.request,
      ...visibleStoryHistory(snapshot)
        .filter(sceneInContext)
        .slice(-2)
        .map((entry) => entry.text),
    ].join('\n');
    const matched = matchCachedCharacterCards(eligibleCards, recentText);
    if (matched.length > 0) {
      return finish(
        null,
        {
          fingerprint: initialFingerprint,
          text: renderCharacterCardsBrief(matched, snapshot.storyGuide.config),
          createdAt: new Date().toISOString(),
          parentRevision: snapshot.parentRevision,
          configRevision: snapshot.storyGuide.revision,
          ...(policyHash ? { policyHash } : {}),
          origin,
          ...(options.runId ? { runId: options.runId } : {}),
          modelTitle: '캐시된 캐해 카드',
        },
        true
      );
    }
  }
  if (
    !searchEnabled &&
    cached?.fingerprint === initialFingerprint &&
    cached.policyHash === policyHash &&
    cached.origin !== 'preview' &&
    cached.configRevision === snapshot.storyGuide.revision
  )
    return finish(
      null,
      {
        ...structuredClone(cached),
        origin,
        ...(options.runId ? { runId: options.runId } : {}),
      },
      true
    );
  if (availableCalls < 1) return finish('STORY_GUIDE_CALL_BUDGET_EXHAUSTED');
  const results: ToolEvent[] = [];
  let searched: ProviderWebSearch = { performed: false, sources: [] };
  const deadline = Date.now() + (hooks.timeoutMs ?? modelTimeoutMs(target));
  const authorize = async () => {
    checkAbort();
    const authorized = await hooks.authorize(structuredClone(target.connection));
    checkAbort();
    if (
      !authorized.enabled ||
      authorized.id !== target.connectionId ||
      authorized.protocol !== target.connection.protocol ||
      authorized.endpoint !== target.connection.endpoint ||
      authorized.credentialRef !== target.connection.credentialRef
    )
      throw new Error('STORY_GUIDE_CONNECTION_NOT_AUTHORIZED');
    return authorized;
  };
  const mergeUsageResult = (result: ProviderResult) => {
    for (const key of ['inputTokens', 'outputTokens', 'costUsd'] as const)
      usage[key] =
        usage[key] === null || result.usage[key] === null ? null : usage[key] + result.usage[key];
  };
  const budget = request.contextBudget!;
  const tokenizer = budget.estimator === 'model-local-v1' ? budget.tokenizer : undefined;
  let webSearchSubcalls = 0;
  let toolRounds = 0;
  const searchQueryCache = new Map<string, Json>();

  while (usage.modelCalls < availableCalls) {
    checkAbort();
    if (Date.now() >= deadline) return finish('STORY_GUIDE_TIMEOUT');
    let attempt: string | undefined;
    let result: ProviderResult;
    try {
      const authorized = await authorize();
      const isFinalGuideCall =
        toolRounds >= MAX_GUIDE_TOOL_ROUNDS || usage.modelCalls + 1 >= availableCalls;
      const callRequest =
        isFinalGuideCall &&
        request.stable.tools.length > 0 &&
        authorized.protocol !== 'codex-app-server-v1'
          ? { ...request, toolChoice: 'none' as const }
          : request;
      result = await executeProvider(transportConnection(authorized), callRequest, {
        signal: hooks.signal,
        resolveCredential: hooks.resolveCredential,
        executeCodex: hooks.executeCodex,
        timeoutMs: Math.max(1, deadline - Date.now()),
        beforeTurn: authorize,
        onWire: async (wire) => {
          await authorize();
          attempt = await hooks.onAttemptStart(wire);
          usage.modelCalls++;
        },
      });
    } catch (error) {
      if (error instanceof StoryGuideCancelledError && attempt === undefined) throw error;
      result = {
        status: hooks.signal.aborted ? 'cancelled' : 'error',
        text: '',
        toolCalls: [],
        refusal: null,
        error: { code: 'STORY_GUIDE_PROVIDER_FAILED' },
        usage: {
          inputTokens: null,
          outputTokens: null,
          costUsd: null,
          raw: null,
          priceRevision: null,
        },
        opaqueState: null,
      };
    }
    if (attempt !== undefined) {
      mergeUsageResult(result);
      try {
        await hooks.onAttemptFinish(attempt, structuredClone(result));
      } catch {
        checkAbort();
        return finish('STORY_GUIDE_ATTEMPT_FINISH_FAILED');
      }
    }
    checkAbort();
    if (result.status === 'cancelled') throw new StoryGuideCancelledError(structuredClone(usage));
    if (result.webSearch) {
      searched = boundedWebSearch({
        performed: searched.performed || result.webSearch.performed,
        sources: [...searched.sources, ...result.webSearch.sources],
        queries: [...new Set([...(searched.queries ?? []), ...(result.webSearch.queries ?? [])])],
      });
    }
    if (
      result.status === 'completed' &&
      !result.toolCalls.length &&
      !result.error &&
      !result.refusal &&
      result.text.trim()
    ) {
      const briefText = truncateStoryGuideBrief(result.text.trim(), GUIDE_OUTPUT_TOKENS, tokenizer);
      return finish(null, {
        fingerprint: initialFingerprint,
        text: briefText,
        createdAt: new Date().toISOString(),
        parentRevision: snapshot.parentRevision,
        configRevision: snapshot.storyGuide.revision,
        origin,
        ...(options.runId ? { runId: options.runId } : {}),
        modelTitle: target.title,
        ...(searchEnabled ? { webSearch: searched } : {}),
      });
    }
    if (
      searchEnabled &&
      target.connection.protocol === 'anthropic-messages-v1' &&
      result.status === 'partial' &&
      result.continuation === 'web-search-pause' &&
      !result.error &&
      !result.toolCalls.length &&
      result.opaqueState
    ) {
      request = { ...request, opaqueState: result.opaqueState };
      continue;
    }
    if (result.status !== 'tool_calls') return finish('STORY_GUIDE_PROVIDER_FAILED');
    if (toolRounds >= MAX_GUIDE_TOOL_ROUNDS || usage.modelCalls >= availableCalls)
      return finish('STORY_GUIDE_READ_CALL_LIMIT');
    const ids = new Set<string>();
    if (
      !result.toolCalls.length ||
      result.toolCalls.some((call) => {
        if (ids.has(call.id)) return true;
        ids.add(call.id);
        return false;
      })
    )
      return finish('STORY_GUIDE_INVALID_READ');
    const localAllowedTools = request.stable.tools
      .map((tool) => tool.name)
      .filter((name) => name !== STORY_GUIDE_WEB_SEARCH_TOOL.name);
    let reservedModelCalls = usage.modelCalls;
    const inFlightSearches = new Map<
      string,
      Promise<{
        payload: Json;
        webSearch?: ProviderWebSearch;
        cancelled: boolean;
        attemptFinishFailed: boolean;
      }>
    >();

    const roundController = new AbortController();
    const roundSignal = AbortSignal.any([hooks.signal, roundController.signal]);
    const launchSubSearch = (query: string) => {
      const subRequest = storyGuideWebSearchSubRequest(target, query);
      return (async () => {
        let subAttempt: string | undefined;
        let subResult: ProviderResult;
        try {
          const authorized = await authorize();
          subResult = await executeProvider(transportConnection(authorized), subRequest, {
            signal: roundSignal,
            resolveCredential: hooks.resolveCredential,
            executeCodex: hooks.executeCodex,
            timeoutMs: Math.max(1, deadline - Date.now()),
            beforeTurn: authorize,
            onWire: async (wire) => {
              await authorize();
              subAttempt = await hooks.onAttemptStart(wire);
              usage.modelCalls++;
            },
          });
        } catch (error) {
          if (error instanceof StoryGuideCancelledError && subAttempt === undefined) {
            return {
              payload: { ok: false, query, error: 'STORY_GUIDE_CANCELLED' } as Json,
              cancelled: true,
              attemptFinishFailed: false,
            };
          }
          subResult = {
            status: roundSignal.aborted ? 'cancelled' : 'error',
            text: '',
            toolCalls: [],
            refusal: null,
            error: { code: 'STORY_GUIDE_WEB_SEARCH_FAILED' },
            usage: {
              inputTokens: null,
              outputTokens: null,
              costUsd: null,
              raw: null,
              priceRevision: null,
            },
            opaqueState: null,
          };
        }
        if (subAttempt !== undefined) {
          mergeUsageResult(subResult);
          try {
            await hooks.onAttemptFinish(subAttempt, structuredClone(subResult));
          } catch {
            roundController.abort();
            return {
              payload: { ok: false, query, error: 'STORY_GUIDE_ATTEMPT_FINISH_FAILED' } as Json,
              cancelled: hooks.signal.aborted,
              attemptFinishFailed: true,
            };
          }
        }
        if (roundSignal.aborted || subResult.status === 'cancelled') {
          return {
            payload: { ok: false, query, error: 'STORY_GUIDE_CANCELLED' } as Json,
            cancelled: true,
            attemptFinishFailed: false,
          };
        }
        const ok =
          subResult.status === 'completed' &&
          !subResult.error &&
          !subResult.refusal &&
          Boolean(subResult.text.trim());
        const payload: Json = ok
          ? {
              ok: true,
              query,
              summary: truncateStoryGuideBrief(
                subResult.text.trim(),
                MAX_SEARCH_SUMMARY_TOKENS,
                tokenizer
              ),
              sources: (subResult.webSearch?.sources ?? []).slice(0, 24).map((source) => ({
                title: source.title,
                host: sourceHostname(source.url),
              })),
            }
          : {
              ok: false,
              query,
              error: subResult.error?.code ?? 'STORY_GUIDE_WEB_SEARCH_FAILED',
            };
        return {
          payload,
          webSearch: subResult.webSearch,
          cancelled: false,
          attemptFinishFailed: false,
        };
      })();
    };

    type RoundOutcome = {
      event: ToolEvent;
      query?: string;
      webSearch?: ProviderWebSearch;
      cancelled: boolean;
      attemptFinishFailed: boolean;
    };
    const reservedQueries = new Set<string>();
    try {
      const roundTasks: (() => Promise<RoundOutcome>)[] = result.toolCalls.map((call) => {
        checkAbort();
        const started = performance.now();
        if (call.name === STORY_GUIDE_WEB_SEARCH_TOOL.name && useSearchTool) {
          const rawQuery = typeof call.arguments?.query === 'string' ? call.arguments.query : '';
          const query = rawQuery.trim().slice(0, MAX_SEARCH_QUERY_CHARS);
          const cacheKey = query.toLowerCase();
          if (!query) {
            return async () => {
              await hooks.onToolStart?.(
                { callId: call.id, name: call.name, args: { query } },
                'story-guide'
              );
              const event: ToolEvent = {
                callId: call.id,
                name: call.name,
                args: { query },
                denied: false,
                result: { ok: false, error: 'Query must be a non-empty string.' },
              };
              await hooks.onToolDiagnostic?.(
                event,
                { elapsedMs: performance.now() - started },
                'story-guide'
              );
              return { event, cancelled: false, attemptFinishFailed: false };
            };
          }
          const cachedPayload = searchQueryCache.get(cacheKey);
          if (cachedPayload !== undefined) {
            return async () => {
              await hooks.onToolStart?.(
                { callId: call.id, name: call.name, args: { query } },
                'story-guide'
              );
              const event: ToolEvent = {
                callId: call.id,
                name: call.name,
                args: { query },
                denied: false,
                result: structuredClone(cachedPayload),
              };
              await hooks.onToolDiagnostic?.(
                event,
                { elapsedMs: performance.now() - started },
                'story-guide'
              );
              return { event, cancelled: false, attemptFinishFailed: false };
            };
          }
          if (!reservedQueries.has(cacheKey)) {
            if (
              webSearchSubcalls >= MAX_WEB_SEARCH_SUBCALLS ||
              availableCalls - reservedModelCalls <= 1
            ) {
              return async () => {
                await hooks.onToolStart?.(
                  { callId: call.id, name: call.name, args: { query } },
                  'story-guide'
                );
                const event: ToolEvent = {
                  callId: call.id,
                  name: call.name,
                  args: { query },
                  denied: false,
                  result: {
                    ok: false,
                    query,
                    error:
                      'Search budget reached for this turn; synthesize the brief using available results.',
                  },
                };
                await hooks.onToolDiagnostic?.(
                  event,
                  { elapsedMs: performance.now() - started },
                  'story-guide'
                );
                return { event, cancelled: false, attemptFinishFailed: false };
              };
            }
            if (Date.now() >= deadline) {
              return async () => {
                await hooks.onToolStart?.(
                  { callId: call.id, name: call.name, args: { query } },
                  'story-guide'
                );
                const event: ToolEvent = {
                  callId: call.id,
                  name: call.name,
                  args: { query },
                  denied: false,
                  result: {
                    ok: false,
                    query,
                    error: 'Search timeout reached; synthesize the brief using available results.',
                  },
                };
                await hooks.onToolDiagnostic?.(
                  event,
                  { elapsedMs: performance.now() - started },
                  'story-guide'
                );
                return { event, cancelled: false, attemptFinishFailed: false };
              };
            }
            webSearchSubcalls++;
            reservedModelCalls++;
            reservedQueries.add(cacheKey);
          }
          return async () => {
            await hooks.onToolStart?.(
              { callId: call.id, name: call.name, args: { query } },
              'story-guide'
            );
            let promise = inFlightSearches.get(cacheKey);
            if (!promise) {
              promise = launchSubSearch(query);
              inFlightSearches.set(cacheKey, promise);
            }
            const outcome = await promise;
            if (!outcome.cancelled && !outcome.attemptFinishFailed)
              searchQueryCache.set(cacheKey, outcome.payload);
            const event: ToolEvent = {
              callId: call.id,
              name: call.name,
              args: { query },
              denied: false,
              result: structuredClone(outcome.payload),
            };
            await hooks.onToolDiagnostic?.(
              event,
              { elapsedMs: performance.now() - started },
              'story-guide'
            );
            return {
              event,
              query,
              webSearch: outcome.webSearch,
              cancelled: outcome.cancelled,
              attemptFinishFailed: outcome.attemptFinishFailed,
            };
          };
        }
        return async () => {
          await hooks.onToolStart?.(
            { callId: call.id, name: call.name, args: call.arguments },
            'story-guide'
          );
          const event = executeTool(
            snapshot,
            { callId: call.id, name: call.name, args: call.arguments },
            roundSignal,
            'story-guide',
            undefined,
            localAllowedTools
          );
          await hooks.onToolDiagnostic?.(
            event,
            { elapsedMs: performance.now() - started },
            'story-guide'
          );
          return { event, cancelled: false, attemptFinishFailed: false };
        };
      });

      const outcomes = await Promise.all(roundTasks.map((run) => run()));
      if (outcomes.some((outcome) => outcome.cancelled) || hooks.signal.aborted) {
        roundController.abort();
        throw new StoryGuideCancelledError(structuredClone(usage));
      }
      if (outcomes.some((outcome) => outcome.attemptFinishFailed)) {
        roundController.abort();
        return finish('STORY_GUIDE_ATTEMPT_FINISH_FAILED');
      }
      for (const outcome of outcomes) {
        if (outcome.webSearch) {
          searched = boundedWebSearch({
            performed: searched.performed || outcome.webSearch.performed,
            sources: [...searched.sources, ...outcome.webSearch.sources],
            queries: [
              ...new Set([
                ...(searched.queries ?? []),
                ...(outcome.webSearch.queries ?? []),
                ...(outcome.query ? [outcome.query] : []),
              ]),
            ],
          });
        }
        results.push(outcome.event);
      }
    } catch (error) {
      roundController.abort();
      if (error instanceof StoryGuideCancelledError) throw error;
      checkAbort();
      return finish('STORY_GUIDE_READ_FAILED');
    } finally {
      if (inFlightSearches.size > 0) {
        await Promise.allSettled(inFlightSearches.values());
      }
    }
    toolRounds++;
    request = {
      ...request,
      input: { ...request.input, results: asJson(results) },
      ...(result.opaqueState !== null ? { opaqueState: result.opaqueState } : {}),
    };
  }
  return finish('STORY_GUIDE_CALL_BUDGET_EXHAUSTED');
}
