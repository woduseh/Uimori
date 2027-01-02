import type { CastSelectionResult } from '../../core/cast-selection.js';
import {
  contentImages,
  isNativeWorkContent,
  type LibraryContent,
} from '../../core/content-model.js';
import { type CreativePolicy, resolveCreativePolicy } from '../../core/creative-policy.js';
import { isNativeCreativeProgram } from '../../core/creative-preset.js';
import { projectVisibleStoryUiAssets } from '../../core/entity-projection.js';
import type { NarrativeGraph } from '../../core/narrative-entities.js';
import {
  replayNarrativeLedger,
  type ChatTurnFrameState,
  type NarrativeLedgerEvent,
  type PerspectiveOverride,
  type ReplayedNarrativeState,
} from '../../core/narrative-ledger.js';
import {
  policyVisibility,
  type ProjectedScene,
  type VisibleNarrativeContext,
} from '../../core/narrative-visibility.js';
import {
  revalidateSceneVisualReceipt,
  selectVisualScene,
  type SceneVisualReceipt,
} from '../../core/native-visual-scene.js';
import {
  collectArchivedOnlyImageIds,
  collectArchivedVisualImageIds,
  type NativeVisualCatalog,
  type NativeVisualEntityLike,
} from '../../core/native-visuals.js';
import type { NativeOpeningStaging, NativeWork } from '../../core/native-work.js';
import type { PackageStartSnapshot } from '../../core/package-start.js';
import { sha256Hex } from '../../core/sha256.js';
import type { RunSnapshot } from '../../core/types.js';
import { ValidationError } from '../../core/validation-error.js';
import { validationAppError } from '../app-errors.js';
import type { SourceHistoryMeta } from '../chat/source-store.js';
import { resolveFlashbackReadScope } from '../execution/flashback-scope.js';
import {
  hasNarrativeGraph,
  readNarrativeGraph,
  readNarrativeGraphDigest,
} from '../library/narrative-graph-store.js';
import { indexRisuAssetUrls, nativeRisuPackages } from '../risu/risu-native-context.js';
import type { Store } from '../store.js';

export type ReaderPresentationNarrativeCache = {
  getBot(snapshot: RunSnapshot): LibraryContent;
  hasGraph(): boolean;
  hasNarrativeActivity(): boolean;
  getGraphAndDigest(): { graph: NarrativeGraph; graphDigest: string };
  getHistoryMeta(headRevision: string | null): SourceHistoryMeta[];
  getAncestryEvents(ancestryIds: readonly string[]): NarrativeLedgerEvent[];
};

/**
 * Lightweight per-batch read cache for multi-scene `preparePresentationBatch` calls.
 * Shares chat-scoped bot/graph/frame/source-meta/ledger reads without altering per-scene replay.
 */
export function createReaderPresentationNarrativeCache(
  store: Store,
  chat: ReturnType<Store['chat']>
): ReaderPresentationNarrativeCache {
  let storedBot: LibraryContent | undefined;
  let hasGraphValue: boolean | undefined;
  let graphAndDigest: { graph: NarrativeGraph; graphDigest: string } | undefined;
  let hasActivity: boolean | undefined;
  const getHistoryMeta = store.sources.chatHistoryMetaLookup(chat.id);
  let ledgerBuckets:
    | { baseline: NarrativeLedgerEvent[]; bySource: Map<string, NarrativeLedgerEvent[]> }
    | undefined;

  return {
    getBot(snapshot) {
      if (snapshot.profile?.nativeWork?.id === chat.botId) return snapshot.profile.nativeWork;
      return (storedBot ??= store.product.stored('content', chat.botId));
    },
    hasGraph() {
      return (hasGraphValue ??= hasNarrativeGraph(store.db, chat.botId));
    },
    hasNarrativeActivity() {
      return (hasActivity ??= store.narrativeLedger.hasNarrativeActivity(chat.id));
    },
    getGraphAndDigest() {
      if (!graphAndDigest) {
        const graph = readNarrativeGraph(store.db, chat.botId);
        graphAndDigest = {
          graph,
          graphDigest: readNarrativeGraphDigest(store.db, chat.botId, graph),
        };
        hasGraphValue = true;
      }
      return graphAndDigest;
    },
    getHistoryMeta,
    getAncestryEvents(ancestryIds) {
      if (!ledgerBuckets) {
        const baseline: NarrativeLedgerEvent[] = [];
        const bySource = new Map<string, NarrativeLedgerEvent[]>();
        for (const event of store.narrativeLedger.listAllChatEvents(chat.id)) {
          if (event.sourceId === null) {
            baseline.push(event);
          } else {
            let bucket = bySource.get(event.sourceId);
            if (!bucket) {
              bucket = [];
              bySource.set(event.sourceId, bucket);
            }
            bucket.push(event);
          }
        }
        ledgerBuckets = { baseline, bySource };
      }
      const events = [...ledgerBuckets.baseline];
      for (const sourceId of ancestryIds) {
        const bucket = ledgerBuckets.bySource.get(sourceId);
        if (bucket) events.push(...bucket);
      }
      return events;
    },
  };
}

export function runValidated<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof ValidationError) throw validationAppError(error);
    throw error;
  }
}

function presetPolicyFromSnapshot(snapshot: RunSnapshot): CreativePolicy | undefined {
  const preset = snapshot.profile?.promptPresets?.main;
  if (!preset || !isNativeCreativeProgram(preset.program)) return undefined;
  return preset.program.defaultPolicy;
}

// Resolve the opening once. Its placement and visual preset have the same lifetime.
export function resolveOpeningStaging(store: Store, bot: LibraryContent, snapshot: RunSnapshot) {
  let start: Partial<PackageStartSnapshot> | undefined;
  if (!snapshot.history.length) start = snapshot.packageStart;
  else if (snapshot.history.length === 1) {
    const row = store
      .stmt(
        `SELECT json_extract(r.snapshot,'$.packageStart') AS packageStart
         FROM sources s JOIN runs r ON r.id=s.run_id WHERE s.id=?`
      )
      .get(snapshot.history[0]!.revision);
    if (typeof row?.packageStart === 'string') {
      try {
        const saved = JSON.parse(row.packageStart) as Partial<PackageStartSnapshot>;
        if (saved?.mode === 'authored') start = saved;
      } catch {
        // A missing historic start carries no staging.
      }
    }
  }
  const opening =
    start?.startId && isNativeWorkContent(bot)
      ? bot.work.openings.find((item) => item.id === start.startId)
      : undefined;
  return {
    staging: start?.staging ?? opening?.staging ?? null,
    visualPresetId: start?.visualPresetId ?? opening?.visualPresetId ?? null,
  };
}

/**
 * Reads the settled `visualReceipt` strictly from the latest non-omitted verbatim ancestor scene
 * along this branch (never sibling branches, never omitted scenes, never beyond flashback readThrough).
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

export function resolveEffectivePolicyAndPerspective({
  bot,
  snapshot,
  graph,
  openingStaging,
}: {
  bot: LibraryContent;
  snapshot: RunSnapshot;
  graph: NarrativeGraph;
  openingStaging: NativeOpeningStaging | null;
}) {
  const effectivePolicy = resolveCreativePolicy(
    presetPolicyFromSnapshot(snapshot),
    isNativeWorkContent(bot) ? bot.work.policy : undefined
  );
  const pov = effectivePolicy.perspective;
  if (openingStaging?.focalEntityId) {
    if (pov.distance === 'omniscient' || pov.distance === 'objective') pov.distance = 'limited';
    pov.focalEntityId = openingStaging.focalEntityId;
    delete pov.focalCharacterName;
  }

  const { narration } = policyVisibility(effectivePolicy);
  if (narration !== 'limited') {
    delete pov.focalEntityId;
    delete pov.focalCharacterName;
  } else if (pov.focalEntityId) {
    const focal = graph.entities.find((e) => e.id === pov.focalEntityId && !e.archived);
    if (focal) pov.focalCharacterName = focal.name;
    else delete pov.focalEntityId;
  } else if (pov.focalCharacterName) {
    const focal = findEntityByNameOrAlias(graph, pov.focalCharacterName);
    if (focal) {
      pov.focalEntityId = focal.id;
      pov.focalCharacterName = focal.name;
    }
  }

  const summary: PerspectiveOverride = {
    ...(pov.person !== 'auto' ? { person: pov.person } : {}),
    ...(pov.distance !== 'auto' ? { distance: pov.distance } : {}),
    ...(pov.focalEntityId ? { focalEntityId: pov.focalEntityId } : {}),
    ...(pov.unreliableNarrator ? { unreliableNarrator: true } : {}),
  };
  return {
    effectivePolicy,
    narration,
    effectivePerspective: Object.keys(summary).length ? summary : undefined,
  };
}

export function enrichTurnFrameWithPerspective(
  store: Store,
  frame: ChatTurnFrameState
): ChatTurnFrameState {
  const chat = store.chat(frame.chatId);
  const bot = store.product.stored('content', chat.botId);
  const history = store.history(chat.headRevision);
  const profile = store.profiles.snapshot(chat.id, 'inspect', chat.headRevision);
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
  const resolved = resolveEffectivePolicyAndPerspective({
    bot,
    snapshot: dummySnapshot,
    graph,
    openingStaging,
  });
  return {
    ...frame,
    chatHeadRevision: chat.headRevision,
    ...(resolved.effectivePerspective
      ? { effectivePerspective: resolved.effectivePerspective }
      : {}),
  };
}

function narrativeReadHead({ readScope, parentRevision }: RunSnapshot) {
  return readScope?.mode === 'flashback' ? readScope.readThroughRevision : parentRevision;
}

// Replay, visibility, staging and outfits all use the same read head. A reserved
// run already carries the frozen prefix. A reader may have only a receipt.
export function resolveSceneRead(
  store: Store,
  input: RunSnapshot,
  reader?: 'full' | 'metadata',
  batchCache?: ReaderPresentationNarrativeCache
) {
  let { history, readScope } = input;
  if (readScope?.mode === 'flashback') {
    if (reader || (history.at(-1)?.revision ?? null) !== readScope.readThroughRevision) {
      const resolved = resolveFlashbackReadScope(store, input.chatId, readScope, {
        capturedSources: input.capturedSources,
      });
      history = resolved.history;
      readScope = resolved.readScope;
    }
  } else if (reader && !history.length && input.parentRevision) {
    history =
      reader === 'full'
        ? store.history(input.parentRevision)
        : (batchCache
            ? batchCache.getHistoryMeta(input.parentRevision)
            : store.historyMeta(input.parentRevision)
          ).map(({ revision, contentHash, sceneEnabled }) => ({
            revision,
            contentHash,
            text: '',
            ...(!sceneEnabled
              ? {
                  sceneContext: {
                    revision: 1,
                    requestText: null,
                    requestEnabled: true,
                    sceneEnabled: false,
                  },
                }
              : {}),
          }));
  }
  const isFlashback = readScope?.mode === 'flashback';
  const snapshot =
    history === input.history && readScope === input.readScope
      ? input
      : { ...input, history, readScope };
  const anchor = isFlashback ? history.at(-1) : undefined;
  return {
    snapshot,
    isFlashback,
    readScope,
    readThroughRevision: narrativeReadHead(snapshot),
    activeTimeAnchor: anchor
      ? { sourceId: anchor.revision, sourceHash: anchor.contentHash ?? sha256Hex(anchor.text) }
      : undefined,
  };
}

export function replayForSnapshot(
  store: Store,
  bot: LibraryContent,
  graph: NarrativeGraph,
  snapshot: RunSnapshot,
  batchCache?: ReaderPresentationNarrativeCache
): ReplayedNarrativeState {
  const ancestry = snapshot.history.map((entry) => ({
    revision: entry.revision,
    contentHash: entry.contentHash ?? sha256Hex(entry.text),
  }));
  const ancestryIds = ancestry.map((entry) => entry.revision);
  const events = batchCache
    ? batchCache.getAncestryEvents(ancestryIds)
    : store.narrativeLedger.listAncestryEvents(
        snapshot.chatId,
        narrativeReadHead(snapshot),
        ancestryIds
      );
  return replayNarrativeLedger(
    {
      epistemics: graph.epistemics,
      defaultLocationId: isNativeWorkContent(bot) ? bot.work.defaultLocationId : undefined,
    },
    ancestry,
    events
  );
}

export function projectSceneAssets(
  snapshot: RunSnapshot,
  bot: LibraryContent,
  graph: NarrativeGraph,
  visible: VisibleNarrativeContext,
  allowBotAssets: boolean
) {
  const isNative = isNativeWorkContent(bot);
  const existingRisuUrls = allowBotAssets
    ? indexRisuAssetUrls(nativeRisuPackages(snapshot))
    : new Map<string, string | null>();
  const { archivedEntityIds, archivedOnlyImageIds } = collectArchivedOnlyImageIds(graph.entities);
  const archivedVisualImageIds = isNative
    ? collectArchivedVisualImageIds(bot.work, archivedEntityIds, archivedOnlyImageIds)
    : undefined;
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
      audience: visible.scope.audience === 'writer' ? 'writer' : 'reader',
      includeDefaultAliases: isNative,
    }
  );
  return {
    catalog: projectedAssets.catalog,
    fields: {
      storyUiAssetUrls: Object.fromEntries(projectedAssets.urlMap),
      allowedVisualImageIds: projectedAssets.catalog.items.map((item) => item.imageId),
      allowedVisualImageUrls: projectedAssets.allowedImageUrls,
      ...(archivedVisualImageIds?.length ? { archivedVisualImageIds } : {}),
      visualEntities: buildVisualEntities(visible.entities),
      inlineBotAssets: projectedAssets.inlineAssets,
    },
  };
}

export function selectVisibleScene(
  store: Store,
  work: NativeWork,
  visible: VisibleNarrativeContext,
  catalog: NativeVisualCatalog,
  references: CastSelectionResult,
  opening: ReturnType<typeof resolveOpeningStaging>,
  stateOutfitByEntity: Record<string, string>,
  request?: string
) {
  const moved =
    visible.history.length &&
    opening.staging?.locationId &&
    references.activeLocationId &&
    references.activeLocationId !== opening.staging.locationId;
  return selectVisualScene({
    catalog,
    visuals: work.visuals,
    entities: visible.entities,
    ...references,
    openingPresetId: moved ? null : opening.visualPresetId,
    openingStaging: opening.staging,
    previousScene: readLatestVisibleVisualReceipt(store, visible.history, catalog),
    stateOutfitByEntity,
    request,
    recentHistoryTexts: visible.history
      .filter((entry) => entry.kind === 'verbatim')
      .slice(-3)
      .map((entry) => entry.text),
    defaultLocationId: work.defaultLocationId,
  });
}

function buildVisualEntities(
  entities: readonly VisibleNarrativeContext['entities'][number][]
): NativeVisualEntityLike[] {
  return entities.map((entity) => ({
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
}
