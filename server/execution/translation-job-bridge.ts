import { isNativeWorkContent } from '../../core/content-model.js';
import { modelRefSchema } from '#contracts/operations';
import {
  stageTranslationJudgment,
  translationPartialContinuation,
  translationRecovery,
} from '../chat/source-editing.js';
import { translationPolicy, type TranslationPolicy } from '../../core/translation-settings.js';
import type { Store } from '../store.js';
import { parseInput } from '../endpoint.js';
import { HttpError } from '../request-validation.js';
import {
  resolveJobPrompt,
  readSourceRunSnapshot,
  readSourceStoredSnapshot,
  readSourceTranslationSelection,
} from './run-projections.js';
import { resolvePackageProfile } from '../library/package-features.js';
import { buildTranslationNativeCbsContext } from '../risu/risu-native-translation.js';
import type { ModelSnapshot } from '../../core/product.js';
import type { TranslationJobBridge } from './translation-executor.js';
import type { Controls } from '../controls.js';
import { captureTranslationReferences } from './translation-context.js';
import { autoTranslationDefaults } from './auto-translation-defaults.js';
import { validateModelSnapshot } from '../providers/provider-validation.js';
import { recoverableBatchJob } from '../providers/provider-batch.js';
import type { ToolEvent } from '../../core/types.js';
import type { TranslationExecutionInput } from '../../core/translation-execution.js';

function readReplayToolEventsByRound(input: unknown): Record<number, ToolEvent[]> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const raw = (input as { toolEventsByRound?: unknown }).toolEventsByRound;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<number, ToolEvent[]> = {};
  let hasEntries = false;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const round = Number(key);
    if (!Number.isSafeInteger(round) || round < 1 || !Array.isArray(value)) continue;
    out[round] = value as ToolEvent[];
    hasEntries = true;
  }
  return hasEntries ? out : undefined;
}

function resolveRefusalFallbackModel(
  store: Store,
  jobInput: unknown,
  primaryModelId?: string
): ModelSnapshot | undefined {
  const inputRecord =
    jobInput && typeof jobInput === 'object' && !Array.isArray(jobInput)
      ? (jobInput as Record<string, unknown>)
      : null;
  if (inputRecord && Object.hasOwn(inputRecord, 'refusalFallbackModelSelection')) {
    if (inputRecord.refusalFallbackModelSelection === null) {
      if (inputRecord.refusalFallbackModelSnapshot != null) {
        throw new HttpError(400, 'refusal fallback model snapshot requires selection');
      }
      return undefined;
    }
    const reference = parseInput(modelRefSchema, inputRecord.refusalFallbackModelSelection);
    if (inputRecord.refusalFallbackModelSnapshot == null) return undefined;
    const model = validateModelSnapshot(inputRecord.refusalFallbackModelSnapshot);
    if (model.id !== reference.id) {
      throw new HttpError(400, 'refusal fallback model snapshot mismatch');
    }
    return model.id !== primaryModelId ? model : undefined;
  }
  if (inputRecord && Object.hasOwn(inputRecord, 'refusalFallbackModelSnapshot')) {
    throw new HttpError(400, 'refusal fallback model snapshot requires selection');
  }
  const fallbackRef = autoTranslationDefaults(store.db).refusalFallbackModel;
  if (!fallbackRef || fallbackRef.id === primaryModelId) return undefined;
  try {
    return store.product.modelSnapshot(fallbackRef.id, 'translation', true);
  } catch {
    return undefined;
  }
}

export function createTranslationJobBridge(
  store: Store,
  controls: Controls,
  signal: AbortSignal,
  onTranslation?: (target: ModelSnapshot | undefined, recovery: boolean) => void
): TranslationJobBridge {
  return {
    captureTranslationReferences: (snapshot) => captureTranslationReferences(store, snapshot),
    load(id) {
      const job = store.job(id);
      if (job.kind !== 'translation') throw new HttpError(409, 'TASK_NOT_RETRYABLE');
      const policy =
        job.input && typeof job.input === 'object' && 'translationPolicy' in job.input
          ? translationPolicy(job.input.translationPolicy as TranslationPolicy)
          : undefined;
      const source = store.sourceAtHash(job.sourceRevision, job.sourceHash);
      const storedSnapshot = readSourceStoredSnapshot(store, source);
      const snapshot =
        policy?.contextMode === 'source-only'
          ? readSourceTranslationSelection(store, source, job.input)
          : resolveJobPrompt(readSourceRunSnapshot(store, source), job.input);
      const recovery = translationRecovery(job.input, source.hash);
      const translationCbsContext = !recovery
        ? buildTranslationNativeCbsContext(store, source, storedSnapshot)
        : undefined;
      const resolvedProfile =
        policy?.contextMode === 'source-only'
          ? resolvePackageProfile(store.product, store.profiles.get(source.chatId))
          : snapshot.profile;
      const nativeCustomViews =
        resolvedProfile?.nativeWork?.work.views ??
        (() => {
          try {
            const bot = store.product.stored('content', store.chat(source.chatId).botId);
            return isNativeWorkContent(bot) ? bot.work.views : undefined;
          } catch {
            return undefined;
          }
        })();
      const hasNativeRisu = Boolean(
        resolvedProfile?.packages?.some((pkg) => Boolean(pkg.nativeRisu))
      );
      const protectMedia = !hasNativeRisu;
      const partialContinuation = translationPartialContinuation(job.input, source.hash);
      onTranslation?.(snapshot.profile?.models.translation, recovery !== undefined);
      const refusalFallbackModel = !recovery
        ? resolveRefusalFallbackModel(store, job.input, snapshot.profile?.models.translation?.id)
        : undefined;
      const recoverableBatch = recoverableBatchJob(store, id);
      const rawInitial =
        recoverableBatch &&
        job.input &&
        typeof job.input === 'object' &&
        !Array.isArray(job.input) &&
        'initial' in job.input
          ? (job.input as { initial?: unknown }).initial
          : undefined;
      const replayInitialInput =
        rawInitial &&
        typeof rawInitial === 'object' &&
        !Array.isArray(rawInitial) &&
        (rawInitial as { role?: unknown }).role === 'translation' &&
        (rawInitial as { sourceRevision?: unknown }).sourceRevision === source.id &&
        (rawInitial as { sourceHash?: unknown }).sourceHash === source.hash
          ? (rawInitial as TranslationExecutionInput)
          : undefined;
      const replayToolEventsByRound = recoverableBatch
        ? readReplayToolEventsByRound(job.input)
        : undefined;
      return {
        job: { ...job, kind: job.kind },
        source,
        snapshot,
        judgmentRecovery: recovery,
        ...(translationCbsContext ? { translationCbsContext } : {}),
        ...(nativeCustomViews?.length ? { nativeCustomViews } : {}),
        protectMedia,
        ...(partialContinuation ? { partialContinuation } : {}),
        ...(refusalFallbackModel ? { refusalFallbackModel } : {}),
        ...(replayInitialInput ? { replayInitialInput } : {}),
        ...(recoverableBatch &&
        job.input &&
        typeof job.input === 'object' &&
        !Array.isArray(job.input) &&
        Array.isArray((job.input as { toolEvents?: unknown }).toolEvents)
          ? {
              replayToolEvents: (job.input as { toolEvents: ToolEvent[] }).toolEvents,
            }
          : {}),
        ...(replayToolEventsByRound ? { replayToolEventsByRound } : {}),
        ...(policy ? { translationPolicy: policy } : {}),
      };
    },
    async claim(id, owner, prepared) {
      const existing = store.job(id);
      const recoverable = existing.kind === 'translation' && recoverableBatchJob(store, id);
      const preserveTools =
        recoverable &&
        existing.input &&
        typeof existing.input === 'object' &&
        !Array.isArray(existing.input) &&
        Array.isArray((existing.input as { toolEvents?: unknown }).toolEvents)
          ? (existing.input as { toolEvents: ToolEvent[] }).toolEvents
          : [];
      const preserveToolsByRound = recoverable
        ? readReplayToolEventsByRound(existing.input)
        : undefined;
      const job = store.claimJob(id, owner, {
        initial: prepared.input,
        inputs: [],
        toolEvents: preserveTools,
        ...(preserveToolsByRound ? { toolEventsByRound: preserveToolsByRound } : {}),
      });
      if (!job) return null;
      if (job.kind !== 'translation') throw new HttpError(409, 'TASK_NOT_RETRYABLE');
      await controls.wait(job.kind, signal);
      signal.throwIfAborted();
      controls.fail(job.kind, job.chatId);
      return job.generation;
    },
    recordToolEvent(id, generation, owner, event, round = 0) {
      store.jobs.recordToolEvent(id, generation, owner, event, round);
    },
    finish(id, generation, owner, outcome) {
      store.finishTranslationJob(id, generation, owner, outcome, controls);
    },
    stageTranslationJudgment(id, generation, owner, candidate, pending) {
      stageTranslationJudgment(store, id, generation, owner, candidate, pending);
    },
  };
}
