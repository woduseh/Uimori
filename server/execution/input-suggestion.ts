import {
  INPUT_SUGGESTION_MAX_TURNS,
  readerEndpoints,
  type StoredInputSuggestionSlot,
  type SuggestInput,
} from '#contracts';
import { readerOperations } from '#contracts/operations';
import type { FastifyInstance } from 'fastify';
import {
  inputSuggestionRequest,
  inputSuggestionTimeoutMs,
  readInputSuggestions,
} from '../../core/input-suggestion.js';
import { modelTimeoutMs } from '../../core/product.js';
import {
  executeProvider,
  transportConnection,
  type ProviderExecutionOptions,
} from '../../core/transport.js';
import { AppError, HttpError } from '../app-errors.js';
import { inputSuggestionSettings } from '../chat/input-suggestion-settings.js';
import {
  readStoredInputSuggestionSlot,
  readStoredInputSuggestions,
  saveStoredInputSuggestions,
} from '../chat/input-suggestion-store.js';
import {
  readCompletedSceneTranslations,
  readPersonaSummary,
  readVisibleBranchSceneIds,
  sampleVoicePalette,
} from '../chat/input-suggestion-voice.js';
import { readEnabledSceneRequests, readSceneContext } from '../chat/scene-context.js';
import { assertNoActiveRuns } from '../chat/scene-tree.js';
import { registerEndpoint } from '../endpoint.js';
import { promptWorkspace } from '../library/prompt-workspace.js';
import { uncertainAttemptResult } from '../providers/usage-accounting.js';
import type { Store } from '../store.js';

type Options = Pick<ProviderExecutionOptions, 'resolveCredential' | 'executeCodex'> & {
  signal: AbortSignal;
  track: (work: Promise<void>) => void;
  publish?: (chatId: string) => void;
};

function stale(): never {
  throw new AppError(409, 'INPUT_SUGGESTION_STALE');
}

function resolveModelId(
  store: Store,
  settings: ReturnType<typeof inputSuggestionSettings>,
  profilePinnedMainId: string | undefined
): { modelId: string; workspaceRevision?: number } {
  if (settings.modelSource === 'custom') {
    if (!settings.model?.id) stale();
    return { modelId: settings.model.id };
  }
  const workspace = promptWorkspace(store);
  const modelId = profilePinnedMainId ?? workspace.modelRoutes.main?.id;
  if (!modelId) stale();
  return { modelId, workspaceRevision: workspace.revision };
}

function currentScope(store: Store, input: SuggestInput) {
  const { chatId, sourceId } = input;
  const settings = inputSuggestionSettings(store.db);
  if (
    settings.revision !== input.suggestionRevision ||
    settings.mode === 'off' ||
    (input.trigger === 'auto' && settings.mode !== 'auto') ||
    (settings.modelSource === 'custom' && !settings.model)
  )
    stale();
  const chat = store.chat(chatId);
  if (chat.headRevision !== sourceId || chat.settingsRevision !== input.settingsRevision) stale();
  assertNoActiveRuns(store, chatId);
  const head = store.sourceMetadata(sourceId);
  const context = readSceneContext(store.db, sourceId);
  const frame = store.narrativeLedger.peekTurnFrame(chatId, sourceId);
  if (
    head.chatId !== chatId ||
    head.hash !== input.sourceHash ||
    context.revision !== input.contextRevision ||
    !context.sceneEnabled ||
    frame.revision !== input.frameRevision ||
    frame.activeDirection?.timeAnchor ||
    frame.defaults.sceneOverrides?.[sourceId]?.kind === 'omitted'
  )
    stale();
  const profile = store.profiles.get(chat.id, chat);
  const { modelId, workspaceRevision } = resolveModelId(
    store,
    settings,
    profile.pinned?.mainModel?.id
  );
  return {
    chat,
    head,
    frame,
    profile,
    modelId,
    workspaceRevision,
    settings,
  };
}

function assertAutomaticAdmission(store: Store, runId: string | null, sourceId: string) {
  // Also prevents another tab, or a replay following a lost response, from paying again.
  if (
    !runId ||
    !store
      .stmt(`SELECT 1 FROM runs WHERE id=? AND source_revision=? AND status='completed'
      AND NOT EXISTS (SELECT 1 FROM attempts WHERE run_id=runs.id AND usage_kind='input-suggestion')
      AND (SELECT status FROM attempts WHERE run_id=runs.id AND usage_kind='writing'
        ORDER BY rowid DESC LIMIT 1)='completed'`)
      .get(runId, sourceId)
  )
    stale();
}

function readChatBotId(store: Store, chatId: string, fallbackBotId?: string): string | null {
  const row = store.db
    .prepare('SELECT bot_id AS botId FROM chat_organization WHERE chat_id=?')
    .get(chatId) as { botId: string } | undefined;
  return row?.botId ?? fallbackBotId ?? null;
}

async function suggest(
  store: Store,
  input: SuggestInput,
  options: Options,
  disconnected: AbortSignal
): Promise<{ suggestions: string[]; stored: StoredInputSuggestionSlot | null }> {
  const { chat, head, frame, profile, modelId, workspaceRevision, settings } = currentScope(
    store,
    input
  );
  if (input.trigger === 'auto') assertAutomaticAdmission(store, head.runId, head.id);
  const model = store.product.modelSnapshot(modelId, 'inputSuggestion', true, {
    executionMode: 'realtime',
  });
  const personaRef = profile.packageAttachments?.find((ref) => ref.role === 'persona');
  const persona = readPersonaSummary(store, personaRef);

  // Only the visible branch and explicitly enabled requests. Never compile a writer snapshot
  // here: it may carry privileged lore, alternate responses and one-turn author directions.
  const recent = store.sources.history(head.id, {
    maxScenes: INPUT_SUGGESTION_MAX_TURNS,
    sceneOverrides: frame.defaults.sceneOverrides,
  });
  const recentIds = recent.map((entry) => entry.revision);
  const requests = readEnabledSceneRequests(store, recentIds);
  const translations =
    input.preferTranslation === false
      ? new Map<string, string>()
      : readCompletedSceneTranslations(store, chat.id, recentIds);
  const visibleBranchIds = readVisibleBranchSceneIds(store, head.id, frame.defaults.sceneOverrides);
  const totalVisibleTurns = visibleBranchIds.length;
  const botId = readChatBotId(store, chat.id, chat.botId);
  const voicePalette = sampleVoicePalette(store, {
    chatId: chat.id,
    botId,
    personaId: personaRef?.id ?? null,
    headSourceId: head.id,
    sceneOverrides: frame.defaults.sceneOverrides,
    visibleBranchIds,
    windowSourceIds: new Set(recentIds),
    recentWindowUserTexts: recentIds.map((id) => requests.get(id) ?? '').filter(Boolean),
    scope: settings.voiceScope,
    pinnedExamples: settings.examples,
  });

  const draftPrefix = input.trigger === 'manual' ? input.draftPrefix : undefined;
  const request = inputSuggestionRequest(model, {
    persona,
    turns: recent.map((entry) => ({
      id: entry.revision,
      hash: entry.contentHash,
      user: requests.get(entry.revision) ?? '',
      scene: translations.get(entry.revision) ?? entry.text,
    })),
    totalVisibleTurns,
    voicePalette,
    avoid: input.avoid,
    draftPrefix,
    effort: settings.effort,
  });
  if (!request) {
    return {
      suggestions: [],
      stored: readStoredInputSuggestionSlot(store, chat.id, head.id, head.hash, draftPrefix ?? ''),
    };
  }

  // Credential resolution and the provider response are both asynchronous. A prior
  // scene can be edited or excluded without changing the head in either interval.
  const prior = recent.slice(0, -1).map((entry) => ({
    id: entry.revision,
    hash: store.sourceMetadata(entry.revision).hash,
    revision: entry.sceneContext?.revision ?? 0,
  }));
  const timeoutMs = Math.min(
    modelTimeoutMs(model),
    inputSuggestionTimeoutMs(settings.effort, settings.timeoutSeconds)
  );
  // Keep timeout separate from cancelSignal so provider transports record TIMEOUT rather than CANCELLED.
  const cancelSignal = AbortSignal.any([options.signal, disconnected]);
  const timeout = AbortSignal.timeout(timeoutMs);
  const authorize = () => {
    if (timeout.aborted) throw new AppError(504, 'INPUT_SUGGESTION_TIMEOUT');
    if (cancelSignal.aborted) stale();
    const checked = currentScope(store, input);
    if (
      checked.modelId !== modelId ||
      (workspaceRevision !== undefined && checked.workspaceRevision !== workspaceRevision)
    )
      stale();
    for (const scene of prior) {
      if (
        readSceneContext(store.db, scene.id).revision !== scene.revision ||
        store.sourceMetadata(scene.id).hash !== scene.hash
      )
        stale();
    }
    const current = store.product.available('model', modelId);
    if (
      current.enabled === false ||
      current.revision !== model.revision ||
      store.profiles.get(chat.id).revision !== profile.revision
    )
      stale();
    store.product.authorize(model.connection);
  };
  let attemptId: string | undefined;
  let finished = false;
  try {
    const result = await executeProvider(transportConnection(model.connection), request, {
      resolveCredential: options.resolveCredential,
      executeCodex: options.executeCodex,
      signal: cancelSignal,
      timeoutMs,
      beforeTurn: authorize,
      onWire: (wire) => {
        authorize();
        if (attemptId) stale();
        if (input.trigger === 'auto') assertAutomaticAdmission(store, head.runId, head.id);
        attemptId = store.attempts.start(chat.id, head.runId, null, wire, {
          kind: 'input-suggestion',
          retainContent: false,
        });
      },
    });
    if (attemptId) store.attempts.finish(attemptId, result);
    finished = true;
    authorize();
    if (result.error?.code === 'TIMEOUT') throw new AppError(504, 'INPUT_SUGGESTION_TIMEOUT');
    if (result.status === 'error') throw new AppError(502, 'INPUT_SUGGESTION_FAILED');
    const suggestions = readInputSuggestions(result, { draftPrefix });
    const stored = saveStoredInputSuggestions(store, {
      chatId: chat.id,
      sourceId: head.id,
      sourceHash: head.hash,
      draftPrefix,
      newItems: suggestions,
    });
    if (suggestions.length > 0) options.publish?.(chat.id);
    return { suggestions, stored };
  } catch (error) {
    if (attemptId && !finished)
      store.attempts.finish(attemptId, uncertainAttemptResult(cancelSignal.aborted));
    if (error instanceof HttpError) throw error;
    throw new AppError(502, 'INPUT_SUGGESTION_FAILED');
  }
}

export function inputSuggestionRoutes(app: FastifyInstance, store: Store, options: Options) {
  const pending = new Set<string>();
  registerEndpoint(
    app,
    readerEndpoints.readInputSuggestions,
    readerOperations.readInputSuggestions,
    (input) => readStoredInputSuggestions(store, input.chatId, input.sourceId)
  );
  registerEndpoint(
    app,
    readerEndpoints.suggestInput,
    readerOperations.suggestInput,
    async (input, _request, reply) => {
      if (pending.has(input.chatId)) stale();
      pending.add(input.chatId);
      const disconnected = new AbortController();
      const onClose = () => {
        if (!reply.raw.writableEnded) disconnected.abort();
      };
      reply.raw.on('close', onClose);
      try {
        const work = suggest(store, input, options, disconnected.signal);
        options.track(
          work.then(
            () => {},
            () => {}
          )
        );
        const { suggestions, stored } = await work;
        return { suggestion: suggestions[0] ?? null, suggestions, stored };
      } finally {
        reply.raw.off('close', onClose);
        pending.delete(input.chatId);
      }
    }
  );
}
