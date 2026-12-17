import { createHash } from 'node:crypto';
import { readerEndpoints } from '#contracts';
import { readerOperations } from '#contracts/operations';
import type { FastifyInstance } from 'fastify';
import { contextBudgetForModel } from '../../core/context-budget.js';
import { hasNativeEditRequestHook } from '../../core/creative-preset.js';
import { DEFAULT_LORE_CONTEXT } from '../../core/lore-context.js';
import { isSemanticProviderPrompt } from '../../core/provider-prompt.js';
import type { RequestPreview, RequestPreviewDiff } from '../../core/request-preview.js';
import {
  type RequestImage,
  type RequestImagePreview,
  validateRequestImage,
} from '../../core/request-images.js';
import type { LoreContextSnapshot } from '../../core/lore-context.js';
import type { PromptCompilation } from '../../core/risu-prompt.js';
import { tokenizerInfo } from '../../core/text-tokens.js';
import type { RunSnapshot } from '../../core/types.js';
import {
  contextSourceRefs,
  contextSourcesMatch,
  withContextProjection,
} from '../story/context-planning.js';
import { CONTEXT_COMPACTION_TRIGGER_RATIO } from '../../core/context-compaction.js';
import { loreSelectionPending } from '../story/lore-selection.js';
import { semanticZoneTokenSummary } from '../story/context-parts.js';
import { buildMainProviderRequest, measureProviderRequest } from './main-request.js';
import { resolveRunSettings } from '../chat/chat-generation-defaults.js';
import { readSceneCheckpoint, ROOT_SCENE_CHECKPOINT_ID } from '../chat/scene-tree.js';
import { promptWorkspace } from '../library/prompt-workspace.js';
import { registerEndpoint } from '../endpoint.js';
import { AppError } from '../app-errors.js';
import { freezeReservationSnapshot } from './reservation-snapshot.js';
import { resolveFlashbackReadScope } from './flashback-scope.js';
import { nativeRisuPending, prepareNativeRisuRun } from '../risu/risu-native-run.js';
import { requestReceipt } from './request-receipt.js';
import type { Store } from '../store.js';
import { storyUiThemeChoices } from '../library/themes.js';

export async function previewNextRequest(
  store: Store,
  chatId: string,
  request: string,
  loreContextReset = false,
  requestImages: readonly RequestImagePreview[] = []
): Promise<RequestPreview> {
  return (await inspectNextRequest(store, chatId, request, loreContextReset, requestImages))
    .preview;
}

export type NextRequestInspection = {
  preview: RequestPreview;
  compilation: PromptCompilation | null;
  loreContext: LoreContextSnapshot | null;
};

export type RequestPreviewTurnSnapshot = {
  modelTitle: string | null;
  promptTitle: string | null;
  personaTitle: string | null;
  loreTitles: string[];
  compactedSources: number | null;
  inputTokens: number | null;
};

export function computeRequestPreviewDiff(
  previous: RequestPreviewTurnSnapshot | null,
  current: RequestPreviewTurnSnapshot
): RequestPreviewDiff {
  if (!previous) {
    return {
      hasPreviousTurn: false,
      modelChanged: null,
      promptChanged: null,
      personaChanged: null,
      addedLoreTitles: [],
      removedLoreTitles: [],
      compactedSourcesDelta: null,
      inputTokensDelta: null,
    };
  }
  const change = (from: string | null, to: string | null) => {
    const prev = from ?? '없음';
    const next = to ?? '없음';
    return prev === next ? null : { from: prev, to: next };
  };
  const prevLore = new Set(previous.loreTitles);
  const currLore = new Set(current.loreTitles);
  const addedLoreTitles = [...currLore].filter((title) => !prevLore.has(title)).slice(0, 16);
  const removedLoreTitles = [...prevLore].filter((title) => !currLore.has(title)).slice(0, 16);
  const compactedSourcesDelta =
    previous.compactedSources !== null && current.compactedSources !== null
      ? current.compactedSources - previous.compactedSources
      : null;
  const inputTokensDelta =
    previous.inputTokens !== null && current.inputTokens !== null
      ? current.inputTokens - previous.inputTokens
      : null;
  return {
    hasPreviousTurn: true,
    modelChanged: change(previous.modelTitle, current.modelTitle),
    promptChanged: change(previous.promptTitle, current.promptTitle),
    personaChanged: change(previous.personaTitle, current.personaTitle),
    addedLoreTitles,
    removedLoreTitles,
    compactedSourcesDelta,
    inputTokensDelta,
  };
}

function readPreviousWritingSnapshot(
  store: Store,
  chatId: string
): RequestPreviewTurnSnapshot | null {
  const row = store.db
    .prepare(
      `SELECT request, input_tokens AS inputTokens
       FROM attempts
       WHERE chat_id=? AND job_id IS NULL AND usage_kind='writing' AND status='completed'
       ORDER BY rowid DESC LIMIT 1`
    )
    .get(chatId) as { request?: string; inputTokens?: number | null } | undefined;
  if (!row?.request) return null;
  try {
    const parsed = JSON.parse(String(row.request)) as {
      requestReceipt?: {
        model?: { title?: string | null };
        prompt?: { title?: string | null } | null;
        persona?: { title?: string | null } | null;
        summary?: { coveredSources?: number | null } | null;
      };
      requestContext?: { estimatedInputTokens?: number | null };
      requestLore?: { entries?: { title?: string }[] };
    };
    const receipt = parsed.requestReceipt;
    const loreTitles = Array.isArray(parsed.requestLore?.entries)
      ? [
          ...new Set(
            parsed.requestLore.entries
              .map((entry) => (typeof entry.title === 'string' ? entry.title.trim() : ''))
              .filter(Boolean)
          ),
        ]
      : [];
    const inputTokens =
      typeof row.inputTokens === 'number'
        ? row.inputTokens
        : typeof parsed.requestContext?.estimatedInputTokens === 'number'
          ? parsed.requestContext.estimatedInputTokens
          : null;
    return {
      modelTitle: receipt?.model?.title ?? null,
      promptTitle: receipt?.prompt?.title ?? null,
      personaTitle: receipt?.persona?.title ?? null,
      loreTitles,
      compactedSources:
        typeof receipt?.summary?.coveredSources === 'number'
          ? receipt.summary.coveredSources
          : null,
      inputTokens,
    };
  } catch {
    return null;
  }
}

export async function inspectNextRequest(
  store: Store,
  chatId: string,
  request: string,
  loreContextReset = false,
  requestImages: readonly RequestImagePreview[] = []
): Promise<NextRequestInspection> {
  let compilation: PromptCompilation | null = null;
  const chat = store.chat(chatId);
  const profile = store.product.snapshot(chat.id, 'main', chat.headRevision);
  const workspace = promptWorkspace(store);
  const target = profile.models.main;
  const notesRevision = store.story.notes.revision(chat.id);
  const workControlsRevision =
    readSceneCheckpoint(store, chat.id, chat.headRevision ?? ROOT_SCENE_CHECKPOINT_ID)
      ?.workControlsRevision ?? 0;
  const narrativeFrameRevision = store.narrativeLedger.readFrameRevision(chat.id);
  const narrativeLedgerDigest = store.narrativeLedger.readAncestryDigest(
    chat.id,
    chat.headRevision
  );
  const prompt = profile.promptPresets?.main;
  const personaRef = profile.packageAttachments?.find((item) => item.role === 'persona');
  const persona = profile.packages?.find(
    (item) => item.id === personaRef?.id && item.revision === personaRef.revision
  );
  const display = (value: { id: string; revision: number; title: string }) => ({
    id: value.id,
    revision: value.revision,
    title: value.title,
  });
  const result: RequestPreview = {
    scope: 'next-request-read-only',
    snapshot: {
      chatId: chat.id,
      headRevision: chat.headRevision,
      settingsRevision: chat.settingsRevision,
      profileRevision: profile.revision,
      promptWorkspaceRevision: workspace.revision,
      modelWorkspaceRevision: workspace.revision,
      contextRevision: null,
      requestHash: createHash('sha256')
        .update(requestImages.length ? JSON.stringify([request, requestImages]) : request)
        .digest('hex'),
      loreContextReset,
      stale: false,
    },
    selected: {
      model: target
        ? { ...display(target), modelId: target.modelId, protocol: target.connection.protocol }
        : null,
      prompt: prompt ? display(prompt) : null,
      persona: persona ? display(persona) : null,
    },
    tokens: {
      estimatedInputTokens: null,
      inputTokenLimit: null,
      estimator: null,
      tokenizer: null,
      tokenizerInfo: null,
      utilization: null,
      status: 'unknown',
    },
    lore: {
      enabled: (profile.loreContext ?? DEFAULT_LORE_CONTEXT).enabled,
      resetRequested: loreContextReset,
      retainedEntries: null,
      pinnedEntries: null,
      selectionPending: false,
    },
    summary: { available: null, inUse: null, compactedSources: null, compactionPending: null },
    caveats: ['LOCAL_TOKEN_ESTIMATE', 'SNAPSHOT_MAY_CHANGE'],
    error: null,
  };
  let snapshot: RunSnapshot = {
    chatId: chat.id,
    parentRevision: chat.headRevision,
    settingsRevision: chat.settingsRevision,
    settings: resolveRunSettings(store.db, chat.settings),
    request,
    ...(requestImages.length ? { requestImages: previewImages(requestImages) } : {}),
    history: store.history(chat.headRevision),
    resources: store.product.resources(chat.id, profile),
    profile,
    ...(loreContextReset ? { loreContextReset: true } : {}),
  };
  try {
    snapshot = freezeReservationSnapshot(store, snapshot, {
      purpose: 'preview-main',
      executionClock: () => {
        const iso = new Date().toISOString();
        return { iso, unix: Math.floor(Date.parse(iso) / 1000) };
      },
    });
    if (snapshot.narrativeReceipt) {
      result.narrative = {
        frameRevision: snapshot.narrativeReceipt.frameRevision,
        ledgerEventCount: snapshot.narrativeReceipt.ledgerEventCount,
        ledgerDigest: snapshot.narrativeReceipt.ledgerDigest,
        authorizedSecretCount: snapshot.narrativeReceipt.authorizedSecretIds.length,
        ...(snapshot.narrativeReceipt.effectivePerspective
          ? { effectivePerspective: snapshot.narrativeReceipt.effectivePerspective }
          : {}),
        ...(snapshot.narrative?.povLabel ? { povLabel: snapshot.narrative.povLabel } : {}),
        ...(snapshot.narrativeReceipt.epistemicMode
          ? { epistemicMode: snapshot.narrativeReceipt.epistemicMode }
          : {}),
        ...(snapshot.narrativeReceipt.withheldSecretCount !== undefined
          ? { withheldSecretCount: snapshot.narrativeReceipt.withheldSecretCount }
          : {}),
        ...(snapshot.narrativeReceipt.cast ? { cast: snapshot.narrativeReceipt.cast } : {}),
        ...(snapshot.narrative?.activeCastSummary
          ? { activeCast: snapshot.narrative.activeCastSummary }
          : {}),
        ...(snapshot.narrative ? { factCount: snapshot.narrative.factCount } : {}),
        ...(snapshot.narrative ? { openThreadCount: snapshot.narrative.openThreadCount } : {}),
        ...(snapshot.narrative?.responseUnitNormalized
          ? { responseUnitNormalized: snapshot.narrative.responseUnitNormalized }
          : {}),
        ...(snapshot.readScope ? { readScopeMode: snapshot.readScope.mode } : {}),
        ...(snapshot.narrative?.timeAnchor ? { timeAnchor: snapshot.narrative.timeAnchor } : {}),
        ...(snapshot.narrative?.flashbackSceneNumber !== undefined
          ? { flashbackSceneNumber: snapshot.narrative.flashbackSceneNumber }
          : {}),
        ...(snapshot.narrative?.turnFrameTelemetry
          ? { turnFrameTelemetry: snapshot.narrative.turnFrameTelemetry }
          : {}),
      };
    }
    if (nativeRisuPending(snapshot))
      result.caveats.push('NATIVE_CALLBACKS_DEFERRED', 'NATIVE_EDIT_REQUEST_DEFERRED');
    result.lore.selectionPending = loreSelectionPending(snapshot);
    if (result.lore.selectionPending) result.caveats.push('LORE_SELECTION_PENDING');
    snapshot = await prepareNativeRisuRun(snapshot, { preview: true });
    snapshot = store.context.prepareRun(snapshot);
    result.snapshot.contextRevision = snapshot.contextBase!.activeRevision;
    result.summary.available = snapshot.contextBase!.checkpoint !== null;
    const previous = store.context.previous(snapshot);
    result.summary.inUse = previous?.summary ? null : false;
    result.summary.compactedSources = previous?.compacted.length ?? 0;
    if (result.summary.available && !previous?.summary) result.caveats.push('SUMMARY_NOT_REUSABLE');
    if (snapshot.contextPlan) {
      if (previous?.checkpoint) snapshot.contextPlan.checkpoint = previous.checkpoint;
      snapshot = withContextProjection(
        snapshot,
        previous?.compacted ?? [],
        previous?.summary ?? null
      );
    }
    result.lore.retainedEntries = snapshot.loreContext?.entries.length ?? null;
    if (!target) {
      result.error = 'MAIN_MODEL_REQUIRED';
      result.caveats.push('MODEL_NOT_SELECTED');
    } else {
      const budget = contextBudgetForModel(target);
      result.tokens.inputTokenLimit = budget.inputTokenLimit;
      result.tokens.estimator = budget.estimator;
      result.tokens.tokenizer =
        budget.estimator === 'model-local-v1' ? budget.tokenizer : 'openai-o200k';
      result.tokens.tokenizerInfo = tokenizerInfo(result.tokens.tokenizer);
      if (result.tokens.tokenizerInfo.fallback) result.caveats.push('TOKENIZER_FALLBACK');
      const built = buildMainProviderRequest(snapshot);
      compilation = built.snapshot.promptCompilation ?? null;
      const measured = measureProviderRequest(built.request, target, {
        codexNative: target.connection.protocol === 'codex-app-server-v1',
      });
      if (isSemanticProviderPrompt(built.request.prompt)) {
        const semanticPrompt = built.request.prompt;
        const meta = semanticPrompt.meta;
        if (!hasNativeEditRequestHook(snapshot)) {
          result.caveats = result.caveats.filter(
            (caveat) => caveat !== 'NATIVE_EDIT_REQUEST_DEFERRED'
          );
        }
        result.semantic = {
          compilerVersion: semanticPrompt.compilerVersion,
          ...(meta?.presetFamily
            ? {
                adapter: {
                  family: meta.presetFamily,
                  ...(meta.presetEdition !== undefined ? { edition: meta.presetEdition } : {}),
                  ...(meta.presetDialect !== undefined ? { dialect: meta.presetDialect } : {}),
                },
              }
            : {}),
          ...(meta?.creativePolicy ? { creativePolicy: meta.creativePolicy } : {}),
          zones: semanticZoneTokenSummary(built.request),
          cacheBreakpoints: semanticPrompt.cachePlan.map((anchor) => ({
            blockId: anchor.blockId,
            afterMessageId: anchor.afterMessageId,
            zone: semanticPrompt.layout.blocks[anchor.afterMessageId]?.zone ?? 'constitution',
            policy: anchor.policy,
          })),
          diagnostics: measured.diagnostics.map(({ code, blockId, status }) => ({
            code,
            blockId,
            status,
          })),
          capabilityVersion: measured.capabilityVersion,
        };
      } else if (
        snapshot.narrative &&
        !snapshot.narrative.isNativeWork &&
        snapshot.narrative.hasStrictEpistemics
      ) {
        if (!result.caveats.includes('HYBRID_STRICT_UNVERIFIED')) {
          result.caveats.push('HYBRID_STRICT_UNVERIFIED');
        }
        if (result.narrative) {
          result.narrative.hybridStrictUnverified = true;
        }
      }
      const estimated = measured.estimatedInputTokens;
      const summary = requestReceipt(built.snapshot, measured).summary;
      result.summary.inUse =
        summary?.status === 'unverified' ? null : summary?.status === 'included';
      if (previous?.summary && result.summary.inUse !== true)
        result.caveats.push('SUMMARY_INCLUSION_UNVERIFIED');
      result.tokens.estimatedInputTokens = estimated;
      result.tokens.imageCount = measured.imageCount;
      result.tokens.estimatedImageTokens = measured.estimatedImageTokens;
      result.tokens.imageEstimate = measured.imageEstimate;
      result.tokens.utilization = estimated / budget.inputTokenLimit;
      const pending = estimated > budget.inputTokenLimit * CONTEXT_COMPACTION_TRIGGER_RATIO;
      result.tokens.status = pending ? 'compaction-pending' : 'within-budget';
      result.summary.compactionPending = pending;
      if (pending) result.caveats.push('COMPACTION_PENDING');
      result.lore.pinnedEntries = (built.input.pinnedSources ?? []).filter(
        (item) => item.kind === 'lore'
      ).length;
      const currentLoreTitles = [
        ...new Set([
          ...(built.input.pinnedSources ?? [])
            .filter((item) => item.kind === 'lore')
            .map((item) => item.risuSource?.title ?? item.id)
            .filter(Boolean),
          ...(snapshot.loreContext?.entries ?? [])
            .map((entry) => entry.title ?? entry.id)
            .filter(Boolean),
        ]),
      ];
      result.diffFromLastTurn = computeRequestPreviewDiff(
        readPreviousWritingSnapshot(store, chat.id),
        {
          modelTitle: result.selected.model?.title ?? null,
          promptTitle: result.selected.prompt?.title ?? null,
          personaTitle: result.selected.persona?.title ?? null,
          loreTitles: currentLoreTitles,
          compactedSources: result.summary.compactedSources,
          inputTokens: result.tokens.estimatedInputTokens,
        }
      );
    }
  } catch (caught) {
    if (
      caught instanceof AppError &&
      (caught.code === 'NARRATIVE_TIME_ANCHOR_STALE' ||
        caught.code === 'NATIVE_PRESET_RISU_HOOK_INCOMPATIBLE')
    )
      throw caught;
    compilation = null;
    result.error = 'PREVIEW_UNAVAILABLE';
    result.caveats.push('PREVIEW_UNAVAILABLE');
  }
  const current = store.chat(chat.id);
  let stale =
    current.headRevision !== chat.headRevision ||
    current.settingsRevision !== chat.settingsRevision ||
    store.product.profile(chat.id).revision !== profile.revision ||
    promptWorkspace(store).revision !== workspace.revision ||
    store.story.notes.revision(chat.id) !== notesRevision ||
    (readSceneCheckpoint(store, chat.id, current.headRevision ?? ROOT_SCENE_CHECKPOINT_ID)
      ?.workControlsRevision ?? 0) !== workControlsRevision ||
    store.narrativeLedger.readFrameRevision(chat.id) !== narrativeFrameRevision ||
    store.narrativeLedger.readAncestryDigest(chat.id, current.headRevision) !==
      narrativeLedgerDigest;
  if (result.snapshot.contextRevision !== null)
    stale ||=
      store.context.prepareRun(snapshot).contextBase!.activeRevision !==
      result.snapshot.contextRevision;
  try {
    if (!stale && chat.settings.storyUi)
      stale =
        JSON.stringify(snapshot.storyUiThemeChoices) !==
        JSON.stringify(
          storyUiThemeChoices(
            store,
            current.botId,
            resolveRunSettings(store.db, current.settings).storyUiStyle,
            snapshot.profile?.nativeWork?.work.presentation?.storyUi
          )
        );
    const readHead =
      snapshot.readScope?.mode === 'flashback'
        ? resolveFlashbackReadScope(store, snapshot.chatId, snapshot.readScope, {
            capturedSources: snapshot.capturedSources,
          }).readThroughRevision
        : current.headRevision;
    stale ||= !contextSourcesMatch(store, readHead, contextSourceRefs(snapshot));
    const latestContent = store.db.prepare(
      "SELECT revision FROM versions WHERE kind='content' AND id=?"
    );
    for (const attachment of profile.packageAttachments ?? []) {
      const latest = latestContent.get(attachment.id) as { revision: number } | undefined;
      stale ||= latest?.revision !== attachment.revision;
    }
    if (target) stale ||= store.product.available('model', target.id).revision !== target.revision;
    if (target)
      stale ||=
        store.product.available('connection', target.connection.id).revision !==
        target.connection.revision;
    if (profile.pinned?.mainPromptPresetId && prompt)
      stale ||=
        store.product.available('prompt-preset', profile.pinned.mainPromptPresetId).revision !==
        prompt.revision;
  } catch {
    stale = true;
  }
  if (stale) {
    result.snapshot.stale = true;
    result.caveats.push('SNAPSHOT_CHANGED');
  }
  return {
    preview: result,
    compilation,
    loreContext: result.error === 'PREVIEW_UNAVAILABLE' ? null : (snapshot.loreContext ?? null),
  };
}

export function requestPreviewRoutes(app: FastifyInstance, store: Store) {
  registerEndpoint(
    app,
    readerEndpoints.previewRequest,
    readerOperations.previewRequest,
    ({ chatId, request, loreContextReset, requestImages }) =>
      previewNextRequest(store, chatId, request, loreContextReset === true, requestImages ?? [])
  );
}

function previewImages(images: readonly RequestImagePreview[]): RequestImage[] {
  return images.map((image, index) => {
    const hash = createHash('sha256')
      .update(JSON.stringify([index, image]))
      .digest('hex');
    const ratio = Math.min(1, 2048 / Math.max(image.width, image.height));
    return validateRequestImage({
      ...image,
      hash,
      mime: 'image/webp',
      input: {
        hash,
        width: Math.max(1, Math.round(image.width * ratio)),
        height: Math.max(1, Math.round(image.height * ratio)),
      },
    });
  });
}
