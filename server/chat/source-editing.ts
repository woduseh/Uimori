import {
  pruneSourceEdits,
  pruneTranslationHistory,
  SOURCE_EDIT_RETENTION_LIMIT,
  TRANSLATION_HISTORY_RETENTION_LIMIT,
} from './text-retention.js';
import { readSourceTranslationSelection } from '../execution/run-projections.js';
import { releaseCompletedJobInputs } from '../execution/execution-retention.js';
import { autoTranslationDefaults } from '../execution/auto-translation-defaults.js';
import { currentChatTranslationGuide } from '../execution/translation-guide.js';
import { canContinueTranslation, canRejudgeTranslation } from '../../core/translation-recovery.js';
import { validateTranslationArtifact } from '../execution/translation-artifacts.js';
import { HttpError, fields, number, record, text } from '../request-validation.js';
import { translationPolicy } from '../../core/translation-settings.js';
import { workspaceModelRef, type ModelRef, type ModelSnapshot } from '../../core/product.js';
import { promptWorkspace } from '../library/prompt-workspace.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Store, Source, Job } from '../store.js';
import { SOURCE_TEXT_MAX_CHARS, TRANSLATION_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import type { SourceVersions } from '../../core/source-versions.js';
import { visibleTranslationJob } from '../../core/translation-display.js';
import { AppError } from '../app-errors.js';

export function sourceVersions(store: Store, id: string): SourceVersions {
  const source = store.source(id);
  const original = store.db
    .prepare('SELECT text,created_at AS createdAt FROM sources WHERE id=?')
    .get(id)!;
  const versions = store.db
    .prepare(
      `SELECT revision,text,created_at AS createdAt FROM source_edits WHERE source_id=? ORDER BY revision DESC LIMIT ${SOURCE_EDIT_RETENTION_LIMIT}`
    )
    .all(id)
    .map((row) => ({
      revision: Number(row.revision),
      text: String(row.text),
      createdAt: String(row.createdAt),
    }));
  versions.push({
    revision: 0,
    text: String(original.text),
    createdAt: String(original.createdAt),
  });
  return { currentRevision: source.editRevision ?? 0, versions };
}

export function translationVersions(store: Store, id: string): SourceVersions {
  store.source(id);
  const rows = store.db
    .prepare(
      `SELECT j.revision,r.result,COALESCE(r.created_at,j.updated_at) AS createdAt
      FROM jobs j JOIN job_results r ON r.job_id=j.id
      WHERE j.source_revision=? AND j.kind='translation' AND j.status IN ('completed','stale')
      ORDER BY j.revision DESC,j.created_at DESC,j.id DESC LIMIT ${TRANSLATION_HISTORY_RETENTION_LIMIT}`
    )
    .all(id) as { revision: number; result: string; createdAt: string }[];
  const versions: SourceVersions['versions'] = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.result) as {
        text?: unknown;
        partial?: unknown;
        judgmentPending?: unknown;
        judgmentRefused?: unknown;
      };
      if (
        !parsed.partial &&
        !parsed.judgmentPending &&
        !parsed.judgmentRefused &&
        typeof parsed.text === 'string' &&
        parsed.text.length > 0
      ) {
        versions.push({
          revision: Number(row.revision),
          text: parsed.text,
          createdAt: String(row.createdAt),
        });
      }
    } catch {}
  }
  const latest = latestTranslation(store, id);
  return { currentRevision: latest?.revision ?? versions[0]?.revision ?? 0, versions };
}

export function nextTranslationRevision(store: Pick<Store, 'db'>, id: string): number {
  const row = store.db
    .prepare(
      "SELECT COALESCE(MAX(revision),0)+1 AS nextRevision FROM jobs WHERE source_revision=? AND kind='translation'"
    )
    .get(id) as { nextRevision: number } | undefined;
  return Number(row?.nextRevision ?? 1);
}

export function latestTranslation(store: Store, id: string, sourceHash?: string): Job | null {
  const targetHash =
    sourceHash ??
    (() => {
      try {
        return store.sourceMetadata(id).hash;
      } catch {
        return undefined;
      }
    })();
  if (targetHash) {
    const matching = store.db
      .prepare(
        "SELECT id FROM jobs WHERE source_revision=? AND source_hash=? AND kind='translation' ORDER BY revision DESC,created_at DESC,id DESC LIMIT 1"
      )
      .get(id, targetHash) as { id: string } | undefined;
    if (matching) return store.job(matching.id);
  }
  const row = store.db
    .prepare(
      "SELECT id FROM jobs WHERE source_revision=? AND kind='translation' ORDER BY revision DESC,created_at DESC,id DESC LIMIT 1"
    )
    .get(id) as { id: string } | undefined;
  return row ? store.job(row.id) : null;
}

export function stageTranslationJudgment(
  store: Store,
  id: string,
  generation: number,
  owner: string,
  candidate: string,
  pending: boolean
): void {
  store.transaction(() => {
    const row = store.db
      .prepare(
        "SELECT source_revision,source_hash,chat_id FROM jobs WHERE id=? AND kind='translation' AND status='running' AND generation=? AND owner=?"
      )
      .get(id, generation, owner);
    if (!row) throw new HttpError(409, 'Translation no longer owns candidate');
    const source = store.source(String(row.source_revision));
    if (source.hash !== row.source_hash || source.chatId !== row.chat_id)
      throw new HttpError(409, 'Translation source changed');
    store.db
      .prepare(
        'INSERT INTO job_results VALUES(?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET generation=excluded.generation,result=excluded.result,created_at=excluded.created_at'
      )
      .run(
        id,
        generation,
        JSON.stringify({
          mock: false,
          sourceRevision: source.id,
          sourceHash: source.hash,
          text: candidate,
          ...(pending ? { judgmentPending: true } : { judgmentRefused: true }),
        }),
        new Date().toISOString()
      );
  });
}
function stopTranslations(store: Store, sourceId: string) {
  store.db
    .prepare(
      "UPDATE jobs SET status='cancelled',generation=generation+1,owner=NULL,error='Translation replaced by direct edit' WHERE source_revision=? AND kind='translation' AND status IN ('queued','running')"
    )
    .run(sourceId);
}
export function editSource(store: Store, id: string, value: unknown): Source {
  const b = record(value);
  fields(b, ['text', 'expectedRevision']);
  const content = text(b.text, 'source', SOURCE_TEXT_MAX_CHARS);
  const expected =
    b.expectedRevision === undefined ? undefined : number(b.expectedRevision, 'source revision', 0);
  return store.transaction(() => {
    const source = store.source(id);
    const baseRevision = source.editRevision ?? 0;
    if (expected !== undefined && baseRevision !== expected)
      throw new AppError(409, 'REVISION_CONFLICT');
    if (source.text === content) return source;
    const nextHash = createHash('sha256').update(content).digest('hex');
    const now = new Date().toISOString();
    store.db
      .prepare('INSERT INTO source_edits VALUES(?,?,?,?,?)')
      .run(id, baseRevision + 1, content, nextHash, now);
    store.db
      .prepare(
        "UPDATE jobs SET status='stale',generation=generation+1,owner=NULL,error=NULL,updated_at=? WHERE source_revision=? AND status IN ('queued','running')"
      )
      .run(now, id);
    store.db
      .prepare(
        "UPDATE jobs SET status='stale',generation=generation+1,owner=NULL,error=NULL,updated_at=? WHERE source_revision=? AND status='completed' AND source_hash!=?"
      )
      .run(now, id, nextHash);
    const restorable = store.db
      .prepare(
        `SELECT j.id, r.result
         FROM jobs j
         JOIN job_results r ON r.job_id = j.id
         WHERE j.source_revision = ?
           AND j.source_hash = ?
           AND j.kind = 'translation'
           AND j.status = 'stale'
           AND (j.input IS NULL OR json_type(j.input, '$.failureDiagnostic') IS NULL)
         ORDER BY j.revision DESC, j.created_at DESC, j.id DESC`
      )
      .all(id, nextHash) as { id: string; result: string }[];
    for (const candidate of restorable) {
      try {
        const parsed = JSON.parse(candidate.result) as Record<string, unknown>;
        if (
          parsed &&
          !parsed.partial &&
          !parsed.judgmentPending &&
          !parsed.judgmentRefused &&
          typeof parsed.text === 'string' &&
          parsed.text.trim().length > 0 &&
          parsed.sourceRevision === id &&
          parsed.sourceHash === nextHash
        ) {
          store.db
            .prepare("UPDATE jobs SET status='completed',error=NULL,updated_at=? WHERE id=?")
            .run(now, candidate.id);
          break;
        }
      } catch {}
    }
    pruneSourceEdits(store.db, { sourceId: id });
    pruneTranslationHistory(store.db, id);
    store.event(source.chatId, 'source.edited', id);
    return store.source(id);
  });
}
function captureRefusalFallbackModel(
  store: Store,
  primaryModelId?: string | null
): {
  refusalFallbackModelSelection: ModelRef | null;
  refusalFallbackModelSnapshot?: ModelSnapshot;
} {
  const fallbackRef = autoTranslationDefaults(store.db).refusalFallbackModel;
  if (!fallbackRef || fallbackRef.id === primaryModelId) {
    return { refusalFallbackModelSelection: null };
  }
  try {
    const snapshot = store.product.modelSnapshot(fallbackRef.id, 'translation', true);
    return {
      refusalFallbackModelSelection: fallbackRef,
      refusalFallbackModelSnapshot: snapshot,
    };
  } catch {
    return { refusalFallbackModelSelection: null };
  }
}

export function requestTranslation(
  store: Store,
  id: string,
  force = false,
  validate?: (id: string) => void,
  autoTranslateRunId?: string
): Job {
  return store.transaction(() => {
    const source = store.source(id);
    const latest = latestTranslation(store, id);
    if (latest && latest.sourceHash === source.hash) {
      if (['queued', 'running'].includes(latest.status)) {
        validate?.(latest.id);
        return latest;
      }
      if (!force && latest.status === 'completed') {
        try {
          validateTranslationArtifact(latest, source);
          return latest;
        } catch {}
      }
    }
    const workspace = promptWorkspace(store);
    const selected = workspaceModelRef(workspace, 'translation');
    const refusalFallback = captureRefusalFallbackModel(store, selected?.id);
    const input = {
      ...(autoTranslateRunId ? { autoTranslateRunId } : {}),
      translationGuide: currentChatTranslationGuide(store, source.chatId),
      translationPrompt: structuredClone(workspace.translation),
      promptWorkspaceRevision: workspace.revision,
      translationModelSelection: selected,
      ...(selected
        ? {
            translationModelSnapshot: store.product.modelSnapshot(selected.id, 'translation'),
          }
        : {}),
      ...refusalFallback,
      translationPolicy: translationPolicy(workspace.translationPolicy),
    };
    readSourceTranslationSelection(store, source, input);
    const jobId = randomUUID();
    const time = new Date().toISOString();
    store.db
      .prepare(
        "INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,revision,input,created_at,updated_at) VALUES(?,?,?,?,'translation','queued',?,?,?,?)"
      )
      .run(
        jobId,
        source.chatId,
        id,
        source.hash,
        nextTranslationRevision(store, id),
        JSON.stringify(input),
        time,
        time
      );
    store.event(source.chatId, 'job.queued', jobId);
    validate?.(jobId);
    return store.job(jobId);
  });
}
export function isCurrentTranslation(store: Store, job: Job): boolean {
  const source = store.sourceMetadata(job.sourceRevision);
  return (
    source.chatId === job.chatId &&
    source.hash === job.sourceHash &&
    latestTranslation(store, source.id, source.hash)?.id === job.id
  );
}

export function acceptTranslationCandidate(store: Store, id: string) {
  return store.transaction(() => {
    const job = store.job(id);
    if (!canRejudgeTranslation(job) || !isCurrentTranslation(store, job))
      throw new AppError(409, 'REVISION_CONFLICT');
    const result = {
      mock: false,
      sourceRevision: job.sourceRevision,
      sourceHash: job.sourceHash,
      text: job.result!.text,
    };
    validateTranslationArtifact(
      { ...job, result },
      { id: job.sourceRevision, hash: job.sourceHash }
    );
    const now = new Date().toISOString();
    store.db
      .prepare('UPDATE job_results SET generation=?,result=?,created_at=? WHERE job_id=?')
      .run(job.generation, JSON.stringify(result), now, id);
    store.db
      .prepare("UPDATE jobs SET status='completed',owner=NULL,error=NULL,updated_at=? WHERE id=?")
      .run(now, id);
    releaseCompletedJobInputs(store.db, id);
    pruneTranslationHistory(store.db, job.sourceRevision);
    pruneSourceEdits(store.db, { sourceId: job.sourceRevision });
    store.event(job.chatId, 'job.completed', id);
    return { id, chatId: job.chatId, status: 'completed' as const };
  });
}

export function rejudgeTranslation(store: Store, id: string): Job {
  return store.transaction(() => {
    const original = store.job(id);
    const recoveryId = createHash('sha256').update(`translation-judgment:${id}`).digest('hex');
    if (store.db.prepare('SELECT 1 FROM jobs WHERE id=?').get(recoveryId))
      return store.job(recoveryId);
    const input = record(original.input);
    if (
      !canRejudgeTranslation(original) ||
      !isCurrentTranslation(store, original) ||
      translationPolicy(input.translationPolicy).judgment.enabled === false
    )
      throw new HttpError(409, 'Translation judgment recovery unavailable');
    const time = new Date().toISOString();
    const recoveryInput: Record<string, unknown> = {
      ...input,
      judgmentRecovery: { text: original.result!.text, sourceHash: original.sourceHash },
    };
    delete recoveryInput.autoTranslateRunId;
    delete recoveryInput.partialContinuation;
    delete recoveryInput.failureDiagnostic;
    delete recoveryInput.initial;
    delete recoveryInput.inputs;
    delete recoveryInput.toolEvents;
    delete recoveryInput.toolEventsByRound;
    delete recoveryInput.translationModelSelection;
    delete recoveryInput.translationModelSnapshot;
    delete recoveryInput.refusalFallbackModelSelection;
    delete recoveryInput.refusalFallbackModelSnapshot;
    delete recoveryInput.translationPrompt;
    delete recoveryInput.promptWorkspaceRevision;
    store.db
      .prepare(
        "INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,revision,input,created_at,updated_at) VALUES(?,?,?,?,'translation','queued',?,?,?,?)"
      )
      .run(
        recoveryId,
        original.chatId,
        original.sourceRevision,
        original.sourceHash,
        nextTranslationRevision(store, original.sourceRevision),
        JSON.stringify(recoveryInput),
        time,
        time
      );
    store.event(original.chatId, 'job.queued', recoveryId);
    return store.job(recoveryId);
  });
}

export function translationRecovery(input: unknown, sourceHash: string): string | undefined {
  const value = record(input);
  if (value.judgmentRecovery === undefined) return undefined;
  const recovery = record(value.judgmentRecovery);
  fields(recovery, ['text', 'sourceHash']);
  if (
    recovery.sourceHash !== sourceHash ||
    translationPolicy(value.translationPolicy).judgment.enabled === false
  )
    throw new HttpError(400, 'Translation judgment recovery dependency mismatch');
  return text(recovery.text, 'translation recovery', TRANSLATION_TEXT_MAX_CHARS);
}

export function continueTranslation(
  store: Store,
  id: string,
  validate?: (jobId: string) => void
): Job {
  return store.transaction(() => {
    const original = store.job(id);
    const recoveryId = createHash('sha256').update(`translation-continuation:${id}`).digest('hex');
    if (store.db.prepare('SELECT 1 FROM jobs WHERE id=?').get(recoveryId))
      return store.job(recoveryId);
    const source = store.source(original.sourceRevision);
    const input = record(original.input);
    if (
      !canContinueTranslation(original) ||
      source.hash !== original.sourceHash ||
      latestTranslation(store, source.id)?.id !== id
    )
      throw new HttpError(409, 'Translation continuation unavailable');
    const expiredModelSnapshot =
      Object.hasOwn(input, 'translationModelSelection') &&
      input.translationModelSelection !== null &&
      input.translationModelSnapshot == null;
    const expiredPrompt =
      Object.hasOwn(input, 'promptWorkspaceRevision') && input.translationPrompt == null;
    if (expiredModelSnapshot || expiredPrompt) {
      throw new AppError(409, 'TRANSLATION_CONTINUATION_SNAPSHOT_EXPIRED');
    }
    const time = new Date().toISOString();
    const primaryModelId =
      input.translationModelSelection &&
      typeof input.translationModelSelection === 'object' &&
      !Array.isArray(input.translationModelSelection) &&
      typeof (input.translationModelSelection as { id?: unknown }).id === 'string'
        ? (input.translationModelSelection as { id: string }).id
        : null;
    const pinnedFallback = Object.hasOwn(input, 'refusalFallbackModelSelection')
      ? {}
      : captureRefusalFallbackModel(store, primaryModelId);
    const continuationInput: Record<string, unknown> = {
      ...input,
      ...pinnedFallback,
      partialContinuation: {
        text: original.result!.partialText!,
        sourceHash: source.hash,
        fromJobId: original.id,
      },
    };
    delete continuationInput.autoTranslateRunId;
    delete continuationInput.judgmentRecovery;
    delete continuationInput.failureDiagnostic;
    delete continuationInput.initial;
    delete continuationInput.inputs;
    delete continuationInput.toolEvents;
    delete continuationInput.toolEventsByRound;
    store.db
      .prepare(
        "INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,revision,input,created_at,updated_at) VALUES(?,?,?,?,'translation','queued',?,?,?,?)"
      )
      .run(
        recoveryId,
        source.chatId,
        source.id,
        source.hash,
        nextTranslationRevision(store, source.id),
        JSON.stringify(continuationInput),
        time,
        time
      );
    store.event(source.chatId, 'job.queued', recoveryId);
    validate?.(recoveryId);
    return store.job(recoveryId);
  });
}

export function translationPartialContinuation(
  input: unknown,
  sourceHash: string
): { text: string; sourceHash: string; fromJobId: string } | undefined {
  const value = record(input);
  if (value.partialContinuation === undefined) return undefined;
  const continuation = record(value.partialContinuation);
  fields(continuation, ['text', 'sourceHash', 'fromJobId']);
  if (continuation.sourceHash !== sourceHash)
    throw new HttpError(400, 'Translation continuation dependency mismatch');
  return {
    text: text(continuation.text, 'translation continuation', TRANSLATION_TEXT_MAX_CHARS),
    sourceHash,
    fromJobId: text(continuation.fromJobId, 'translation continuation job', 100),
  };
}

export type ShownTranslation = { sourceHash: string; revision: number; textHash?: string };
export function shownTranslationChanged(
  store: Store,
  id: string,
  expected: ShownTranslation
): boolean {
  const source = store.source(id);
  const latest = latestTranslation(store, id);
  if (source.hash !== expected.sourceHash || (latest?.revision ?? 0) !== expected.revision)
    return true;
  if (expected.textHash === undefined) return false;
  const translationJobs = (
    store.db
      .prepare(
        "SELECT id FROM jobs WHERE source_revision=? AND kind='translation' ORDER BY revision DESC,created_at DESC,id DESC"
      )
      .all(id) as { id: string }[]
  ).map((row) => store.job(row.id));
  const visible = visibleTranslationJob(source, translationJobs);
  const shown = visible?.result?.sourceRevision === source.id ? visible.result.text : undefined;
  return (
    shown === undefined || createHash('sha256').update(shown).digest('hex') !== expected.textHash
  );
}
export function editTranslation(store: Store, id: string, value: unknown): Job {
  const b = record(value);
  fields(b, ['text', 'expectedRevision', 'expectedSourceHash', 'expectedTextHash']);
  const content = text(b.text, 'translation', 2e6);
  const hasExplicitCas =
    b.expectedRevision !== undefined ||
    b.expectedSourceHash !== undefined ||
    b.expectedTextHash !== undefined;
  return store.transaction(() => {
    const source = store.source(id);
    const latest = latestTranslation(store, id, source.hash);
    if (hasExplicitCas) {
      const expected: ShownTranslation = {
        revision:
          b.expectedRevision !== undefined
            ? number(b.expectedRevision, 'translation revision', 0)
            : (latest?.revision ?? 0),
        sourceHash:
          b.expectedSourceHash !== undefined
            ? text(b.expectedSourceHash, 'source hash', 64)
            : source.hash,
        ...(b.expectedTextHash === undefined
          ? {}
          : { textHash: text(b.expectedTextHash, 'translation hash', 64) }),
      };
      if (shownTranslationChanged(store, id, expected))
        throw new AppError(409, 'REVISION_CONFLICT');
    }
    stopTranslations(store, id);
    const jobId = randomUUID();
    const time = new Date().toISOString();
    store.db
      .prepare(
        "INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,revision,generation,created_at,updated_at) VALUES(?,?,?,?,'translation','completed',?,1,?,?)"
      )
      .run(jobId, source.chatId, id, source.hash, nextTranslationRevision(store, id), time, time);
    const result = {
      mock: false,
      manual: true,
      sourceRevision: id,
      sourceHash: source.hash,
      text: content,
    };
    store.db
      .prepare('INSERT INTO job_results VALUES(?,?,?,?)')
      .run(jobId, store.job(jobId).generation, JSON.stringify(result), time);
    pruneTranslationHistory(store.db, id);
    store.event(source.chatId, 'job.completed', jobId);
    return store.job(jobId);
  });
}
