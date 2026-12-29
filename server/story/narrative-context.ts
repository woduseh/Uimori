import { botAssetsEnabled } from '../../core/chat-settings.js';
import {
  selectActiveCast,
  type CastSelection,
  type CastSelectionResult,
} from '../../core/cast-selection.js';
import {
  contentImages,
  isNativeWorkContent,
  type LibraryContent,
} from '../../core/content-model.js';
import { type CreativePolicy, resolveCreativePolicy } from '../../core/creative-policy.js';
import { canonicalJson, isNativeCreativeProgram } from '../../core/creative-preset.js';
import { buildCanonEntityIndex, buildEntityResourceAliases } from '../../core/entity-index.js';
import {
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
  type NarrativeLedgerEvent,
  type NarrativeReceipt,
  type NarrativeTimeAnchor,
  type PerspectiveOverride,
  type ReplayedNarrativeState,
  type TurnDirection,
} from '../../core/narrative-ledger.js';
import {
  evaluateNarrativeVisibility,
  policyVisibility,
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
import type { NativeOpeningStaging, NativeWork } from '../../core/native-work.js';
import type { PackageStartSnapshot } from '../../core/package-start.js';
import { sceneInContext } from '../../core/scene-context.js';
import { sha256Hex } from '../../core/sha256.js';
import { countTextTokens } from '../../core/text-tokens.js';
import type { RunSnapshot } from '../../core/types.js';
import { ValidationError } from '../../core/validation-error.js';
import { selectVoicesForCast } from '../../core/voice-selection.js';
import { AppError, validationAppError } from '../app-errors.js';
import { resolveWorkStateAtRevision } from '../chat/scene-tree.js';
import type { SourceHistoryMeta } from '../chat/source-store.js';
import { resolveFlashbackReadScope } from '../execution/flashback-scope.js';
import {
  hasNarrativeGraph,
  readNarrativeGraph,
  readNarrativeGraphDigest,
} from '../library/narrative-graph-store.js';
import { HttpError } from '../request-validation.js';
import { indexRisuAssetUrls, nativeRisuPackages } from '../risu/risu-native-context.js';
import type { Store } from '../store.js';
import { resolveOutfitMapForVisibleEntities } from './outfit-state.js';

export type { FrozenNarrativeInput };

const SOURCE_HASH_PATTERN = /^[a-f0-9]{64}$/u;

type ChatSourceMetaRow = {
  id: string;
  chatId: string | null;
  parentRevision: string | null;
  hash: string | null;
  editedHash: string | null;
};

function compareLedgerEventsInBucket(a: NarrativeLedgerEvent, b: NarrativeLedgerEvent): number {
  if (a.seq !== b.seq) return a.seq - b.seq;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export type ReaderPresentationNarrativeCache = {
  getBot(snapshot: RunSnapshot): LibraryContent;
  hasGraph(botId: string): boolean;
  hasNarrativeActivity(): boolean;
  getGraphAndDigest(botId: string): { graph: NarrativeGraph; graphDigest: string };
  getSceneOverrides(): ChatNarrativeDefaults['sceneOverrides'];
  getHistoryMeta(headRevision: string | null): SourceHistoryMeta[];
  getAncestryEvents(
    headRevision: string | null,
    ancestryIds: readonly string[]
  ): NarrativeLedgerEvent[];
  getOpeningPackageStart(sourceId: string): Partial<PackageStartSnapshot> | undefined;
};

/**
 * Per-batch read cache for `resolveReaderPresentationNarrative` so multi-scene
 * presentation batches share chat-scoped metadata (bot content, narrative graph,
 * turn-frame defaults, source ancestry metadata, and ledger event buckets) while
 * evaluating exact per-scene ancestry, flashback scopes, and reader visibility.
 */
export function createReaderPresentationNarrativeCache(
  store: Store,
  chat: ReturnType<Store['chat']>,
  options: { batchLedgerEvents?: boolean } = {}
): ReaderPresentationNarrativeCache {
  const batchLedgerEvents = options.batchLedgerEvents !== false;
  let storedBotLoaded = false;
  let storedBot: LibraryContent | undefined;
  const hasGraphByBot = new Map<string, boolean>();
  const graphByBot = new Map<string, { graph: NarrativeGraph; graphDigest: string }>();
  let activityLoaded = false;
  let hasActivity = false;
  let overridesLoaded = false;
  let sceneOverrides: ChatNarrativeDefaults['sceneOverrides'];
  let sourceMetaMap: Map<string, ChatSourceMetaRow> | undefined;
  let ledgerBuckets:
    | { baseline: NarrativeLedgerEvent[]; bySource: Map<string, NarrativeLedgerEvent[]> }
    | undefined;
  const openingStartBySource = new Map<string, Partial<PackageStartSnapshot> | undefined>();

  return {
    getBot(snapshot: RunSnapshot): LibraryContent {
      if (snapshot.profile?.nativeWork && snapshot.profile.nativeWork.id === chat.botId) {
        return snapshot.profile.nativeWork;
      }
      if (!storedBotLoaded) {
        storedBotLoaded = true;
        storedBot = store.product.stored('content', chat.botId);
      }
      return storedBot!;
    },
    hasGraph(botId: string): boolean {
      let cached = hasGraphByBot.get(botId);
      if (cached === undefined) {
        cached = hasNarrativeGraph(store.db, botId);
        hasGraphByBot.set(botId, cached);
      }
      return cached;
    },
    hasNarrativeActivity(): boolean {
      if (!activityLoaded) {
        activityLoaded = true;
        hasActivity = store.narrativeLedger.hasNarrativeActivity(chat.id);
      }
      return hasActivity;
    },
    getGraphAndDigest(botId: string): { graph: NarrativeGraph; graphDigest: string } {
      let cached = graphByBot.get(botId);
      if (!cached) {
        const graph = readNarrativeGraph(store.db, botId);
        const graphDigest = readNarrativeGraphDigest(store.db, botId, graph);
        cached = { graph, graphDigest };
        graphByBot.set(botId, cached);
        hasGraphByBot.set(botId, true);
      }
      return cached;
    },
    getSceneOverrides(): ChatNarrativeDefaults['sceneOverrides'] {
      if (!overridesLoaded) {
        overridesLoaded = true;
        sceneOverrides = store.narrativeLedger.peekTurnFrame(chat.id, null).defaults.sceneOverrides;
      }
      return sceneOverrides;
    },
    getHistoryMeta(headRevision: string | null): SourceHistoryMeta[] {
      if (!headRevision) return [];
      if (!sourceMetaMap) {
        const rows = store
          .stmt(
            `SELECT s.id,
              s.chat_id AS chatId,
              s.parent_revision AS parentRevision,
              s.hash,
              (SELECT e.hash FROM source_edits e WHERE e.source_id = s.id ORDER BY e.revision DESC LIMIT 1) AS editedHash
            FROM sources s
            WHERE s.chat_id = ?
              AND (s.run_id IS NULL OR EXISTS (SELECT 1 FROM runs r WHERE r.id = s.run_id))`
          )
          .all(chat.id) as ChatSourceMetaRow[];
        sourceMetaMap = new Map(rows.map((row) => [row.id, row]));
      }
      const chain: SourceHistoryMeta[] = [];
      const seen = new Set<string>();
      let cursor: string | null = headRevision;
      while (cursor !== null) {
        if (seen.has(cursor)) throw new HttpError(400, 'Source ancestry cycle');
        const row = sourceMetaMap.get(cursor);
        if (!row) {
          // Cross-chat ancestor or missing source: preserve exact SourceStore.historyMeta behavior.
          return store.historyMeta(headRevision);
        }
        if (!row.chatId || !row.hash || !SOURCE_HASH_PATTERN.test(row.hash)) {
          throw new Error('SOURCE_IDENTITY_INVALID');
        }
        if (row.editedHash !== null && !SOURCE_HASH_PATTERN.test(row.editedHash)) {
          throw new Error('SOURCE_IDENTITY_INVALID');
        }
        seen.add(cursor);
        chain.push({
          revision: row.id,
          parentRevision: row.parentRevision,
          contentHash: row.editedHash ?? row.hash,
        });
        cursor = row.parentRevision;
      }
      return chain.reverse();
    },
    getAncestryEvents(
      headRevision: string | null,
      ancestryIds: readonly string[]
    ): NarrativeLedgerEvent[] {
      if (!batchLedgerEvents) {
        return store.narrativeLedger.listAncestryEvents(chat.id, headRevision, ancestryIds);
      }
      if (!ledgerBuckets) {
        const all = store.narrativeLedger.listAllChatEvents(chat.id);
        const baseline: NarrativeLedgerEvent[] = [];
        const bySource = new Map<string, NarrativeLedgerEvent[]>();
        for (const event of all) {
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
        baseline.sort(compareLedgerEventsInBucket);
        for (const bucket of bySource.values()) bucket.sort(compareLedgerEventsInBucket);
        ledgerBuckets = { baseline, bySource };
      }
      const events: NarrativeLedgerEvent[] = [...ledgerBuckets.baseline];
      for (const sourceId of ancestryIds) {
        const bucket = ledgerBuckets.bySource.get(sourceId);
        if (bucket) events.push(...bucket);
      }
      return events;
    },
    getOpeningPackageStart(sourceId: string): Partial<PackageStartSnapshot> | undefined {
      if (openingStartBySource.has(sourceId)) return openingStartBySource.get(sourceId);
      const row = store
        .stmt(
          `SELECT json_extract(r.snapshot,'$.packageStart') AS packageStart
         FROM sources s JOIN runs r ON r.id=s.run_id WHERE s.id=?`
        )
        .get(sourceId);
      let start: Partial<PackageStartSnapshot> | undefined;
      if (typeof row?.packageStart === 'string') {
        try {
          const saved = JSON.parse(row.packageStart) as Partial<PackageStartSnapshot>;
          if (saved?.mode === 'authored') start = saved;
        } catch {
          // A missing historic start carries no staging.
        }
      }
      openingStartBySource.set(sourceId, start);
      return start;
    },
  };
}

function runValidated<T>(fn: () => T): T {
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
function resolveOpeningStaging(
  store: Store,
  bot: LibraryContent,
  snapshot: RunSnapshot,
  batchCache?: ReaderPresentationNarrativeCache
) {
  let start: Partial<PackageStartSnapshot> | undefined;
  if (!snapshot.history.length) start = snapshot.packageStart;
  else if (snapshot.history.length === 1) {
    if (batchCache) {
      start = batchCache.getOpeningPackageStart(snapshot.history[0]!.revision);
    } else {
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

function resolveEffectivePolicyAndPerspective({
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
function resolveSceneRead(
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
          ).map(({ revision, contentHash }) => ({ revision, contentHash, text: '' }));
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

function replayForSnapshot(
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
    ? batchCache.getAncestryEvents(narrativeReadHead(snapshot), ancestryIds)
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

export function resolveNarrativeContext(
  store: Store,
  input: RunSnapshot,
  options: {
    consumeDirection: boolean;
    inlineDirection?: TurnDirection;
    audience?: VisibilityAudience;
    sceneOverrides?: Readonly<Record<string, SceneVisibilityOverride>>;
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

  const castResult = selectActiveCast(visible, {
    openingStaging,
    request: snapshot.request,
    ...(isNative ? { work: bot.work } : {}),
    autoInfer: effectivePolicy.context.preloadActiveCast,
  });

  // Keep turn-dependent voices out of the public prefix, and skip examples already there.
  const canon = buildCanonEntityIndex(visible, { voiceMode: effectivePolicy.context.voice });
  const { markdown: canonEntityIndexMd, indexedEntityIds } = canon;
  const voices = selectVoicesForCast(visible, castResult.cast, {
    policy: effectivePolicy,
    request: snapshot.request,
    openingStaging,
    staticBaselineSeedIds: new Set(canon.staticBaselineSeedIds),
  });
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
          stateOutfitByEntity
        )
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
      ? projectWriterVisualPalette(catalog, selectedVisualScene, visible.entities, {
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

  const {
    turnFrameMd,
    loadedResourceIds,
    hasOmittedLedgerItems,
    telemetry: turnFrameTelemetry,
  } = renderNarrativeTurnFrame(visible, castResult, voices, effectivePolicy, bot.id, {
    request: snapshot.request,
    canon,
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
      ...(!canon.staticSheetEntityIds.length
        ? { uncachedVoice: effectivePolicy.context.voice }
        : {}),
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
  // Evaluate reader/translator resources independently so non-writer consumers never inherit
  // writer-only secret relations (visibility: 'secret', epistemicId: null), 1-shot reveals,
  // or writer-only dramatic_irony disclosures. Share resource reference only when outputs are identical.
  const readerVisibleResources =
    audience === 'writer'
      ? (() => {
          const readerDocScope = {
            audience: 'reader' as const,
            narration,
            ...(effectivePolicy.perspective.focalEntityId
              ? { focalEntityId: effectivePolicy.perspective.focalEntityId }
              : {}),
          };
          const readerVisible = evaluateNarrativeVisibility(
            graph,
            replayed,
            {
              ...(effectivePolicy.perspective.focalEntityId
                ? { focalEntityId: effectivePolicy.perspective.focalEntityId }
                : {}),
              audience: 'reader',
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
            readerVisible,
            bot.id,
            snapshot.chatId,
            bot.revision,
            isNative && bot.work.documents
              ? { documents: bot.work.documents, documentScope: readerDocScope }
              : {}
          );
          return canonicalJson(projected) === canonicalJson(visibleResources)
            ? visibleResources
            : projected;
        })()
      : visibleResources;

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

function projectSceneAssets(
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
      visualEntities: buildVisualEntities(visible.entities),
      inlineBotAssets: projectedAssets.inlineAssets,
    },
  };
}

function selectVisibleScene(
  store: Store,
  work: NativeWork,
  visible: VisibleNarrativeContext,
  catalog: NativeVisualCatalog,
  references: CastSelectionResult,
  opening: ReturnType<typeof resolveOpeningStaging>,
  stateOutfitByEntity: Record<string, string>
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
    !(batchCache ? batchCache.hasGraph(bot.id) : hasNarrativeGraph(store.db, bot.id)) &&
    !(batchCache
      ? batchCache.hasNarrativeActivity()
      : store.narrativeLedger.hasNarrativeActivity(snapshot.chatId))
  ) {
    return undefined;
  }

  const { graph, graphDigest } = batchCache
    ? batchCache.getGraphAndDigest(bot.id)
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
  const opening = resolveOpeningStaging(store, bot, snapshotForResolution, batchCache);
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
