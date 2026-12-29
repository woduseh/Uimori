import type { RegenerateRerollOptions } from '#contracts';
import { redrawIllustrationCanon } from './illustration-profile-defaults.js';
import { canReuseIllustrationPrompt } from '../../core/illustration-compiler.js';
import type { RunSnapshot, Usage } from '../../core/types.js';
import type { ModelSnapshot } from '../../core/product.js';
import type { IllustrationUsageReport } from '../../core/illustration.js';
import { successfulTranslation } from '../execution/translation-artifacts.js';
import { sceneAppearanceNotes } from './illustration-continuity.js';
import {
  deterministicIllustrationPlacement,
  illustrationTargetSet,
  illustrationTargetSlotKey,
  type IllustrationStoryboard,
  type IllustrationTarget,
  type SelectedIllustrationMoment,
} from '../../core/illustration-storyboard.js';
import { splitSource } from '../../core/source-blocks.js';
import {
  illustrationPresentation,
  newIllustrationPresentation,
  saveIllustrationPresentation,
  illustrationDisplay,
  selectCompletedIllustration,
  selectRequestedIllustration,
  forgetIllustrationTarget,
} from './illustration-presentation.js';
import { detachAttemptUsage } from '../providers/usage-accounting.js';
import {
  effectiveIllustrationPresetOrNull,
  illustrationPresetPreferences,
  readIllustrationPreset,
} from './illustration-presets.js';
import {
  BUILTIN_ILLUSTRATION_PRESET,
  DEFAULT_ILLUSTRATION_PRESET_ID,
  illustrationPresetStamp,
} from '../../core/illustration-presets.js';
import { storeImage } from './image-storage.js';
import { scheduleImageCleanup } from '../db/unused-data.js';
import {
  pruneUnreferencedIllustrationResearch,
  releaseCompletedIllustrationInputs,
} from '../execution/execution-retention.js';
import { resolveFlashbackReadScope } from '../execution/flashback-scope.js';
import { createHash, randomUUID } from 'node:crypto';
import { HttpError, text } from '../request-validation.js';
import { AppError, isPlainAppErrorCode } from '../app-errors.js';
import type { Source, Store } from '../store.js';
import { resolvePackageProfile } from '../library/package-features.js';
import {
  COMFY_PLACEHOLDERS,
  detectComfyWorkflowPlaceholders,
  IllustrationError,
  isValidIllustrationImage,
  parseComfyWorkflow,
  type Illustration,
  type IllustrationCodexInput,
  type IllustrationDiagnostic,
  type IllustrationDirectingMode,
  type IllustrationImage,
  type IllustrationImageMime,
  type IllustrationJobInput,
  type IllustrationSettings,
  type IllustrationStatus,
} from '../../core/illustration.js';
import {
  mergeNovelAIRenderSettings,
  novelAIEffectiveModel,
  novelAIIsV5CharacterReferenceModel,
  novelAISupportsCharacterReference,
} from '../../core/novelai-settings.js';
import { CredentialStore } from '../providers/credentials.js';
import {
  NOVELAI_CREDENTIAL_ID,
  frozenIllustrationReferences,
  illustrationReferences,
  illustrationSettings,
  resolveIllustrationPromptModel,
} from './illustration-settings.js';

type Row = Record<string, any>;
const now = () => new Date().toISOString();
const json = (value: unknown) => JSON.stringify(value);
const parse = (value: unknown) => (value == null ? null : JSON.parse(String(value)));
const ACTIVE: IllustrationStatus[] = ['queued', 'running'];
const RETRYABLE_STATUSES: IllustrationStatus[] = ['failed', 'cancelled', 'interrupted'];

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
const mapRow = (row: Row): IllustrationJobRow => ({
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
    | Row
    | undefined;
  if (!row) throw new AppError(404, 'ILLUSTRATION_NOT_FOUND');
  return mapRow(row);
}
function mapIllustrationImageRow(row: Row): IllustrationImage {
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
function images(store: Store, jobId: string): IllustrationImage[] {
  return (
    store.db
      .prepare(
        'SELECT id,mime,hash,position,body FROM illustration_images WHERE job_id=? ORDER BY position'
      )
      .all(jobId) as Row[]
  ).map(mapIllustrationImageRow);
}
function imagesByJobIds(store: Store, jobIds: string[]): Map<string, IllustrationImage[]> {
  const map = new Map<string, IllustrationImage[]>();
  if (!jobIds.length) return map;
  const rows = store.db
    .prepare(
      'SELECT id,job_id,mime,hash,position,body FROM illustration_images WHERE job_id IN (SELECT value FROM json_each(?)) ORDER BY position'
    )
    .all(json(jobIds)) as Row[];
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
  const source = store.source(sourceId);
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
    .all(json(sourceIds)) as Row[];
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
    .all(chatId) as Row[];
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
export type ReserveOptions = {
  testMode?: boolean;
  settings?: IllustrationSettings;
  fixture?: { failures?: number; delayMs?: number };
  maxTargets?: number;
  requestKey?: string;
  direction?: string;
  directingMode?: IllustrationDirectingMode;
  presetId?: string;
  selectedMoments?: SelectedIllustrationMoment[];
};
export function oneOffDirection(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  return text(value, name, 8000, true).trim() || undefined;
}
function flashbackReadThroughSourceId(store: Store, source: Source): string | null | undefined {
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

function frozenInput(
  store: Store,
  source: Source,
  settings: IllustrationSettings,
  options: ReserveOptions
): Omit<IllustrationJobInput, 'task'> {
  if (settings.generator === 'fixture' && !options.testMode)
    throw new AppError(409, 'ILLUSTRATION_GENERATOR_UNCONFIGURED');
  const fixtureMode = options.testMode && settings.generator === 'fixture';
  if (
    !fixtureMode &&
    options.presetId === DEFAULT_ILLUSTRATION_PRESET_ID &&
    illustrationPresetPreferences(store).hideBuiltinDefault
  ) {
    throw new AppError(409, 'ILLUSTRATION_GENERATOR_UNCONFIGURED');
  }
  const preset = options.presetId
    ? readIllustrationPreset(store, options.presetId)
    : (effectiveIllustrationPresetOrNull(store, source.chatId) ??
      (fixtureMode ? BUILTIN_ILLUSTRATION_PRESET : null));
  if (!preset) throw new AppError(409, 'ILLUSTRATION_GENERATOR_UNCONFIGURED');
  const generator = fixtureMode ? 'fixture' : preset.generator;
  const directingMode = options.directingMode ?? preset.directingMode;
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
  if (attached?.packages?.length) {
    const payload = JSON.stringify({
      packages: attached.packages,
      attachments: attached.packageAttachments ?? [],
    });
    packagesHash = createHash('sha256').update(payload).digest('hex');
    store.db
      .prepare('INSERT OR IGNORE INTO app_metadata(key,value) VALUES(?,?)')
      .run(`illustration-research:${packagesHash}`, payload);
  }
  const base = {
    ...(prior.length || packagesHash
      ? {
          research: {
            prior,
            ...(packagesHash ? { packagesHash } : {}),
          },
        }
      : {}),
    preset: illustrationPresetStamp(preset),
    version: 1 as const,
    settingsRevision: settings.revision,
    styleGuidance: preset.styleGuidance,
    ...(directingMode && directingMode !== 'standard' ? { directingMode } : {}),
    maxAutoRetries: settings.maxAutoRetries,
    ...(characterProfiles.length ? { characterProfiles } : {}),
    ...(scopedNotes.length ? { sceneAppearanceNotes: scopedNotes } : {}),
  };
  if (generator === 'codex') {
    if (!settings.codex.model) throw new AppError(409, 'ILLUSTRATION_MODEL_REQUIRED');
    const promptModelRef = resolveIllustrationPromptModel(store, settings, 'codex');
    if (!promptModelRef) throw new AppError(409, 'ILLUSTRATION_PROMPT_MODEL_REQUIRED');
    const model = store.product.modelSnapshot(settings.codex.model.id, 'illustration');
    if (model.connection.protocol !== 'codex-app-server-v1')
      throw new AppError(409, 'ILLUSTRATION_CODEX_CONNECTION_REQUIRED');
    const promptModel = store.product.modelSnapshot(promptModelRef.id, 'illustration');
    return {
      ...base,
      generator: 'codex',
      codex: {
        model,
        promptModel,
        refinePrompt: settings.codex.refinePrompt,
        references: settings.codex.useReferences
          ? frozenIllustrationReferences(store, source.chatId)
          : [],
      } satisfies IllustrationCodexInput,
    };
  }
  if (generator === 'comfyui') {
    if (!settings.comfyui.baseUrl) throw new AppError(409, 'COMFYUI_UNCONFIGURED');
    if (!preset.comfyui.workflow.trim()) throw new AppError(409, 'COMFYUI_WORKFLOW_MISSING');
    let parsedWorkflow: ReturnType<typeof parseComfyWorkflow>;
    try {
      parsedWorkflow = parseComfyWorkflow(preset.comfyui.workflow);
    } catch (error) {
      if (error instanceof IllustrationError) throw new AppError(409, 'COMFYUI_WORKFLOW_INVALID');
      throw error;
    }
    const promptModelRef = resolveIllustrationPromptModel(store, settings, 'comfyui');
    if (!promptModelRef) throw new AppError(409, 'ILLUSTRATION_PROMPT_MODEL_REQUIRED');
    const promptModel = store.product.modelSnapshot(promptModelRef.id, 'illustration');
    const placeholders = detectComfyWorkflowPlaceholders(parsedWorkflow);
    const needsRefs =
      placeholders.has(COMFY_PLACEHOLDERS.refCharacter) ||
      placeholders.has(COMFY_PLACEHOLDERS.refStyle) ||
      placeholders.has(COMFY_PLACEHOLDERS.refOutfit) ||
      [...placeholders].some((marker) => /^\{\{ref_character_[1-8]\}\}$/u.test(marker));
    const references = needsRefs ? frozenIllustrationReferences(store, source.chatId) : [];
    return {
      ...base,
      generator: 'comfyui',
      comfyui: {
        baseUrl: settings.comfyui.baseUrl,
        authorizationEnv: settings.comfyui.authorizationEnv,
        workflow: preset.comfyui.workflow,
        timeoutMs: settings.comfyui.timeoutMs,
        pollIntervalMs: settings.comfyui.pollIntervalMs,
        ...(preset.comfyui.fixedPositivePrefix
          ? { fixedPositivePrefix: preset.comfyui.fixedPositivePrefix }
          : {}),
        ...(preset.comfyui.fixedPositiveSuffix
          ? { fixedPositiveSuffix: preset.comfyui.fixedPositiveSuffix }
          : {}),
        ...(preset.comfyui.fixedNegative ? { fixedNegative: preset.comfyui.fixedNegative } : {}),
        negativeGuidance: preset.comfyui.negativeGuidance,
        aspectMode: preset.comfyui.aspectMode,
        allowedAspects: preset.comfyui.allowedAspects,
        promptModel,
        ...(references.length ? { references } : {}),
      },
    };
  }
  if (generator === 'novelai') {
    const promptModelRef = resolveIllustrationPromptModel(store, settings, 'novelai');
    if (!promptModelRef) throw new AppError(409, 'ILLUSTRATION_PROMPT_MODEL_REQUIRED');
    if (!new CredentialStore(store.db).status(NOVELAI_CREDENTIAL_ID).configured)
      throw new AppError(409, 'NOVELAI_TOKEN_MISSING');
    const {
      promptModel: _legacyPromptModel,
      characterReference,
      referenceMode,
      referencePreferSameOutfit,
      referenceStrength,
      referenceFidelity,
      referenceSelection,
      ...baseRender
    } = settings.novelai;
    const render = mergeNovelAIRenderSettings(baseRender, preset.novelai.renderOverrides);
    const effectiveModel = novelAIEffectiveModel(render);
    const isV5 = novelAIIsV5CharacterReferenceModel(effectiveModel);
    const references =
      characterReference && novelAISupportsCharacterReference(effectiveModel)
        ? frozenIllustrationReferences(store, source.chatId).filter(
            (reference) =>
              reference.role === 'character' ||
              reference.role === 'style' ||
              (isV5 && reference.role === 'outfit')
          )
        : [];
    return {
      ...base,
      generator: 'novelai',
      novelai: {
        ...render,
        ...(preset.novelai.fixedPositivePrefix
          ? { fixedPositivePrefix: preset.novelai.fixedPositivePrefix }
          : {}),
        ...(preset.novelai.fixedPositiveSuffix
          ? { fixedPositiveSuffix: preset.novelai.fixedPositiveSuffix }
          : {}),
        ...(preset.novelai.fixedNegative ? { fixedNegative: preset.novelai.fixedNegative } : {}),
        negativeGuidance: preset.novelai.negativeGuidance,
        aspectMode: preset.novelai.aspectMode,
        allowedAspects: preset.novelai.allowedAspects,
        promptModel: store.product.modelSnapshot(promptModelRef.id, 'illustration'),
        ...(references.length
          ? {
              references,
              referenceMode,
              referencePreferSameOutfit,
              referenceStrength,
              referenceFidelity,
              referenceSelection,
            }
          : {}),
      },
    };
  }
  if (generator === 'fixture' && options.testMode)
    return {
      ...base,
      generator: 'fixture',
      fixture: {
        failures: Math.max(0, Math.min(10, options.fixture?.failures ?? 0)),
        delayMs: Math.max(0, Math.min(10_000, options.fixture?.delayMs ?? 0)),
      },
    };
  throw new AppError(409, 'ILLUSTRATION_GENERATOR_UNCONFIGURED');
}
export function reserveIllustrationPlan(
  store: Store,
  source: Source,
  origin: 'automatic' | 'manual',
  options: ReserveOptions = {}
): IllustrationJobRow {
  return store.transaction(() => {
    const settings = options.settings ?? illustrationSettings(store);
    if (options.requestKey) {
      const previous = store.db
        .prepare(
          "SELECT * FROM illustration_jobs WHERE source_revision=? AND json_extract(input,'$.plan.requestKey')=?"
        )
        .get(source.id, options.requestKey) as Row | undefined;
      if (previous) {
        const job = mapRow(previous);
        if (job.sourceHash !== source.hash) throw new AppError(409, 'ILLUSTRATION_SOURCE_CHANGED');
        return job;
      }
    }
    if (
      !options.selectedMoments?.length &&
      store.db
        .prepare(
          "SELECT 1 FROM illustration_jobs WHERE source_revision=? AND source_hash=? AND status IN ('queued','running') AND json_extract(input,'$.task')='plan'"
        )
        .get(source.id, source.hash)
    )
      throw new AppError(409, 'ILLUSTRATION_PLAN_ACTIVE');
    const available = settings.maxPerSource - illustrationSlots(store, source.id).total;
    if (available <= 0) throw new AppError(409, 'ILLUSTRATION_LIMIT_REACHED');
    const existingTargets = illustrationTargets(store, source).map(
      ({ startAnchor, endAnchor, endExcerpt, focus }) => ({
        startAnchor,
        endAnchor,
        ...(endExcerpt ? { endExcerpt } : {}),
        focus,
      })
    );
    let selectedMoments = options.selectedMoments;
    if (selectedMoments) {
      if (!selectedMoments.length)
        throw new HttpError(400, 'Select at least one illustration moment.');
      if (selectedMoments.length > available) throw new AppError(409, 'ILLUSTRATION_LIMIT_REACHED');
      const positions = new Map(splitSource(source).map(({ anchor, index }) => [anchor, index]));
      const usedSlots = new Set(existingTargets.map((target) => illustrationTargetSlotKey(target)));
      for (const moment of selectedMoments) {
        const start = positions.get(moment.startAnchor);
        const end = positions.get(moment.endAnchor);
        if (start === undefined || end === undefined || start > end)
          throw new AppError(400, 'ILLUSTRATION_TARGET_UNAVAILABLE');
        const slot = illustrationTargetSlotKey(moment);
        if (usedSlots.has(slot) && !moment.endExcerpt) {
          moment.endExcerpt = moment.focus.trim().slice(0, 120);
        }
        usedSlots.add(illustrationTargetSlotKey(moment));
      }
      selectedMoments = [...selectedMoments].sort(
        (a, b) => positions.get(a.endAnchor)! - positions.get(b.endAnchor)!
      );
    }
    const maxTargets = selectedMoments?.length ?? Math.min(available, options.maxTargets ?? 1);
    const frozen = frozenInput(store, source, settings, options);
    let storyboardFallbackModel: ModelSnapshot | undefined;
    if (frozen.generator !== 'fixture' && settings.storyboardFallbackModel) {
      try {
        storyboardFallbackModel = store.product.modelSnapshot(
          settings.storyboardFallbackModel.id,
          'illustration'
        );
      } catch (error) {
        if (!(error instanceof AppError && error.code === 'MODEL_UNAVAILABLE')) throw error;
      }
    }
    const input: IllustrationJobInput = {
      ...frozen,
      ...(storyboardFallbackModel ? { storyboardFallbackModel } : {}),
      task: 'plan',
      plan: {
        maxTargets,
        ...(origin === 'automatic' && settings.automaticCountMode === 'auto'
          ? { minTargets: Math.min(maxTargets, settings.automaticMinTargets) }
          : {}),
        existingTargets,
        ...(selectedMoments ? { selectedMoments } : {}),
        ...(options.requestKey ? { requestKey: options.requestKey } : {}),
        ...(origin === 'manual' && options.direction
          ? { direction: oneOffDirection(options.direction, 'illustration direction') }
          : {}),
      },
    };
    return insertIllustrationJob(store, source, origin, input);
  });
}
export function reserveSelectedIllustrations(
  store: Store,
  source: Source,
  selectedMoments: SelectedIllustrationMoment[],
  options: ReserveOptions = {}
): IllustrationJobRow[] {
  return store.transaction(() => {
    if (!selectedMoments.length)
      throw new HttpError(400, 'Select at least one illustration moment.');
    const settings = options.settings ?? illustrationSettings(store);
    const presentation = illustrationPresentation(store, source.id);
    const current =
      presentation?.sourceHash === source.hash
        ? presentation
        : newIllustrationPresentation(source.hash, presentation);
    if (selectedMoments.length > settings.maxPerSource - illustrationSlots(store, source.id).total)
      throw new AppError(409, 'ILLUSTRATION_LIMIT_REACHED');
    const blocks = splitSource(source);
    const indexes = new Map(blocks.map((block) => [block.anchor, block.index]));
    const usedSlots = new Set(
      illustrationTargets(store, source).map((target) => illustrationTargetSlotKey(target))
    );
    const normalizedMoments = selectedMoments.map((moment) => {
      const start = indexes.get(moment.startAnchor),
        end = indexes.get(moment.endAnchor);
      if (start === undefined || end === undefined || start > end)
        throw new AppError(400, 'ILLUSTRATION_TARGET_UNAVAILABLE');
      const slot = illustrationTargetSlotKey(moment);
      const disambiguated =
        usedSlots.has(slot) && !moment.endExcerpt
          ? { ...moment, endExcerpt: moment.focus.trim().slice(0, 120) }
          : moment;
      usedSlots.add(illustrationTargetSlotKey(disambiguated));
      return disambiguated;
    });
    const recipe = frozenInput(store, source, settings, options);
    const queuedAt = now();
    const sorted = [...normalizedMoments].sort(
      (a, b) => indexes.get(a.endAnchor)! - indexes.get(b.endAnchor)!
    );
    const jobs = sorted.map((moment, index) => {
      const target: IllustrationTarget = {
        id: randomUUID(),
        order: index,
        startAnchor: moment.startAnchor,
        endAnchor: moment.endAnchor,
        ...(moment.endExcerpt ? { endExcerpt: moment.endExcerpt } : {}),
        focus: moment.focus,
        visualBrief: moment.direction?.trim() || moment.focus,
      };
      const job = insertIllustrationJob(
        store,
        source,
        'manual',
        {
          ...recipe,
          task: 'render',
          target,
        },
        queuedAt
      );
      current.targets[target.id] = { latestRequestedJobId: job.id, displayedJobId: null };
      if (!current.heroTargetId) current.heroTargetId = target.id;
      return job;
    });
    saveIllustrationPresentation(store, source.id, current);
    scheduleIllustrationPlacement(store, source.id);
    return jobs;
  });
}

function insertIllustrationJob(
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
export function completeIllustrationStoryboard(
  store: Store,
  job: IllustrationJobRow,
  owner: string,
  storyboard: IllustrationStoryboard,
  diagnostic: IllustrationDiagnostic
): boolean {
  return store.transaction(() => {
    if (!owned(store, job.id, job.generation, owner)) return false;
    const source = store.sourceAtHash(job.sourceRevision, job.sourceHash);
    const existingSlots = new Set(
      illustrationTargets(store, source).map((target) => illustrationTargetSlotKey(target))
    );
    if (storyboard.targets.some((target) => existingSlots.has(illustrationTargetSlotKey(target))))
      throw new IllustrationError('ILLUSTRATION_TARGET_CONFLICT');
    const previous = illustrationPresentation(store, source.id);
    const current =
      previous?.sourceHash === source.hash
        ? previous
        : newIllustrationPresentation(source.hash, previous);
    const queuedAt = now();
    for (const [index, planned] of storyboard.targets.entries()) {
      const target: IllustrationTarget = {
        ...planned,
        id: randomUUID(),
        planId: job.id,
        order: index === storyboard.heroIndex ? 0 : index + 1,
      };
      const {
        plan: _plan,
        storyboardFallbackModel: _storyboardFallbackModel,
        ...recipe
      } = job.input;
      const child = insertIllustrationJob(
        store,
        source,
        job.origin,
        {
          ...recipe,
          ...(storyboard.visualCanon?.length ? { visualCanon: storyboard.visualCanon } : {}),
          task: 'render',
          target,
        },
        queuedAt
      );
      current.targets[target.id] = { latestRequestedJobId: child.id, displayedJobId: null };
      if (!current.heroTargetId && index === storyboard.heroIndex) current.heroTargetId = target.id;
    }
    if (store.source(source.id).hash === source.hash || previous?.sourceHash === source.hash)
      saveIllustrationPresentation(store, source.id, current);
    const result = {
      ...diagnostic,
      storyboard,
      ...(storyboard.skipReason ? { skipped: storyboard.skipReason } : {}),
    };
    completeIllustrationTextJob(store, job, owner, result);
    scheduleIllustrationPlacement(store, source.id);
    return true;
  });
}
function completeIllustrationTextJob(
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
    .get(source.id, source.hash, set.hash, target.textHash) as Row | undefined;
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
export function regenerateIllustration(
  store: Store,
  id: string,
  testMode = false,
  changeRequest?: string,
  selectedImageId?: string,
  rerollOptions?: RegenerateRerollOptions
): IllustrationJobRow {
  return store.transaction(() => {
    const job = illustrationJob(store, id);
    const source = store.source(job.sourceRevision);
    const presented = illustrationPresentation(store, source.id, source.hash)?.targets[
      job.input.target?.id ?? job.id
    ];
    if (
      source.hash !== job.sourceHash &&
      !(
        presented?.placedTarget &&
        (presented.displayedJobId === job.id || presented.latestRequestedJobId === job.id)
      )
    )
      throw new AppError(409, 'ILLUSTRATION_SOURCE_CHANGED');
    const moment = presented?.placedTarget ?? job.input.target;
    if (!moment) throw new AppError(409, 'ILLUSTRATION_TARGET_UNAVAILABLE');
    if (ACTIVE.includes(job.status)) throw new AppError(409, 'ILLUSTRATION_ACTIVE');
    assertIllustrationSlot(store, source.id, {
      ...job,
      sourceHash: source.hash,
      input: { ...job.input, target: moment },
    });
    const { prompt: _prompt, ...target } = moment;
    const requestedChange = oneOffDirection(changeRequest, 'illustration change request');
    const displayedId = illustrationPresentation(store, source.id, source.hash)?.targets[target.id]
      ?.displayedJobId;
    const original =
      job.status === 'completed' && images(store, job.id).length
        ? job
        : displayedId
          ? illustrationJob(store, displayedId)
          : job.diagnostic?.prompt
            ? job
            : undefined;
    const originals = original ? images(store, original.id) : [];
    const originalImage = selectedImageId
      ? originals.find((item) => item.id === selectedImageId)
      : originals[0];
    if (selectedImageId && !originalImage)
      throw new AppError(409, 'ILLUSTRATION_TARGET_UNAVAILABLE');
    let redraw: IllustrationJobInput['redraw'];
    if (requestedChange) {
      const originalPrompt =
        originalImage?.prompt || originalImage?.revisedPrompt
          ? {
              prompt: originalImage.prompt || originalImage.revisedPrompt!,
              negativePrompt: original?.diagnostic?.prompt?.negativePrompt ?? '',
              caption: originalImage.caption,
            }
          : undefined;
      redraw = {
        changeRequest: requestedChange,
        ...(originalPrompt ? { originalPrompt } : {}),
        ...(original?.input.codex?.refinePrompt &&
        originalImage?.prompt &&
        originalImage.revisedPrompt
          ? { revisedPrompt: originalImage.revisedPrompt }
          : {}),
      };
    }
    const currentInput = frozenInput(store, source, illustrationSettings(store), {
      testMode,
      ...(rerollOptions?.presetId ? { presetId: rerollOptions.presetId } : {}),
      ...(rerollOptions?.directingMode ? { directingMode: rerollOptions.directingMode } : {}),
    });
    if (
      !rerollOptions?.directingMode &&
      job.input.directingMode &&
      job.input.preset?.id === currentInput.preset?.id
    ) {
      currentInput.directingMode = job.input.directingMode;
    }
    if (
      currentInput.generator === 'codex' &&
      (rerollOptions?.aspectOverride ||
        rerollOptions?.keepSeed ||
        rerollOptions?.img2imgStrength !== undefined)
    ) {
      throw new AppError(400, 'ILLUSTRATION_CODEX_REROLL_UNSUPPORTED');
    }
    const comfySupportsImg2Img =
      currentInput.generator === 'comfyui' &&
      !!currentInput.comfyui?.workflow &&
      detectComfyWorkflowPlaceholders(parseComfyWorkflow(currentInput.comfyui.workflow)).has(
        COMFY_PLACEHOLDERS.initImage
      );
    const useImg2Img =
      rerollOptions?.img2imgStrength !== undefined &&
      (currentInput.generator === 'novelai' || comfySupportsImg2Img) &&
      !!originalImage;
    const effectiveAspectOverride =
      rerollOptions?.aspectOverride ??
      (useImg2Img ? original?.diagnostic?.compiled?.aspect : undefined);
    if (effectiveAspectOverride) {
      if (currentInput.novelai) {
        currentInput.novelai = {
          ...currentInput.novelai,
          aspectMode: 'auto',
          allowedAspects: [effectiveAspectOverride],
        };
      }
      if (currentInput.comfyui) {
        currentInput.comfyui = {
          ...currentInput.comfyui,
          aspectMode: 'auto',
          allowedAspects: [effectiveAspectOverride],
        };
      }
    }
    const priorPrompt = original?.diagnostic?.prompt;
    let renderTarget: IllustrationTarget = target;
    // Never silently turn a reuse-only request into another billable prompt-model call.
    if (rerollOptions?.reusePrompt) {
      if (
        requestedChange ||
        !original ||
        !priorPrompt ||
        !canReuseIllustrationPrompt(original.input, currentInput)
      ) {
        throw new AppError(409, 'ILLUSTRATION_PROMPT_REUSE_UNAVAILABLE');
      }
      const cloned = structuredClone(priorPrompt);
      if (effectiveAspectOverride) cloned.aspect = effectiveAspectOverride;
      renderTarget = { ...target, prompt: cloned };
    }
    const priorSeed = original?.diagnostic?.compiled?.seed ?? original?.diagnostic?.novelai?.seed;
    const priorSeed2 = original?.diagnostic?.compiled?.seed2;
    const reroll: IllustrationJobInput['reroll'] = {
      ...(rerollOptions?.reusePrompt ? { reusePrompt: true } : {}),
      ...(rerollOptions?.keepSeed && priorSeed !== undefined ? { seed: priorSeed } : {}),
      ...(rerollOptions?.keepSeed && priorSeed2 !== undefined ? { seed2: priorSeed2 } : {}),
      ...(effectiveAspectOverride ? { aspectOverride: effectiveAspectOverride } : {}),
      ...(useImg2Img
        ? {
            img2img: {
              imageHash: originalImage.hash,
              strength: Math.round(rerollOptions!.img2imgStrength! * 100) / 100,
            },
          }
        : {}),
    };
    let planVisualCanon: IllustrationJobInput['visualCanon'];
    if (!job.input.visualCanon && job.input.target?.planId) {
      try {
        planVisualCanon = illustrationJob(store, job.input.target.planId).diagnostic?.storyboard
          ?.visualCanon;
      } catch {}
    }
    const visualCanon = redrawIllustrationCanon(
      job.input.visualCanon ?? planVisualCanon,
      currentInput.characterProfiles ?? []
    );
    const input: IllustrationJobInput = {
      ...currentInput,
      ...(visualCanon?.length ? { visualCanon } : {}),
      task: 'render' as const,
      target: renderTarget,
      ...(redraw ? { redraw } : {}),
      ...(Object.keys(reroll).length ? { reroll } : {}),
    };
    const next = insertIllustrationJob(store, source, 'manual', input);
    selectRequestedIllustration(store, source.id, source.hash, input, next.id);
    return next;
  });
}

const reservationFailureCode = (error: unknown): string => {
  if (error instanceof AppError && error.code === 'MODEL_UNAVAILABLE')
    return 'ILLUSTRATION_MODEL_UNAVAILABLE';
  if (error instanceof HttpError && /^[A-Z][A-Z0-9_]*$/u.test(error.message)) return error.message;
  return 'ILLUSTRATION_RESERVATION_FAILED';
};
export function scheduleAutomaticIllustration(store: Store, source: Source): void {
  const settings = illustrationSettings(store);
  if (!settings.automatic) return;
  try {
    reserveIllustrationPlan(store, source, 'automatic', {
      settings,
      testMode: store.testMode,
      maxTargets: settings.automaticMaxTargets,
      requestKey: `automatic:${source.hash}`,
    });
  } catch (error) {
    const code = reservationFailureCode(error);
    if (
      code === 'ILLUSTRATION_LIMIT_REACHED' ||
      code === 'ILLUSTRATION_ACTIVE' ||
      code === 'ILLUSTRATION_PLAN_ACTIVE'
    )
      return;
    const id = randomUUID(),
      time = now();
    const preset = effectiveIllustrationPresetOrNull(store, source.chatId);
    const input: IllustrationJobInput = {
      ...(preset ? { preset: illustrationPresetStamp(preset) } : {}),
      version: 1,
      task: 'plan',
      generator: settings.generator === 'fixture' ? 'fixture' : (preset?.generator ?? 'codex'),
      settingsRevision: settings.revision,
      styleGuidance: preset?.styleGuidance ?? '',
      maxAutoRetries: settings.maxAutoRetries,
    };
    store.db
      .prepare(
        "INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,generation,owner,attempt,input,diagnostic,error,created_at,updated_at) VALUES(?,?,?,?,'automatic','failed',0,NULL,1,?,?,?,?,?)"
      )
      .run(
        id,
        source.chatId,
        source.id,
        source.hash,
        json(input),
        json({ stage: 'preparation', code, attempts: [], retries: [] }),
        code,
        time,
        time
      );
    store.event(source.chatId, 'illustration.failed', id);
  }
}
export function queuedIllustrations(store: Store): string[] {
  return (
    store.db
      .prepare(
        "SELECT id FROM illustration_jobs WHERE status='queued' ORDER BY created_at,COALESCE(json_extract(input,'$.target.order'),0),id"
      )
      .all() as Row[]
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
const owned = (store: Store, id: string, generation: number, owner: string): Row | undefined =>
  store.db
    .prepare(
      "SELECT * FROM illustration_jobs WHERE id=? AND generation=? AND owner=? AND status='running'"
    )
    .get(id, generation, owner) as Row | undefined;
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
    let nextInput = job.input;
    if (
      job.input.characterProfiles === undefined &&
      job.input.sceneAppearanceNotes === undefined &&
      job.input.research === undefined
    ) {
      const flashbackCutoff = flashbackReadThroughSourceId(store, source);
      const characterProfiles = illustrationReferences(store, source.chatId, {
        throughSourceId: flashbackCutoff !== undefined ? flashbackCutoff : source.id,
      }).characterProfiles;
      const scopedNotes = sceneAppearanceNotes(store, source.chatId, source.id, flashbackCutoff);
      const prior = loadPriorIllustrationResearch(store, source.chatId, flashbackCutoff);
      const attached =
        job.input.generator === 'fixture'
          ? undefined
          : resolvePackageProfile(store.product, store.profiles.get(source.chatId));
      let packagesHash: string | undefined;
      if (attached?.packages?.length) {
        const payload = JSON.stringify({
          packages: attached.packages,
          attachments: attached.packageAttachments ?? [],
        });
        packagesHash = createHash('sha256').update(payload).digest('hex');
        store.db
          .prepare('INSERT OR IGNORE INTO app_metadata(key,value) VALUES(?,?)')
          .run(`illustration-research:${packagesHash}`, payload);
      }
      nextInput = {
        ...job.input,
        ...(prior.length || packagesHash
          ? { research: { prior, ...(packagesHash ? { packagesHash } : {}) } }
          : {}),
        ...(characterProfiles.length ? { characterProfiles } : {}),
        ...(scopedNotes.length ? { sceneAppearanceNotes: scopedNotes } : {}),
      };
    }
    const diagnostic: IllustrationDiagnostic = {
      stage: 'preparation',
      attempts: job.diagnostic?.attempts ?? [],
      prompt: job.diagnostic?.prompt,
      promptRequestHash: job.diagnostic?.promptRequestHash,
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
function assertNoActiveIllustrationTarget(store: Store, job: IllustrationJobRow) {
  const target = job.input.target?.id;
  const collision = store.db
    .prepare(`SELECT 1 FROM illustration_jobs WHERE source_revision=? AND source_hash=? AND status IN ('queued','running')
    AND id!=? AND ${target ? "json_extract(input,'$.target.id')=?" : "json_extract(input,'$.task')!='placement'"} LIMIT 1`)
    .get(job.sourceRevision, job.sourceHash, job.id, ...(target ? [target] : []));
  if (collision) throw new AppError(409, 'ILLUSTRATION_ACTIVE');
}
function assertIllustrationSlot(store: Store, sourceId: string, job: IllustrationJobRow) {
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
function deleteIllustrationAttempts(store: Store, jobs: Row[]) {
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
  options: { schedulePlacement?: boolean; expectedImageIds?: readonly string[] } = {}
): { chatId: string; sourceRevision: string } {
  return store.transaction(() => {
    const job = illustrationJob(store, id);
    if (ACTIVE.includes(job.status)) throw new AppError(409, 'ILLUSTRATION_ACTIVE');
    const targetId = job.input.target?.id ?? job.id;
    const rows = store.db
      .prepare(
        "SELECT * FROM illustration_jobs WHERE source_revision=? AND COALESCE(json_extract(input,'$.target.id'),id)=?"
      )
      .all(job.sourceRevision, targetId) as Row[];
    if (rows.some((row) => ACTIVE.includes(row.status)))
      throw new AppError(409, 'ILLUSTRATION_ACTIVE');
    const images = store.db
      .prepare(
        'SELECT id,hash FROM illustration_images WHERE job_id IN (SELECT value FROM json_each(?))'
      )
      .all(json(rows.map((row) => row.id))) as { id: string; hash: string }[];
    // A different version may have finished after the confirmation dialog opened.
    if (options.expectedImageIds) {
      const expected = new Set(options.expectedImageIds);
      if (expected.size !== images.length || images.some((image) => !expected.has(image.id)))
        throw new AppError(409, 'ILLUSTRATION_PRESENTATION_CHANGED');
    }
    const remainingSetHash = placedSetWithout(store, job.sourceRevision, targetId);
    deleteIllustrationAttempts(store, rows);
    const removedHashes = new Set(images.map((image) => image.hash).filter(Boolean));
    for (const row of rows) {
      store.db.prepare('DELETE FROM illustration_images WHERE job_id=?').run(row.id);
      store.db.prepare('DELETE FROM illustration_jobs WHERE id=?').run(row.id);
    }
    pruneUnreferencedIllustrationResearch(store.db);
    if (removedHashes.size) scheduleImageCleanup(store, removedHashes);
    for (const row of store.db
      .prepare(`SELECT id FROM illustration_jobs WHERE source_revision=? AND status='queued' AND json_extract(input,'$.task')='placement'
    AND EXISTS(SELECT 1 FROM json_each(input,'$.placement.targets') WHERE json_extract(value,'$.id')=?)`)
      .all(job.sourceRevision, targetId) as Row[]) {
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
    .all(now(), Number(restoring)) as Row[];
  for (const row of interrupted)
    store.event(row.chat_id, 'illustration.interrupted', row.id, { notify: !restoring });
}
