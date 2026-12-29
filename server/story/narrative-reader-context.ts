import { botAssetsEnabled } from '../../core/chat-settings.js';
import { selectActiveCast, type CastSelection } from '../../core/cast-selection.js';
import { isNativeWorkContent, type LibraryContent } from '../../core/content-model.js';
import type { CreativePolicy } from '../../core/creative-policy.js';
import type { FrozenNarrativeInput } from '../../core/entity-projection.js';
import {
  replayNarrativeLedger,
  type FactType,
  type NarrativeTimeAnchor,
} from '../../core/narrative-ledger.js';
import {
  evaluateNarrativeVisibility,
  type ProjectedScene,
  type SceneVisibilityOverride,
  type VisibilityAudience,
  type VisibilityNarration,
  type VisibilityScope,
  type VisibleNarrativeContext,
} from '../../core/narrative-visibility.js';
import { type selectVisualScene, toFrozenVisualScene } from '../../core/native-visual-scene.js';
import { sceneInContext } from '../../core/scene-context.js';
import { sha256Hex } from '../../core/sha256.js';
import type { RunSnapshot } from '../../core/types.js';
import { selectVoicesForCast } from '../../core/voice-selection.js';
import { AppError } from '../app-errors.js';
import { resolveWorkStateAtRevision } from '../chat/scene-tree.js';
import {
  hasNarrativeGraph,
  readNarrativeGraph,
  readNarrativeGraphDigest,
} from '../library/narrative-graph-store.js';
import type { Store } from '../store.js';
import {
  projectSceneAssets,
  type ReaderPresentationNarrativeCache,
  replayForSnapshot,
  resolveEffectivePolicyAndPerspective,
  resolveOpeningStaging,
  resolveSceneRead,
  selectVisibleScene,
} from './narrative-context-shared.js';
import { resolveOutfitMapForVisibleEntities } from './outfit-state.js';

/**
 * Lightweight reader-only narrative projection for `/presentation` rendering.
 * Runs the exact same visibility gate (`audience: 'reader'`, zero 1-shot secrets,
 * flashback/sceneOverride fidelity) while skipping writer-only work (tiktoken canon
 * entity index, voice selection, turn-frame markdown, visible resources) and avoiding
 * full-prose history + cast/visual selection when `visualReceipt` is already settled.
 */
export function resolveReaderPresentationNarrative(
  store: Store,
  snapshot: RunSnapshot,
  chatArg?: ReturnType<Store['chat']>,
  batchCache?: ReaderPresentationNarrativeCache
): FrozenNarrativeInput | undefined {
  const chat = chatArg ?? store.chat(snapshot.chatId);
  const bot = batchCache
    ? batchCache.getBot(snapshot)
    : snapshot.profile?.nativeWork && snapshot.profile.nativeWork.id === chat.botId
      ? snapshot.profile.nativeWork
      : store.product.stored('content', chat.botId);

  const isNative = isNativeWorkContent(bot);

  if (
    !isNative &&
    snapshot.readScope?.mode !== 'flashback' &&
    !(batchCache ? batchCache.hasGraph() : hasNarrativeGraph(store.db, bot.id)) &&
    !(batchCache
      ? batchCache.hasNarrativeActivity()
      : store.narrativeLedger.hasNarrativeActivity(snapshot.chatId))
  ) {
    return undefined;
  }

  const { graph, graphDigest } = batchCache
    ? batchCache.getGraphAndDigest()
    : (() => {
        const g = readNarrativeGraph(store.db, bot.id);
        return { graph: g, graphDigest: readNarrativeGraphDigest(store.db, bot.id, g) };
      })();
  const sceneOverrides = batchCache
    ? batchCache.getSceneOverrides()
    : store.narrativeLedger.peekTurnFrame(snapshot.chatId, snapshot.parentRevision).defaults
        .sceneOverrides;
  const allowBotAssets = botAssetsEnabled(snapshot.settings);
  const needsVisualSelection = isNative && allowBotAssets && !snapshot.visualReceipt;
  const {
    snapshot: snapshotForResolution,
    readScope,
    readThroughRevision,
    activeTimeAnchor,
  } = resolveSceneRead(store, snapshot, needsVisualSelection ? 'full' : 'metadata', batchCache);
  const replayed = replayForSnapshot(store, bot, graph, snapshotForResolution, batchCache);
  const opening = resolveOpeningStaging(store, bot, snapshotForResolution);
  const openingStaging = opening.staging;
  const { effectivePolicy, narration } = resolveEffectivePolicyAndPerspective({
    bot,
    snapshot: snapshotForResolution,
    graph,
    openingStaging,
  });

  const scope: VisibilityScope = {
    ...(effectivePolicy.perspective.focalEntityId
      ? { focalEntityId: effectivePolicy.perspective.focalEntityId }
      : {}),
    audience: 'reader',
    narration,
    epistemicMode: effectivePolicy.context.epistemicMode,
    authorizedSecretIds: [],
    branchHead: readThroughRevision,
    ...(activeTimeAnchor ? { timeAnchor: activeTimeAnchor } : {}),
  };
  const visible = evaluateNarrativeVisibility(
    graph,
    replayed,
    scope,
    snapshotForResolution.history,
    sceneOverrides,
    isNative ? bot.work.defaultLocationId : undefined
  );

  const { catalog, fields: assetFields } = projectSceneAssets(
    snapshotForResolution,
    bot,
    graph,
    visible,
    allowBotAssets
  );
  let cast: CastSelection[] = [];
  let activeLocationId: string | undefined;
  let selectedVisualScene: ReturnType<typeof selectVisualScene> | undefined;

  if (needsVisualSelection) {
    const castResult = selectActiveCast(visible, {
      openingStaging,
      request: snapshot.request,
      work: bot.work,
      autoInfer: effectivePolicy.context.preloadActiveCast,
    });
    cast = castResult.cast;
    activeLocationId = castResult.activeLocationId;

    const branchWorkState = resolveWorkStateAtRevision(
      store,
      snapshot.chatId,
      readThroughRevision
    ).values;
    const { stateOutfitByEntity } = resolveOutfitMapForVisibleEntities(
      branchWorkState.outfits,
      visible.entities
    );
    selectedVisualScene = selectVisibleScene(
      store,
      bot.work,
      visible,
      catalog,
      castResult,
      opening,
      stateOutfitByEntity
    );
  }

  return {
    workId: bot.id,
    workRevision: bot.revision,
    isNativeWork: isNative,
    graphDigest,
    ledgerDigest: replayed.digest,
    visibilityKey: visible.visibilityKey,
    policyKey: visible.policyKey,
    effectivePolicy,
    cast,
    ...(activeLocationId ? { activeLocationId } : {}),
    canonEntityIndexMd: '',
    turnFrameMd: '',
    loadedResourceIds: [],
    visibleResources: [],
    visibleHistory: visible.history,
    ...assetFields,
    ...(selectedVisualScene ? { visualScene: toFrozenVisualScene(selectedVisualScene) } : {}),
    povLabel: '',
    activeCastSummary: [],
    factCount: visible.facts.length,
    openThreadCount: visible.openThreads.length,
    hasStrictEpistemics: graph.epistemics.some(
      (epistemic) => !epistemic.defaultRevealed && epistemic.disclosurePolicy === 'strict'
    ),
    ...(readScope ? { readScope } : {}),
    ...(activeTimeAnchor ? { timeAnchor: activeTimeAnchor } : {}),
  };
}

/**
 * Evaluates a strictly public/audience-filtered VisibleNarrativeContext for downstream
 * auxiliary consumers (translator, illustrator, reader surfaces).
 */
export function resolveVisibleContextForChat(
  store: Store,
  chatId: string,
  audience: Exclude<VisibilityAudience, 'writer'>,
  options: { throughSourceId?: string | null } = {}
): { bot: LibraryContent; visible: VisibleNarrativeContext } | undefined {
  const chat = store.chat(chatId);
  const bot = store.product.stored('content', chat.botId);
  const isNative = isNativeWorkContent(bot);
  const hasGraph = hasNarrativeGraph(store.db, bot.id);
  if (
    !isNative &&
    !hasGraph &&
    !(audience === 'reader' && store.narrativeLedger.hasNarrativeActivity(chatId))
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

  if (audience === 'reader') {
    const peeked = store.narrativeLedger.peekTurnFrame(chatId, head);
    sceneOverrides = peeked.defaults.sceneOverrides;
    const profile = store.profiles.snapshot(chatId, 'inspect', head);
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
  return { bot, visible };
}

/**
 * Projects scene visibility overrides onto history for translation CBS evaluation (P0-5):
 * preserves the target scene itself as verbatim while enforcing omitted overrides
 * on all other scenes so `{{previouscharchat}}` etc.
 * can NEVER resurrect excluded prior scenes into `sourceText`.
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
    return {
      kind: 'verbatim',
      sourceId: entry.revision,
      sourceHash: currentHash,
      text: entry.text,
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

  const profile = store.profiles.snapshot(chat.id, 'inspect', effectiveParentRevision);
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
  const replayed = replayForSnapshot(store, bot, graph, snapshot);
  const { staging: openingStaging } = resolveOpeningStaging(store, bot, snapshot);
  const { effectivePolicy } = resolveEffectivePolicyAndPerspective({
    bot,
    snapshot,
    graph,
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
      reason: 'author-focal',
    },
    ...partnerIds.map(
      (partnerId): CastSelection => ({
        entityId: partnerId,
        role: 'reference',
        reason: 'request',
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
