import { createHash, randomUUID } from 'node:crypto';
import type {
  Illustration,
  IllustrationDiagnostic,
  IllustrationImage,
  IllustrationJobInput,
  IllustrationStatus,
  IllustrationUsageReport,
} from '../../core/illustration.js';
import {
  deterministicIllustrationPlacement,
  illustrationTargetSet,
  type IllustrationTarget,
} from '../../core/illustration-storyboard.js';
import type { RunSnapshot, Usage } from '../../core/types.js';
import { AppError } from '../app-errors.js';
import { releaseCompletedIllustrationInputs } from '../execution/execution-retention.js';
import { resolveFlashbackReadScope } from '../execution/flashback-scope.js';
import { successfulTranslation } from '../execution/translation-artifacts.js';
import { resolvePackageProfile } from '../library/package-features.js';
import { resolveVisibleContextForChat } from '../story/narrative-context.js';
import type { Source, Store } from '../store.js';
import { sceneAppearanceNotes } from './illustration-continuity.js';
import { buildNativeWorkIllustrationResearchPackage } from './illustration-research.js';
import {
  illustrationDisplay,
  illustrationPresentation,
  saveIllustrationPresentation,
} from './illustration-presentation.js';
import { illustrationReferences, illustrationSettings } from './illustration-settings.js';

export type IllustrationRow = Record<string, any>;
export const now = () => new Date().toISOString();
export const json = (value: unknown) => JSON.stringify(value);
export const parse = (value: unknown) => (value == null ? null : JSON.parse(String(value)));
export const ACTIVE: IllustrationStatus[] = ['queued', 'running'];
export const RETRYABLE_STATUSES: IllustrationStatus[] = ['failed', 'cancelled', 'interrupted'];

export type IllustrationJobRow = {
  id: string;
  chatId: string;
  sourceRevision: string;
  sourceHash: string;
  origin: 'automatic' | 'manual';
  status: IllustrationStatus;
  generation: number;
  owner: string | null;
  attempt: number;
  input: IllustrationJobInput;
  diagnostic: IllustrationDiagnostic | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
};

export const mapRow = (row: IllustrationRow): IllustrationJobRow => ({
  id: row.id,
  chatId: row.chat_id,
  sourceRevision: row.source_revision,
  sourceHash: row.source_hash,
  origin: row.origin,
  status: row.status,
  generation: Number(row.generation),
  owner: row.owner ?? null,
  attempt: Number(row.attempt),
  input: parse(row.input),
  diagnostic: parse(row.diagnostic),
  error: row.error ?? null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export function illustrationJob(store: Store, id: string): IllustrationJobRow {
  const row = store.db.prepare('SELECT * FROM illustration_jobs WHERE id=?').get(id) as
    | IllustrationRow
    | undefined;
  if (!row) throw new AppError(404, 'ILLUSTRATION_NOT_FOUND');
  return mapRow(row);
}

function mapIllustrationImageRow(row: IllustrationRow): IllustrationImage {
  const body = parse(row.body) ?? {};
  return {
    id: row.id,
    url: `/api/illustration-images/${row.id}`,
    mime: row.mime,
    hash: row.hash,
    position: Number(row.position),
    caption: typeof body.caption === 'string' ? body.caption : '',
    ...(typeof body.width === 'number' && typeof body.height === 'number'
      ? { width: body.width, height: body.height }
      : {}),
    ...(typeof body.prompt === 'string' ? { prompt: body.prompt } : {}),
    ...(typeof body.revisedPrompt === 'string' ? { revisedPrompt: body.revisedPrompt } : {}),
  };
}

export function images(store: Store, jobId: string): IllustrationImage[] {
  return (
    store.db
      .prepare(
        'SELECT id,mime,hash,position,body FROM illustration_images WHERE job_id=? ORDER BY position'
      )
      .all(jobId) as IllustrationRow[]
  ).map(mapIllustrationImageRow);
}

function imagesByJobIds(store: Store, jobIds: string[]): Map<string, IllustrationImage[]> {
  const map = new Map<string, IllustrationImage[]>();
  if (!jobIds.length) return map;
  const rows = store.db
    .prepare(
      'SELECT id,job_id,mime,hash,position,body FROM illustration_images WHERE job_id IN (SELECT value FROM json_each(?)) ORDER BY position'
    )
    .all(json(jobIds)) as IllustrationRow[];
  for (const row of rows) {
    const jobId = String(row.job_id);
    const list = map.get(jobId) ?? [];
    list.push(mapIllustrationImageRow(row));
    map.set(jobId, list);
  }
  return map;
}

export function projectIllustration(
  store: Store,
  row: IllustrationJobRow,
  presentation = illustrationPresentation(store, row.sourceRevision),
  preloadedImages?: IllustrationImage[]
): Illustration {
  const key = row.input.target?.id ?? row.id;
  const detached = presentation?.detached?.[key];
  const placedTarget = presentation?.targets[key]?.placedTarget ?? detached?.placedTarget;
  const target = placedTarget ?? row.input.target;
  const sourceHash =
    detached?.sourceHash ??
    (placedTarget && presentation ? presentation.sourceHash : row.sourceHash);
  return {
    id: row.id,
    task: row.input.task,
    ...(target
      ? {
          target: {
            id: target.id,
            planId: target.planId,
            order: target.order,
            startAnchor: target.startAnchor,
            endAnchor: target.endAnchor,
            ...(target.endExcerpt ? { endExcerpt: target.endExcerpt } : {}),
            focus: target.focus,
          },
        }
      : {}),
    ...(target && (detached || presentation?.sourceHash === sourceHash)
      ? { display: illustrationDisplay(presentation, target.id) }
      : {}),
    chatId: row.chatId,
    sourceRevision: row.sourceRevision,
    sourceHash,
    ...(sourceHash !== row.sourceHash ? { generatedSourceHash: row.sourceHash } : {}),
    ...(!placedTarget && row.input.unplacedMoment
      ? { unplacedMoment: row.input.unplacedMoment }
      : {}),
    origin: row.origin,
    generator: row.input.generator,
    ...(row.input.preset ? { preset: row.input.preset } : {}),
    status: row.status,
    attempt: row.attempt,
    maxAutoRetries: row.input.maxAutoRetries,
    error: row.error,
    ...(row.diagnostic ? { diagnostic: row.diagnostic } : {}),
    ...(row.diagnostic?.prompt ? { hasStoredPrompt: true } : {}),
    images: preloadedImages ?? images(store, row.id),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function illustrationUsage(store: Store, jobIds: string[]): Usage {
  const row = store.db
    .prepare(`SELECT COUNT(*) AS modelCalls,
    CASE WHEN COUNT(input_tokens)=COUNT(*) THEN SUM(input_tokens) END AS inputTokens,
    CASE WHEN COUNT(output_tokens)=COUNT(*) THEN SUM(output_tokens) END AS outputTokens,
    CASE WHEN COUNT(cost_usd)=COUNT(*) THEN SUM(cost_usd) END AS costUsd
    FROM attempts WHERE id IN (
      SELECT a.value FROM illustration_jobs j, json_each(j.diagnostic,'$.attempts') a
      WHERE j.id IN (SELECT value FROM json_each(?))
    )`)
    .get(json(jobIds)) as Usage;
  return row;
}

export function sourceIllustrationUsage(store: Store, sourceId: string): IllustrationUsageReport {
  const source = store.sourceMetadata(sourceId);
  const jobs = store.db
    .prepare(`SELECT id,json_extract(input,'$.task') AS task
    FROM illustration_jobs WHERE source_revision=? AND source_hash=?`)
    .all(source.id, source.hash) as { id: string; task: Illustration['task'] }[];
  return {
    total: illustrationUsage(
      store,
      jobs.map((job) => job.id)
    ),
    stages: Object.fromEntries(
      ['plan', 'render', 'placement'].map((task) => [
        task,
        illustrationUsage(
          store,
          jobs.filter((job) => job.task === task).map((job) => job.id)
        ),
      ])
    ) as IllustrationUsageReport['stages'],
  };
}

const ILLUSTRATION_JOB_PROJECTION_COLUMNS =
  "id,chat_id,source_revision,source_hash,origin,status,generation,owner,attempt,json_remove(input,'$.research') AS input,diagnostic,error,created_at,updated_at";

function presentationsBySourceIds(
  store: Store,
  sourceIds: string[]
): Map<string, ReturnType<typeof illustrationPresentation>> {
  const presentations = new Map<string, ReturnType<typeof illustrationPresentation>>();
  if (!sourceIds.length) return presentations;
  const rows = store.db
    .prepare(
      'SELECT source_id,body FROM illustration_presentations WHERE source_id IN (SELECT value FROM json_each(?))'
    )
    .all(json(sourceIds)) as { source_id: string; body: string }[];
  for (const row of rows) {
    try {
      presentations.set(row.source_id, JSON.parse(row.body));
    } catch {
      presentations.set(row.source_id, null);
    }
  }
  return presentations;
}

export function illustrationsForSources(store: Store, sourceIds: string[]): Illustration[] {
  if (!sourceIds.length) return [];
  const presentations = presentationsBySourceIds(store, sourceIds);
  const jobRows = store.db
    .prepare(
      `SELECT ${ILLUSTRATION_JOB_PROJECTION_COLUMNS} FROM illustration_jobs WHERE source_revision IN (SELECT value FROM json_each(?)) ORDER BY created_at,COALESCE(json_extract(input,'$.target.order'),0),id`
    )
    .all(json(sourceIds)) as IllustrationRow[];
  const preloaded = imagesByJobIds(
    store,
    jobRows.map((row) => String(row.id))
  );
  return jobRows.map((row) => {
    const presentation = presentations.get(row.source_revision);
    const item = projectIllustration(
      store,
      mapRow(row),
      presentation ?? null,
      preloaded.get(String(row.id)) ?? []
    );
    if (item.diagnostic) {
      const {
        prompt: _prompt,
        promptRequestHash: _hash,
        revisedPrompt: _revised,
        storyboard: _board,
        afterByTarget: _mapping,
        compiled,
        ...small
      } = item.diagnostic;
      const nextDiagnostic: IllustrationDiagnostic = { ...small };
      if (compiled) {
        const {
          prompt: _compiledPrompt,
          negativePrompt: _compiledNeg,
          characters: _chars,
          ...compiledSummary
        } = compiled;
        nextDiagnostic.compiled = compiledSummary;
      }
      item.diagnostic = nextDiagnostic;
    }
    item.images = item.images.map(
      ({ prompt: _prompt, revisedPrompt: _revised, ...image }) => image
    );
    return item;
  });
}

export function illustrationsForChat(store: Store, chatId: string): Illustration[] {
  store.chat(chatId);
  const jobRows = store.db
    .prepare(
      `SELECT ${ILLUSTRATION_JOB_PROJECTION_COLUMNS} FROM illustration_jobs WHERE chat_id=? ORDER BY created_at,COALESCE(json_extract(input,'$.target.order'),0),id`
    )
    .all(chatId) as IllustrationRow[];
  if (!jobRows.length) return [];
  const sourceIds = [...new Set(jobRows.map((row) => String(row.source_revision)))];
  const presentations = presentationsBySourceIds(store, sourceIds);
  const preloaded = imagesByJobIds(
    store,
    jobRows.map((row) => String(row.id))
  );
  return jobRows.map((row) =>
    projectIllustration(
      store,
      mapRow(row),
      presentations.get(String(row.source_revision)) ?? null,
      preloaded.get(String(row.id)) ?? []
    )
  );
}

export function illustrationSlots(
  store: Store,
  sourceId: string
): { total: number; active: number } {
  const sourceHash = store.source(sourceId).hash;
  const rows = store.db
    .prepare(`SELECT id,status,input,EXISTS(SELECT 1 FROM illustration_images i WHERE i.job_id=j.id) AS hasImage
    FROM illustration_jobs j WHERE source_revision=? AND source_hash=?`)
    .all(sourceId, sourceHash);
  const targets = new Set<string>();
  const presentation = illustrationPresentation(store, sourceId, sourceHash);
  for (const [id, entry] of Object.entries(presentation?.targets ?? {}))
    if (entry.placedTarget && entry.displayedJobId) targets.add(id);
  let active = 0,
    planned = 0;
  for (const row of rows) {
    const input = parse(row.input) as IllustrationJobInput;
    const running = ACTIVE.includes(row.status as IllustrationStatus);
    if (input.task === 'placement') continue;
    if (input.unplacedMoment && !presentation?.targets[String(row.id)]) continue;
    if (running) active++;
    if (input.task === 'plan') {
      if (running) planned += input.plan?.maxTargets ?? 1;
    } else if (running || (row.status === 'completed' && row.hasImage))
      targets.add(input.target?.id ?? String(row.id));
  }
  return { total: planned + targets.size, active };
}

export function illustrationTargets(
  store: Store,
  source: Pick<Source, 'id' | 'hash'>
): IllustrationTarget[] {
  const presentation = illustrationPresentation(store, source.id, source.hash);
  if (!presentation) return [];
  const ids = Object.values(presentation.targets).map((target) => target.latestRequestedJobId);
  return store.db
    .prepare(
      "SELECT id,input FROM illustration_jobs WHERE id IN (SELECT value FROM json_each(?)) ORDER BY created_at,COALESCE(json_extract(input,'$.target.order'),0),id"
    )
    .all(json(ids))
    .map((row) => {
      const target = (parse(row.input) as IllustrationJobInput).target;
      return presentation.targets[target?.id ?? String(row.id)]?.placedTarget ?? target;
    })
    .filter((target): target is IllustrationTarget => !!target);
}

export function insertIllustrationJob(
  store: Store,
  source: Source,
  origin: 'automatic' | 'manual',
  input: IllustrationJobInput,
  time = now()
): IllustrationJobRow {
  const id = randomUUID();
  store.db
    .prepare(
      "INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,input,created_at,updated_at) VALUES(?,?,?,?,?,'queued',?,?,?)"
    )
    .run(id, source.chatId, source.id, source.hash, origin, json(input), time, time);
  store.event(source.chatId, 'illustration.queued', id);
  return illustrationJob(store, id);
}

export const owned = (
  store: Store,
  id: string,
  generation: number,
  owner: string
): IllustrationRow | undefined =>
  store.db
    .prepare(
      "SELECT * FROM illustration_jobs WHERE id=? AND generation=? AND owner=? AND status='running'"
    )
    .get(id, generation, owner) as IllustrationRow | undefined;

export function completeIllustrationTextJob(
  store: Store,
  job: IllustrationJobRow,
  owner: string,
  diagnostic: IllustrationDiagnostic
): boolean {
  if (!owned(store, job.id, job.generation, owner)) return false;
  store.db
    .prepare(
      "UPDATE illustration_jobs SET status='completed',owner=NULL,error=NULL,diagnostic=?,updated_at=? WHERE id=?"
    )
    .run(json(diagnostic), now(), job.id);
  releaseCompletedIllustrationInputs(store.db, job.id);
  store.event(job.chatId, 'illustration.completed', job.id);
  return true;
}

export function assertNoActiveIllustrationTarget(store: Store, job: IllustrationJobRow) {
  const target = job.input.target?.id;
  const collision = store.db
    .prepare(`SELECT 1 FROM illustration_jobs WHERE source_revision=? AND source_hash=? AND status IN ('queued','running')
    AND id!=? AND ${target ? "json_extract(input,'$.target.id')=?" : "json_extract(input,'$.task')!='placement'"} LIMIT 1`)
    .get(job.sourceRevision, job.sourceHash, job.id, ...(target ? [target] : []));
  if (collision) throw new AppError(409, 'ILLUSTRATION_ACTIVE');
}

export function assertIllustrationSlot(store: Store, sourceId: string, job: IllustrationJobRow) {
  if (job.input.task === 'placement') return;
  if (job.input.task === 'plan') {
    if (
      store.db
        .prepare(
          "SELECT 1 FROM illustration_jobs WHERE source_revision=? AND source_hash=? AND status IN ('queued','running') AND json_extract(input,'$.task')='plan' AND id!=?"
        )
        .get(sourceId, job.sourceHash, job.id)
    )
      throw new AppError(409, 'ILLUSTRATION_PLAN_ACTIVE');
    if (
      illustrationSlots(store, sourceId).total + (job.input.plan?.maxTargets ?? 1) >
      illustrationSettings(store).maxPerSource
    )
      throw new AppError(409, 'ILLUSTRATION_LIMIT_REACHED');
    return;
  }
  assertNoActiveIllustrationTarget(store, job);
  const target = job.input.target?.id;
  const alreadyCounted =
    target &&
    (illustrationPresentation(store, sourceId, job.sourceHash)?.targets[target]?.displayedJobId ||
      store.db
        .prepare(`SELECT 1 FROM illustration_jobs j WHERE source_revision=? AND source_hash=? AND json_extract(input,'$.target.id')=?
    AND status='completed' AND EXISTS(SELECT 1 FROM illustration_images i WHERE i.job_id=j.id) LIMIT 1`)
        .get(sourceId, job.sourceHash, target));
  if (
    !alreadyCounted &&
    illustrationSlots(store, sourceId).total >= illustrationSettings(store).maxPerSource
  )
    throw new AppError(409, 'ILLUSTRATION_LIMIT_REACHED');
}

export function flashbackReadThroughSourceId(
  store: Store,
  source: Source
): string | null | undefined {
  if (source.runId) {
    const row = store.db.prepare('SELECT snapshot FROM runs WHERE id=?').get(source.runId) as
      | { snapshot?: string }
      | undefined;
    if (row?.snapshot) {
      try {
        const snapshot = JSON.parse(row.snapshot) as Pick<
          RunSnapshot,
          'readScope' | 'capturedSources'
        >;
        if (snapshot.readScope?.mode === 'flashback') {
          return resolveFlashbackReadScope(store, source.chatId, snapshot.readScope, {
            capturedSources: snapshot.capturedSources,
          }).readThroughRevision;
        }
      } catch {
        // Malformed historical snapshot falls back safely to the source itself.
      }
    }
  }
  return undefined;
}

function loadPriorIllustrationResearch(
  store: Store,
  chatId: string,
  flashbackCutoff: string | null | undefined
) {
  const allowedSources =
    flashbackCutoff !== undefined
      ? new Set(
          flashbackCutoff ? store.history(flashbackCutoff).map((entry) => entry.revision) : []
        )
      : null;
  return store.db
    .prepare(`SELECT i.id,j.source_revision AS sourceRevision,j.source_hash AS sourceHash,
        COALESCE(json_extract(i.body,'$.caption'),'') AS caption,
        COALESCE(json_extract(i.body,'$.prompt'),json_extract(j.diagnostic,'$.prompt.prompt'),'') AS prompt
        FROM illustration_images i JOIN illustration_jobs j ON j.id=i.job_id
        WHERE j.chat_id=? AND j.status='completed' ORDER BY j.created_at,i.position`)
    .all(chatId)
    .filter((row) => !allowedSources || allowedSources.has(String(row.sourceRevision)))
    .map((row) => ({
      id: String(row.id),
      sourceHash: String(row.sourceHash),
      caption: String(row.caption),
      prompt: String(row.prompt),
    }));
}

export function loadIllustrationResearchContext(
  store: Store,
  source: Source,
  generator: IllustrationJobInput['generator']
): Pick<IllustrationJobInput, 'research' | 'characterProfiles' | 'sceneAppearanceNotes'> {
  const flashbackCutoff = flashbackReadThroughSourceId(store, source);
  const characterProfiles = illustrationReferences(store, source.chatId, {
    throughSourceId: flashbackCutoff !== undefined ? flashbackCutoff : source.id,
  }).characterProfiles;
  const scopedNotes = sceneAppearanceNotes(store, source.chatId, source.id, flashbackCutoff);
  const prior = loadPriorIllustrationResearch(store, source.chatId, flashbackCutoff);
  const attached =
    generator === 'fixture'
      ? undefined
      : resolvePackageProfile(store.product, store.profiles.get(source.chatId));
  let packagesHash: string | undefined;
  const researchPackages = [...(attached?.packages ?? [])];
  if (attached?.nativeWork) {
    const visibleCtx = resolveVisibleContextForChat(store, source.chatId, 'reader', {
      throughSourceId: flashbackCutoff !== undefined ? flashbackCutoff : source.id,
    });
    if (!researchPackages.some((item) => item.id === attached.nativeWork!.id)) {
      researchPackages.unshift(
        buildNativeWorkIllustrationResearchPackage(attached.nativeWork, visibleCtx?.visible)
      );
    }
  }
  if (researchPackages.length) {
    const payload = JSON.stringify({
      packages: researchPackages,
      attachments: attached?.packageAttachments ?? [],
    });
    packagesHash = createHash('sha256').update(payload).digest('hex');
    store.db
      .prepare('INSERT OR IGNORE INTO app_metadata(key,value) VALUES(?,?)')
      .run(`illustration-research:${packagesHash}`, payload);
  }
  return {
    ...(prior.length || packagesHash
      ? { research: { prior, ...(packagesHash ? { packagesHash } : {}) } }
      : {}),
    ...(characterProfiles.length ? { characterProfiles } : {}),
    ...(scopedNotes.length ? { sceneAppearanceNotes: scopedNotes } : {}),
  };
}

export function scheduleIllustrationPlacement(
  store: Store,
  sourceId: string,
  force = false
): IllustrationJobRow | null {
  const source = store.source(sourceId);
  const presentation = illustrationPresentation(store, source.id, source.hash);
  const translation = successfulTranslation(store, source);
  if (!presentation || !translation?.translationLayout) return null;
  const targets = illustrationTargets(store, source);
  if (!targets.length) return null;
  const set = illustrationTargetSet(targets);
  const target = {
    mode: 'translation' as const,
    textHash: translation.translationLayout.textHash,
    translationJobId: translation.id,
    translationRevision: translation.revision ?? 1,
  };
  if (
    !force &&
    presentation.translation?.targetSetHash === set.hash &&
    presentation.translation.target.textHash === target.textHash
  )
    return null;
  const existing = store.db
    .prepare(`SELECT * FROM illustration_jobs WHERE source_revision=? AND source_hash=? AND json_extract(input,'$.task')='placement'
    AND json_extract(input,'$.placement.targetSetHash')=? AND json_extract(input,'$.placement.target.textHash')=? ORDER BY created_at DESC,rowid DESC LIMIT 1`)
    .get(source.id, source.hash, set.hash, target.textHash) as IllustrationRow | undefined;
  if (existing) {
    const saved = mapRow(existing);
    if (ACTIVE.includes(saved.status)) return saved;
    const result = saved.status === 'completed' && saved.diagnostic?.afterByTarget;
    if (!force && result) {
      presentation.translation = { target, targetSetHash: set.hash, afterByTarget: result };
      saveIllustrationPresentation(store, source.id, presentation);
    }
    if (!force && (result || saved.status !== 'completed')) return null;
  }
  const first = presentation.targets[targets[0].id];
  const recipe = illustrationJob(store, first.latestRequestedJobId).input;
  if (!recipe.codex && !recipe.comfyui && !recipe.novelai && !recipe.fixture) {
    const translationText = translation.result?.text;
    if (typeof translationText === 'string' && translationText.trim()) {
      const aligned = deterministicIllustrationPlacement(
        source,
        {
          ...source,
          text: translationText,
          hash: target.textHash,
        },
        set.moments
      );
      presentation.translation = {
        target,
        targetSetHash: set.hash,
        afterByTarget: aligned.afterByTarget,
      };
      saveIllustrationPresentation(store, source.id, presentation);
    }
    return null;
  }
  const { plan: _plan, target: _target, placement: _placement, ...base } = recipe;
  return insertIllustrationJob(store, source, force ? 'manual' : 'automatic', {
    ...base,
    task: 'placement',
    placement: { target, targetSetHash: set.hash, targets: set.moments },
  });
}

function currentPlacementPresentation(store: Store, job: IllustrationJobRow) {
  const source = store.source(job.sourceRevision);
  const input = job.input.placement!;
  const presentation = illustrationPresentation(store, source.id, job.sourceHash);
  return presentation &&
    source.hash === job.sourceHash &&
    successfulTranslation(store, source)?.translationLayout?.textHash === input.target.textHash &&
    illustrationTargetSet(illustrationTargets(store, source)).hash === input.targetSetHash
    ? presentation
    : null;
}

export function completeIllustrationPlacement(
  store: Store,
  job: IllustrationJobRow,
  owner: string,
  afterByTarget: Record<string, string | null>,
  diagnostic: IllustrationDiagnostic
): boolean {
  return store.transaction(() => {
    if (!completeIllustrationTextJob(store, job, owner, { ...diagnostic, afterByTarget }))
      return false;
    const input = job.input.placement!;
    const presentation = currentPlacementPresentation(store, job);
    if (presentation) {
      presentation.translation = {
        target: input.target,
        targetSetHash: input.targetSetHash,
        afterByTarget,
      };
      saveIllustrationPresentation(store, job.sourceRevision, presentation);
    }
    return true;
  });
}

export function endUnstorableIllustrationPlacement(
  store: Store,
  job: IllustrationJobRow,
  owner: string,
  diagnostic: IllustrationDiagnostic
): boolean {
  return store.transaction(() => {
    if (owned(store, job.id, job.generation, owner) && currentPlacementPresentation(store, job))
      return false;
    completeIllustrationTextJob(store, job, owner, diagnostic);
    return true;
  });
}
