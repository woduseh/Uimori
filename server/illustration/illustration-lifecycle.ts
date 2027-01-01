import { createHash, randomUUID } from 'node:crypto';
import {
  IllustrationError,
  isValidIllustrationImage,
  type Illustration,
  type IllustrationDiagnostic,
  type IllustrationImageMime,
} from '../../core/illustration.js';
import { illustrationTargetSet } from '../../core/illustration-storyboard.js';
import { AppError, isPlainAppErrorCode } from '../app-errors.js';
import { scheduleImageCleanup } from '../db/unused-data.js';
import {
  pruneUnreferencedIllustrationResearch,
  releaseCompletedIllustrationInputs,
} from '../execution/execution-retention.js';
import { detachAttemptUsage } from '../providers/usage-accounting.js';
import type { Source, Store } from '../store.js';
import {
  forgetIllustrationTarget,
  illustrationPresentation,
  selectCompletedIllustration,
  selectRequestedIllustration,
} from './illustration-presentation.js';
import {
  ACTIVE,
  assertIllustrationSlot,
  assertNoActiveIllustrationTarget,
  illustrationJob,
  illustrationTargets,
  json,
  loadIllustrationResearchContext,
  now,
  owned,
  parse,
  projectIllustration,
  RETRYABLE_STATUSES,
  scheduleIllustrationPlacement,
  type IllustrationJobRow,
  type IllustrationRow,
} from './illustration-queries.js';
import { storeImage } from './image-storage.js';

export function queuedIllustrations(store: Store): string[] {
  return (
    store.db
      .prepare(
        "SELECT id FROM illustration_jobs WHERE status='queued' ORDER BY created_at,COALESCE(json_extract(input,'$.target.order'),0),id"
      )
      .all() as IllustrationRow[]
  ).map((row) => row.id);
}

export function claimIllustration(
  store: Store,
  id: string,
  owner: string
): { job: IllustrationJobRow; source: Source } | null {
  return store.transaction(() => {
    const pending = illustrationJob(store, id);
    if (pending.status !== 'queued') return null;
    const source = store.sourceAtHash(pending.sourceRevision, pending.sourceHash);
    const changed = store.db
      .prepare(
        "UPDATE illustration_jobs SET status='running',generation=generation+1,owner=?,error=NULL,updated_at=? WHERE id=? AND status='queued'"
      )
      .run(owner, now(), id);
    if (!changed.changes) return null;
    store.event(pending.chatId, 'illustration.running', id);
    return { job: illustrationJob(store, id), source };
  });
}

export function updateIllustrationDiagnostic(
  store: Store,
  id: string,
  generation: number,
  owner: string,
  diagnostic: IllustrationDiagnostic
): boolean {
  const changed = store.db
    .prepare(
      "UPDATE illustration_jobs SET diagnostic=?,updated_at=? WHERE id=? AND generation=? AND owner=? AND status='running'"
    )
    .run(json(diagnostic), now(), id, generation, owner);
  return changed.changes > 0;
}

export type GeneratedIllustration = {
  mime: IllustrationImageMime;
  bytes: Buffer;
  caption: string;
  width?: number;
  height?: number;
  prompt?: string;
  revisedPrompt?: string;
  generationMeta?: import('./image-metadata.js').ImageMetadataReport;
};

export function completeIllustration(
  store: Store,
  id: string,
  generation: number,
  owner: string,
  generated: GeneratedIllustration[],
  diagnostic: IllustrationDiagnostic
): boolean {
  return store.transaction(() => {
    const row = owned(store, id, generation, owner);
    if (!row || (!generated.length && typeof diagnostic.skipped !== 'string')) return false;
    if (generated.some((image) => !isValidIllustrationImage(image.bytes, image.mime)))
      throw new IllustrationError('ILLUSTRATION_IMAGE_INVALID');
    const time = now();
    generated.forEach((image, position) => {
      const hash = createHash('sha256').update(image.bytes).digest('hex');
      storeImage(store.db, {
        hash,
        mime: image.mime,
        bytes: Buffer.from(image.bytes),
        ...(image.generationMeta ? { generationMeta: image.generationMeta } : {}),
      });
      store.db
        .prepare(
          'INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at) VALUES(?,?,?,?,?,?,?,?)'
        )
        .run(
          randomUUID(),
          id,
          row.chat_id,
          position,
          image.mime,
          hash,
          json({
            caption: image.caption,
            ...(image.width && image.height ? { width: image.width, height: image.height } : {}),
            ...(image.prompt ? { prompt: image.prompt } : {}),
            ...(image.revisedPrompt ? { revisedPrompt: image.revisedPrompt } : {}),
          }),
          time
        );
    });
    store.db
      .prepare(
        "UPDATE illustration_jobs SET status='completed',owner=NULL,error=NULL,diagnostic=?,updated_at=? WHERE id=?"
      )
      .run(json(diagnostic), time, id);
    if (generated.length)
      selectCompletedIllustration(
        store,
        row.source_revision,
        row.source_hash,
        parse(row.input),
        id
      );
    releaseCompletedIllustrationInputs(store.db, id);
    store.event(row.chat_id, 'illustration.completed', id);
    return true;
  });
}

export function failIllustration(
  store: Store,
  id: string,
  generation: number,
  owner: string,
  status: 'failed' | 'cancelled' | 'interrupted',
  code: string,
  diagnostic: IllustrationDiagnostic
): boolean {
  return store.transaction(() => {
    const row = owned(store, id, generation, owner);
    if (!row) return false;
    store.db
      .prepare(
        'UPDATE illustration_jobs SET status=?,owner=NULL,error=?,diagnostic=?,updated_at=? WHERE id=?'
      )
      .run(status, code, json(diagnostic), now(), id);
    store.event(row.chat_id, `illustration.${status}`, id);
    return true;
  });
}

export function requeueIllustration(
  store: Store,
  id: string,
  generation: number,
  owner: string,
  code: string,
  diagnostic: IllustrationDiagnostic
): boolean {
  return store.transaction(() => {
    const row = owned(store, id, generation, owner);
    if (!row) return false;
    const next: IllustrationDiagnostic = {
      ...diagnostic,
      code,
      retries: [...diagnostic.retries, { attempt: Number(row.attempt), code, at: now() }],
    };
    store.db
      .prepare(
        "UPDATE illustration_jobs SET status='queued',owner=NULL,error=NULL,attempt=attempt+1,diagnostic=?,updated_at=? WHERE id=?"
      )
      .run(json(next), now(), id);
    store.event(row.chat_id, 'illustration.queued', id);
    return true;
  });
}

export function retryIllustration(store: Store, id: string): Illustration {
  return store.transaction(() => {
    const job = illustrationJob(store, id);
    if (!RETRYABLE_STATUSES.includes(job.status))
      throw new AppError(409, 'ILLUSTRATION_NOT_RETRYABLE');
    if (job.error === 'ILLUSTRATION_GENERATOR_UNCONFIGURED' || !job.input.generator)
      throw new AppError(409, 'ILLUSTRATION_GENERATOR_UNCONFIGURED');
    if (!job.input.codex && !job.input.comfyui && !job.input.novelai && !job.input.fixture)
      throw new AppError(
        409,
        job.error === null
          ? 'ILLUSTRATION_GENERATOR_UNCONFIGURED'
          : isPlainAppErrorCode(job.error)
            ? job.error
            : 'ILLUSTRATION_RESERVATION_FAILED'
      );
    const placement = illustrationPresentation(store, job.sourceRevision);
    const target = job.input.target;
    const detached = target && placement?.detached?.[target.id];
    const moved = target && (placement?.targets[target.id]?.placedTarget ?? detached?.placedTarget);
    if (
      moved &&
      (job.sourceHash !== (detached?.sourceHash ?? placement?.sourceHash) ||
        moved.startAnchor !== target.startAnchor ||
        moved.endAnchor !== target.endAnchor ||
        moved.focus !== target.focus ||
        moved.visualBrief !== target.visualBrief)
    )
      throw new AppError(409, 'ILLUSTRATION_PRESENTATION_CHANGED');
    const source = store.sourceAtHash(job.sourceRevision, job.sourceHash);
    assertIllustrationSlot(store, job.sourceRevision, job);
    if (
      job.input.generator === 'comfyui' &&
      job.diagnostic?.comfyui &&
      !['finished', 'rejected', 'not-sent'].includes(job.diagnostic.comfyui.submission ?? '') &&
      !['COMFYUI_EXECUTION_FAILED', 'COMFYUI_NO_IMAGE'].includes(job.error ?? '') &&
      job.diagnostic.comfyui.promptId
    )
      throw new AppError(409, 'COMFYUI_RESULT_UNAVAILABLE');
    const nextInput =
      job.input.characterProfiles === undefined &&
      job.input.sceneAppearanceNotes === undefined &&
      job.input.research === undefined
        ? {
            ...job.input,
            ...loadIllustrationResearchContext(store, source, job.input.generator),
          }
        : job.input;
    const diagnostic: IllustrationDiagnostic = {
      stage: 'preparation',
      attempts: job.diagnostic?.attempts ?? [],
      prompt: job.diagnostic?.prompt,
      promptRequestHash: job.diagnostic?.promptRequestHash,
      ...(job.diagnostic?.partialRecovery?.refusalFallback
        ? { partialRecovery: { ...job.diagnostic.partialRecovery } }
        : {}),
      ...(job.diagnostic?.partialRecovery?.refusalFallback &&
      job.diagnostic?.refusedModelIds?.length
        ? { refusedModelIds: [...job.diagnostic.refusedModelIds] }
        : {}),
      retries: [
        ...(job.diagnostic?.retries ?? []),
        { attempt: job.attempt, code: job.error ?? job.status.toUpperCase(), at: now() },
      ],
    };
    store.db
      .prepare(
        "UPDATE illustration_jobs SET status='queued',owner=NULL,error=NULL,attempt=attempt+1,input=?,diagnostic=?,updated_at=? WHERE id=?"
      )
      .run(json(nextInput), json(diagnostic), now(), id);
    selectRequestedIllustration(store, job.sourceRevision, job.sourceHash, nextInput, id);
    store.event(job.chatId, 'illustration.queued', id);
    return projectIllustration(store, illustrationJob(store, id));
  });
}

export function claimIllustrationForReconcile(
  store: Store,
  id: string,
  owner: string
): {
  job: IllustrationJobRow;
  promptId: string;
  previous: { status: 'failed' | 'cancelled' | 'interrupted'; error: string | null };
} {
  return store.transaction(() => {
    const job = illustrationJob(store, id);
    const promptId = job.diagnostic?.comfyui?.promptId;
    if (job.input.generator !== 'comfyui' || !job.input.comfyui || !promptId)
      throw new AppError(409, 'ILLUSTRATION_NOT_RECONCILABLE');
    if (!RETRYABLE_STATUSES.includes(job.status))
      throw new AppError(409, 'ILLUSTRATION_NOT_RECONCILABLE');
    assertNoActiveIllustrationTarget(store, job);
    store.sourceAtHash(job.sourceRevision, job.sourceHash);
    store.db
      .prepare(
        "UPDATE illustration_jobs SET status='running',generation=generation+1,owner=?,updated_at=? WHERE id=?"
      )
      .run(owner, now(), id);
    store.event(job.chatId, 'illustration.running', id);
    return {
      job: illustrationJob(store, id),
      promptId,
      previous: {
        status: job.status as 'failed' | 'cancelled' | 'interrupted',
        error: job.error,
      },
    };
  });
}

function deleteIllustrationAttempts(store: Store, jobs: IllustrationRow[]) {
  for (const job of jobs) {
    const ids = parse(job.diagnostic)?.attempts ?? [];
    const existing = store.db
      .prepare(
        "SELECT id FROM attempts WHERE chat_id=? AND role='illustration' AND run_id IS NULL AND job_id IS NULL AND id IN (SELECT value FROM json_each(?))"
      )
      .all(job.chat_id, json(ids));
    detachAttemptUsage(
      store.db,
      existing.map((row) => String(row.id))
    );
  }
}

export function cancelIllustration(store: Store, id: string): Illustration {
  return store.transaction(() => {
    const job = illustrationJob(store, id);
    if (ACTIVE.includes(job.status)) {
      store.db
        .prepare(
          "UPDATE illustration_jobs SET status='cancelled',owner=NULL,generation=generation+1,error='ILLUSTRATION_CANCELLED',updated_at=? WHERE id=?"
        )
        .run(now(), id);
      store.event(job.chatId, 'illustration.cancelled', id);
    }
    return projectIllustration(store, illustrationJob(store, id));
  });
}

function placedSetWithout(store: Store, sourceId: string, targetId: string): string | undefined {
  const source = store.source(sourceId);
  const placed = illustrationPresentation(store, source.id, source.hash)?.translation;
  if (!placed) return undefined;
  const targets = illustrationTargets(store, source);
  const remaining = targets.filter((target) => target.id !== targetId);
  return remaining.length &&
    placed.targetSetHash === illustrationTargetSet(targets).hash &&
    remaining.every((target) => Object.hasOwn(placed.afterByTarget, target.id))
    ? illustrationTargetSet(remaining).hash
    : undefined;
}

export function removeIllustration(
  store: Store,
  id: string,
  options: { schedulePlacement?: boolean } = {}
): { chatId: string; sourceRevision: string } {
  return store.transaction(() => {
    const job = illustrationJob(store, id);
    if (ACTIVE.includes(job.status)) throw new AppError(409, 'ILLUSTRATION_ACTIVE');
    const targetId = job.input.target?.id ?? job.id;
    const rows = store.db
      .prepare(
        "SELECT * FROM illustration_jobs WHERE source_revision=? AND COALESCE(json_extract(input,'$.target.id'),id)=?"
      )
      .all(job.sourceRevision, targetId) as IllustrationRow[];
    if (rows.some((row) => ACTIVE.includes(row.status)))
      throw new AppError(409, 'ILLUSTRATION_ACTIVE');
    const remainingSetHash = placedSetWithout(store, job.sourceRevision, targetId);
    deleteIllustrationAttempts(store, rows);
    const removedHashes = new Set<string>();
    for (const row of rows) {
      for (const image of store.db
        .prepare('SELECT hash FROM illustration_images WHERE job_id=?')
        .all(row.id) as { hash: string }[]) {
        if (image.hash) removedHashes.add(String(image.hash));
      }
      store.db.prepare('DELETE FROM illustration_images WHERE job_id=?').run(row.id);
      store.db.prepare('DELETE FROM illustration_jobs WHERE id=?').run(row.id);
    }
    pruneUnreferencedIllustrationResearch(store.db);
    if (removedHashes.size) scheduleImageCleanup(store, removedHashes);
    for (const row of store.db
      .prepare(`SELECT id FROM illustration_jobs WHERE source_revision=? AND status='queued' AND json_extract(input,'$.task')='placement'
    AND EXISTS(SELECT 1 FROM json_each(input,'$.placement.targets') WHERE json_extract(value,'$.id')=?)`)
      .all(job.sourceRevision, targetId) as IllustrationRow[]) {
      store.db
        .prepare("UPDATE illustration_jobs SET status='completed',updated_at=? WHERE id=?")
        .run(now(), row.id);
      store.event(job.chatId, 'illustration.completed', row.id);
    }
    forgetIllustrationTarget(store, job.sourceRevision, targetId, remainingSetHash);
    if (options.schedulePlacement !== false)
      scheduleIllustrationPlacement(store, job.sourceRevision);
    store.event(job.chatId, 'illustration-layout.updated', job.sourceRevision);
    return { chatId: job.chatId, sourceRevision: job.sourceRevision };
  });
}

export function recoverIllustrations(store: Store, restoring: boolean): void {
  store.assertInTransaction();
  const interrupted = store.db
    .prepare(`UPDATE illustration_jobs SET status='interrupted',owner=NULL,generation=generation+1,
      error='ILLUSTRATION_INTERRUPTED',updated_at=?
      WHERE status='running' OR (? AND status='queued') RETURNING id,chat_id`)
    .all(now(), Number(restoring)) as IllustrationRow[];
  for (const row of interrupted)
    store.event(row.chat_id, 'illustration.interrupted', row.id, { notify: !restoring });
}
