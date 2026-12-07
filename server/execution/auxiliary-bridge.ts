import {
  stageTranslationJudgment,
  translationPartialContinuation,
  translationRecovery,
} from '../chat/source-editing.js';
import { translationPolicy, type TranslationPolicy } from '../../core/translation-settings.js';
import type { Store } from '../store.js';
import { HttpError } from '../request-validation.js';
import { readRunSnapshot, readTranslationSelection } from './run-projections.js';
import type { ModelSnapshot } from '../../core/product.js';
import type { AuxiliaryStoreBridge } from '../library/product-auxiliary.js';
import type { Controls } from '../controls.js';
import { captureTranslationReferences } from './translation-context.js';
import { imageCatalog, imageTargetSource } from '../illustration/package-images.js';
import { autoTranslationDefaults } from './auto-translation-defaults.js';
import { recoverableBatchJob } from '../providers/provider-batch.js';
import type { ToolEvent } from '../../core/types.js';
import type { AuxiliaryInput } from '../../core/auxiliary.js';

export function auxiliaryBridge(
  store: Store,
  controls: Controls,
  signal: AbortSignal,
  onTranslation?: (target: ModelSnapshot | undefined, recovery: boolean) => void
): AuxiliaryStoreBridge {
  return {
    captureTranslationReferences: (snapshot) => captureTranslationReferences(store, snapshot),
    load(id) {
      const job = store.job(id);
      if (job.kind === 'status') throw new HttpError(410, 'SCENE_COMMENTARY_RETIRED');
      const policy =
        job.kind === 'translation' &&
        job.input &&
        typeof job.input === 'object' &&
        'translationPolicy' in job.input
          ? translationPolicy(job.input.translationPolicy as TranslationPolicy)
          : undefined;
      const source = store.sourceAtHash(job.sourceRevision, job.sourceHash);
      const snapshot =
        policy?.contextMode === 'source-only'
          ? readTranslationSelection(store, source.runId, job.input)
          : store.product.resolveJobPrompt(readRunSnapshot(store, source.runId), job.input);
      const recovery =
        job.kind === 'translation' ? translationRecovery(job.input, source.hash) : undefined;
      const partialContinuation =
        job.kind === 'translation'
          ? translationPartialContinuation(job.input, source.hash)
          : undefined;
      if (job.kind === 'translation')
        onTranslation?.(snapshot.profile?.models.translation, recovery !== undefined);
      let refusalFallbackModel: ModelSnapshot | undefined;
      if (job.kind === 'translation') {
        const fallbackRef = autoTranslationDefaults(store.db).refusalFallbackModel;
        if (fallbackRef && fallbackRef.id !== snapshot.profile?.models.translation?.id) {
          try {
            refusalFallbackModel = store.product.modelSnapshot(fallbackRef.id, 'translation', true);
          } catch {
            refusalFallbackModel = undefined;
          }
        }
      }
      const imageOwner = (job.input as { imageOwner?: string } | null)?.imageOwner;
      if (snapshot.profile && (imageOwner === 'writer' || imageOwner === 'jev'))
        snapshot.profile.image = imageOwner === 'jev';
      const recoverableBatch = job.kind === 'translation' && recoverableBatchJob(store, id);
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
          ? (rawInitial as AuxiliaryInput)
          : undefined;
      return {
        job: { ...job, kind: job.kind },
        source,
        snapshot,
        ...(job.kind === 'image' ? { imageSource: imageTargetSource(store, job, true) } : {}),
        ...(job.kind === 'translation'
          ? {
              judgmentRecovery: recovery,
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
            }
          : {}),
        assets: job.kind === 'image' ? imageCatalog(job.input) : [],
        ...(policy ? { translationPolicy: policy } : {}),
      };
    },
    async claim(id, owner, prepared) {
      const existing = store.job(id);
      const preserveTools =
        existing.kind === 'translation' &&
        recoverableBatchJob(store, id) &&
        existing.input &&
        typeof existing.input === 'object' &&
        !Array.isArray(existing.input) &&
        Array.isArray((existing.input as { toolEvents?: unknown }).toolEvents)
          ? (existing.input as { toolEvents: ToolEvent[] }).toolEvents
          : [];
      const job = store.claimJob(id, owner, {
        initial: prepared.input,
        inputs: [],
        toolEvents: preserveTools,
      });
      if (!job) return null;
      if (job.kind === 'status') throw new HttpError(410, 'SCENE_COMMENTARY_RETIRED');
      await controls.wait(job.kind, signal);
      signal.throwIfAborted();
      controls.fail(job.kind, job.chatId);
      return job.generation;
    },
    recordToolEvent(id, generation, owner, event) {
      store.jobs.recordToolEvent(id, generation, owner, event);
    },
    finish(id, generation, owner, outcome) {
      store.finishAuxiliary(id, generation, owner, outcome, controls);
    },
    stageTranslationJudgment(id, generation, owner, candidate, pending) {
      stageTranslationJudgment(store, id, generation, owner, candidate, pending);
    },
  };
}
