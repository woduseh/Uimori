import { INPUT_SUGGESTION_MAX_TURNS, readerEndpoints, type SuggestInput } from '#contracts';
import { readerOperations } from '#contracts/operations';
import type { FastifyInstance } from 'fastify';
import {
  INPUT_SUGGESTION_TIMEOUT_MS,
  inputSuggestionRequest,
  readInputSuggestion,
} from '../../core/input-suggestion.js';
import { modelTimeoutMs } from '../../core/product.js';
import {
  executeProvider,
  transportConnection,
  type ProviderExecutionOptions,
} from '../../core/transport.js';
import { AppError, HttpError } from '../app-errors.js';
import { inputSuggestionSettings } from '../chat/input-suggestion-settings.js';
import { readEnabledSceneRequests, readSceneContext } from '../chat/scene-context.js';
import { assertNoActiveRuns } from '../chat/scene-tree.js';
import { registerEndpoint } from '../endpoint.js';
import { uncertainAttemptResult } from '../providers/usage-accounting.js';
import type { Store } from '../store.js';

type Options = Pick<ProviderExecutionOptions, 'resolveCredential' | 'executeCodex'> & {
  signal: AbortSignal;
  track: (work: Promise<void>) => void;
};

function stale(): never {
  throw new AppError(409, 'INPUT_SUGGESTION_STALE');
}

function currentScope(store: Store, input: SuggestInput) {
  const { chatId, sourceId } = input;
  const settings = inputSuggestionSettings(store.db);
  if (
    settings.revision !== input.suggestionRevision ||
    !settings.model ||
    settings.mode === 'off' ||
    (input.trigger === 'auto' && settings.mode !== 'auto')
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
  return { chat, head, frame, modelId: settings.model.id, examples: settings.examples };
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

async function suggest(
  store: Store,
  input: SuggestInput,
  options: Options,
  disconnected: AbortSignal
) {
  const { chat, head, frame, modelId, examples } = currentScope(store, input);
  if (input.trigger === 'auto') assertAutomaticAdmission(store, head.runId, head.id);
  const model = store.product.modelSnapshot(modelId, 'inputSuggestion', true, {
    executionMode: 'realtime',
  });
  const profile = store.profiles.get(chat.id, chat);
  const persona = profile.packageAttachments?.find((ref) => ref.role === 'persona');
  // Only the visible branch and explicitly enabled requests. Never compile a writer snapshot
  // here: it may carry privileged lore, alternate responses and one-turn author directions.
  const recent = store.sources.history(head.id, {
    maxScenes: INPUT_SUGGESTION_MAX_TURNS,
    sceneOverrides: frame.defaults.sceneOverrides,
  });
  const requests = readEnabledSceneRequests(
    store,
    recent.map((entry) => entry.revision)
  );
  const request = inputSuggestionRequest(model, {
    persona: persona
      ? store.product.stored('content', persona.id, persona.revision).title
      : undefined,
    turns: recent.map((entry) => ({
      user: requests.get(entry.revision) ?? '',
      scene: entry.text,
    })),
    styleExamples: examples,
  });
  if (!request) return null;
  // Credential resolution and the provider response are both asynchronous. A prior
  // scene can be edited or excluded without changing the head in either interval.
  const prior = recent.slice(0, -1).map((entry) => ({
    id: entry.revision,
    hash: store.sourceMetadata(entry.revision).hash,
    revision: entry.sceneContext?.revision ?? 0,
  }));
  const timeoutMs = Math.min(modelTimeoutMs(model), INPUT_SUGGESTION_TIMEOUT_MS);
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([options.signal, disconnected, timeout]);
  const authorize = () => {
    if (timeout.aborted) throw new AppError(504, 'INPUT_SUGGESTION_TIMEOUT');
    if (signal.aborted) stale();
    currentScope(store, input);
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
      signal,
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
    return readInputSuggestion(result);
  } catch (error) {
    if (attemptId && !finished)
      store.attempts.finish(attemptId, uncertainAttemptResult(signal.aborted));
    if (error instanceof HttpError) throw error;
    throw new AppError(502, 'INPUT_SUGGESTION_FAILED');
  }
}

export function inputSuggestionRoutes(app: FastifyInstance, store: Store, options: Options) {
  const pending = new Set<string>();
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
        return { suggestion: await work };
      } finally {
        reply.raw.off('close', onClose);
        pending.delete(input.chatId);
      }
    }
  );
}
