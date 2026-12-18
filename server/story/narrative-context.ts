import { botAssetsEnabled } from '../../core/chat-settings.js';
import { selectActiveCast, type CastSelection } from '../../core/cast-selection.js';
import {
  contentImages,
  isNativeWorkContent,
  type LibraryContent,
} from '../../core/content-model.js';
import {
  creativePolicyFromPhemeValues,
  defaultCreativePolicy,
  type CreativePolicy,
  type ResponseUnitPolicy,
} from '../../core/creative-policy.js';
import {
  canonicalJson,
  isNativeCreativeProgram,
  resolvePhemeAdapter,
} from '../../core/creative-preset.js';
import {
  buildCanonEntityIndex,
  buildEntityResourceAliases,
  formatPerspectiveLabel,
  projectVisibleEntityResources,
  projectVisibleStoryUiAssets,
  renderNarrativeTurnFrame,
  type FrozenNarrativeInput,
} from '../../core/entity-projection.js';
import type { NarrativeGraph } from '../../core/narrative-entities.js';
import {
  mergeTurnDirections,
  replayNarrativeLedger,
  validateTurnDirection,
  type ChatNarrativeDefaults,
  type ChatTurnFrameState,
  type FactType,
  type NarrativeReceipt,
  type NarrativeTimeAnchor,
  type PerspectiveOverride,
  type ReplayedNarrativeState,
  type TurnDirection,
} from '../../core/narrative-ledger.js';
import {
  computeDurableCardPolicyHash,
  evaluateNarrativeVisibility,
  hasNarrativeCardPolicyIsolation,
  isVisibilityRuleAllowed,
  type ProjectedScene,
  type SceneVisibilityOverride,
  type VisibilityAudience,
  type VisibilityNarration,
  type VisibilityScope,
  type VisibleNarrativeContext,
} from '../../core/narrative-visibility.js';
import {
  projectWriterVisualPalette,
  resolveWorkVisualPresentation,
  revalidateSceneVisualReceipt,
  selectVisualScene,
  toFrozenVisualScene,
  type SceneVisualReceipt,
} from '../../core/native-visual-scene.js';
import {
  collectArchivedOnlyImageIds,
  type NativeVisualCatalog,
  type NativeVisualEntityLike,
} from '../../core/native-visuals.js';
import type { NativeOpeningStaging } from '../../core/native-work.js';
import type { PackageStartSnapshot } from '../../core/package-start.js';
import { effectiveRisuControls } from '../../core/risu-effective-controls.js';
import { promptControls, resolveControlValues } from '../../core/risu-prompt.js';
import { sceneInContext } from '../../core/scene-context.js';
import {
  normalizeStoryGuideCards,
  storyGuideCardScopeKey,
  type StoryGuideCharacterCard,
} from '../../core/story-guide.js';
import { sha256Hex } from '../../core/sha256.js';
import type { RunSnapshot } from '../../core/types.js';
import { ValidationError } from '../../core/validation-error.js';
import { selectVoicesForCast } from '../../core/voice-selection.js';
import { AppError, validationAppError } from '../app-errors.js';
import { resolveWorkStateAtRevision } from '../chat/scene-tree.js';
import { resolveFlashbackReadScope } from '../execution/flashback-scope.js';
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

function presetPolicyFromSnapshot(snapshot: RunSnapshot): {
  policy: CreativePolicy | undefined;
  isVerifiedPhemeRisu: boolean;
} {
  const preset = snapshot.profile?.promptPresets?.main;
  if (!preset) return { policy: undefined, isVerifiedPhemeRisu: false };
  if (isNativeCreativeProgram(preset.program)) {
    return { policy: structuredClone(preset.program.defaultPolicy), isVerifiedPhemeRisu: false };
  }
  const adapter = resolvePhemeAdapter(preset.program);
  if (!adapter) return { policy: undefined, isVerifiedPhemeRisu: false };
  const controls = snapshot.profile
    ? effectiveRisuControls(snapshot.profile, preset.program)
    : promptControls(preset.program);
  const rawValues =
    snapshot.profile?.promptControls?.[`${preset.id}@${preset.revision}`]?.values ??
    preset.values ??
    {};
  const resolved = resolveControlValues(controls, rawValues);
  return {
    policy: creativePolicyFromPhemeValues(adapter.dialect, resolved),
    isVerifiedPhemeRisu: adapter.verifiedBuiltin,
  };
}

function resolveOpeningStaging(
  store: Store,
  bot: LibraryContent,
  snapshot: RunSnapshot
): {
  staging: NativeOpeningStaging | null;
  visualPresetId: string | null;
  latestIsAuthoredOpening: boolean;
} {
  const findOpening = (startId: string | undefined) => {
    if (!startId || !isNativeWorkContent(bot) || !bot.work.openings.length) return undefined;
    return bot.work.openings.find((item) => item.id === startId);
  };
  if (snapshot.history.length === 0) {
    const start = snapshot.packageStart;
    if (!start) return { staging: null, visualPresetId: null, latestIsAuthoredOpening: false };
    const opening = findOpening(start.startId);
    return {
      staging: start.staging ?? opening?.staging ?? null,
      visualPresetId: start.visualPresetId ?? opening?.visualPresetId ?? null,
      latestIsAuthoredOpening: false,
    };
  }
  if (snapshot.history.length === 1) {
    const firstRev = snapshot.history[0]!.revision;
    const row = store.db
      .prepare(
        `SELECT s.is_opening AS isOpening,
                json_extract(r.snapshot,'$.packageStart') AS packageStartJson,
                json_extract(r.snapshot,'$.nativeRisuAuthored.greeting') AS copiedGreeting
         FROM sources s LEFT JOIN runs r ON r.id = s.run_id
         WHERE s.id = ?`
      )
      .get(firstRev) as
      | {
          isOpening?: number | boolean | null;
          packageStartJson?: string | null;
          copiedGreeting?: number | boolean | null;
        }
      | undefined;
    if (typeof row?.packageStartJson === 'string' && row.packageStartJson.trim()) {
      try {
        const parsed = JSON.parse(row.packageStartJson) as Partial<PackageStartSnapshot>;
        if (parsed?.mode === 'authored') {
          const opening = findOpening(parsed.startId);
          return {
            staging: parsed.staging ?? opening?.staging ?? null,
            visualPresetId: parsed.visualPresetId ?? opening?.visualPresetId ?? null,
            latestIsAuthoredOpening: true,
          };
        }
      } catch {}
    }
    if (
      row?.copiedGreeting === 1 ||
      row?.copiedGreeting === true ||
      row?.isOpening === 1 ||
      row?.isOpening === true
    ) {
      return { staging: null, visualPresetId: null, latestIsAuthoredOpening: true };
    }
  }
  return { staging: null, visualPresetId: null, latestIsAuthoredOpening: false };
}

/**
 * Reads the settled `visualReceipt` strictly from the latest non-omitted verbatim ancestor scene
 * along this branch (never sibling branches, never omitted/restricted scenes, never beyond flashback readThrough).
 * Re-validates against the current visibility-gated catalog and current manuscript hash so direct
 * manuscript edits (e.g. outfit changes) recompute beats/activeOutfitByEntity from start-of-scene outfits.
 */
function readLatestVisibleVisualReceipt(
  store: Store,
  visibleHistory: readonly ProjectedScene[],
  catalog: NativeVisualCatalog
): SceneVisualReceipt | null {
  for (let i = visibleHistory.length - 1; i >= 0; i--) {
    const entry = visibleHistory[i]!;
    if (entry.kind === 'omitted') continue;
    // Do not leak full visualReceipt from a restricted scene; let visibleText fallback handle it.
    if (entry.kind !== 'verbatim') return null;
    const row = store.db
      .prepare(
        `SELECT json_extract(r.snapshot,'$.visualReceipt') AS visualReceiptJson
         FROM sources s JOIN runs r ON r.id = s.run_id
         WHERE s.id = ?`
      )
      .get(entry.sourceId) as { visualReceiptJson?: string | null } | undefined;
    if (typeof row?.visualReceiptJson !== 'string' || !row.visualReceiptJson.trim()) {
      return null;
    }
    try {
      const parsed = JSON.parse(row.visualReceiptJson) as Partial<SceneVisualReceipt>;
      if (parsed?.version === 1 && parsed.initial && Array.isArray(parsed.beats)) {
        const currentHash = sha256Hex(entry.text);
        return revalidateSceneVisualReceipt(
          parsed as SceneVisualReceipt,
          catalog,
          entry.text,
          currentHash
        );
      }
    } catch {}
    return null;
  }
  return null;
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

function isNonFocalPerspectiveDistance(
  distance: CreativePolicy['perspective']['distance'] | undefined
): boolean {
  return distance === 'omniscient' || distance === 'objective';
}

function finalizePerspectiveState(
  raw: CreativePolicy['perspective'],
  graph: NarrativeGraph,
  entitiesById: ReadonlyMap<string, NarrativeGraph['entities'][number]>,
  explicitlyClearedFocal: boolean
): {
  perspective: CreativePolicy['perspective'];
  narration: VisibilityNarration;
  override: PerspectiveOverride | undefined;
} {
  const next: CreativePolicy['perspective'] = { ...raw };
  if (next.focalEntityId) {
    const focalEntity = entitiesById.get(next.focalEntityId);
    if (focalEntity) {
      next.focalCharacterName = focalEntity.name;
    } else {
      delete next.focalEntityId;
    }
  } else if (next.focalCharacterName && !explicitlyClearedFocal) {
    const matched = findEntityByNameOrAlias(graph, next.focalCharacterName);
    if (matched) {
      next.focalEntityId = matched.id;
      next.focalCharacterName = matched.name;
    }
  }
  const narration: VisibilityNarration =
    next.distance === 'omniscient'
      ? 'omniscient'
      : next.distance === 'objective'
        ? 'objective'
        : 'limited';
  if (narration === 'omniscient' || narration === 'objective') {
    delete next.focalEntityId;
    delete next.focalCharacterName;
  }
  const override: PerspectiveOverride | undefined =
    next.person !== 'auto' ||
    next.distance !== 'auto' ||
    next.focalEntityId !== undefined ||
    next.unreliableNarrator ||
    explicitlyClearedFocal
      ? {
          ...(next.person !== 'auto' ? { person: next.person } : {}),
          ...(next.distance !== 'auto' ? { distance: next.distance } : {}),
          ...(next.focalEntityId !== undefined
            ? { focalEntityId: next.focalEntityId }
            : explicitlyClearedFocal
              ? { focalEntityId: null }
              : {}),
          ...(next.unreliableNarrator ? { unreliableNarrator: true } : {}),
        }
      : undefined;
  return { perspective: next, narration, override };
}

function applyPerspectiveOverrideToPolicy(
  current: CreativePolicy['perspective'],
  override: PerspectiveOverride | undefined
): { next: CreativePolicy['perspective']; clearedFocal: boolean } {
  if (!override) return { next: { ...current }, clearedFocal: false };
  const next: CreativePolicy['perspective'] = { ...current };
  let clearedFocal = false;
  if (override.person !== undefined) next.person = override.person;
  if (override.distance !== undefined) next.distance = override.distance;
  if (override.unreliableNarrator !== undefined) {
    next.unreliableNarrator = override.unreliableNarrator;
  }
  if (override.focalEntityId === null) {
    delete next.focalEntityId;
    delete next.focalCharacterName;
    clearedFocal = true;
  } else if (typeof override.focalEntityId === 'string') {
    // P0-1: When a focal entity is explicitly requested against an inherited omniscient/objective
    // distance (and this override did not explicitly specify a non-focal distance), switch to 'limited'.
    if (override.distance === undefined && isNonFocalPerspectiveDistance(next.distance)) {
      next.distance = 'limited';
    }
    next.focalEntityId = override.focalEntityId;
    delete next.focalCharacterName;
  }
  return { next, clearedFocal };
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
  inheritedPerspective: PerspectiveOverride | undefined;
  effectivePerspective: PerspectiveOverride | undefined;
  narration: VisibilityNarration;
  hasAuthoritativePerspective: boolean;
  responseUnitNormalized?: { requested: ResponseUnitPolicy; effective: ResponseUnitPolicy };
} {
  const { bot, snapshot, graph, defaults, mergedDirection, openingStaging } = params;
  const { policy: presetPolicy, isVerifiedPhemeRisu } = presetPolicyFromSnapshot(snapshot);
  const basePolicy: CreativePolicy = (() => {
    if (!isNativeWorkContent(bot)) {
      return structuredClone(presetPolicy ?? defaultCreativePolicy('novel'));
    }
    const workPolicy = structuredClone(bot.work.defaultPolicy);
    const inherit = bot.work.policyInheritance;
    if (!inherit || !presetPolicy) return workPolicy;
    if (inherit.authorship) {
      workPolicy.mode = presetPolicy.mode;
      workPolicy.frame = presetPolicy.frame;
      workPolicy.authorship = structuredClone(presetPolicy.authorship);
    }
    if (inherit.perspective) {
      workPolicy.perspective = structuredClone(presetPolicy.perspective);
    }
    if (inherit.form) {
      workPolicy.form = presetPolicy.form;
    }
    if (inherit.context) {
      workPolicy.context = structuredClone(presetPolicy.context);
    }
    return workPolicy;
  })();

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

  // Verified Phēmē V6.1.1 RISUP mode contracts fix responseUnit per dialect (novel=manuscript,
  // roleplay=exchange); keep effectivePolicy.authorship.responseUnit aligned with the active contract.
  // Editable Native Creative Presets honor effectivePolicy.authorship.responseUnit directly.
  let responseUnitNormalized:
    | { requested: ResponseUnitPolicy; effective: ResponseUnitPolicy }
    | undefined;
  if (isVerifiedPhemeRisu) {
    const requestedResponseUnit = basePolicy.authorship.responseUnit;
    const normalizedResponseUnit: ResponseUnitPolicy =
      basePolicy.mode === 'novel' ? 'manuscript' : 'exchange';
    if (requestedResponseUnit !== normalizedResponseUnit) {
      responseUnitNormalized = {
        requested: requestedResponseUnit,
        effective: normalizedResponseUnit,
      };
    }
    basePolicy.authorship.responseUnit = normalizedResponseUnit;
  }

  const entitiesById = new Map(graph.entities.filter((e) => !e.archived).map((e) => [e.id, e]));

  // Perspective override precedence (Lia L4 + P0-1 sequential layer resolution):
  // 1. basePolicy.perspective (NativeWork defaultPolicy or Phēmē toggles)
  // 2. openingStaging.focalEntityId (Turn 1 / authored opening)
  //    -> snapshot inheritedPerspective here (work + preset + opening baseline)
  // 3. defaults.defaultPerspective
  // 4. mergedDirection.perspective
  //    -> snapshot effectivePerspective here
  let nextPerspective: CreativePolicy['perspective'] = { ...basePolicy.perspective };
  let hasAuthoritativePerspective = false;

  if (openingStaging?.focalEntityId) {
    if (isNonFocalPerspectiveDistance(nextPerspective.distance)) {
      nextPerspective.distance = 'limited';
    }
    nextPerspective.focalEntityId = openingStaging.focalEntityId;
    delete nextPerspective.focalCharacterName;
    hasAuthoritativePerspective = true;
  }

  const inheritedFinal = finalizePerspectiveState(nextPerspective, graph, entitiesById, false);
  const inheritedPerspective = inheritedFinal.override;

  let explicitlyClearedFocal = false;
  if (defaults.defaultPerspective) {
    hasAuthoritativePerspective = true;
    const applied = applyPerspectiveOverrideToPolicy(nextPerspective, defaults.defaultPerspective);
    nextPerspective = applied.next;
    if (applied.clearedFocal) explicitlyClearedFocal = true;
    else if (typeof defaults.defaultPerspective.focalEntityId === 'string') {
      explicitlyClearedFocal = false;
    }
  }
  if (mergedDirection?.perspective) {
    hasAuthoritativePerspective = true;
    const applied = applyPerspectiveOverrideToPolicy(nextPerspective, mergedDirection.perspective);
    nextPerspective = applied.next;
    if (applied.clearedFocal) explicitlyClearedFocal = true;
    else if (typeof mergedDirection.perspective.focalEntityId === 'string') {
      explicitlyClearedFocal = false;
    }
  } else if (
    !defaults.defaultPerspective &&
    isNativeWorkContent(bot) &&
    (basePolicy.perspective.person !== 'auto' ||
      basePolicy.perspective.distance !== 'auto' ||
      basePolicy.perspective.focalEntityId !== undefined ||
      basePolicy.perspective.unreliableNarrator)
  ) {
    hasAuthoritativePerspective = true;
  }

  const final = finalizePerspectiveState(
    nextPerspective,
    graph,
    entitiesById,
    explicitlyClearedFocal
  );
  basePolicy.perspective = final.perspective;

  return {
    effectivePolicy: basePolicy,
    inheritedPerspective,
    effectivePerspective: final.override,
    narration: final.narration,
    hasAuthoritativePerspective,
    ...(responseUnitNormalized ? { responseUnitNormalized } : {}),
  };
}

export function enrichTurnFrameWithPerspectives(
  store: Store,
  frame: ChatTurnFrameState
): ChatTurnFrameState {
  const chat = store.chat(frame.chatId);
  const bot = store.product.stored('content', chat.botId);
  const history = store.history(chat.headRevision);
  const profile = store.product.snapshot(chat.id, 'inspect', chat.headRevision);
  const graph = readNarrativeGraph(store.db, bot.id);
  const dummySnapshot: RunSnapshot = {
    chatId: chat.id,
    parentRevision: chat.headRevision,
    settingsRevision: chat.settingsRevision,
    settings: chat.settings,
    request: '',
    history,
    resources: [],
    profile,
  };
  const { staging: openingStaging } = resolveOpeningStaging(store, bot, dummySnapshot);
  const activeDirection =
    frame.directionActiveForHead && frame.direction ? frame.direction : undefined;
  const resolved = resolveEffectivePolicyAndPerspective({
    bot,
    snapshot: dummySnapshot,
    graph,
    defaults: frame.defaults,
    mergedDirection: activeDirection,
    openingStaging,
  });
  return {
    ...frame,
    chatHeadRevision: chat.headRevision,
    ...(resolved.inheritedPerspective
      ? { inheritedPerspective: resolved.inheritedPerspective }
      : {}),
    ...(resolved.effectivePerspective
      ? { effectivePerspective: resolved.effectivePerspective }
      : {}),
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
  const readRevision =
    snapshot.readScope?.mode === 'flashback'
      ? resolveFlashbackReadScope(store, snapshot.chatId, snapshot.readScope, {
          capturedSources: snapshot.capturedSources,
        }).readThroughRevision
      : snapshot.parentRevision;
  const events = store.narrativeLedger.listAncestryEvents(snapshot.chatId, readRevision);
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
  if (
    !isNative &&
    !hasGraph &&
    !hasActivity &&
    !inlineDirection &&
    snapshot.readScope?.mode !== 'flashback'
  ) {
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
  const {
    staging: openingStaging,
    visualPresetId: openingVisualPresetId,
    latestIsAuthoredOpening,
  } = resolveOpeningStaging(store, bot, snapshot);
  const {
    effectivePolicy,
    inheritedPerspective,
    effectivePerspective,
    narration,
    hasAuthoritativePerspective,
    responseUnitNormalized,
  } = resolveEffectivePolicyAndPerspective({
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
  const rawReadScope = snapshot.readScope;
  const isFlashback = rawReadScope?.mode === 'flashback';
  const resolvedFlashback = isFlashback
    ? resolveFlashbackReadScope(store, snapshot.chatId, rawReadScope, {
        capturedSources: snapshot.capturedSources,
      })
    : undefined;
  const readScope = resolvedFlashback ? resolvedFlashback.readScope : rawReadScope;
  const readThroughRevision = resolvedFlashback
    ? resolvedFlashback.readThroughRevision
    : snapshot.parentRevision;
  const activeTimeAnchor = isFlashback
    ? (mergedDirection?.timeAnchor ??
      (readThroughRevision && snapshot.history.length > 0
        ? {
            sourceId: readThroughRevision,
            sourceHash:
              snapshot.history.at(-1)?.contentHash ??
              sha256Hex(snapshot.history.at(-1)?.text ?? ''),
          }
        : undefined))
    : undefined;
  const flashbackSceneNumber = activeTimeAnchor
    ? snapshot.history.length
    : isFlashback && readThroughRevision === null
      ? 0
      : undefined;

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
    branchHead: readThroughRevision,
    ...(activeTimeAnchor ? { timeAnchor: activeTimeAnchor } : {}),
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

  // 6. 6-Role Auto-Cast (strictly over VisibleNarrativeContext — Sia #1 & P1-4a: explicit
  // author includeIds/excludeIds/location/focal still apply when preloadActiveCast === false!)
  const castResult = selectActiveCast(visible, {
    direction: mergedDirection,
    openingStaging,
    request: snapshot.request,
    history: snapshot.history,
    latestIsAuthoredOpening,
    ...(isNative ? { work: bot.work } : {}),
    autoInfer: effectivePolicy.context.preloadActiveCast,
  });

  // 7. Epistemic-Gated Situational Voice
  const voices = selectVoicesForCast(visible, castResult.cast, {
    policy: effectivePolicy,
    request: snapshot.request,
    direction: mergedDirection,
    openingStaging,
  });

  // 8. Single-Source Projections (Visual Catalog -> Stage Scene -> Zone 5 Palette BEFORE Turn Frame!)
  const {
    markdown: canonEntityIndexMd,
    indexedEntityIds,
    fullySummarizedIds,
  } = buildCanonEntityIndex(visible);
  const indexedEntityResourceIds = indexedEntityIds.map(
    (entityId) => `entity:${bot.id}:${entityId}`
  );

  const allowBotAssets = botAssetsEnabled(snapshot.settings);
  const existingRisuUrls = allowBotAssets
    ? indexRisuAssetUrls(nativeRisuPackages(snapshot))
    : new Map<string, string | null>();
  const { archivedEntityIds, archivedOnlyImageIds } = collectArchivedOnlyImageIds(graph.entities);
  const projectableImages = isNative
    ? contentImages(bot)
    : (() => {
        const aliasedIds = new Set(
          visible.entities.flatMap(
            (entity) => entity.projection.storyUi?.assetAliases?.map((a) => a.imageId) ?? []
          )
        );
        return contentImages(bot).filter((img) => aliasedIds.has(img.id));
      })();
  const projectedAssets = projectVisibleStoryUiAssets(
    visible,
    bot.id,
    projectableImages,
    existingRisuUrls,
    allowBotAssets,
    {
      visuals: isNative ? bot.work.visuals : undefined,
      portraitImageId: isNative ? bot.work.portraitImageId : undefined,
      archivedEntityIds,
      archivedOnlyImageIds,
      audience: audience === 'writer' ? 'writer' : 'reader',
      includeDefaultAliases: isNative,
    }
  );
  const storyUiAssetUrls: Record<string, string | null> = Object.fromEntries(
    projectedAssets.urlMap.entries()
  );
  const allowedVisualImageIds = projectedAssets.catalog.items.map((item) => item.imageId);

  const recentVisibleHistoryTexts = visible.history
    .filter(
      (entry): entry is Exclude<ProjectedScene, { kind: 'omitted' }> => entry.kind !== 'omitted'
    )
    .slice(-3)
    .map((entry) => (entry.kind === 'verbatim' ? entry.text : entry.visibleText));

  const branchWorkState = resolveWorkStateAtRevision(
    store,
    snapshot.chatId,
    readThroughRevision
  ).values;
  const stateOutfitByEntity: Record<string, string> = {};
  const stateOutfitLabels: string[] = [];
  if (
    branchWorkState.outfits &&
    typeof branchWorkState.outfits === 'object' &&
    !Array.isArray(branchWorkState.outfits)
  ) {
    for (const [rawEntityKey, rawOutfit] of Object.entries(
      branchWorkState.outfits as Record<string, unknown>
    )) {
      if (typeof rawOutfit !== 'string' || !rawOutfit.trim()) continue;
      const needle = rawEntityKey.normalize('NFKC').trim().toLowerCase();
      const matchedEntity = visible.entities.find(
        (e) =>
          e.id === rawEntityKey ||
          e.slug.normalize('NFKC').trim().toLowerCase() === needle ||
          e.name.normalize('NFKC').trim().toLowerCase() === needle
      );
      if (matchedEntity) {
        stateOutfitByEntity[matchedEntity.id] = rawOutfit.trim();
        stateOutfitLabels.push(`${matchedEntity.name}: ${rawOutfit.trim()}`);
      }
    }
  }

  const previousVisualReceipt =
    isNative && allowBotAssets
      ? readLatestVisibleVisualReceipt(store, visible.history, projectedAssets.catalog)
      : null;
  const openingLocationChanged = Boolean(
    openingStaging?.locationId &&
      castResult.activeLocationId &&
      castResult.activeLocationId !== openingStaging.locationId
  );
  const applyOpeningPresetId =
    isNative &&
    openingVisualPresetId &&
    (snapshot.history.length === 0 ||
      (snapshot.history.length === 1 &&
        latestIsAuthoredOpening &&
        mergedDirection?.locationId === undefined &&
        !openingLocationChanged))
      ? openingVisualPresetId
      : null;

  const selectedVisualScene =
    isNative && allowBotAssets
      ? selectVisualScene({
          catalog: projectedAssets.catalog,
          visuals: bot.work.visuals,
          entities: visible.entities,
          cast: castResult.cast,
          candidates: castResult.candidates,
          activeLocationId: castResult.activeLocationId,
          openingPresetId: applyOpeningPresetId,
          openingStaging,
          previousScene: previousVisualReceipt,
          ...(Object.keys(stateOutfitByEntity).length > 0 ? { stateOutfitByEntity } : {}),
          recentHistoryTexts: recentVisibleHistoryTexts,
          direction: mergedDirection,
          defaultLocationId: bot.work.defaultLocationId,
        })
      : undefined;
  const effectiveVisualDensity = isNative
    ? resolveWorkVisualPresentation({
        presentation: bot.work.presentation,
        visuals: bot.work.visuals,
        workValues: snapshot.workDirection?.values,
      }).defaultDensity
    : undefined;
  const visualPaletteMd =
    isNative &&
    allowBotAssets &&
    audience === 'writer' &&
    selectedVisualScene &&
    effectiveVisualDensity !== 'off'
      ? projectWriterVisualPalette(projectedAssets.catalog, selectedVisualScene, visible.entities, {
          ...(effectiveVisualDensity ? { effectiveDensity: effectiveVisualDensity } : {}),
        })
      : '';

  const writerDocScope = {
    audience,
    narration,
    ...(effectivePolicy.perspective.focalEntityId
      ? { focalEntityId: effectivePolicy.perspective.focalEntityId }
      : {}),
  };
  const truthSetForWriter = new Set(visible.truthVisibleEpistemicIds);
  const unlockedPrivateCanonDocs = isNative
    ? (bot.work.documents ?? []).filter(
        (doc) =>
          doc.mode === 'canon' &&
          Boolean(doc.visibility && doc.visibility.kind !== 'public') &&
          doc.textMd.trim().length > 0 &&
          isVisibilityRuleAllowed(doc.visibility!, writerDocScope, truthSetForWriter)
      )
    : [];
  const canonDocumentsMd =
    unlockedPrivateCanonDocs.length > 0
      ? `## 참고 문서\n\n${unlockedPrivateCanonDocs
          .map((doc) => `### ${doc.title}\n${doc.textMd.trim()}`)
          .join('\n\n')}`
      : '';

  const sceneStateLines: string[] = [];
  if (audience === 'writer') {
    if (typeof branchWorkState.bgm === 'string' && branchWorkState.bgm.trim()) {
      sceneStateLines.push(`- 현재 BGM: ${branchWorkState.bgm.trim()}`);
    }
    if (stateOutfitLabels.length > 0) {
      sceneStateLines.push(`- 현재 복장: ${stateOutfitLabels.join(', ')}`);
    }
    const customEntries = Object.entries(branchWorkState)
      .filter(([k]) => k !== 'outfits' && k !== 'bgm')
      .slice(0, 16);
    if (customEntries.length > 0) {
      const formatted = customEntries
        .map(([k, v]) => {
          const raw = typeof v === 'string' ? v : JSON.stringify(v);
          return `${k}=${raw.length > 160 ? `${raw.slice(0, 157)}...` : raw}`;
        })
        .join(', ');
      sceneStateLines.push(`- 장면 상태값: ${formatted}`);
    }
  }
  const sceneStateMd =
    sceneStateLines.length > 0 ? `## 현재 장면 상태\n\n${sceneStateLines.join('\n')}` : '';

  const {
    turnFrameMd,
    loadedResourceIds,
    hasOmittedLedgerItems,
    telemetry: turnFrameTelemetry,
  } = renderNarrativeTurnFrame(visible, castResult, voices, effectivePolicy, bot.id, {
    request: snapshot.request,
    fullySummarizedIds,
    ...(visualPaletteMd ? { visualPaletteMd } : {}),
    ...(canonDocumentsMd ? { canonDocumentsMd } : {}),
    ...(sceneStateMd ? { sceneStateMd } : {}),
    ...(activeTimeAnchor && flashbackSceneNumber !== undefined
      ? { flashback: { sceneNumber: flashbackSceneNumber, sourceId: activeTimeAnchor.sourceId } }
      : isFlashback && readThroughRevision === null
        ? { flashback: { sceneNumber: 0, sourceId: null } }
        : {}),
  });
  const visibleResources = projectVisibleEntityResources(
    visible,
    bot.id,
    snapshot.chatId,
    bot.revision,
    {
      includeLedgerResource: hasOmittedLedgerItems,
      ...(isNative && bot.work.documents
        ? { documents: bot.work.documents, documentScope: writerDocScope }
        : {}),
    }
  );
  const entityResourceAliases: Record<string, string> = {
    ...buildEntityResourceAliases(visible.entities, bot.id),
  };
  if (isNative && bot.work.documents) {
    for (const doc of bot.work.documents) {
      const resId = `doc:${bot.id}:${doc.id}`;
      if (visibleResources.some((r) => r.id === resId)) {
        entityResourceAliases[`doc:${doc.id}`] = resId;
      }
    }
  }
  // P0-3: ALWAYS evaluate Story Guide resources & keys independently so Story Guide NEVER inherits
  // writer-only secret relations (visibility: 'secret', epistemicId: null), 1-shot reveals,
  // or writer-only dramatic_irony disclosures/hashes. Share resource reference only when outputs are identical.
  const guideProjection =
    audience === 'writer'
      ? (() => {
          const guideDocScope = {
            audience: 'story-guide' as const,
            narration,
            ...(effectivePolicy.perspective.focalEntityId
              ? { focalEntityId: effectivePolicy.perspective.focalEntityId }
              : {}),
          };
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
              branchHead: readThroughRevision,
              ...(activeTimeAnchor ? { timeAnchor: activeTimeAnchor } : {}),
            },
            snapshot.history,
            effectiveSceneOverrides,
            isNative ? bot.work.defaultLocationId : undefined
          );
          const projected = projectVisibleEntityResources(
            guideVisible,
            bot.id,
            snapshot.chatId,
            bot.revision,
            isNative && bot.work.documents
              ? { documents: bot.work.documents, documentScope: guideDocScope }
              : {}
          );
          return {
            resources:
              canonicalJson(projected) === canonicalJson(visibleResources)
                ? visibleResources
                : projected,
            visibilityKey: guideVisible.visibilityKey,
            policyKey: guideVisible.policyKey,
          };
        })()
      : {
          resources: visibleResources,
          visibilityKey: visible.visibilityKey,
          policyKey: visible.policyKey,
        };
  const storyGuideVisibleResources = guideProjection.resources;
  const visualEntities: NativeVisualEntityLike[] = visible.entities.map((entity) => ({
    id: entity.id,
    slug: entity.slug,
    kind: entity.kind,
    name: entity.name,
    aliases: [...entity.aliases],
    projection: {
      ...(entity.projection.illustration
        ? {
            illustration: {
              ...(entity.projection.illustration.referenceImageId
                ? { referenceImageId: entity.projection.illustration.referenceImageId }
                : {}),
              ...(entity.projection.illustration.activeOutfitId
                ? { activeOutfitId: entity.projection.illustration.activeOutfitId }
                : {}),
              ...(entity.projection.illustration.outfits?.length
                ? {
                    outfits: entity.projection.illustration.outfits.map((outfit) => ({
                      id: outfit.id,
                      name: outfit.name,
                      promptMd: '',
                      ...(outfit.referenceImageId
                        ? { referenceImageId: outfit.referenceImageId }
                        : {}),
                    })),
                  }
                : {}),
            },
          }
        : {}),
      ...(entity.projection.storyUi?.assetAliases?.length
        ? {
            storyUi: {
              assetAliases: entity.projection.storyUi.assetAliases.map((a) => ({ ...a })),
            },
          }
        : {}),
    },
  }));

  const entitiesById = new Map(visible.entities.map((entity) => [entity.id, entity]));
  const povLabel = formatPerspectiveLabel(effectivePolicy, entitiesById);
  const activeCastSummary = castResult.cast.map((member) => ({
    entityId: member.entityId,
    name: entitiesById.get(member.entityId)?.name ?? member.entityId,
    role: member.role,
  }));
  const visibleDisclosureSummary = visible.disclosures.flatMap<{
    title: string;
    mode: 'known' | 'authorized' | 'dramatic_irony';
  }>((disc) => {
    if (disc.kind === 'known-fact') {
      return [
        {
          title: disc.title,
          mode: disc.authorizedForTurn || disc.authorizedShareForTurn ? 'authorized' : 'known',
        },
      ];
    }
    if (disc.kind === 'dramatic-irony') {
      return [{ title: disc.title, mode: 'dramatic_irony' }];
    }
    return [];
  });
  const surfaceOnlyDisclosureCount = visible.disclosures.filter(
    (disc) => disc.kind === 'surface-only'
  ).length;

  const requiresCardPolicyHash = hasNarrativeCardPolicyIsolation(graph, replayed);

  // 9. Frozen input + lightweight settled receipt (ZERO truth_md or reveal_condition_md!)
  const narrative: FrozenNarrativeInput = {
    workId: bot.id,
    workRevision: bot.revision,
    isNativeWork: isNative,
    graphDigest,
    ledgerDigest: replayed.digest,
    visibilityKey: visible.visibilityKey,
    policyKey: visible.policyKey,
    storyGuideVisibilityKey: guideProjection.visibilityKey,
    ...(requiresCardPolicyHash ? { storyGuidePolicyKey: guideProjection.policyKey } : {}),
    effectivePolicy,
    cast: castResult.cast,
    candidates: castResult.candidates,
    ...(castResult.activeLocationId ? { activeLocationId: castResult.activeLocationId } : {}),
    canonEntityIndexMd,
    ...(canonEntityIndexMd ? { indexedEntityResourceIds } : {}),
    ...(Object.keys(entityResourceAliases).length > 0 ? { entityResourceAliases } : {}),
    turnFrameMd,
    turnFrameTelemetry,
    loadedResourceIds,
    visibleResources,
    ...(storyGuideVisibleResources ? { storyGuideVisibleResources } : {}),
    visibleHistory: visible.history,
    storyUiAssetUrls,
    allowedVisualImageIds,
    allowedVisualImageUrls: projectedAssets.allowedImageUrls,
    visualEntities,
    ...(selectedVisualScene ? { visualScene: toFrozenVisualScene(selectedVisualScene) } : {}),
    inlineBotAssets: projectedAssets.inlineAssets,
    povLabel,
    ...(inheritedPerspective ? { inheritedPerspective } : {}),
    ...(responseUnitNormalized ? { responseUnitNormalized } : {}),
    activeCastSummary,
    ...(visibleDisclosureSummary.length > 0 ? { visibleDisclosureSummary } : {}),
    ...(surfaceOnlyDisclosureCount > 0 ? { surfaceOnlyDisclosureCount } : {}),
    factCount: visible.facts.length,
    openThreadCount: visible.openThreads.length,
    hasStrictEpistemics,
    hasAuthoritativePerspective,
    ...(readScope ? { readScope } : {}),
    ...(activeTimeAnchor ? { timeAnchor: activeTimeAnchor } : {}),
    ...(flashbackSceneNumber !== undefined ? { flashbackSceneNumber } : {}),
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
    ...(activeTimeAnchor ? { timeAnchor: activeTimeAnchor } : {}),
    ...(readScope ? { readScope } : {}),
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
  audience: Exclude<VisibilityAudience, 'writer'>,
  options: { throughSourceId?: string | null } = {}
): { bot: LibraryContent; visible: VisibleNarrativeContext; policyHash?: string } | undefined {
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

  const head = options.throughSourceId !== undefined ? options.throughSourceId : chat.headRevision;
  const graph = readNarrativeGraph(store.db, bot.id);
  const history = store.history(head);
  const ancestry = history.map((entry) => ({
    revision: entry.revision,
    contentHash: entry.contentHash ?? sha256Hex(entry.text),
  }));
  const events = store.narrativeLedger.listAncestryEvents(chatId, head);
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
    const peeked = store.narrativeLedger.peekTurnFrame(chatId, head);
    sceneOverrides = peeked.defaults.sceneOverrides;
    const profile = store.product.snapshot(chatId, 'inspect', head);
    const dummySnapshot: RunSnapshot = {
      chatId,
      parentRevision: head,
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
      branchHead: head,
    },
    history,
    sceneOverrides,
    isNative ? bot.work.defaultLocationId : undefined
  );
  const requiresCardPolicyHash = hasNarrativeCardPolicyIsolation(graph, replayed);
  const policyHash = requiresCardPolicyHash
    ? computeDurableCardPolicyHash(visible.policyKey)
    : undefined;
  return { bot, visible, ...(policyHash ? { policyHash } : {}) };
}

/**
 * Projects scene visibility overrides onto history for translation CBS evaluation (P0-5):
 * preserves the target scene itself as verbatim while enforcing omitted/restricted overrides
 * (with fail-closed stale hash protection) on all other scenes so `{{previouscharchat}}` etc.
 * can NEVER resurrect excluded/restricted prior scenes into `sourceText`.
 */
export function resolveTranslationVisibleHistory(
  store: Store,
  chatId: string,
  history: RunSnapshot['history'],
  targetSourceId: string
): ProjectedScene[] | undefined {
  const frame = store.narrativeLedger.readFrame(chatId);
  const overrides = frame.defaults.sceneOverrides;
  if (!overrides || Object.keys(overrides).length === 0) return undefined;
  return history.map((entry) => {
    const currentHash = entry.contentHash ?? sha256Hex(entry.text);
    if (entry.revision === targetSourceId) {
      return {
        kind: 'verbatim',
        sourceId: entry.revision,
        sourceHash: currentHash,
        text: entry.text,
      };
    }
    const override = overrides[entry.revision];
    if (!sceneInContext(entry) || override?.kind === 'omitted') {
      return { kind: 'omitted', sourceId: entry.revision };
    }
    if (override?.kind === 'restricted') {
      const staleHash = Boolean(override.sourceHash && override.sourceHash !== currentHash);
      if (!override.visibleText.trim() || staleHash) {
        return { kind: 'omitted', sourceId: entry.revision };
      }
      return {
        kind: 'restricted',
        sourceId: entry.revision,
        visibleText: override.visibleText,
        projectionHash: sha256Hex(override.visibleText),
      };
    }
    return {
      kind: 'verbatim',
      sourceId: entry.revision,
      sourceHash: currentHash,
      text: entry.text,
    };
  });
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
 * character cards while preserving prior policyHash & basis (including undefined) on unmodified
 * cards so manual saves never silently drop user cards OR launder other-POV/branch cards (Lia F4 + P0-4).
 * Brand-new manual work-wide cards keep `basis: undefined` so they stay independent of generated branch cards.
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
  const existingByScopedName = new Map(
    existingCards.map((card) => [
      `${card.name.trim().toLowerCase()}\0${storyGuideCardScopeKey(card)}`,
      card,
    ])
  );
  const existingManualByName = new Map<string, StoryGuideCharacterCard>();
  const maxExistingTsByName = new Map<string, number>();
  for (const card of existingCards) {
    const nameKey = card.name.trim().toLowerCase();
    if (!card.basis && !existingManualByName.has(nameKey)) {
      existingManualByName.set(nameKey, card);
    }
    const ts = Date.parse(card.updatedAt);
    if (nameKey && Number.isFinite(ts)) {
      const currentMax = maxExistingTsByName.get(nameKey) ?? Number.NEGATIVE_INFINITY;
      if (ts > currentMax) maxExistingTsByName.set(nameKey, ts);
    }
  }
  const baseNowMs = Date.now();

  return normalized.map((card) => {
    const nameKey = card.name.trim().toLowerCase();
    const prev =
      existingById.get(card.id) ??
      existingByScopedName.get(`${nameKey}\0${storyGuideCardScopeKey(card)}`) ??
      (!card.basis ? existingManualByName.get(nameKey) : undefined);
    const { policyHash: _ignoredPolicy, basis: _ignoredBasis, ...rest } = card;
    if (prev && storyGuideCardContentEqual(prev, card)) {
      return {
        ...rest,
        updatedAt: prev.updatedAt,
        ...(prev.policyHash ? { policyHash: prev.policyHash } : {}),
        ...(prev.basis ? { basis: prev.basis } : {}),
      };
    }
    const prevTs = prev ? Date.parse(prev.updatedAt) : Number.NaN;
    const maxSameNameTs = maxExistingTsByName.get(nameKey);
    const refreshedMs = Math.max(
      baseNowMs,
      Number.isFinite(prevTs) ? prevTs + 1 : Number.NEGATIVE_INFINITY,
      maxSameNameTs !== undefined ? maxSameNameTs + 1 : Number.NEGATIVE_INFINITY
    );
    return {
      ...rest,
      updatedAt: new Date(refreshedMs).toISOString(),
      ...(currentPolicyHash ? { policyHash: currentPolicyHash } : {}),
      // Preserve branch basis if the author edited an existing branch-generated card so branch facts
      // are never accidentally laundered across sibling branches; new manual cards have basis: undefined.
      ...(prev?.basis ? { basis: prev.basis } : {}),
    };
  });
}

const EYES_FACT_LABELS: Readonly<Record<FactType, string>> = {
  possession: '소지품',
  location: '위치',
  injury: '부상과 상태',
  status: '상태',
  relationship: '관계',
  event: '사건',
  world: '세계 변화',
};

/**
 * Zero-LLM, strictly read-only character epistemic & voice inspector ("인물의 눈으로 보기").
 * NEVER mutates chat defaults, NEVER consumes 1-shot TurnDirection or revealAuthorizations.
 */
export function inspectNarrativeEyes(
  store: Store,
  params: { chatId: string; entityId: string; anchorSourceId?: string | null }
) {
  const chat = store.chat(params.chatId);
  const bot = store.product.stored('content', chat.botId);
  const graph = readNarrativeGraph(store.db, bot.id);
  const needle = params.entityId.trim();
  const needleLower = needle.toLowerCase();
  const activeEntities = graph.entities.filter((item) => !item.archived);
  const entity =
    activeEntities.find((item) => item.id === needle) ??
    activeEntities.find((item) => item.slug.toLowerCase() === needleLower) ??
    activeEntities.find(
      (item) =>
        item.name === needle ||
        item.name.toLowerCase() === needleLower ||
        item.aliases.some((alias) => alias === needle || alias.toLowerCase() === needleLower)
    );
  if (!entity) throw new AppError(404, 'NARRATIVE_ENTITY_NOT_FOUND');

  const fullHistory = store.history(chat.headRevision);
  let mode: 'present' | 'flashback' = 'present';
  let history = fullHistory;
  let readThrough: string | null = chat.headRevision;
  let effectiveParentRevision: string | null = chat.headRevision;
  let anchorSourceId: string | null = null;
  let anchorSceneNumber: number | null = null;
  let timeAnchor: NarrativeTimeAnchor | undefined;

  if (params.anchorSourceId === null) {
    mode = 'flashback';
    history = [];
    readThrough = null;
    effectiveParentRevision = null;
    anchorSourceId = null;
    anchorSceneNumber = 0;
  } else if (params.anchorSourceId !== undefined) {
    const anchorIdx = fullHistory.findIndex((entry) => entry.revision === params.anchorSourceId);
    if (anchorIdx >= 0) {
      const anchorScene = fullHistory[anchorIdx]!;
      mode = 'flashback';
      history = fullHistory.slice(0, anchorIdx + 1);
      readThrough = anchorScene.revision;
      anchorSourceId = anchorScene.revision;
      anchorSceneNumber = anchorIdx + 1;
      timeAnchor = {
        sourceId: anchorScene.revision,
        sourceHash: anchorScene.contentHash ?? sha256Hex(anchorScene.text),
      };
    } else {
      let ownedOffHead = false;
      try {
        ownedOffHead = store.sourceMetadata(params.anchorSourceId).chatId === chat.id;
      } catch {
        ownedOffHead = false;
      }
      if (!ownedOffHead) throw new AppError(404, 'READING_SCENE_NOT_FOUND');
      const branchHistory = store.history(params.anchorSourceId);
      const anchorScene = branchHistory.at(-1);
      if (!anchorScene) throw new AppError(404, 'READING_SCENE_NOT_FOUND');
      mode = 'flashback';
      history = branchHistory;
      readThrough = anchorScene.revision;
      effectiveParentRevision = anchorScene.revision;
      anchorSourceId = anchorScene.revision;
      anchorSceneNumber = branchHistory.length;
      timeAnchor = {
        sourceId: anchorScene.revision,
        sourceHash: anchorScene.contentHash ?? sha256Hex(anchorScene.text),
      };
    }
  }

  const profile = store.product.snapshot(chat.id, 'inspect', effectiveParentRevision);
  const snapshot: RunSnapshot = {
    chatId: chat.id,
    parentRevision: effectiveParentRevision,
    ...(mode === 'flashback'
      ? {
          readScope: {
            writeParentRevision: effectiveParentRevision,
            readThroughRevision: readThrough,
            mode: 'flashback' as const,
          },
        }
      : {}),
    settingsRevision: chat.settingsRevision,
    settings: chat.settings,
    request: '',
    history,
    resources: [],
    profile,
  };

  const peeked = store.narrativeLedger.peekTurnFrame(chat.id, chat.headRevision);
  const effectiveDirection =
    mode === 'flashback' ? undefined : (peeked.activeDirection ?? undefined);
  const replayed = replayForSnapshot(store, bot, graph, snapshot);
  const { staging: openingStaging } = resolveOpeningStaging(store, bot, snapshot);
  const { effectivePolicy } = resolveEffectivePolicyAndPerspective({
    bot,
    snapshot,
    graph,
    defaults: peeked.defaults,
    mergedDirection: effectiveDirection,
    openingStaging,
  });

  // Character Eyes strictly reflects what the inspected character knows (never writer-level
  // dramatic irony, which would leak secret titles, secret-gated facts/relations/voice seeds).
  const eyesEpistemicMode =
    effectivePolicy.context.epistemicMode === 'dramatic_irony'
      ? 'strict'
      : effectivePolicy.context.epistemicMode;
  const visible = evaluateNarrativeVisibility(
    graph,
    replayed,
    {
      focalEntityId: entity.id,
      audience: 'writer',
      narration: 'limited',
      epistemicMode: eyesEpistemicMode,
      authorizedSecretIds: [],
      branchHead: readThrough,
      ...(timeAnchor ? { timeAnchor } : {}),
    },
    history,
    peeked.defaults.sceneOverrides,
    isNativeWorkContent(bot) ? bot.work.defaultLocationId : undefined
  );

  const entityNameById = new Map(visible.entities.map((item) => [item.id, item.name]));
  const truthVisibleSet = new Set(visible.truthVisibleEpistemicIds);

  const knownFacts: {
    kind: 'epistemic' | 'ledger';
    id: string;
    title: string;
    textMd: string;
  }[] = [];
  for (const disclosure of visible.disclosures) {
    if (disclosure.kind === 'known-fact') {
      knownFacts.push({
        kind: 'epistemic',
        id: disclosure.epistemicId,
        title: disclosure.title,
        textMd: disclosure.truthMd,
      });
    }
  }
  for (const fact of visible.facts) {
    knownFacts.push({
      kind: 'ledger',
      id: fact.eventId,
      title: EYES_FACT_LABELS[fact.factType],
      textMd: fact.textMd,
    });
  }

  const beliefs: {
    epistemicId: string | null;
    title: string | null;
    state: 'believes' | 'suspects';
    perceivedMd: string;
  }[] = [];
  for (const epistemic of graph.epistemics) {
    const replayedHolders = replayed.epistemicStates[epistemic.id];
    const hasReplayed = Boolean(replayedHolders && Object.hasOwn(replayedHolders, entity.id));
    const replayedHolder = hasReplayed ? replayedHolders![entity.id] : undefined;
    const baseHolder = epistemic.holders.find((holder) => holder.holderEntityId === entity.id);
    const state = replayedHolder?.state ?? baseHolder?.state ?? 'unaware';
    if (state !== 'believes' && state !== 'suspects') continue;
    const perceivedMd = (
      hasReplayed ? (replayedHolder?.perceivedMd ?? '') : (baseHolder?.perceivedMd ?? '')
    ).trim();
    if (!perceivedMd) continue;
    const isTruthVisible = truthVisibleSet.has(epistemic.id);
    beliefs.push({
      epistemicId: isTruthVisible ? epistemic.id : null,
      title: isTruthVisible ? epistemic.title : null,
      state,
      perceivedMd,
    });
  }

  const observableCues: {
    holderEntityId: string;
    holderName: string;
    observableBehaviorMd?: string;
    coverStoryMd?: string;
    permittedCluesMd?: string;
  }[] = [];
  for (const disclosure of visible.disclosures) {
    if (disclosure.kind !== 'surface-only' && disclosure.kind !== 'dramatic-irony') continue;
    for (const surface of disclosure.holderSurfaces) {
      if (!surface.observableBehaviorMd && !surface.coverStoryMd && !surface.permittedCluesMd) {
        continue;
      }
      observableCues.push({
        holderEntityId: surface.holderEntityId,
        holderName: entityNameById.get(surface.holderEntityId) ?? surface.holderEntityId,
        ...(surface.observableBehaviorMd
          ? { observableBehaviorMd: surface.observableBehaviorMd }
          : {}),
        ...(surface.coverStoryMd ? { coverStoryMd: surface.coverStoryMd } : {}),
        ...(surface.permittedCluesMd ? { permittedCluesMd: surface.permittedCluesMd } : {}),
      });
    }
  }

  const activeRelations = visible.relations
    .filter((rel) => rel.fromEntityId === entity.id || rel.toEntityId === entity.id)
    .map((rel) => {
      const partnerEntityId = rel.fromEntityId === entity.id ? rel.toEntityId : rel.fromEntityId;
      return {
        id: rel.id,
        partnerEntityId,
        partnerName: entityNameById.get(partnerEntityId) ?? partnerEntityId,
        relationKind: rel.relationKind,
        direction: rel.direction,
        summaryMd: rel.summaryMd,
        voiceHintMd: rel.voiceHintMd,
      };
    });

  const partnerIds = [...new Set(activeRelations.map((rel) => rel.partnerEntityId))].slice(0, 6);
  const castForVoice: CastSelection[] = [
    {
      entityId: entity.id,
      role: 'focal',
      confidence: 'high',
      selectedTiers: [0, 1],
      evidence: [{ kind: 'author-focal', detail: 'eyes-inspector' }],
    },
    ...partnerIds.map(
      (partnerId): CastSelection => ({
        entityId: partnerId,
        role: 'present',
        confidence: 'medium',
        selectedTiers: [0, 1],
        evidence: [{ kind: 'author-include', detail: 'active-relation-partner' }],
      })
    ),
  ];
  const voices = selectVoicesForCast(visible, castForVoice, {
    policy: {
      ...effectivePolicy,
      perspective: {
        ...effectivePolicy.perspective,
        distance: 'limited',
        focalEntityId: entity.id,
        focalCharacterName: entity.name,
      },
    },
    request: '',
    direction: effectiveDirection,
    openingStaging,
  });
  const focalVoice = voices.find((voice) => voice.entityId === entity.id);
  const baselineMd = entity.voiceProfile.baselineMd?.trim();

  return {
    chatId: chat.id,
    entityId: entity.id,
    entityName: entity.name,
    mode,
    anchorSourceId,
    anchorSceneNumber,
    epistemicMode: effectivePolicy.context.epistemicMode,
    knownFacts,
    beliefs,
    observableCues,
    activeRelations,
    voicePreview: {
      ...(baselineMd ? { baselineMd } : {}),
      selectedSeeds: (focalVoice?.seeds ?? []).map((seed) => ({
        id: seed.id,
        title: seed.title,
        channel: seed.channel,
        textMd: seed.textMd,
      })),
    },
    hiddenSecretCount: visible.withheldSecretCount,
  };
}
