import { randomUUID } from 'node:crypto';
import type { RegenerateRerollOptions } from '#contracts';
import {
  COMFY_PLACEHOLDERS,
  detectComfyWorkflowPlaceholders,
  IllustrationError,
  parseComfyWorkflow,
  type IllustrationCodexInput,
  type IllustrationDiagnostic,
  type IllustrationDirectingMode,
  type IllustrationJobInput,
  type IllustrationSettings,
} from '../../core/illustration.js';
import { canReuseIllustrationPrompt } from '../../core/illustration-compiler.js';
import {
  BUILTIN_ILLUSTRATION_PRESET,
  DEFAULT_ILLUSTRATION_PRESET_ID,
  illustrationPresetStamp,
} from '../../core/illustration-presets.js';
import {
  illustrationTargetSlotKey,
  type IllustrationStoryboard,
  type IllustrationTarget,
  type SelectedIllustrationMoment,
} from '../../core/illustration-storyboard.js';
import {
  mergeNovelAIRenderSettings,
  novelAIEffectiveModel,
  novelAIIsV5CharacterReferenceModel,
  novelAISupportsCharacterReference,
} from '../../core/novelai-settings.js';
import type { ModelSnapshot } from '../../core/product.js';
import { splitSource } from '../../core/source-blocks.js';
import { AppError } from '../app-errors.js';
import { CredentialStore } from '../providers/credentials.js';
import { HttpError, text } from '../request-validation.js';
import type { Source, Store } from '../store.js';
import {
  illustrationPresentation,
  newIllustrationPresentation,
  saveIllustrationPresentation,
  selectRequestedIllustration,
} from './illustration-presentation.js';
import {
  effectiveIllustrationPresetOrNull,
  illustrationPresetPreferences,
  readIllustrationPreset,
} from './illustration-presets.js';
import { redrawIllustrationCanon } from './illustration-profile-defaults.js';
import {
  ACTIVE,
  assertIllustrationSlot,
  completeIllustrationTextJob,
  flashbackReadThroughSourceId,
  illustrationJob,
  illustrationSlots,
  illustrationTargets,
  images,
  insertIllustrationJob,
  json,
  loadIllustrationResearchContext,
  mapRow,
  now,
  owned,
  scheduleIllustrationPlacement,
  type IllustrationJobRow,
  type IllustrationRow,
} from './illustration-queries.js';
import {
  frozenIllustrationReferences,
  illustrationSettings,
  NOVELAI_CREDENTIAL_ID,
  resolveIllustrationPromptModel,
} from './illustration-settings.js';

export {
  cancelIllustration,
  claimIllustration,
  claimIllustrationForReconcile,
  completeIllustration,
  failIllustration,
  type GeneratedIllustration,
  queuedIllustrations,
  recoverIllustrations,
  removeIllustration,
  requeueIllustration,
  retryIllustration,
  updateIllustrationDiagnostic,
} from './illustration-lifecycle.js';
export {
  completeIllustrationPlacement,
  endUnstorableIllustrationPlacement,
  illustrationJob,
  type IllustrationJobRow,
  illustrationSlots,
  illustrationsForChat,
  illustrationsForSources,
  illustrationTargets,
  illustrationUsage,
  projectIllustration,
  flashbackReadThroughSourceId,
  scheduleIllustrationPlacement,
  sourceIllustrationUsage,
} from './illustration-queries.js';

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
  const throughSourceId = flashbackCutoff !== undefined ? flashbackCutoff : source.id;
  const researchContext = loadIllustrationResearchContext(store, source, generator);
  let refusalFallbackModel: ModelSnapshot | undefined;
  if (generator !== 'fixture' && settings.refusalFallbackModel) {
    try {
      refusalFallbackModel = store.product.modelSnapshot(
        settings.refusalFallbackModel.id,
        'illustration'
      );
    } catch (error) {
      if (!(error instanceof AppError && error.code === 'MODEL_UNAVAILABLE')) throw error;
    }
  }
  const base = {
    ...researchContext,
    preset: illustrationPresetStamp(preset),
    version: 1 as const,
    settingsRevision: settings.revision,
    styleGuidance: preset.styleGuidance,
    ...(directingMode && directingMode !== 'standard' ? { directingMode } : {}),
    maxAutoRetries: settings.maxAutoRetries,
    ...(refusalFallbackModel ? { refusalFallbackModel } : {}),
  };
  if (generator === 'codex') {
    if (!settings.codex.model) throw new AppError(409, 'ILLUSTRATION_MODEL_REQUIRED');
    const promptModelRef = resolveIllustrationPromptModel(store);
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
          ? frozenIllustrationReferences(store, source.chatId, { throughSourceId })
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
    const promptModelRef = resolveIllustrationPromptModel(store);
    if (!promptModelRef) throw new AppError(409, 'ILLUSTRATION_PROMPT_MODEL_REQUIRED');
    const promptModel = store.product.modelSnapshot(promptModelRef.id, 'illustration');
    const placeholders = detectComfyWorkflowPlaceholders(parsedWorkflow);
    const needsRefs =
      placeholders.has(COMFY_PLACEHOLDERS.refCharacter) ||
      placeholders.has(COMFY_PLACEHOLDERS.refStyle) ||
      placeholders.has(COMFY_PLACEHOLDERS.refOutfit) ||
      [...placeholders].some((marker) => /^\{\{ref_character_[1-8]\}\}$/u.test(marker));
    const references = needsRefs
      ? frozenIllustrationReferences(store, source.chatId, { throughSourceId })
      : [];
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
    const promptModelRef = resolveIllustrationPromptModel(store);
    if (!promptModelRef) throw new AppError(409, 'ILLUSTRATION_PROMPT_MODEL_REQUIRED');
    if (!new CredentialStore(store.db).status(NOVELAI_CREDENTIAL_ID).configured)
      throw new AppError(409, 'NOVELAI_TOKEN_MISSING');
    const {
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
        ? frozenIllustrationReferences(store, source.chatId, { throughSourceId }).filter(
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
        .get(source.id, options.requestKey) as IllustrationRow | undefined;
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
