import { botAssetsEnabled } from '../../core/chat-settings.js';
import { selectActiveCast } from '../../core/cast-selection.js';
import { isNativeWorkContent } from '../../core/content-model.js';
import { contextBudgetForModel } from '../../core/context-budget.js';
import { canonicalJson } from '../../core/creative-preset.js';
import { buildCanonEntityIndex, buildEntityResourceAliases } from '../../core/entity-index.js';
import { isSemanticIrSnapshot } from '../../core/lore-selection.js';
import { freezeNativeJevOptions } from '../../core/native-jev.js';
import {
  formatPerspectiveLabel,
  projectVisibleEntityResources,
  renderNarrativeTurnFrame,
  type FrozenNarrativeInput,
} from '../../core/entity-projection.js';
import {
  mergeTurnDirections,
  validateTurnDirection,
  type NarrativeReceipt,
  type TurnDirection,
} from '../../core/narrative-ledger.js';
import {
  evaluateNarrativeVisibility,
  isVisibilityRuleAllowed,
  type VisibilityAudience,
  type VisibilityScope,
} from '../../core/narrative-visibility.js';
import {
  projectWriterVisualPaletteWithState,
  resolveWorkVisualPresentation,
  toFrozenVisualScene,
  withVisualPaletteOverflow,
} from '../../core/native-visual-scene.js';
import { sha256Hex } from '../../core/sha256.js';
import { countTextTokens } from '../../core/text-tokens.js';
import type { RunSnapshot } from '../../core/types.js';
import {
  collectUnmatchedVoiceTagCandidates,
  selectVoicesForCast,
} from '../../core/voice-selection.js';
import { resolveWorkStateAtRevision } from '../chat/scene-tree.js';
import {
  hasNarrativeGraph,
  readNarrativeGraph,
  readNarrativeGraphDigest,
} from '../library/narrative-graph-store.js';
import type { Store } from '../store.js';
import {
  projectSceneAssets,
  replayForSnapshot,
  resolveEffectivePolicyAndPerspective,
  resolveOpeningStaging,
  resolveSceneRead,
  runValidated,
  selectVisibleScene,
} from './narrative-context-shared.js';
import { resolveOutfitMapForVisibleEntities } from './outfit-state.js';

export type { FrozenNarrativeInput };
export {
  createReaderPresentationNarrativeCache,
  enrichTurnFrameWithPerspective,
  type ReaderPresentationNarrativeCache,
} from './narrative-context-shared.js';
export {
  inspectNarrativeEyes,
  resolveReaderPresentationNarrative,
  resolveTranslationVisibleHistory,
  resolveVisibleContextForChat,
} from './narrative-reader-context.js';

export function resolveNarrativeContext(
  store: Store,
  input: RunSnapshot,
  options: {
    consumeDirection: boolean;
    inlineDirection?: TurnDirection;
    audience?: VisibilityAudience;
  }
): { narrative: FrozenNarrativeInput; narrativeReceipt: NarrativeReceipt } | undefined {
  const { snapshot, readScope, isFlashback, readThroughRevision, activeTimeAnchor } =
    resolveSceneRead(store, input);
  const flashbackSceneNumber = isFlashback ? snapshot.history.length : undefined;
  const chat = store.chat(snapshot.chatId);
  const bot =
    snapshot.profile?.nativeWork && snapshot.profile.nativeWork.id === chat.botId
      ? snapshot.profile.nativeWork
      : store.product.stored('content', chat.botId);

  const inlineDirection = options.inlineDirection
    ? runValidated(() => validateTurnDirection(options.inlineDirection))
    : undefined;

  const isNative = isNativeWorkContent(bot);

  // Fast path: 100% zero-cost passthrough for legacy chats without narrative state.
  if (
    !isNative &&
    !inlineDirection &&
    snapshot.readScope?.mode !== 'flashback' &&
    !hasNarrativeGraph(store.db, bot.id) &&
    !store.narrativeLedger.hasNarrativeActivity(snapshot.chatId)
  ) {
    return undefined;
  }

  const graph = readNarrativeGraph(store.db, bot.id);
  const graphDigest = readNarrativeGraphDigest(store.db, bot.id, graph);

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

  const replayed = replayForSnapshot(store, bot, graph, snapshot);

  const opening = resolveOpeningStaging(store, bot, snapshot);
  const openingStaging = opening.staging;
  const { effectivePolicy, effectivePerspective, narration } = resolveEffectivePolicyAndPerspective(
    {
      bot,
      snapshot,
      graph,
      openingStaging,
    }
  );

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
    branchHead: readThroughRevision,
    ...(activeTimeAnchor ? { timeAnchor: activeTimeAnchor } : {}),
  };
  const visible = evaluateNarrativeVisibility(
    graph,
    replayed,
    scope,
    snapshot.history,
    isNative ? bot.work.defaultLocationId : undefined
  );

  const castOptions = {
    openingStaging,
    request: snapshot.request,
    ...(isNative ? { work: bot.work } : {}),
    autoInfer: effectivePolicy.context.preloadActiveCast,
  };
  const castResult = selectActiveCast(visible, castOptions);
  const nativeJev = isNative && audience === 'writer' && isSemanticIrSnapshot(snapshot);

  // Keep turn-dependent voices out of the public prefix, and skip examples already there.
  const canon = buildCanonEntityIndex(visible, { voiceMode: effectivePolicy.context.voice });
  const { markdown: canonEntityIndexMd, indexedEntityIds } = canon;
  const voiceOptions = {
    policy: effectivePolicy,
    request: snapshot.request,
    openingStaging,
    staticBaselineSeedIds: new Set(canon.staticBaselineSeedIds),
  };
  const voiceSelection =
    nativeJev && effectivePolicy.context.voice === 'situational'
      ? collectUnmatchedVoiceTagCandidates(visible, castResult.cast, voiceOptions)
      : undefined;
  const voices =
    voiceSelection?.voices ?? selectVoicesForCast(visible, castResult.cast, voiceOptions);
  const indexedEntityResourceIds = indexedEntityIds.map(
    (entityId) => `entity:${bot.id}:${entityId}`
  );

  const allowBotAssets = botAssetsEnabled(snapshot.settings);
  const { catalog, fields: assetFields } = projectSceneAssets(
    snapshot,
    bot,
    graph,
    visible,
    allowBotAssets
  );
  const branchWorkState = resolveWorkStateAtRevision(
    store,
    snapshot.chatId,
    readThroughRevision
  ).values;
  const { stateOutfitByEntity, stateOutfitLabels } = resolveOutfitMapForVisibleEntities(
    branchWorkState.outfits,
    visible.entities
  );

  const selectedVisualScene =
    isNative && allowBotAssets
      ? selectVisibleScene(
          store,
          bot.work,
          visible,
          catalog,
          castResult,
          opening,
          stateOutfitByEntity,
          snapshot.request
        )
      : undefined;
  const effectiveVisualDensity = isNative
    ? resolveWorkVisualPresentation({
        presentation: bot.work.presentation,
        visuals: bot.work.visuals,
        workValues: snapshot.workDirection?.values,
      }).defaultDensity
    : undefined;
  const visualPaletteResult =
    isNative &&
    allowBotAssets &&
    audience === 'writer' &&
    selectedVisualScene &&
    effectiveVisualDensity !== 'off'
      ? projectWriterVisualPaletteWithState(catalog, selectedVisualScene, visible.entities, {
          ...(effectiveVisualDensity ? { effectiveDensity: effectiveVisualDensity } : {}),
        })
      : undefined;
  const visualPaletteMd = visualPaletteResult?.markdown ?? '';
  const writerJevVisualScene =
    selectedVisualScene && visualPaletteResult
      ? withVisualPaletteOverflow(selectedVisualScene, visualPaletteResult)
      : selectedVisualScene;

  const truthSetForWriter = new Set(visible.truthVisibleEpistemicIds);
  const unlockedPrivateCanonDocs = isNative
    ? (bot.work.documents ?? []).filter(
        (doc) =>
          doc.mode === 'canon' &&
          Boolean(doc.visibility && doc.visibility.kind !== 'public') &&
          doc.textMd.trim().length > 0 &&
          isVisibilityRuleAllowed(doc.visibility!, visible.scope, truthSetForWriter)
      )
    : [];
  const preloadDocs = (references: typeof castResult, context: typeof visible) => {
    if (!isNative || audience !== 'writer' || effectivePolicy.context.preloadActiveCast === false) {
      return [];
    }
    const truths =
      context === visible ? truthSetForWriter : new Set(context.truthVisibleEpistemicIds);
    const activeCastEntityIds = new Set(
      references.cast.filter((member) => member.role !== 'absent').map((member) => member.entityId)
    );
    if (references.activeLocationId) activeCastEntityIds.add(references.activeLocationId);
    const openingSituationTags = new Set(
      (openingStaging?.situationTags ?? [])
        .map((tag) => tag.trim().toLocaleLowerCase())
        .filter((tag) => tag.length >= 2)
    );
    const requestLower = (snapshot.request ?? '').toLocaleLowerCase();
    const matchesRequestTag = (normalized: string) => {
      if (/^[a-z0-9_-]+$/u.test(normalized)) {
        const escapedTag = normalized.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
        return new RegExp(`(?<![a-z0-9_])${escapedTag}(?![a-z0-9_])`, 'u').test(requestLower);
      }
      return requestLower.includes(normalized);
    };
    const MAX_AUTO_PRELOAD_DOC_TOKENS = 2_400;
    const picked: NonNullable<typeof bot.work.documents>[number][] = [];
    let usedTokens = 0;
    for (const doc of bot.work.documents ?? []) {
      if (doc.mode === 'canon' || !doc.textMd.trim()) continue;
      if (doc.visibility && !isVisibilityRuleAllowed(doc.visibility, context.scope, truths)) {
        continue;
      }
      const entityMatch = Boolean(doc.entityIds?.some((id) => activeCastEntityIds.has(id)));
      const tagMatch = Boolean(
        doc.tags?.some((tag) => {
          const normalized = tag.trim().toLocaleLowerCase();
          return (
            normalized.length >= 2 &&
            (openingSituationTags.has(normalized) || matchesRequestTag(normalized))
          );
        })
      );
      if (!entityMatch && !tagMatch) continue;
      const cost = countTextTokens(`### ${doc.title}\n${doc.textMd.trim()}\n\n`);
      if (usedTokens + cost > MAX_AUTO_PRELOAD_DOC_TOKENS) continue;
      picked.push(doc);
      usedTokens += cost;
    }
    return picked;
  };
  const autoPreloadedOnDemandDocs = preloadDocs(castResult, visible);
  const turnFrameDocs = [...unlockedPrivateCanonDocs, ...autoPreloadedOnDemandDocs];
  const canonDocumentsMd =
    turnFrameDocs.length > 0
      ? `## 참고 문서\n\n${turnFrameDocs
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
      .filter(([k]) => k !== 'outfits' && k !== 'bgm' && !k.startsWith('_') && !k.startsWith('ui.'))
      .slice(0, 32);
    if (customEntries.length > 0) {
      const parts: string[] = [];
      let totalChars = 0;
      for (const [k, v] of customEntries) {
        const raw = typeof v === 'string' ? v : JSON.stringify(v);
        const clipped = raw.length > 240 ? `${raw.slice(0, 237)}...` : raw;
        const entry = `${k}=${clipped}`;
        if (totalChars + entry.length > 4_000 && parts.length > 0) break;
        parts.push(entry);
        totalChars += entry.length + 2;
      }
      if (parts.length > 0) {
        sceneStateLines.push(`- 장면 상태값: ${parts.join(', ')}`);
      }
    }
  }
  const sceneStateMd =
    sceneStateLines.length > 0 ? `## 현재 장면 상태\n\n${sceneStateLines.join('\n')}` : '';

  const mainInputTokenLimit = (() => {
    const mainModel = snapshot.profile?.models.main;
    if (!mainModel) return undefined;
    try {
      return contextBudgetForModel(mainModel).inputTokenLimit;
    } catch {
      return undefined;
    }
  })();

  const {
    turnFrameMd,
    loadedResourceIds: frameLoadedResourceIds,
    hasOmittedLedgerItems,
    telemetry: turnFrameTelemetry,
  } = renderNarrativeTurnFrame(visible, castResult, voices, effectivePolicy, bot.id, {
    request: snapshot.request,
    canon,
    ...(mainInputTokenLimit !== undefined ? { maxInputTokens: mainInputTokenLimit } : {}),
    ...(visualPaletteMd ? { visualPaletteMd } : {}),
    ...(canonDocumentsMd ? { canonDocumentsMd } : {}),
    ...(sceneStateMd ? { sceneStateMd } : {}),
    ...(activeTimeAnchor && flashbackSceneNumber !== undefined
      ? { flashback: { sceneNumber: flashbackSceneNumber, sourceId: activeTimeAnchor.sourceId } }
      : isFlashback && readThroughRevision === null
        ? { flashback: { sceneNumber: 0, sourceId: null } }
        : {}),
  });
  const loadedResourceIds = [
    ...new Set([
      ...frameLoadedResourceIds,
      ...turnFrameDocs.map((doc) => `doc:${bot.id}:${doc.id}`),
    ]),
  ];
  const visibleResources = projectVisibleEntityResources(
    visible,
    bot.id,
    snapshot.chatId,
    bot.revision,
    {
      includeLedgerResource: hasOmittedLedgerItems,
      ...(!canon.staticSheetEntityIds.length
        ? { uncachedVoice: effectivePolicy.context.voice }
        : {}),
      ...(isNative && bot.work.documents
        ? { documents: bot.work.documents, documentScope: visible.scope }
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
  // Evaluate reader/translator resources independently so non-writer consumers never inherit
  // writer-only secret relations (visibility: 'secret', epistemicId: null), 1-shot reveals,
  // or writer-only dramatic_irony disclosures. Share resource reference only when outputs are identical.
  const readerVisible =
    audience === 'writer'
      ? evaluateNarrativeVisibility(
          graph,
          replayed,
          {
            ...scope,
            audience: 'reader',
            authorizedSecretIds: [],
            authorizedRecipientsBySecret: undefined,
          },
          snapshot.history,
          isNative ? bot.work.defaultLocationId : undefined
        )
      : visible;
  const projected =
    audience === 'writer'
      ? projectVisibleEntityResources(
          readerVisible,
          bot.id,
          snapshot.chatId,
          bot.revision,
          isNative && bot.work.documents
            ? { documents: bot.work.documents, documentScope: readerVisible.scope }
            : {}
        )
      : visibleResources;
  const readerVisibleResources =
    projected === visibleResources || canonicalJson(projected) === canonicalJson(visibleResources)
      ? visibleResources
      : projected;

  const entitiesById = new Map(visible.entities.map((entity) => [entity.id, entity]));
  const jevOptions = (() => {
    if (!nativeJev) return {};
    const scene = effectiveVisualDensity !== 'off' ? writerJevVisualScene : undefined;
    const writer = { scene, voice: voiceSelection, entitiesById };
    // Asset and seed visibility share the same rules for readers and writers
    // unless the writer knows additional truths. Rebuild before ranking in that case.
    if (
      canonicalJson(readerVisible.truthVisibleEpistemicIds) ===
      canonicalJson(visible.truthVisibleEpistemicIds)
    )
      return freezeNativeJevOptions(bot.id, writer, writer);
    const references = selectActiveCast(readerVisible, castOptions);
    const readerEntitiesById = new Map(readerVisible.entities.map((entity) => [entity.id, entity]));
    const readerScene = (() => {
      if (!scene) return undefined;
      const readerCatalog = projectSceneAssets(
        snapshot,
        bot,
        graph,
        readerVisible,
        allowBotAssets
      ).catalog;
      const baseReaderScene = selectVisibleScene(
        store,
        bot.work,
        readerVisible,
        readerCatalog,
        references,
        opening,
        stateOutfitByEntity,
        snapshot.request
      );
      const readerPalette = projectWriterVisualPaletteWithState(
        readerCatalog,
        baseReaderScene,
        readerVisible.entities,
        { ...(effectiveVisualDensity ? { effectiveDensity: effectiveVisualDensity } : {}) }
      );
      return withVisualPaletteOverflow(baseReaderScene, readerPalette);
    })();
    const reader = {
      scene: readerScene,
      voice: voiceSelection
        ? collectUnmatchedVoiceTagCandidates(readerVisible, references.cast, voiceOptions)
        : undefined,
      entitiesById: readerEntitiesById,
    };
    // A revealed thread can add a reference, and a long private example can
    // push another speaker beyond the 12k limit. Neither changes the questions.
    const readerFrame = renderNarrativeTurnFrame(
      readerVisible,
      references,
      reader.voice?.voices ?? selectVoicesForCast(readerVisible, references.cast, voiceOptions),
      effectivePolicy,
      bot.id,
      {
        canon,
        request: snapshot.request,
        ...(mainInputTokenLimit !== undefined ? { maxInputTokens: mainInputTokenLimit } : {}),
      }
    );
    const readerDocs = preloadDocs(references, readerVisible);
    return {
      ...freezeNativeJevOptions(bot.id, reader, writer),
      readerJevFrame: {
        loadedResourceIds: [
          ...readerFrame.loadedResourceIds,
          ...readerDocs.map((doc) => `doc:${bot.id}:${doc.id}`),
        ],
        entityIds: [
          ...references.cast.map((member) => member.entityId),
          ...(references.activeLocationId ? [references.activeLocationId] : []),
        ],
      },
    };
  })();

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
    ...(castResult.activeLocationId ? { activeLocationId: castResult.activeLocationId } : {}),
    canonEntityIndexMd,
    ...(canonEntityIndexMd
      ? {
          indexedEntityResourceIds,
          entityIndexTelemetry: {
            mode:
              canon.staticSheetEntityIds.length === visible.entities.length ? 'full' : 'compact',
            tokens: countTextTokens(canonEntityIndexMd),
            entities: visible.entities.length,
            indexed: indexedEntityIds.length,
          },
        }
      : {}),
    ...(Object.keys(entityResourceAliases).length > 0 ? { entityResourceAliases } : {}),
    turnFrameMd,
    turnFrameTelemetry,
    loadedResourceIds,
    visibleResources,
    ...(readerVisibleResources ? { readerVisibleResources } : {}),
    visibleHistory: visible.history,
    ...jevOptions,
    ...assetFields,
    ...(selectedVisualScene ? { visualScene: toFrozenVisualScene(selectedVisualScene) } : {}),
    povLabel,
    activeCastSummary,
    ...(visibleDisclosureSummary.length > 0 ? { visibleDisclosureSummary } : {}),
    ...(surfaceOnlyDisclosureCount > 0 ? { surfaceOnlyDisclosureCount } : {}),
    factCount: visible.facts.length,
    openThreadCount: visible.openThreads.length,
    hasStrictEpistemics,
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
      reasons: [member.reason],
    })),
    policyDigest: sha256Hex(canonicalJson(effectivePolicy)),
    graphDigest,
    ...(activeTimeAnchor ? { timeAnchor: activeTimeAnchor } : {}),
    ...(readScope ? { readScope } : {}),
  };

  return { narrative, narrativeReceipt };
}
