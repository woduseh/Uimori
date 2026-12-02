import { stageTranslationJudgment, translationRecovery } from '../chat/source-editing.js';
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

export function auxiliaryBridge(
  store: Store,
  controls: Controls,
  signal: AbortSignal,
  onTranslation?: (target: ModelSnapshot | undefined, recovery: boolean) => void
): AuxiliaryStoreBridge {
  return {
    captureTranslationReferences: (snapshot) => captureTranslationReferences(store, snapshot),
    readTranslationCheckpoint(chatId, sourceId, sourceHash) {
      const exactKey = `translation-progress:${chatId}:${sourceId}:${sourceHash}`;
      const exactRow = store.db
        .prepare('SELECT key,value FROM app_metadata WHERE key=?')
        .get(exactKey) as { key: string; value: string } | undefined;
      const row =
        exactRow ??
        (store.db
          .prepare(
            'SELECT key,value FROM app_metadata WHERE key LIKE ? ORDER BY rowid DESC LIMIT 1'
          )
          .get(`translation-progress:${chatId}:${sourceId}:%`) as
          | { key: string; value: string }
          | undefined);
      if (!row) return null;
      const exactMatch = row.key === exactKey;
      try {
        const parsed = JSON.parse(String(row.value)) as {
          chunksCount?: number;
          completed?: Record<string, string>;
          completedByHash?: Record<string, string>;
          instructionRevision?: string;
          modelPresetRevision?: string;
        };
        const completedByHash =
          parsed.completedByHash && typeof parsed.completedByHash === 'object'
            ? parsed.completedByHash
            : undefined;
        if (
          exactMatch &&
          typeof parsed.chunksCount === 'number' &&
          parsed.completed &&
          typeof parsed.completed === 'object'
        ) {
          return {
            chunksCount: parsed.chunksCount,
            completed: parsed.completed,
            ...(completedByHash ? { completedByHash } : {}),
            ...(typeof parsed.instructionRevision === 'string'
              ? { instructionRevision: parsed.instructionRevision }
              : {}),
            ...(typeof parsed.modelPresetRevision === 'string'
              ? { modelPresetRevision: parsed.modelPresetRevision }
              : {}),
          };
        }
        if (!exactMatch && completedByHash && Object.keys(completedByHash).length > 0) {
          return {
            chunksCount: 0,
            completed: {},
            completedByHash,
            ...(typeof parsed.instructionRevision === 'string'
              ? { instructionRevision: parsed.instructionRevision }
              : {}),
            ...(typeof parsed.modelPresetRevision === 'string'
              ? { modelPresetRevision: parsed.modelPresetRevision }
              : {}),
          };
        }
      } catch {}
      return null;
    },
    writeTranslationCheckpoint(chatId, sourceId, sourceHash, checkpoint) {
      store.db
        .prepare('DELETE FROM app_metadata WHERE key LIKE ? AND key != ?')
        .run(
          `translation-progress:${chatId}:${sourceId}:%`,
          `translation-progress:${chatId}:${sourceId}:${sourceHash}`
        );
      store.db
        .prepare('INSERT OR REPLACE INTO app_metadata(key,value) VALUES(?,?)')
        .run(
          `translation-progress:${chatId}:${sourceId}:${sourceHash}`,
          JSON.stringify(checkpoint)
        );
    },
    clearTranslationCheckpoint(chatId, sourceId) {
      store.db
        .prepare('DELETE FROM app_metadata WHERE key LIKE ?')
        .run(`translation-progress:${chatId}:${sourceId}:%`);
    },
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
      return {
        job: { ...job, kind: job.kind },
        source,
        snapshot,
        ...(job.kind === 'image' ? { imageSource: imageTargetSource(store, job, true) } : {}),
        ...(job.kind === 'translation'
          ? {
              judgmentRecovery: recovery,
              ...(refusalFallbackModel ? { refusalFallbackModel } : {}),
            }
          : {}),
        assets: job.kind === 'image' ? imageCatalog(job.input) : [],
        ...(policy ? { translationPolicy: policy } : {}),
      };
    },
    async claim(id, owner, prepared) {
      const job = store.claimJob(id, owner, {
        initial: prepared.input,
        inputs: [],
        toolEvents: [],
      });
      if (!job) return null;
      if (job.kind === 'status') throw new HttpError(410, 'SCENE_COMMENTARY_RETIRED');
      await controls.wait(job.kind, signal);
      signal.throwIfAborted();
      controls.fail(job.kind, job.chatId);
      return job.generation;
    },
    finish(id, generation, owner, outcome) {
      store.finishAuxiliary(id, generation, owner, outcome, controls);
    },
    stageTranslationJudgment(id, generation, owner, candidate, pending) {
      stageTranslationJudgment(store, id, generation, owner, candidate, pending);
    },
  };
}
