import { preparationCallLimit, resolvePartialRefusalPolicy } from '../../core/chat-settings.js';
import {
  MIN_AUTO_PARTIAL_SALVAGE_CHARS,
  sanitizePartialStoryText,
} from '../../core/partial-run-recovery.js';
import { storedModelRequired } from '../app-errors.js';
import { chatGenerationDefaults } from '../chat/chat-generation-defaults.js';
import { contextFailureCode } from '../story/context-failure.js';
import { Store } from '../store.js';
import { reportUnexpectedFailure } from '../unexpected-failure.js';
import { normalizeStoryUiOutput } from '../story/story-ui.js';
import {
  isNativeWorkOnlySnapshot,
  storyUiAssetResolver,
  storyUiImageUrlGuard,
} from '../story/story-ui-assets.js';
import { readRunStatus, readStoredRunSnapshot } from './run-projections.js';
import { ResponseStreamStore } from './response-stream.js';
import { Controls } from '../controls.js';
import { runMain, ModelRunError, type MainHooks } from './model-runner.js';
import { prepareInputContext, ContextCompactionError } from '../story/context-compaction.js';
import {
  previousContextPlan,
  persistedContextSnapshot,
  measureMainContext,
} from '../story/context-planning.js';
import { prepareNativeRisuRun, prepareNativeRisuOutput } from '../risu/risu-native-run.js';
import { createNativeRisuHost } from '../risu/risu-native-host.js';
import { disposeNativeRisuSession } from '../risu/risu-native-runtime.js';
import { nativeRisuSessionKey } from '../risu/risu-native-context.js';
import { prepareNativeRisuRequest } from '../risu/risu-native-request.js';
import { freezeLoreContext } from '../story/lore-context.js';
import { attachWorkScriptProjectContext } from '../work-scripts/work-script-context.js';
import { runPostCommitWorkScript } from '../work-scripts/work-script-turn-runner.js';
import { compileSnapshotPrompt } from '../library/prompt-snapshot.js';
import {
  loreSelectionPending,
  prepareLoreSelection,
  loreSelectionAttemptInputHashes,
  selectedLoreReceiptTokens,
} from '../story/lore-selection.js';
import { JudgmentError, readJudgmentRequest } from './judgment.js';
import { judgmentRuntime, assertJudgmentRuntimeWire } from './judgment-runtime.js';
import { judgeMainRefusal, mainJudgmentInput, validateMainJudgmentWire } from './main-judgment.js';
import { JevCredentialStore } from './jev-credentials.js';
import { hasNativeEditRequestHook } from '../../core/creative-preset.js';
import { supportsBatchExecution } from '../../core/product.js';
import { SEMANTIC_PROMPT_IR_VERSION } from '../../core/semantic-prompt-ir.js';
import {
  hasBatchAttempt,
  ProviderBatchRun,
  recoverableBatchRun,
} from '../providers/provider-batch.js';
import { readRequestImage } from './request-images.js';
import { finishRefusalWithAutomaticRetry } from './run-retry.js';
import { recordToolDiagnostic, startToolDiagnostic } from './execution-diagnostics.js';
import type { RunPhaseSpan, Usage } from '../../core/types.js';
import {
  applyStoryGuide,
  prepareStoryGuide,
  resolveStoryGuideModel,
  storyGuideReservedTokens,
  StoryGuideCancelledError,
} from '../story/story-guide-runtime.js';

function mergeUsage(left: Usage, right: Usage): Usage {
  const total: Usage = { ...left, modelCalls: left.modelCalls + right.modelCalls };
  for (const key of ['inputTokens', 'outputTokens', 'costUsd'] as const)
    total[key] = left[key] === null || right[key] === null ? null : left[key] + right[key];
  return total;
}
type RunExecutorDependencies = {
  store: Store;
  controls: Controls;
  streams: ResponseStreamStore;
  admitted: () => boolean;
  requireModel: (target: unknown, role: string) => void;
  resolveCredential: MainHooks['resolveCredential'];
  executeCodex: MainHooks['executeCodex'];
  executeCodexAgent: MainHooks['executeCodexAgent'];
  batchPollIntervalMs?: number;
  jevCredential: JevCredentialStore['resolve'];
  publish: (chatId: string) => void;
  afterSource: (runId: string, sourceId: string, replacedSourceId?: string) => void;
};

export function createRunExecutor({
  store,
  controls,
  streams,
  admitted,
  requireModel,
  resolveCredential,
  executeCodex,
  executeCodexAgent,
  batchPollIntervalMs = 10_000,
  jevCredential,
  publish,
  afterSource,
}: RunExecutorDependencies) {
  return async (
    id: string,
    {
      resume = false,
      signal: controllerSignal,
      stoppingSignal: signal,
    }: { resume?: boolean; signal: AbortSignal; stoppingSignal: AbortSignal }
  ): Promise<{ refusalRetryId?: string }> => {
    const judgment = judgmentRuntime(store, jevCredential);
    const fixture = { ...controls.fixture };
    const controller = { signal: controllerSignal };
    const nativeSessionOwner = {};
    const providerBatch = new ProviderBatchRun(store, { kind: 'run', id }, batchPollIntervalMs);
    const run = store.run(id);
    const judgeResponse =
      run.snapshot.mainJudgmentEnabled === true &&
      !!run.snapshot.profile?.models.main &&
      run.snapshot.profile.models.main.connection.protocol !== 'fixture-sse-v1';
    let response: ReturnType<ResponseStreamStore['createWriter']> | undefined;
    let priorUsage: Usage = { modelCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
    let started = false;
    const phaseSpans: Partial<Record<RunPhaseSpan, number>> = {};
    const addPhaseSpan = (phase: RunPhaseSpan, elapsedMs: number) => {
      phaseSpans[phase] = (phaseSpans[phase] ?? 0) + elapsedMs;
    };
    let refusalRetryId: string | undefined;
    const finishRefusal = (refusal: Parameters<typeof finishRefusalWithAutomaticRetry>[2]) => {
      refusalRetryId = finishRefusalWithAutomaticRetry(store, id, refusal, {
        retryAllowed:
          !signal.aborted &&
          !controller.signal.aborted &&
          !run.snapshot.judgmentRecovery &&
          admitted(),
        requireModel,
      })?.id;
    };
    let openPhase: { phase: RunPhaseSpan; started: number } | undefined;
    const beginPhase = (phase: RunPhaseSpan) => {
      endPhase();
      openPhase = { phase, started: performance.now() };
    };
    const endPhase = () => {
      if (openPhase) addPhaseSpan(openPhase.phase, performance.now() - openPhase.started);
      openPhase = undefined;
    };
    await (async () => {
      try {
        if (!store.startRun(id)) return;
        started = true;
        if (run.snapshot.judgmentRecovery)
          store.stageRunOutput(id, run.snapshot.mainJudgment!.response);
        response = streams.createWriter({
          taskKind: 'main',
          taskId: id,
          chatId: run.chatId,
          signal: controller.signal,
          isActive: () => readRunStatus(store, id) === 'running',
          resume,
          abortStatus: () => (signal.aborted ? 'interrupted' : 'cancelled'),
        });
        requireModel(run.snapshot.profile?.models.main, 'main');
        if (judgeResponse && !(await judgment.credential?.()))
          throw new JudgmentError(
            judgment.target ? 'JUDGMENT_CREDENTIAL_REQUIRED' : 'JEV_CREDENTIAL_REQUIRED'
          );
        publish(run.chatId);
        await controls.wait('run', controller.signal);
        let requestOrdinal = 0;
        const hooks: MainHooks = {
          fixture,
          prepareRequest: async (request, usage) => {
            const ordinal = requestOrdinal++;
            if (
              !request.prompt ||
              (request.prompt.compilerVersion === SEMANTIC_PROMPT_IR_VERSION &&
                !hasNativeEditRequestHook(executionSnapshot)) ||
              !executionSnapshot.nativeRisuExecution
            )
              return request;
            const current = readStoredRunSnapshot(store, id);
            const prepared = await prepareNativeRisuRequest(current, request, {
              requestOrdinal: ordinal,
              signal: controller.signal,
              sessionOwner: nativeSessionOwner,
              host: createNativeRisuHost(
                store,
                id,
                current,
                usage,
                hooks,
                'editRequest',
                1 + Number(judgeResponse)
              ),
            });
            if (prepared.snapshot !== current) {
              store.transaction(() => {
                assertCurrent();
                store.db
                  .prepare('UPDATE runs SET snapshot=? WHERE id=?')
                  .run(JSON.stringify(prepared.snapshot), id);
              });
              executionSnapshot.nativeRisuExecution = prepared.snapshot.nativeRisuExecution;
            }
            return prepared.request;
          },
          signal: controller.signal,
          onResponseProgress: response.progress,
          onInput: (input) => {
            store.input(id, input);
            if (run.snapshot.profile && !run.snapshot.profile.models.main)
              store.product.mockAttempt(run.chatId, id, null, 'main', input);
          },
          onToolStart: (event, origin) =>
            startToolDiagnostic(
              store.db,
              {
                kind: 'run',
                id,
                origin: origin ?? (event.name === 'agents.read' ? 'advisor' : 'writer'),
              },
              event
            ),
          onToolEvent: (event, timing) => store.tool(id, event, timing),
          onToolDiagnostic: (event, timing, origin) =>
            recordToolDiagnostic(
              store.db,
              { kind: 'run', id, origin: origin ?? 'writer' },
              event,
              timing
            ),
          replayToolEvents: run.toolEvents,
          resolveCredential,
          resolveImage: (image) => readRequestImage(store, image),
          executeBatch: (connection, request, execution) =>
            providerBatch.execute(connection, request, execution),
          executeCodex,
          executeCodexAgent,
          authorize: (connection) => store.product.authorize(connection),
          cancelRemoteOnAbort: () => controller.signal.aborted && !signal.aborted,
          onPhaseSpan: addPhaseSpan,
          onAttemptStart: (wire, resumeAttemptId) => {
            if (controller.signal.aborted || readRunStatus(store, id) !== 'running')
              throw new Error('Run cancelled');
            if (resumeAttemptId !== undefined) {
              if (
                wire.judgment ||
                !supportsBatchExecution(wire.protocol) ||
                wire.executionMode !== 'batch'
              )
                throw new Error('Invalid Batch attempt recovery');
              const target = run.snapshot.profile?.models.main;
              if (
                !target ||
                target.executionMode !== 'batch' ||
                target.modelId !== wire.modelId ||
                target.connectionId !== wire.connectionId
              )
                throw new Error('Invalid Batch attempt recovery');
              store.product.authorize(target.connection);
              return store.product.resumeAttempt(resumeAttemptId, { kind: 'run', id }, wire);
            }
            if (wire.judgment) {
              assertJudgmentRuntimeWire(wire, judgment);
              const current = readStoredRunSnapshot(store, id);
              if (wire.judgment.kind === 'main-refusal') {
                if (!current.mainJudgment) throw new Error('Missing main judgment input');
                validateMainJudgmentWire(current.mainJudgment, wire);
                return store.product.startAttempt(run.chatId, id, null, wire);
              }
              const judgmentRequest = readJudgmentRequest(wire);
              if (
                wire.agentId ||
                wire.nativeScript ||
                wire.judgment.kind !== 'lore-selection' ||
                !judgmentRequest ||
                !loreSelectionAttemptInputHashes(current).includes(wire.judgment.inputHash)
              )
                throw new Error('Invalid judgment attempt');
              return store.product.startAttempt(run.chatId, id, null, wire);
            }
            const target =
              wire.role === 'context'
                ? run.snapshot.profile?.contextModel
                : run.snapshot.profile?.models.main;
            if (target) store.product.authorize(target.connection);
            return store.product.startAttempt(run.chatId, id, null, wire);
          },
          onAttemptFinish: (attempt, result) => {
            if (signal.aborted && hasBatchAttempt(store, attempt)) return;
            store.product.finishAttempt(attempt, result);
          },
        };
        const assertCurrent = () => {
          if (controller.signal.aborted || readRunStatus(store, id) !== 'running')
            throw new Error('CONTEXT_CANCELLED');
          if (
            store.chat(run.chatId).headRevision !==
            (run.snapshot.replacement?.sourceRevision ?? run.parentRevision)
          )
            throw new Error('CONTEXT_DEPENDENCIES_CHANGED');
        };
        hooks.initialUsage = structuredClone(priorUsage);
        let executionSnapshot = run.snapshot;
        const withAuxiliaryBudget = (snapshot: typeof executionSnapshot) => ({
          ...snapshot,
          settings: {
            ...snapshot.settings,
            maxCalls: preparationCallLimit(snapshot.settings.maxCalls),
          },
        });
        const resumingBatchRun = recoverableBatchRun(store, id);
        if (
          resumingBatchRun &&
          executionSnapshot.promptCompilation?.compilerVersion &&
          !executionSnapshot.promptCompilerVersion
        ) {
          executionSnapshot = {
            ...executionSnapshot,
            promptCompilerVersion: executionSnapshot.promptCompilation.compilerVersion,
          };
        }
        const hasResumableBrief =
          resumingBatchRun && executionSnapshot.storyGuide?.brief?.runId === id;
        if (executionSnapshot.storyGuide?.config.enabled && !hasResumableBrief) {
          executionSnapshot = {
            ...executionSnapshot,
            storyGuide: {
              revision: executionSnapshot.storyGuide.revision,
              config: structuredClone(executionSnapshot.storyGuide.config),
              ...(executionSnapshot.storyGuide.cards?.length
                ? { cards: structuredClone(executionSnapshot.storyGuide.cards) }
                : {}),
            },
          };
          delete executionSnapshot.promptCompilation;
        }
        let result: Awaited<ReturnType<typeof runMain>>;
        if (run.snapshot.judgmentRecovery) {
          const preserved = run.snapshot.mainJudgment!;
          result = {
            status: 'completed',
            text: preserved.response,
            usage: priorUsage,
            error: null,
            ...(run.snapshot.pendingWriterWriteback
              ? { writeback: run.snapshot.pendingWriterWriteback }
              : {}),
          };
        } else {
          beginPhase('risuPrepare');
          executionSnapshot = await prepareNativeRisuRun(executionSnapshot, {
            signal: controller.signal,
            sessionOwner: nativeSessionOwner,
            host: createNativeRisuHost(
              store,
              id,
              executionSnapshot,
              priorUsage,
              hooks,
              'before-turn',
              1 + Number(judgeResponse)
            ),
          });
          executionSnapshot = await attachWorkScriptProjectContext(store, executionSnapshot);
          hooks.initialUsage = structuredClone(priorUsage);
          if (executionSnapshot.nativeRisuExecution) {
            store.transaction(() => {
              assertCurrent();
              store.db
                .prepare('UPDATE runs SET snapshot=?,updated_at=? WHERE id=?')
                .run(
                  JSON.stringify(
                    persistedContextSnapshot(readStoredRunSnapshot(store, id), executionSnapshot)
                  ),
                  new Date().toISOString(),
                  id
                );
            });
          }
          endPhase();
          if (
            (executionSnapshot.nativeRisuExecution !== undefined ||
              loreSelectionPending(executionSnapshot)) &&
            (!executionSnapshot.contextPlan || executionSnapshot.contextPlan.status === 'pending')
          ) {
            beginPhase('contextPlan');
            assertCurrent();
            executionSnapshot = freezeLoreContext(store, executionSnapshot);
            const contextBase = run.snapshot.contextBase;
            if (!executionSnapshot.contextPlan)
              executionSnapshot = store.context.prepareRun(executionSnapshot);
            executionSnapshot.contextBase = contextBase;
            endPhase();
          }
          if (executionSnapshot.contextPlan) {
            beginPhase('compaction');
            assertCurrent();
            const originalSettings = structuredClone(executionSnapshot.settings);
            const prepared = await prepareInputContext(
              withAuxiliaryBudget(executionSnapshot),
              {
                ...hooks,
                reserveCalls: 0,
                reserveInputTokens: storyGuideReservedTokens(executionSnapshot),
                authorize: (connection) => {
                  assertCurrent();
                  return store.product.authorize(connection);
                },
                onAttemptStart: (wire) => {
                  assertCurrent();
                  return hooks.onAttemptStart(wire);
                },
                onProgress: (plan) => {
                  store.transaction(() => {
                    assertCurrent();
                    const current = readStoredRunSnapshot(store, id);
                    store.db.prepare('UPDATE runs SET snapshot=?,updated_at=? WHERE id=?').run(
                      JSON.stringify(
                        persistedContextSnapshot(current, {
                          ...executionSnapshot,
                          contextPlan: plan,
                        })
                      ),
                      new Date().toISOString(),
                      id
                    );
                    store.event(run.chatId, 'run.context.updated', id);
                  });
                  publish(run.chatId);
                },
              },
              previousContextPlan(store, executionSnapshot)
            );
            prepared.snapshot.settings = originalSettings;
            priorUsage = mergeUsage(priorUsage, prepared.usage);
            hooks.initialUsage = structuredClone(priorUsage);
            store.transaction(() => {
              assertCurrent();
              prepared.snapshot = store.context.publishPrepared(prepared.snapshot, {
                origin: 'automatic',
              });
              store.db
                .prepare('UPDATE runs SET snapshot=?,updated_at=? WHERE id=?')
                .run(
                  JSON.stringify(
                    persistedContextSnapshot(readStoredRunSnapshot(store, id), prepared.snapshot)
                  ),
                  new Date().toISOString(),
                  id
                );
              store.event(run.chatId, 'run.context.updated', id);
            });
            executionSnapshot = prepared.snapshot;
            endPhase();
          }
          if (loreSelectionPending(executionSnapshot)) {
            beginPhase('loreSelect');
            assertCurrent();
            const originalSettings = structuredClone(executionSnapshot.settings);
            const selection = await prepareLoreSelection(
              withAuxiliaryBudget(executionSnapshot),
              hooks,
              {
                jev: judgment,
                reserveCalls: 0,
              }
            );
            priorUsage = mergeUsage(priorUsage, selection.usage);
            hooks.initialUsage = structuredClone(priorUsage);
            executionSnapshot = { ...selection.snapshot, settings: originalSettings };
            delete executionSnapshot.promptCompilation;
            if (executionSnapshot.contextPlan) {
              let measured = measureMainContext(executionSnapshot);
              while (
                measured.estimatedInputTokens > executionSnapshot.contextPlan.budget.inputTokenLimit
              ) {
                const entry = executionSnapshot.loreSelection!.entries.findLast(
                  (item) => item.selected.length
                );
                if (!entry) throw new Error('CONTEXT_FIXED_INPUT_TOO_LARGE');
                const removed = entry.selected.pop()!;
                entry.omitted.push({ id: removed, reason: 'budget' });
                if (entry.judgment)
                  entry.judgment.selectedTokens = selectedLoreReceiptTokens(
                    executionSnapshot,
                    entry.key
                  );
                delete executionSnapshot.promptCompilation;
                measured = measureMainContext(executionSnapshot);
              }
              executionSnapshot = measured.snapshot;
              executionSnapshot.contextPlan = {
                ...executionSnapshot.contextPlan!,
                estimatedInputTokens: measured.estimatedInputTokens,
              };
            }
            store.transaction(() => {
              assertCurrent();
              store.db
                .prepare('UPDATE runs SET snapshot=?,updated_at=? WHERE id=?')
                .run(
                  JSON.stringify(
                    persistedContextSnapshot(readStoredRunSnapshot(store, id), executionSnapshot)
                  ),
                  new Date().toISOString(),
                  id
                );
              store.event(run.chatId, 'run.context.updated', id);
            });
            publish(run.chatId);
            endPhase();
          }
          if (executionSnapshot.storyGuide?.config.enabled && !hasResumableBrief) {
            beginPhase('storyGuide');
            const guide = await prepareStoryGuide(
              withAuxiliaryBudget(executionSnapshot),
              {
                ...hooks,
                initialUsage: { modelCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
                onAttemptStart: (wire) => {
                  assertCurrent();
                  const guideModel = resolveStoryGuideModel(executionSnapshot);
                  store.product.authorize(
                    (guideModel ?? executionSnapshot.profile!.models.main!).connection
                  );
                  return store.product.startAttempt(run.chatId, id, null, wire, {
                    kind: 'story-guide',
                  });
                },
              },
              {
                runId: id,
                reserveCalls: 0,
                cachedBrief:
                  executionSnapshot.readScope?.mode === 'flashback'
                    ? null
                    : (run.snapshot.storyGuide?.brief ?? store.storyGuide.get(run.chatId).brief),
              }
            );
            priorUsage = mergeUsage(priorUsage, guide.usage);
            hooks.initialUsage = structuredClone(priorUsage);
            executionSnapshot = applyStoryGuide(executionSnapshot, guide);
            store.transaction(() => {
              assertCurrent();
              store.db
                .prepare('UPDATE runs SET snapshot=? WHERE id=?')
                .run(
                  JSON.stringify(
                    persistedContextSnapshot(readStoredRunSnapshot(store, id), executionSnapshot)
                  ),
                  id
                );
              const brief = executionSnapshot.storyGuide?.brief;
              if (brief && !guide.cached && executionSnapshot.readScope?.mode !== 'flashback') {
                store.storyGuide.saveBrief(run.chatId, brief);
              }
              store.event(run.chatId, 'run.context.updated', id);
            });
            publish(run.chatId);
            endPhase();
          }
          if (!executionSnapshot.promptCompilation) {
            beginPhase('promptCompile');
            executionSnapshot = {
              ...executionSnapshot,
              promptCompilation: compileSnapshotPrompt(executionSnapshot).promptCompilation,
            };
            store.transaction(() => {
              assertCurrent();
              store.db
                .prepare('UPDATE runs SET snapshot=? WHERE id=?')
                .run(
                  JSON.stringify(
                    persistedContextSnapshot(readStoredRunSnapshot(store, id), executionSnapshot)
                  ),
                  id
                );
            });
            endPhase();
          }
          beginPhase('mainModel');
          result = await runMain(executionSnapshot, hooks);
          endPhase();
        }
        response.flush();
        if (controller.signal.aborted) {
          store.settleCancelledUsage(id, result.usage);
          publish(run.chatId);
          return;
        }
        let acceptedPartialRefusal = false;
        let rawModelText = result.text;
        if (result.status !== 'completed') {
          if (result.status === 'refused') {
            const partialText = result.text.trim() ? result.text : '';
            const cleanedPartial = partialText ? sanitizePartialStoryText(partialText) : '';
            const autoSalvageable = cleanedPartial.trim().length >= MIN_AUTO_PARTIAL_SALVAGE_CHARS;
            const policy = autoSalvageable
              ? resolvePartialRefusalPolicy(
                  store.chat(run.chatId).settings,
                  chatGenerationDefaults(store.db)
                )
              : 'retry';
            if (autoSalvageable && policy === 'accept') {
              acceptedPartialRefusal = true;
              rawModelText = partialText;
              result = { ...result, status: 'completed', text: cleanedPartial };
            }
            if (!acceptedPartialRefusal) {
              if (autoSalvageable && policy === 'hold') {
                store.finishRun(
                  id,
                  'refused',
                  result.error ?? 'Provider execution ended',
                  partialText,
                  result.usage
                );
              } else {
                finishRefusal({
                  status: 'refused',
                  error: result.error ?? 'Provider execution ended',
                  partialText,
                  usage: result.usage,
                });
              }
              publish(run.chatId);
              return;
            }
          } else if (result.status === 'error' && result.error === 'EMPTY_COMPLETION') {
            finishRefusal({
              status: 'failed',
              error: result.error,
              partialText: '',
              usage: result.usage,
            });
            publish(run.chatId);
            return;
          } else {
            store.finishRun(
              id,
              result.status === 'error' ? 'failed' : result.status,
              result.error ?? 'Provider execution ended',
              result.status === 'partial' ? result.text : '',
              result.usage
            );
            publish(run.chatId);
            return;
          }
        }
        priorUsage = structuredClone(result.usage);
        store.stageRunOutput(id, result.text);
        if (judgeResponse && !acceptedPartialRefusal) {
          beginPhase('refusalJudge');
          const input = mainJudgmentInput(result.text, run.snapshot.mainJudgmentThreshold);
          store.transaction(() => {
            assertCurrent();
            store.db.prepare('UPDATE runs SET snapshot=? WHERE id=?').run(
              JSON.stringify({
                ...readStoredRunSnapshot(store, id),
                mainJudgment: input,
                mainJudgmentPending: true,
                ...(result.writeback ? { pendingWriterWriteback: result.writeback } : {}),
              }),
              id
            );
          });
          const verdict = await judgeMainRefusal(input, {
            signal: controller.signal,
            ...judgment,
            onAttemptStart: async (wire) => {
              const attempt = await hooks.onAttemptStart(wire);
              priorUsage.modelCalls++;
              return attempt;
            },
            onAttemptFinish: async (attempt, outcome) => {
              priorUsage = mergeUsage(priorUsage, {
                modelCalls: 0,
                inputTokens: outcome.usage.inputTokens,
                outputTokens: outcome.usage.outputTokens,
                costUsd: outcome.usage.costUsd,
              });
              await hooks.onAttemptFinish(attempt, outcome);
            },
          });
          store.db
            .prepare(
              "UPDATE runs SET snapshot=json_remove(snapshot,'$.mainJudgmentPending') WHERE id=?"
            )
            .run(id);
          endPhase();
          if (verdict.verdict !== 'accepted') {
            finishRefusal({
              status: 'refused',
              error: 'MAIN_RESPONSE_REFUSED',
              partialText: result.text,
              usage: priorUsage,
            });
            publish(run.chatId);
            return;
          }
        }
        beginPhase('risuOutput');
        const nativeOutput = await prepareNativeRisuOutput(executionSnapshot, result.text, {
          signal: controller.signal,
          sessionOwner: nativeSessionOwner,
          host: createNativeRisuHost(store, id, executionSnapshot, priorUsage, hooks, 'after-turn'),
        });
        endPhase();
        const authoredText = nativeOutput.nativeRisuExecution?.output?.text ?? result.text;
        const committedText = executionSnapshot.settings.storyUi
          ? normalizeStoryUiOutput(
              authoredText,
              storyUiAssetResolver(() => executionSnapshot),
              {
                allowRegex: !isNativeWorkOnlySnapshot(executionSnapshot),
                isImageUrlAllowed: storyUiImageUrlGuard(() => executionSnapshot),
              }
            )
          : authoredText;
        if (!committedText.trim()) {
          if (rawModelText.trim()) {
            store.finishRun(id, 'failed', 'POSTPROCESS_EMPTY_OUTPUT', rawModelText, priorUsage);
          } else {
            finishRefusal({
              status: 'failed',
              error: 'EMPTY_COMPLETION',
              partialText: '',
              usage: priorUsage,
            });
          }
          publish(run.chatId);
          return;
        }
        beginPhase('txCommit');
        const committed = store.transaction(() => {
          assertCurrent();
          if (nativeOutput.nativeRisuExecution)
            store.db.prepare('UPDATE runs SET snapshot=? WHERE id=?').run(
              JSON.stringify({
                ...readStoredRunSnapshot(store, id),
                nativeRisuExecution: nativeOutput.nativeRisuExecution,
              }),
              id
            );
          return store.completeRunInTransaction(id, committedText, priorUsage, controls, {
            ...(result.writeback ? { writerWriteback: result.writeback } : {}),
          });
        });
        endPhase();
        if (controls.crashAfterSourceCommit) process.exit(86);
        await runPostCommitWorkScript(store, {
          chatId: run.chatId,
          sourceId: committed.id,
          runId: id,
          trigger: 'commit',
          writebackApplied: Boolean(result.writeback),
          providerHooks: { resolveCredential, executeCodex },
          publish,
          signal: controller.signal,
        });
        publish(run.chatId);
        afterSource(id, committed.id, run.snapshot.replacement?.sourceRevision);
      } catch (error) {
        if (error instanceof StoryGuideCancelledError)
          priorUsage = mergeUsage(priorUsage, error.usage);
        if (!signal.aborted) {
          if (error instanceof ContextCompactionError) {
            const usage = mergeUsage(priorUsage, error.usage);
            store.transaction(() => {
              const current = store.run(id);
              if (current.status === 'running')
                store.db
                  .prepare('UPDATE runs SET snapshot=? WHERE id=?')
                  .run(JSON.stringify({ ...current.snapshot, contextPlan: error.plan }), id);
            });
            store.finishRun(
              id,
              controller.signal.aborted ? 'cancelled' : 'failed',
              error.code,
              undefined,
              usage
            );
            if (controller.signal.aborted) store.settleCancelledUsage(id, usage);
            publish(run.chatId);
            return;
          }
          if (error instanceof ModelRunError) {
            store.finishRun(
              id,
              controller.signal.aborted ? 'cancelled' : 'failed',
              controller.signal.aborted ? 'Run cancelled' : error.message,
              undefined,
              error.usage,
              controller.signal.aborted
                ? {}
                : { failureLabel: reportUnexpectedFailure('main.model-call', error) }
            );
            if (controller.signal.aborted) store.settleCancelledUsage(id, error.usage);
            publish(run.chatId);
            return;
          }
          const raw = error instanceof Error ? error.message : '';
          const message =
            storedModelRequired(error) ??
            (raw.startsWith('CONTEXT_') ? contextFailureCode(error) : raw);
          const expected =
            message === 'Model call budget exhausted' ||
            message === 'TOOL_RESULT_MISMATCH' ||
            message === 'ANTHROPIC_CONTINUATION_MISMATCH' ||
            message === 'STORY_UI_STALE_SOURCE' ||
            error instanceof JudgmentError ||
            message.startsWith('Injected failure:') ||
            message.startsWith('MODEL_REQUIRED:') ||
            message.startsWith('CONTEXT_');
          const unexpected = !expected && !controller.signal.aborted;
          store.finishRun(
            id,
            controller.signal.aborted ? 'cancelled' : 'failed',
            expected ? message : unexpected ? 'Scripted generation failed' : 'Run cancelled',
            undefined,
            priorUsage.modelCalls ? priorUsage : undefined,
            unexpected ? { failureLabel: reportUnexpectedFailure('main.run', error) } : {}
          );
          if (controller.signal.aborted && priorUsage.modelCalls)
            store.settleCancelledUsage(id, priorUsage);
          publish(run.chatId);
        }
      } finally {
        endPhase();
        if (started && (Object.keys(phaseSpans).length || run.snapshot.phaseSpans))
          try {
            store.db
              .prepare(
                "UPDATE runs SET snapshot=json_set(snapshot,'$.phaseSpans',json(?)) WHERE id=?"
              )
              .run(
                JSON.stringify(
                  Object.fromEntries(
                    Object.entries(phaseSpans).map(([phase, ms]) => [
                      phase,
                      Math.round(ms * 10) / 10,
                    ])
                  )
                ),
                id
              );
          } catch (error) {
            reportUnexpectedFailure('run.phase-spans', error);
          }
        const status = readRunStatus(store, id);
        if (status !== 'completed')
          disposeNativeRisuSession(nativeRisuSessionKey(run.snapshot), nativeSessionOwner);
        response?.finish(status === 'queued' || status === 'running' ? 'interrupted' : status);
      }
    })();
    return refusalRetryId ? { refusalRetryId } : {};
  };
}
