import { botAssetsEnabled } from '../../core/chat-settings.js';
import { selectActiveCast } from '../../core/cast-selection.js';
import {
  contentImages,
  isNativeWorkContent,
  type LibraryContent,
} from '../../core/content-model.js';
import {
  creativePolicyFromPhemeValues,
  defaultCreativePolicy,
  type CreativePolicy,
} from '../../core/creative-policy.js';
import { canonicalJson, resolvePhemeAdapter } from '../../core/creative-preset.js';
import {
  formatPerspectiveLabel,
  projectVisibleEntityResources,
  projectVisibleStoryUiAssets,
  renderCanonEntityIndex,
  renderNarrativeTurnFrame,
  type FrozenNarrativeInput,
} from '../../core/entity-projection.js';
import type { NarrativeGraph } from '../../core/narrative-entities.js';
import {
  mergeTurnDirections,
  replayNarrativeLedger,
  resolveEffectivePerspective,
  validateTurnDirection,
  type ChatNarrativeDefaults,
  type NarrativeReceipt,
  type PerspectiveOverride,
  type ReplayedNarrativeState,
  type TurnDirection,
} from '../../core/narrative-ledger.js';
import {
  computeDurableCardPolicyHash,
  evaluateNarrativeVisibility,
  type ProjectedScene,
  type SceneVisibilityOverride,
  type VisibilityAudience,
  type VisibilityNarration,
  type VisibilityScope,
  type VisibleNarrativeContext,
} from '../../core/narrative-visibility.js';
import type { NativeOpeningStaging } from '../../core/native-work.js';
import { effectiveRisuControls } from '../../core/risu-effective-controls.js';
import { promptControls, resolveControlValues } from '../../core/risu-prompt.js';
import { normalizeStoryGuideCards, type StoryGuideCharacterCard } from '../../core/story-guide.js';
import { sha256Hex } from '../../core/sha256.js';
import type { RunSnapshot } from '../../core/types.js';
import { ValidationError } from '../../core/validation-error.js';
import { selectVoicesForCast } from '../../core/voice-selection.js';
import { validationAppError } from '../app-errors.js';
import { hasNarrativeGraph, readNarrativeGraph } from '../library/narrative-graph-store.js';
import { indexRisuAssetUrls, nativeRisuPackages } from '../risu/risu-native-context.js';
import type { Store } from '../store.js';

export type { FrozenNarrativeInput };

function runValidated<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof ValidationError) throw validationAppError(error);
    throw error;
  }
}

function phemePolicyFromSnapshot(snapshot: RunSnapshot): CreativePolicy | undefined {
  const preset = snapshot.profile?.promptPresets?.main;
  if (!preset) return undefined;
  const adapter = resolvePhemeAdapter(preset.program);
  if (!adapter) return undefined;
  const controls = snapshot.profile
    ? effectiveRisuControls(snapshot.profile, preset.program)
    : promptControls(preset.program);
  const rawValues =
    snapshot.profile?.promptControls?.[`${preset.id}@${preset.revision}`]?.values ??
    preset.values ??
    {};
  const resolved = resolveControlValues(controls, rawValues);
  return creativePolicyFromPhemeValues(adapter.dialect, resolved);
}

function resolveOpeningStaging(
  store: Store,
  bot: LibraryContent,
  snapshot: RunSnapshot
): { staging: NativeOpeningStaging | null; latestIsAuthoredOpening: boolean } {
  if (!isNativeWorkContent(bot) || !bot.work.openings.length) {
    return { staging: null, latestIsAuthoredOpening: false };
  }
  if (snapshot.history.length === 0) {
    const startId = snapshot.packageStart?.startId;
    if (!startId) return { staging: null, latestIsAuthoredOpening: false };
    const opening = bot.work.openings.find((item) => item.id === startId);
    return { staging: opening?.staging ?? null, latestIsAuthoredOpening: false };
  }
  if (snapshot.history.length === 1) {
    const firstRev = snapshot.history[0]!.revision;
    const row = store.db
      .prepare(
        `SELECT json_extract(r.snapshot,'$.packageStart.mode') AS mode,
                json_extract(r.snapshot,'$.packageStart.startId') AS startId
         FROM sources s JOIN runs r ON r.id = s.run_id
         WHERE s.id = ?`
      )
      .get(firstRev) as { mode?: string | null; startId?: string | null } | undefined;
    if (row?.mode === 'authored' && typeof row.startId === 'string') {
      const opening = bot.work.openings.find((item) => item.id === row.startId);
      return { staging: opening?.staging ?? null, latestIsAuthoredOpening: true };
    }
  }
  return { staging: null, latestIsAuthoredOpening: false };
}

function findEntityByNameOrAlias(
  graph: NarrativeGraph,
  name: string
): NarrativeGraph['entities'][number] | undefined {
  const needle = name.normalize('NFKC').trim().toLowerCase();
  if (!needle) return undefined;
  const matches = graph.entities.filter(
    (entity) =>
      !entity.archived &&
      (entity.name.normalize('NFKC').trim().toLowerCase() === needle ||
        entity.aliases.some((alias) => alias.normalize('NFKC').trim().toLowerCase() === needle))
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function resolveEffectivePolicyAndPerspective(params: {
  bot: LibraryContent;
  snapshot: RunSnapshot;
  graph: NarrativeGraph;
  defaults: ChatNarrativeDefaults;
  mergedDirection: TurnDirection | undefined;
  openingStaging: NativeOpeningStaging | null;
}): {
  effectivePolicy: CreativePolicy;
  effectivePerspective: PerspectiveOverride | undefined;
  narration: VisibilityNarration;
  hasAuthoritativePerspective: boolean;
} {
  const { bot, snapshot, graph, defaults, mergedDirection, openingStaging } = params;
  const phemePolicy = phemePolicyFromSnapshot(snapshot);
  const basePolicy: CreativePolicy = structuredClone(
    isNativeWorkContent(bot)
      ? bot.work.defaultPolicy
      : (phemePolicy ?? defaultCreativePolicy('novel'))
  );

  // Apply durable chat creative overrides (Sia #2: when mode changes, recompute derived defaults
  // for frame/userCharacter/actionOutcome/responseUnit before applying explicit field overrides).
  const overrides = defaults.creativeOverrides;
  if (overrides) {
    if (overrides.mode !== undefined && overrides.mode !== basePolicy.mode) {
      const derived = defaultCreativePolicy(overrides.mode);
      basePolicy.mode = derived.mode;
      basePolicy.frame = derived.frame;
      basePolicy.authorship = { ...derived.authorship };
    }
    if (overrides.frame !== undefined) basePolicy.frame = overrides.frame;
    if (overrides.form !== undefined) basePolicy.form = overrides.form;
    if (overrides.authorship) {
      basePolicy.authorship = { ...basePolicy.authorship, ...overrides.authorship };
    }
    if (overrides.context) {
      basePolicy.context = { ...basePolicy.context, ...overrides.context };
    }
  }

  // Verified Phēmē V6.1.1 mode contracts fix responseUnit per dialect (novel=manuscript,
  // roleplay=exchange); keep effectivePolicy.authorship.responseUnit aligned with the active contract.
  if (phemePolicy) {
    basePolicy.authorship.responseUnit = basePolicy.mode === 'novel' ? 'manuscript' : 'exchange';
  }

  // Perspective override precedence (Lia L4 — single authoritative POV source):
  // 1. mergedDirection.perspective
  // 2. defaults.defaultPerspective
  // 3. openingStaging.focalEntityId (Turn 1 / authored opening)
  // 4. basePolicy.perspective (NativeWork defaultPolicy or Phēmē toggles)
  const frameOverride = resolveEffectivePerspective(defaults, mergedDirection);
  const nextPerspective: CreativePolicy['perspective'] = { ...basePolicy.perspective };

  let hasAuthoritativePerspective = false;

  if (openingStaging?.focalEntityId) {
    nextPerspective.focalEntityId = openingStaging.focalEntityId;
    hasAuthoritativePerspective = true;
  }

  if (frameOverride) {
    hasAuthoritativePerspective = true;
    if (frameOverride.person !== undefined) nextPerspective.person = frameOverride.person;
    if (frameOverride.distance !== undefined) nextPerspective.distance = frameOverride.distance;
    if (frameOverride.unreliableNarrator !== undefined) {
      nextPerspective.unreliableNarrator = frameOverride.unreliableNarrator;
    }
    if (frameOverride.focalEntityId === null) {
      delete nextPerspective.focalEntityId;
      delete nextPerspective.focalCharacterName;
    } else if (typeof frameOverride.focalEntityId === 'string') {
      nextPerspective.focalEntityId = frameOverride.focalEntityId;
    }
  } else if (
    isNativeWorkContent(bot) &&
    (basePolicy.perspective.person !== 'auto' ||
      basePolicy.perspective.distance !== 'auto' ||
      basePolicy.perspective.focalEntityId !== undefined ||
      basePolicy.perspective.unreliableNarrator)
  ) {
    hasAuthoritativePerspective = true;
  }

  // Resolve focalEntityId <-> focalCharacterName against active graph entities
  const entitiesById = new Map(graph.entities.filter((e) => !e.archived).map((e) => [e.id, e]));
  if (nextPerspective.focalEntityId) {
    const focalEntity = entitiesById.get(nextPerspective.focalEntityId);
    if (focalEntity) {
      nextPerspective.focalCharacterName = focalEntity.name;
    } else {
      delete nextPerspective.focalEntityId;
    }
  } else if (nextPerspective.focalCharacterName && frameOverride?.focalEntityId !== null) {
    const matched = findEntityByNameOrAlias(graph, nextPerspective.focalCharacterName);
    if (matched) {
      nextPerspective.focalEntityId = matched.id;
      nextPerspective.focalCharacterName = matched.name;
    }
  }

  // Omniscient or objective narration has no single focal entity
  const narration: VisibilityNarration =
    nextPerspective.distance === 'omniscient'
      ? 'omniscient'
      : nextPerspective.distance === 'objective'
        ? 'objective'
        : 'limited';
  if (narration === 'omniscient' || narration === 'objective') {
    delete nextPerspective.focalEntityId;
    delete nextPerspective.focalCharacterName;
  }

  basePolicy.perspective = nextPerspective;

  const effectivePerspective: PerspectiveOverride | undefined =
    frameOverride ||
    nextPerspective.person !== 'auto' ||
    nextPerspective.distance !== 'auto' ||
    nextPerspective.focalEntityId !== undefined ||
    nextPerspective.unreliableNarrator
      ? {
          ...(nextPerspective.person !== 'auto' ? { person: nextPerspective.person } : {}),
          ...(nextPerspective.distance !== 'auto' ? { distance: nextPerspective.distance } : {}),
          ...(nextPerspective.focalEntityId !== undefined
            ? { focalEntityId: nextPerspective.focalEntityId }
            : frameOverride?.focalEntityId === null
              ? { focalEntityId: null }
              : {}),
          ...(nextPerspective.unreliableNarrator ? { unreliableNarrator: true } : {}),
        }
      : undefined;

  return {
    effectivePolicy: basePolicy,
    effectivePerspective,
    narration,
    hasAuthoritativePerspective,
  };
}

function replayForSnapshot(
  store: Store,
  bot: LibraryContent,
  graph: NarrativeGraph,
  snapshot: RunSnapshot
): ReplayedNarrativeState {
  const ancestry = snapshot.history.map((entry) => ({
    revision: entry.revision,
    contentHash: entry.contentHash ?? sha256Hex(entry.text),
  }));
  const events = store.narrativeLedger.listAncestryEvents(snapshot.chatId, snapshot.parentRevision);
  const defaultLocationId = isNativeWorkContent(bot) ? bot.work.defaultLocationId : undefined;
  return replayNarrativeLedger(
    {
      epistemics: graph.epistemics,
      ...(defaultLocationId !== undefined ? { defaultLocationId } : {}),
    },
    ancestry,
    events
  );
}

export function resolveNarrativeContext(
  store: Store,
  snapshot: RunSnapshot,
  options: {
    consumeDirection: boolean;
    inlineDirection?: TurnDirection;
    audience?: VisibilityAudience;
    sceneOverrides?: Readonly<Record<string, SceneVisibilityOverride>>;
  }
): { narrative: FrozenNarrativeInput; narrativeReceipt: NarrativeReceipt } | undefined {
  const chat = store.chat(snapshot.chatId);
  const bot =
    snapshot.profile?.nativeWork && snapshot.profile.nativeWork.id === chat.botId
      ? snapshot.profile.nativeWork
      : store.product.stored('content', chat.botId);

  const inlineDirection = options.inlineDirection
    ? runValidated(() => validateTurnDirection(options.inlineDirection))
    : undefined;

  const hasGraph = hasNarrativeGraph(store.db, bot.id);
  const hasActivity = store.narrativeLedger.hasNarrativeActivity(snapshot.chatId);
  const isNative = isNativeWorkContent(bot);

  // Fast path: 100% zero-cost passthrough for legacy chats without narrative state.
  if (!isNative && !hasGraph && !hasActivity && !inlineDirection) {
    return undefined;
  }

  // 1. Load narrative graph & compute digest
  const graph = readNarrativeGraph(store.db, bot.id);
  const graphDigest = sha256Hex(canonicalJson(graph));

  // 2. Read or consume chat_turn_frame
  const frameResult = options.consumeDirection
    ? store.narrativeLedger.consumeTurnDirectionInTransaction(
        snapshot.chatId,
        snapshot.parentRevision
      )
    : (() => {
        const peeked = store.narrativeLedger.peekTurnFrame(
          snapshot.chatId,
          snapshot.parentRevision
        );
        return {
          frameRevision: peeked.revision,
          defaults: peeked.defaults,
          consumedDirection: peeked.activeDirection,
        };
      })();

  const mergedDirection = mergeTurnDirections(frameResult.consumedDirection, inlineDirection);

  // 3. Replay narrative_ledger_events over snapshot.history
  const replayed = replayForSnapshot(store, bot, graph, snapshot);

  // 4. Resolve opening staging + single authoritative CreativePolicy & POV (Lia L4)
  const { staging: openingStaging, latestIsAuthoredOpening } = resolveOpeningStaging(
    store,
    bot,
    snapshot
  );
  const { effectivePolicy, effectivePerspective, narration, hasAuthoritativePerspective } =
    resolveEffectivePolicyAndPerspective({
      bot,
      snapshot,
      graph,
      defaults: frameResult.defaults,
      mergedDirection: mergedDirection ?? undefined,
      openingStaging,
    });

  // 5. Single Visibility Gate (raw graph & truth_md NEVER pass beyond this step!)
  const audience: VisibilityAudience = options.audience ?? 'writer';
  const authorizedSecretIds =
    audience === 'writer'
      ? [
          ...new Set((mergedDirection?.revealAuthorizations ?? []).map((item) => item.secretId)),
        ].sort()
      : [];
  const authorizedRecipientsBySecret: Record<string, readonly string[]> = {};
  if (audience === 'writer') {
    for (const auth of mergedDirection?.revealAuthorizations ?? []) {
      if (auth.intendedRecipients?.length) {
        authorizedRecipientsBySecret[auth.secretId] = [...auth.intendedRecipients];
      }
    }
  }
  const hasStrictEpistemics = graph.epistemics.some(
    (epistemic) => !epistemic.defaultRevealed && epistemic.disclosurePolicy === 'strict'
  );
  const scope: VisibilityScope = {
    ...(effectivePolicy.perspective.focalEntityId
      ? { focalEntityId: effectivePolicy.perspective.focalEntityId }
      : {}),
    audience,
    narration,
    epistemicMode: effectivePolicy.context.epistemicMode,
    authorizedSecretIds,
    ...(Object.keys(authorizedRecipientsBySecret).length > 0
      ? { authorizedRecipientsBySecret }
      : {}),
    branchHead: snapshot.parentRevision,
  };
  const effectiveSceneOverrides: Record<string, SceneVisibilityOverride> | undefined =
    frameResult.defaults.sceneOverrides || options.sceneOverrides
      ? {
          ...(frameResult.defaults.sceneOverrides ?? {}),
          ...(options.sceneOverrides ?? {}),
        }
      : undefined;
  const visible = evaluateNarrativeVisibility(
    graph,
    replayed,
    scope,
    snapshot.history,
    effectiveSceneOverrides,
    isNative ? bot.work.defaultLocationId : undefined
  );

  // 6. 6-Role Auto-Cast (strictly over VisibleNarrativeContext — Sia #1: zero raw ReplayedNarrativeState!)
  const castResult = effectivePolicy.context.preloadActiveCast
    ? selectActiveCast(visible, {
        direction: mergedDirection,
        openingStaging,
        request: snapshot.request,
        history: snapshot.history,
        latestIsAuthoredOpening,
        ...(isNative ? { work: bot.work } : {}),
      })
    : {
        cast: [],
        candidates: [],
        activeRelationIds: [],
      };

  // 7. Epistemic-Gated Situational Voice
  const voices = selectVoicesForCast(visible, castResult.cast, {
    policy: effectivePolicy,
    request: snapshot.request,
    direction: mergedDirection,
    openingStaging,
  });

  // 8. Single-Source Projections
  const canonEntityIndexMd = renderCanonEntityIndex(visible);
  const { turnFrameMd, loadedResourceIds, hasOmittedLedgerItems } = renderNarrativeTurnFrame(
    visible,
    castResult,
    voices,
    effectivePolicy,
    bot.id,
    { request: snapshot.request }
  );
  const visibleResources = projectVisibleEntityResources(
    visible,
    bot.id,
    snapshot.chatId,
    bot.revision,
    { includeLedgerResource: hasOmittedLedgerItems }
  );
  // Story Guide & auxiliary readers must NEVER inherit writer-only 1-shot revealAuthorizations
  // or writer-only dramatic_irony secret relations via knowledge.read.
  const storyGuideVisibleResources =
    audience === 'writer' &&
    (authorizedSecretIds.length > 0 ||
      visible.disclosures.some((disclosure) => disclosure.kind === 'dramatic-irony'))
      ? (() => {
          const guideVisible = evaluateNarrativeVisibility(
            graph,
            replayed,
            {
              ...(effectivePolicy.perspective.focalEntityId
                ? { focalEntityId: effectivePolicy.perspective.focalEntityId }
                : {}),
              audience: 'story-guide',
              narration,
              epistemicMode: effectivePolicy.context.epistemicMode,
              authorizedSecretIds: [],
              branchHead: snapshot.parentRevision,
            },
            snapshot.history,
            effectiveSceneOverrides,
            isNative ? bot.work.defaultLocationId : undefined
          );
          return projectVisibleEntityResources(
            guideVisible,
            bot.id,
            snapshot.chatId,
            bot.revision,
            {
              includeLedgerResource: hasOmittedLedgerItems,
            }
          );
        })()
      : undefined;
  const allowBotAssets = botAssetsEnabled(snapshot.settings);
  const existingRisuUrls = allowBotAssets
    ? indexRisuAssetUrls(nativeRisuPackages(snapshot))
    : new Map<string, string | null>();
  const projectedAssets = projectVisibleStoryUiAssets(
    visible,
    bot.id,
    contentImages(bot),
    existingRisuUrls,
    allowBotAssets
  );
  const storyUiAssetUrls: Record<string, string | null> = Object.fromEntries(
    projectedAssets.urlMap.entries()
  );

  const entitiesById = new Map(visible.entities.map((entity) => [entity.id, entity]));
  const povLabel = formatPerspectiveLabel(effectivePolicy, entitiesById);
  const activeCastSummary = castResult.cast.map((member) => ({
    entityId: member.entityId,
    name: entitiesById.get(member.entityId)?.name ?? member.entityId,
    role: member.role,
  }));

  // 9. Frozen input + lightweight settled receipt (ZERO truth_md or reveal_condition_md!)
  const narrative: FrozenNarrativeInput = {
    workId: bot.id,
    workRevision: bot.revision,
    isNativeWork: isNative,
    graphDigest,
    ledgerDigest: replayed.digest,
    visibilityKey: visible.visibilityKey,
    policyKey: visible.policyKey,
    effectivePolicy,
    cast: castResult.cast,
    candidates: castResult.candidates,
    ...(castResult.activeLocationId ? { activeLocationId: castResult.activeLocationId } : {}),
    canonEntityIndexMd,
    turnFrameMd,
    loadedResourceIds,
    visibleResources,
    ...(storyGuideVisibleResources ? { storyGuideVisibleResources } : {}),
    visibleHistory: visible.history,
    storyUiAssetUrls,
    inlineBotAssets: projectedAssets.inlineAssets,
    povLabel,
    activeCastSummary,
    factCount: visible.facts.length,
    openThreadCount: visible.openThreads.length,
    hasStrictEpistemics,
    hasAuthoritativePerspective,
  };

  const narrativeReceipt: NarrativeReceipt = {
    version: 1,
    contentId: bot.id,
    contentRevision: bot.revision,
    ledgerDigest: replayed.digest,
    ledgerEventCount: replayed.appliedEventCount,
    frameRevision: frameResult.frameRevision,
    ...(mergedDirection ? { consumedDirection: mergedDirection } : {}),
    authorizedSecretIds,
    ...(effectivePerspective ? { effectivePerspective } : {}),
    visibilityKey: visible.visibilityKey,
    policyKey: visible.policyKey,
    epistemicMode: effectivePolicy.context.epistemicMode,
    withheldSecretCount: visible.withheldSecretCount,
    cast: castResult.cast.map((member) => ({
      entityId: member.entityId,
      role: member.role,
      tiers: member.selectedTiers,
      reasons: member.evidence.map((ev) => ev.kind),
    })),
    policyDigest: sha256Hex(canonicalJson(effectivePolicy)),
    graphDigest,
  };

  return { narrative, narrativeReceipt };
}

/**
 * Lightweight read-only helper for ContextStore.currentState() — evaluates steps 1..5 only
 * without consuming chat_turn_frame or running cast/voice/turnFrame rendering.
 * Returns compaction-scoped policyKey + projected visibleHistory so currentState().usable
 * agrees 100% with ContextStore.previous() (Sia #3).
 */
export function resolveCurrentCompactionVisibility(
  store: Store,
  snapshot: RunSnapshot
):
  | { visibilityKey: string; policyKey: string; visibleHistory: readonly ProjectedScene[] }
  | undefined {
  const chat = store.chat(snapshot.chatId);
  const bot =
    snapshot.profile?.nativeWork && snapshot.profile.nativeWork.id === chat.botId
      ? snapshot.profile.nativeWork
      : store.product.stored('content', chat.botId);

  const isNative = isNativeWorkContent(bot);
  if (
    !isNative &&
    !hasNarrativeGraph(store.db, bot.id) &&
    !store.narrativeLedger.hasNarrativeActivity(snapshot.chatId)
  ) {
    return undefined;
  }

  const graph = readNarrativeGraph(store.db, bot.id);
  const peeked = store.narrativeLedger.peekTurnFrame(snapshot.chatId, snapshot.parentRevision);
  const replayed = replayForSnapshot(store, bot, graph, snapshot);
  const { staging: openingStaging } = resolveOpeningStaging(store, bot, snapshot);
  const { effectivePolicy, narration } = resolveEffectivePolicyAndPerspective({
    bot,
    snapshot,
    graph,
    defaults: peeked.defaults,
    mergedDirection: peeked.activeDirection ?? undefined,
    openingStaging,
  });

  const authorizedSecretIds = [
    ...new Set((peeked.activeDirection?.revealAuthorizations ?? []).map((item) => item.secretId)),
  ].sort();

  const visible = evaluateNarrativeVisibility(
    graph,
    replayed,
    {
      ...(effectivePolicy.perspective.focalEntityId
        ? { focalEntityId: effectivePolicy.perspective.focalEntityId }
        : {}),
      audience: 'writer',
      narration,
      epistemicMode: effectivePolicy.context.epistemicMode,
      authorizedSecretIds,
      branchHead: snapshot.parentRevision,
    },
    snapshot.history,
    peeked.defaults.sceneOverrides,
    isNative ? bot.work.defaultLocationId : undefined
  );

  return {
    visibilityKey: visible.visibilityKey,
    policyKey: visible.policyKey,
    visibleHistory: visible.history,
  };
}

export function resolveCurrentVisibilityKey(
  store: Store,
  snapshot: RunSnapshot
): string | undefined {
  return resolveCurrentCompactionVisibility(store, snapshot)?.visibilityKey;
}

/**
 * Evaluates a strictly public/audience-filtered VisibleNarrativeContext for downstream
 * auxiliary consumers (translator, illustrator, story-guide character card generator).
 */
export function resolveVisibleContextForChat(
  store: Store,
  chatId: string,
  audience: Exclude<VisibilityAudience, 'writer'>
): { bot: LibraryContent; visible: VisibleNarrativeContext; policyHash: string } | undefined {
  const chat = store.chat(chatId);
  const bot = store.product.stored('content', chat.botId);
  const isNative = isNativeWorkContent(bot);
  const hasGraph = hasNarrativeGraph(store.db, bot.id);
  if (
    !isNative &&
    !hasGraph &&
    !(audience === 'story-guide' && store.narrativeLedger.hasNarrativeActivity(chatId))
  ) {
    return undefined;
  }

  const graph = readNarrativeGraph(store.db, bot.id);
  const history = store.history(chat.headRevision);
  const ancestry = history.map((entry) => ({
    revision: entry.revision,
    contentHash: entry.contentHash ?? sha256Hex(entry.text),
  }));
  const events = store.narrativeLedger.listAncestryEvents(chatId, chat.headRevision);
  const defaultLocationId = isNative ? bot.work.defaultLocationId : undefined;
  const replayed = replayNarrativeLedger(
    {
      epistemics: graph.epistemics,
      ...(defaultLocationId !== undefined ? { defaultLocationId } : {}),
    },
    ancestry,
    events
  );

  let narration: VisibilityNarration = 'limited';
  let focalEntityId: string | undefined;
  let epistemicMode: CreativePolicy['context']['epistemicMode'] = 'strict';
  let sceneOverrides: Record<string, SceneVisibilityOverride> | undefined;

  if (audience === 'story-guide') {
    const peeked = store.narrativeLedger.peekTurnFrame(chatId, chat.headRevision);
    sceneOverrides = peeked.defaults.sceneOverrides;
    const profile = store.product.snapshot(chatId, 'inspect', chat.headRevision);
    const dummySnapshot: RunSnapshot = {
      chatId,
      parentRevision: chat.headRevision,
      settingsRevision: chat.settingsRevision,
      settings: chat.settings,
      request: '',
      history,
      resources: [],
      profile,
    };
    const { staging: openingStaging } = resolveOpeningStaging(store, bot, dummySnapshot);
    const resolved = resolveEffectivePolicyAndPerspective({
      bot,
      snapshot: dummySnapshot,
      graph,
      defaults: peeked.defaults,
      mergedDirection: peeked.activeDirection ?? undefined,
      openingStaging,
    });
    narration = resolved.narration;
    focalEntityId = resolved.effectivePolicy.perspective.focalEntityId;
    epistemicMode = resolved.effectivePolicy.context.epistemicMode;
  }

  const visible = evaluateNarrativeVisibility(
    graph,
    replayed,
    {
      ...(focalEntityId ? { focalEntityId } : {}),
      audience,
      narration,
      epistemicMode,
      authorizedSecretIds: [],
      branchHead: chat.headRevision,
    },
    history,
    sceneOverrides,
    isNative ? bot.work.defaultLocationId : undefined
  );
  const policyHash =
    audience === 'story-guide'
      ? (() => {
          const writerVis = evaluateNarrativeVisibility(
            graph,
            replayed,
            {
              ...(focalEntityId ? { focalEntityId } : {}),
              audience: 'writer',
              narration,
              epistemicMode,
              authorizedSecretIds: [],
              branchHead: chat.headRevision,
            },
            history,
            sceneOverrides,
            isNative ? bot.work.defaultLocationId : undefined
          );
          return computeDurableCardPolicyHash(writerVis.policyKey, writerVis.history);
        })()
      : computeDurableCardPolicyHash(visible.policyKey, visible.history);
  return { bot, visible, policyHash };
}

function storyGuideCardContentEqual(
  a: StoryGuideCharacterCard,
  b: StoryGuideCharacterCard
): boolean {
  return (
    a.name === b.name &&
    a.speechRegister === b.speechRegister &&
    a.relationships === b.relationships &&
    a.coreTraits === b.coreTraits &&
    a.aliases.length === b.aliases.length &&
    a.aliases.every((val, index) => val === b.aliases[index]) &&
    a.catchphrases.length === b.catchphrases.length &&
    a.catchphrases.every((val, index) => val === b.catchphrases[index])
  );
}

/**
 * Stamps the current durable Story Guide policyHash onto newly added or content-edited
 * character cards while preserving prior policyHash (including undefined) on unmodified
 * cards so manual saves never silently drop user cards OR launder other-POV cards (Lia F4).
 */
export function applyManualStoryGuideCardPolicy(
  store: Store,
  chatId: string,
  existingCards: readonly StoryGuideCharacterCard[],
  incomingCards: readonly StoryGuideCharacterCard[]
): StoryGuideCharacterCard[] {
  const normalized = normalizeStoryGuideCards(incomingCards);
  const currentPolicyHash = resolveVisibleContextForChat(store, chatId, 'story-guide')?.policyHash;
  const existingById = new Map(existingCards.map((card) => [card.id, card]));
  const existingByName = new Map(
    existingCards.map((card) => [card.name.trim().toLowerCase(), card])
  );

  return normalized.map((card) => {
    const prev = existingById.get(card.id) ?? existingByName.get(card.name.trim().toLowerCase());
    if (prev && storyGuideCardContentEqual(prev, card)) {
      const { policyHash: _ignored, ...rest } = card;
      return prev.policyHash ? { ...rest, policyHash: prev.policyHash } : rest;
    }
    const { policyHash: _ignored, ...rest } = card;
    return currentPolicyHash ? { ...rest, policyHash: currentPolicyHash } : rest;
  });
}
