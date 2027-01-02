import { promptOptionOwner } from '../../core/chat-options.js';
import { isDeepStrictEqual } from 'node:util';
import { mainJudgmentThreshold } from '../../core/main-judgment-settings.js';
import {
  DEFAULT_JUDGMENT_SELECTION,
  MAX_JUDGMENT_PRICES,
  TYPESAFE_JUDGMENT_MODEL,
  isJudgmentConnection,
  judgmentPriceFor,
  judgmentPriceKey,
  modelToJudgmentPricing,
  type JudgmentPriceEntry,
  type JudgmentPriceTarget,
  type JudgmentSelection,
} from '../../core/judgment-settings.js';
import { validateJudgmentPricing } from '../../core/model-pricing.js';
import type { FastifyInstance } from 'fastify';
import type { ReferenceSource } from './product-store.js';
import type {
  ChatProfile,
  ContentRef,
  CurrentPrompt,
  ModelRef,
  ModelWorkspace,
  PromptPreset,
  PromptRole,
  PromptWorkspace,
  ProfileSnapshot,
  PromptCombinationOwner,
} from '../../core/product.js';
import { isJudgmentOnlyProtocol, workspaceModelRef } from '../../core/product.js';
import {
  translationPolicy,
  type TranslationPolicy,
  DEFAULT_TRANSLATION_JUDGMENT,
} from '../../core/translation-settings.js';
import { builtinCurrentPrompt } from './builtin-prompts.js';
import { validateMainWritingProgram } from '../../core/creative-preset.js';
import {
  resolvePromptValues,
  resolveEditablePromptValues,
  reconcilePromptValues,
} from '../../core/risu-prompt.js';
import { ValidationError } from '../../core/validation-error.js';
import { validationAppError } from '../app-errors.js';
import { combinationOwner, matchesPromptCombination } from '../../core/prompt-combinations.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import { assertModelSelection } from '../providers/provider-selection.js';
import type { Store } from '../store.js';
import { promptCombinationRoutes } from './prompt-combinations.js';
import { recordPromptWorkspaceUpdate } from './prompt-workspace-events.js';
import { AppError, assertRevision } from '../app-errors.js';
import {
  type ApplyPromptCombination,
  type ApplyPromptPreset,
  promptEndpoints,
  type UpdateModelWorkspace,
  type UpdatePromptWorkspace,
} from '#contracts';
import { promptOperations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';

const roles = ['main', 'translation'] as const;
const roleValue = (value: unknown): PromptRole => {
  if (value !== 'main' && value !== 'translation') throw new HttpError(400, 'Invalid prompt role');
  return value;
};

export function validateCurrentPrompt(value: unknown, role: PromptRole): CurrentPrompt {
  const b = record(value);
  fields(b, [
    'title',
    'program',
    'values',
    'presetId',
    'presetRevision',
    'defaultValues',
    'optionValues',
  ]);
  let program: CurrentPrompt['program'];
  try {
    program = validateMainWritingProgram(b.program, role);
  } catch (error) {
    if (error instanceof ValidationError) throw validationAppError(error);
    throw error;
  }
  if (
    b.optionValues !== undefined &&
    Object.values(record(b.optionValues)).some(
      (value) => value !== null && !['string', 'number', 'boolean'].includes(typeof value)
    )
  )
    throw new HttpError(400, 'Invalid explicit prompt option value');
  return {
    ...(b.presetId !== undefined ? { presetId: text(b.presetId, 'prompt preset ID', 100) } : {}),
    ...(b.presetRevision !== undefined
      ? { presetRevision: number(b.presetRevision, 'prompt preset revision') }
      : {}),
    title: text(b.title, 'prompt title', 200),
    program,
    values: resolvePromptValues(program, record(b.values)),
    ...(b.optionValues !== undefined
      ? { optionValues: record(b.optionValues) as CurrentPrompt['values'] }
      : {}),
    ...(b.defaultValues !== undefined
      ? { defaultValues: reconcilePromptValues(program, record(b.defaultValues)).values }
      : {}),
  };
}

export function validateCombinationOwner(value: unknown): PromptCombinationOwner {
  const b = record(value);
  if (b.kind === 'preset') {
    fields(b, ['kind', 'id']);
    return { kind: 'preset', id: text(b.id, 'prompt preset ID', 100) };
  }
  fields(b, ['kind', 'role']);
  if (b.kind !== 'workspace') throw new HttpError(400, 'Invalid prompt combination owner');
  return { kind: 'workspace', role: roleValue(b.role) };
}

function readJudgmentSelection(value: unknown): JudgmentSelection {
  if (value === undefined) return DEFAULT_JUDGMENT_SELECTION;
  const input = record(value);
  const provider: unknown = input.provider;
  if (provider === 'typesafe') {
    fields(input, ['provider']);
    return { provider };
  }
  if (
    provider !== 'openai' &&
    provider !== 'gemini' &&
    provider !== 'openai-compatible' &&
    provider !== 'typesafe-compatible'
  )
    throw new HttpError(400, 'JUDGMENT_PROVIDER_INVALID');
  fields(
    input,
    provider === 'typesafe-compatible'
      ? ['provider', 'connectionId', 'modelId', 'images', 'longContext']
      : ['provider', 'connectionId', 'modelId', 'images']
  );
  const connectionId = text(input.connectionId, 'judgment connection ID', 100);
  const modelId = text(input.modelId, 'judgment model ID', 200).trim();
  if (!modelId) throw new HttpError(400, 'JUDGMENT_MODEL_INVALID');
  if (typeof input.images !== 'boolean') throw new HttpError(400, 'JUDGMENT_IMAGES_INVALID');
  if (
    provider === 'typesafe-compatible' &&
    input.longContext !== undefined &&
    typeof input.longContext !== 'boolean'
  )
    throw new HttpError(400, 'JUDGMENT_LONG_CONTEXT_INVALID');
  return {
    provider,
    connectionId,
    modelId,
    images: input.images,
    ...(provider === 'typesafe-compatible' && input.longContext !== undefined
      ? { longContext: input.longContext }
      : {}),
  };
}
function judgmentPrice(value: unknown, provider: JudgmentSelection['provider']) {
  try {
    return validateJudgmentPricing(value, provider);
  } catch (error) {
    throw new HttpError(
      400,
      error instanceof Error && error.message.startsWith('INVALID_MODEL_PRICING')
        ? error.message
        : 'INVALID_MODEL_PRICING'
    );
  }
}
export function validateJudgmentPriceTarget(value: unknown): JudgmentPriceTarget {
  const input = record(value);
  const provider: unknown = input.provider;
  if (provider === 'openai-compatible' || provider === 'typesafe-compatible') {
    fields(input, ['provider', 'modelId', 'connectionId']);
    return {
      provider,
      modelId: text(input.modelId, 'judgment model ID', 200).trim(),
      connectionId: text(input.connectionId, 'judgment connection ID', 100),
    };
  }
  fields(input, ['provider', 'modelId']);
  if (provider === 'typesafe') {
    if (input.modelId !== TYPESAFE_JUDGMENT_MODEL)
      throw new HttpError(400, 'JUDGMENT_MODEL_INVALID');
    return { provider, modelId: TYPESAFE_JUDGMENT_MODEL };
  }
  if (provider === 'openai' || provider === 'gemini') {
    const modelId = text(input.modelId, 'judgment model ID', 200).trim();
    if (!modelId) throw new HttpError(400, 'JUDGMENT_MODEL_INVALID');
    return { provider, modelId };
  }
  throw new HttpError(400, 'JUDGMENT_PROVIDER_INVALID');
}
function validateJudgmentPrices(value: unknown): JudgmentPriceEntry[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_JUDGMENT_PRICES)
    throw new HttpError(400, 'JUDGMENT_PRICING_INVALID');
  const keys = new Set<string>();
  return value.map((item) => {
    const { pricing, ...target } = record(item);
    const checked = validateJudgmentPriceTarget(target);
    const key = judgmentPriceKey(checked);
    if (keys.has(key)) throw new HttpError(400, 'JUDGMENT_PRICING_INVALID');
    keys.add(key);
    return { ...checked, pricing: judgmentPrice(pricing, checked.provider) };
  });
}
function readJudgmentSettings(judgment: unknown, prices: unknown) {
  return {
    selection: readJudgmentSelection(judgment),
    prices: validateJudgmentPrices(prices),
  };
}

function normalizeWorkspaceModels(value: Record<string, unknown>) {
  let workspace = value;
  if (Object.hasOwn(workspace, 'helperModel')) {
    const { helperModel, ...rest } = workspace;
    workspace = rest;
    // An explicit null clears the selection even if an older backup also carries helperModel.
    if (!Object.hasOwn(workspace, 'selectionRevisionModel'))
      workspace.selectionRevisionModel = helperModel;
  }
  if (
    Object.hasOwn(workspace, 'titleModel') ||
    Object.hasOwn(workspace, 'contextModel') ||
    Object.hasOwn(workspace, 'scriptModel')
  ) {
    const { titleModel, contextModel, scriptModel, ...rest } = workspace;
    workspace = rest;
    if (!Object.hasOwn(workspace, 'auxiliaryModel')) {
      workspace.auxiliaryModel = scriptModel ?? contextModel ?? titleModel ?? null;
    }
  }
  return workspace;
}

export function validatePromptWorkspace(value: unknown): PromptWorkspace {
  const b = normalizeWorkspaceModels(record(value));
  fields(b, [
    'revision',
    'main',
    'translation',
    'translationPolicy',
    'mainJudgmentEnabled',
    'mainJudgmentThreshold',
    'judgment',
    'judgmentPricing',
    'modelRoutes',
    'auxiliaryModel',
    'selectionRevisionModel',
    'illustrationPromptModel',
  ]);
  const policy = record(b.translationPolicy);
  let checkedPolicy: TranslationPolicy;
  try {
    checkedPolicy = translationPolicy({
      ...policy,
      judgment: policy.judgment as TranslationPolicy['judgment'],
      maxRetries: number(policy.maxRetries, 'translation automatic retries', 0, 5),
      maxCalls: number(policy.maxCalls, 'translation call limit', 2, 64),
    });
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : 'TRANSLATION_POLICY_INVALID');
  }
  if (b.mainJudgmentEnabled !== undefined && typeof b.mainJudgmentEnabled !== 'boolean')
    throw new HttpError(400, 'MAIN_JUDGMENT_ENABLED_INVALID');
  let checkedMainThreshold: number;
  try {
    checkedMainThreshold = mainJudgmentThreshold(b.mainJudgmentThreshold);
  } catch (error) {
    throw new HttpError(
      400,
      error instanceof Error ? error.message : 'MAIN_JUDGMENT_THRESHOLD_INVALID'
    );
  }
  const judgment = readJudgmentSettings(b.judgment, b.judgmentPricing);
  return {
    judgment: judgment.selection,
    judgmentPricing: judgment.prices,
    mainJudgmentThreshold: checkedMainThreshold,
    ...(b.mainJudgmentEnabled !== undefined
      ? { mainJudgmentEnabled: b.mainJudgmentEnabled as boolean }
      : {}),
    revision: number(b.revision, 'prompt workspace revision'),
    auxiliaryModel: validateOptionalModelRef(b.auxiliaryModel ?? null, 'auxiliary model ID'),
    selectionRevisionModel: validateOptionalModelRef(
      b.selectionRevisionModel ?? null,
      'selection revision model ID'
    ),
    ...(Object.hasOwn(b, 'illustrationPromptModel') && b.illustrationPromptModel !== undefined
      ? {
          illustrationPromptModel: validateOptionalModelRef(
            b.illustrationPromptModel,
            'illustration prompt model ID'
          ),
        }
      : {}),
    modelRoutes: validateModelRoutes(
      Object.hasOwn(b, 'modelRoutes') ? b.modelRoutes : emptyModelRoutes()
    ),
    main: validateCurrentPrompt(b.main, 'main'),
    translation: validateCurrentPrompt(b.translation, 'translation'),
    translationPolicy: checkedPolicy,
  };
}

export function defaultPromptWorkspace(): PromptWorkspace {
  return {
    judgment: DEFAULT_JUDGMENT_SELECTION,
    mainJudgmentEnabled: false,
    revision: 1,
    auxiliaryModel: null,
    selectionRevisionModel: null,
    modelRoutes: emptyModelRoutes(),
    main: builtinCurrentPrompt('main'),
    translation: builtinCurrentPrompt('translation'),
    translationPolicy: {
      judgment: { ...DEFAULT_TRANSLATION_JUDGMENT, enabled: false },
      retryProviderRefusal: true,
      previousSceneTokens: 6144,
      maxRetries: 1,
      maxCalls: 16,
    },
  };
}

type PromptSelection = {
  presetId: string;
  values: CurrentPrompt['values'];
  workspaceEdits?: { from: number; to: number };
};
type StoredPromptWorkspace = Omit<PromptWorkspace, 'main' | 'translation'> & {
  main: PromptSelection | CurrentPrompt;
  translation: PromptSelection | CurrentPrompt;
};

function savedWorkspace(store: Store): StoredPromptWorkspace {
  const row = store.db.prepare('SELECT body FROM prompt_workspace WHERE id=1').get() as {
    body: string;
  };
  return normalizeWorkspaceModels(record(JSON.parse(row.body))) as StoredPromptWorkspace;
}

export function judgmentSettings(store: Store) {
  const saved = savedWorkspace(store);
  return readJudgmentSettings(saved.judgment, saved.judgmentPricing);
}

export function initializePromptWorkspaceReferences(store: Store): void {
  const saved = savedWorkspace(store);
  if (!roles.some((role) => 'program' in saved[role])) return;
  store.transaction(() => {
    validatePromptWorkspace({
      ...saved,
      ...Object.fromEntries(
        roles.map((role) => [
          role,
          'program' in saved[role] ? saved[role] : resolveSelection(store, saved[role], role),
        ])
      ),
    });
    for (const role of roles) {
      const current = saved[role];
      if (!('program' in current)) continue;
      let source: PromptPreset | undefined;
      if (current.presetId) {
        try {
          const candidate = store.product.available('prompt-preset', current.presetId);
          if (
            candidate.role === role &&
            candidate.title === current.title &&
            isDeepStrictEqual(candidate.program, current.program)
          )
            source = candidate;
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
        }
      }
      source ??= store.product.saveInTransaction('prompt-preset', {
        title: current.title,
        role,
        program: structuredClone(current.program),
        values: resolvePromptValues(current.program, current.defaultValues ?? current.values),
      }) as PromptPreset;
      const oldDefaults = current.defaultValues
        ? resolvePromptValues(current.program, current.defaultValues)
        : undefined;
      const explicit =
        current.optionValues ??
        (oldDefaults
          ? Object.fromEntries(
              Object.entries(current.values).filter(
                ([id, value]) => !isDeepStrictEqual(value, oldDefaults[id])
              )
            )
          : current.values);
      saved[role] = { presetId: source.id, values: structuredClone(explicit) };
    }
    store.db.prepare('UPDATE prompt_workspace SET body=? WHERE id=1').run(JSON.stringify(saved));
  });
}

function resolveSelection(
  store: Store,
  selection: PromptSelection | CurrentPrompt,
  role: PromptRole
): CurrentPrompt {
  if (!selection.presetId) throw new HttpError(409, 'PROMPT_SOURCE_REQUIRED');
  const preset = store.product.available('prompt-preset', selection.presetId);
  if (preset.role !== role) throw new HttpError(409, 'Prompt role mismatch');
  const defaultValues = resolvePromptValues(preset.program, preset.values ?? {});
  const reconciled = reconcilePromptValues(preset.program, selection.values);
  const compatible = Object.fromEntries(
    Object.entries(selection.values).filter(([id]) => !reconciled.resetKeys.includes(id))
  );
  return {
    presetId: preset.id,
    presetRevision: preset.revision,
    title: preset.title,
    program: structuredClone(preset.program),
    values: { ...defaultValues, ...compatible },
    defaultValues,
    optionValues: structuredClone(selection.values),
  };
}

// A named checkpoint can outlive the undo stack. Only consecutive preset edits made
// through this selection may be crossed by a restore. A separate preset save breaks the range.
function workspaceEditStart(selection: PromptSelection | CurrentPrompt, current: CurrentPrompt) {
  const edits = 'workspaceEdits' in selection ? selection.workspaceEdits : undefined;
  return edits && selection.presetId === current.presetId && edits.to === current.presetRevision
    ? edits.from
    : current.presetRevision;
}

function assertWorkspaceRestoreSource(
  selection: PromptSelection | CurrentPrompt,
  current: CurrentPrompt,
  snapshot: CurrentPrompt
) {
  const from = workspaceEditStart(selection, current);
  if (
    snapshot.presetId !== current.presetId ||
    !snapshot.presetRevision ||
    !from ||
    !current.presetRevision ||
    snapshot.presetRevision < from ||
    snapshot.presetRevision > current.presetRevision
  )
    throw new AppError(409, 'REVISION_CONFLICT');
}

export function savePromptWorkspace(
  store: Store,
  workspace: PromptWorkspace,
  prior = workspace
): void {
  const previous = savedWorkspace(store);
  const saved = {
    ...normalizeWorkspaceModels(workspace),
    ...Object.fromEntries(
      roles.map((role) => {
        const current = workspace[role];
        const from = workspaceEditStart(previous[role], prior[role]);
        const to = current.presetRevision;
        return [
          role,
          {
            presetId: current.presetId,
            values: current.optionValues ?? current.values,
            ...(prior[role].presetId === current.presetId && from && to && from < to
              ? { workspaceEdits: { from, to } }
              : {}),
          },
        ];
      })
    ),
  };
  store.db.prepare('UPDATE prompt_workspace SET body=? WHERE id=1').run(JSON.stringify(saved));
}

function readLegacyIllustrationPromptModel(store: Store): ModelRef | null {
  const row = store.db.prepare('SELECT body FROM illustration_settings WHERE id=1').get() as
    | { body?: unknown }
    | undefined;
  if (!row || typeof row.body !== 'string') return null;
  try {
    const parsed = JSON.parse(row.body) as {
      codex?: { promptModel?: ModelRef | null };
      comfyui?: { promptModel?: ModelRef | null };
      novelai?: { promptModel?: ModelRef | null };
    };
    const pick = (candidate: ModelRef | null | undefined) =>
      candidate && typeof candidate.id === 'string' && candidate.id.trim()
        ? { id: candidate.id }
        : null;
    return (
      pick(parsed.novelai?.promptModel) ??
      pick(parsed.comfyui?.promptModel) ??
      pick(parsed.codex?.promptModel) ??
      null
    );
  } catch {
    return null;
  }
}

export function promoteLegacyIllustrationPromptModelIfNeeded(store: Store): void {
  const saved = savedWorkspace(store);
  if (
    Object.hasOwn(saved, 'illustrationPromptModel') &&
    saved.illustrationPromptModel !== undefined
  )
    return;
  const legacy = readLegacyIllustrationPromptModel(store);
  if (!legacy) return;
  store.db
    .prepare('UPDATE prompt_workspace SET body=? WHERE id=1')
    .run(JSON.stringify({ ...saved, illustrationPromptModel: legacy }));
}

export const LEGACY_AUXILIARY_MODEL_MIGRATION_KEY = 'migration:unify-auxiliary-model:v1';

/**
 * Atomically and idempotently unifies legacy `titleModel`, `contextModel`, and
 * `scriptModel` into `auxiliaryModel` without bumping `DATABASE_SCHEMA_VERSION`.
 * Preserves an explicitly disabled auto-title setup (`titleModel === null` while
 * another auxiliary role was configured) by setting `autoTitle: false` when
 * `chat-generation-defaults` has no explicit `autoTitle` yet.
 */
export function migrateLegacyAuxiliaryModelsOnce(store: Store): void {
  const done = store.db
    .prepare('SELECT 1 FROM app_metadata WHERE key=?')
    .get(LEGACY_AUXILIARY_MODEL_MIGRATION_KEY);
  if (done) return;
  store.transaction(() => {
    const inside = store.db
      .prepare('SELECT 1 FROM app_metadata WHERE key=?')
      .get(LEGACY_AUXILIARY_MODEL_MIGRATION_KEY);
    if (inside) return;
    const row = store.db.prepare('SELECT body FROM prompt_workspace WHERE id=1').get() as
      | { body?: unknown }
      | undefined;
    if (row && typeof row.body === 'string') {
      let saved: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(row.body) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          saved = parsed as Record<string, unknown>;
        }
      } catch {
        // ignore malformed legacy JSON row
      }
      if (saved) {
        const hasExplicitAuxiliary =
          Object.hasOwn(saved, 'auxiliaryModel') && saved.auxiliaryModel !== undefined;
        const hasLegacy =
          Object.hasOwn(saved, 'titleModel') ||
          Object.hasOwn(saved, 'contextModel') ||
          Object.hasOwn(saved, 'scriptModel');
        if (!hasExplicitAuxiliary && hasLegacy) {
          const titleVal = saved.titleModel ?? null;
          const contextVal = saved.contextModel ?? null;
          const scriptVal = saved.scriptModel ?? null;
          const promoted = scriptVal ?? contextVal ?? titleVal ?? null;
          if (titleVal === null && (scriptVal !== null || contextVal !== null)) {
            const genRow = store.db
              .prepare("SELECT value FROM app_metadata WHERE key='chat-generation-defaults'")
              .get() as { value?: unknown } | undefined;
            let parsedGen: Record<string, unknown> = {};
            if (genRow && typeof genRow.value === 'string') {
              try {
                const candidate = JSON.parse(genRow.value) as unknown;
                if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
                  parsedGen = candidate as Record<string, unknown>;
                }
              } catch {
                // ignore malformed legacy JSON row
              }
            }
            if (!Object.hasOwn(parsedGen, 'autoTitle')) {
              store.db
                .prepare(
                  "INSERT INTO app_metadata(key,value) VALUES('chat-generation-defaults',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
                )
                .run(JSON.stringify({ ...parsedGen, autoTitle: false }));
            }
          }
          const { titleModel: _t, contextModel: _c, scriptModel: _s, ...rest } = saved;
          store.db
            .prepare('UPDATE prompt_workspace SET body=? WHERE id=1')
            .run(JSON.stringify({ ...rest, auxiliaryModel: promoted }));
        }
      }
    }
    store.db
      .prepare("INSERT OR IGNORE INTO app_metadata(key,value) VALUES(?,'1')")
      .run(LEGACY_AUXILIARY_MODEL_MIGRATION_KEY);
  });
}

export function promptWorkspace(store: Store): PromptWorkspace {
  const saved = savedWorkspace(store);
  const judgment = readJudgmentSettings(saved.judgment, saved.judgmentPricing);
  const hasExplicitIllustrationPrompt =
    Object.hasOwn(saved, 'illustrationPromptModel') && saved.illustrationPromptModel !== undefined;
  const illustrationPromptModel = hasExplicitIllustrationPrompt
    ? validateOptionalModelRef(
        saved.illustrationPromptModel ?? null,
        'illustration prompt model ID'
      )
    : readLegacyIllustrationPromptModel(store);
  const hasExplicitAuxiliary =
    Object.hasOwn(saved, 'auxiliaryModel') && saved.auxiliaryModel !== undefined;
  const auxiliaryModel = validateOptionalModelRef(
    hasExplicitAuxiliary
      ? (saved.auxiliaryModel ?? null)
      : (saved.scriptModel ?? saved.contextModel ?? saved.titleModel ?? null),
    'auxiliary model ID'
  );
  const { titleModel: _t, contextModel: _c, scriptModel: _s, ...cleanSaved } = saved;
  return {
    ...cleanSaved,
    judgment: judgment.selection,
    judgmentPricing: judgment.prices,
    main: resolveSelection(store, saved.main, 'main'),
    translation: resolveSelection(store, saved.translation, 'translation'),
    auxiliaryModel,
    selectionRevisionModel: validateOptionalModelRef(
      saved.selectionRevisionModel ?? null,
      'selection revision model ID'
    ),
    illustrationPromptModel,
    modelRoutes: Object.hasOwn(saved, 'modelRoutes')
      ? validateModelRoutes(saved.modelRoutes)
      : emptyModelRoutes(),
  };
}

export function currentModelRoutes(store: Store): ModelWorkspace['routes'] {
  const row = store.db
    .prepare(
      "SELECT json_type(body,'$.modelRoutes') AS type,json_extract(body,'$.modelRoutes') AS routes FROM prompt_workspace WHERE id=1"
    )
    .get() as { type: string | null; routes: string | null };
  return row.type === null
    ? emptyModelRoutes()
    : validateModelRoutes(JSON.parse(row.routes ?? 'null'));
}

type ChatPromptWorkspace = PromptWorkspace & { pinnedMainPreset?: ContentRef };

export function chatPromptWorkspace(
  store: Store,
  pinned: ChatProfile['pinned'],
  source: ReferenceSource = 'library'
): ChatPromptWorkspace {
  const workspace: ChatPromptWorkspace = promptWorkspace(store);
  if (pinned?.mainModel) workspace.modelRoutes.main = structuredClone(pinned.mainModel);
  if (pinned?.mainPromptPresetId) {
    let preset: PromptPreset;
    try {
      preset = store.product.reference(source, 'prompt-preset', pinned.mainPromptPresetId);
      if (preset.role !== 'main')
        throw new HttpError(400, 'The pinned prompt is not a main prompt');
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      throw new AppError(409, 'PINNED_PROMPT_UNAVAILABLE');
    }
    const values = resolvePromptValues(preset.program, preset.values ?? {});
    workspace.main = {
      presetId: preset.id,
      presetRevision: preset.revision,
      title: preset.title,
      program: structuredClone(preset.program),
      values,
      defaultValues: structuredClone(values),
      optionValues: {},
    };
    workspace.pinnedMainPreset = { id: preset.id, revision: preset.revision };
  }
  return workspace;
}

export function emptyModelRoutes(): ModelWorkspace['routes'] {
  return { main: null, translation: null };
}
function validateOptionalModelRef(value: unknown, label: string): ModelRef | null {
  if (value === null) return null;
  const ref = record(value);
  fields(ref, ['id']);
  return { id: text(ref.id, label, 100) };
}
function validateModelRoutes(value: unknown): ModelWorkspace['routes'] {
  const input = record(value);
  fields(input, ['main', 'translation']);
  return Object.fromEntries(
    Object.keys(emptyModelRoutes()).map((role) => {
      if (input[role] === null) return [role, null];
      const ref = record(input[role]);
      fields(ref, ['id']);
      return [role, { id: text(ref.id, 'model ID', 100) }];
    })
  ) as ModelWorkspace['routes'];
}
export function modelWorkspace(store: Store): ModelWorkspace {
  const current = promptWorkspace(store);
  const auxiliaryModel = workspaceModelRef(current, 'auxiliary');
  return {
    judgment: current.judgment,
    judgmentPricing: current.judgmentPricing ?? [],
    mainJudgmentEnabled: current.mainJudgmentEnabled === true,
    mainJudgmentThreshold: mainJudgmentThreshold(current.mainJudgmentThreshold),
    revision: current.revision,
    auxiliaryModel,
    selectionRevisionModel: workspaceModelRef(current, 'selectionRevision'),
    illustrationPromptModel: workspaceModelRef(current, 'illustrationPrompt'),
    routes: current.modelRoutes,
    translationPolicy: current.translationPolicy,
  };
}
function clearLegacyIllustrationPromptModels(store: Store): void {
  const row = store.db.prepare('SELECT body FROM illustration_settings WHERE id=1').get() as
    | { body?: unknown }
    | undefined;
  if (!row || typeof row.body !== 'string') return;
  try {
    const parsed = JSON.parse(row.body) as Record<string, Record<string, unknown>>;
    let changed = false;
    for (const key of ['codex', 'comfyui', 'novelai'] as const) {
      if (parsed[key] && Object.hasOwn(parsed[key], 'promptModel')) {
        delete parsed[key].promptModel;
        changed = true;
      }
    }
    if (changed) {
      store.db
        .prepare('UPDATE illustration_settings SET body=? WHERE id=1')
        .run(JSON.stringify(parsed));
    }
  } catch {
    // ignore malformed legacy row
  }
}

export function updateModelWorkspace(store: Store, input: UpdateModelWorkspace): ModelWorkspace {
  return store.transaction(() => {
    const saved = savedWorkspace(store);
    const savedHasExplicitIllustrationPrompt =
      Object.hasOwn(saved, 'illustrationPromptModel') &&
      saved.illustrationPromptModel !== undefined;
    const prior = promptWorkspace(store);
    if (input.expectedRevision !== undefined)
      assertRevision(prior.revision, input.expectedRevision);
    const priorIllustrationPrompt = prior.illustrationPromptModel ?? null;
    const hasIllustrationPromptInput = Object.hasOwn(input, 'illustrationPromptModel');
    const promotedLegacy = !savedHasExplicitIllustrationPrompt && priorIllustrationPrompt !== null;
    const keepIllustrationPrompt =
      hasIllustrationPromptInput || savedHasExplicitIllustrationPrompt || promotedLegacy;
    const nextIllustrationPrompt = hasIllustrationPromptInput
      ? (input.illustrationPromptModel ?? null)
      : priorIllustrationPrompt;
    const nextRoutes = {
      main:
        input.routes && Object.hasOwn(input.routes, 'main')
          ? (input.routes.main ?? null)
          : prior.modelRoutes.main,
      translation:
        input.routes && Object.hasOwn(input.routes, 'translation')
          ? (input.routes.translation ?? null)
          : prior.modelRoutes.translation,
    };
    const hasLegacyAuxiliaryInput =
      Object.hasOwn(input, 'scriptModel') ||
      Object.hasOwn(input, 'contextModel') ||
      Object.hasOwn(input, 'titleModel');
    const nextAuxiliary = Object.hasOwn(input, 'auxiliaryModel')
      ? (input.auxiliaryModel ?? null)
      : hasLegacyAuxiliaryInput
        ? (input.scriptModel ?? input.contextModel ?? input.titleModel ?? null)
        : (prior.auxiliaryModel ?? null);
    const next = validatePromptWorkspace({
      ...prior,
      ...(Object.hasOwn(input, 'judgment') ? { judgment: input.judgment } : {}),
      ...(Object.hasOwn(input, 'judgmentPricing')
        ? { judgmentPricing: input.judgmentPricing }
        : {}),
      auxiliaryModel: nextAuxiliary,
      selectionRevisionModel: Object.hasOwn(input, 'selectionRevisionModel')
        ? (input.selectionRevisionModel ?? null)
        : (prior.selectionRevisionModel ?? null),
      ...(keepIllustrationPrompt ? { illustrationPromptModel: nextIllustrationPrompt } : {}),
      modelRoutes: nextRoutes,
      translationPolicy:
        input.translationPolicy !== undefined ? input.translationPolicy : prior.translationPolicy,
      ...(Object.hasOwn(input, 'mainJudgmentThreshold')
        ? { mainJudgmentThreshold: input.mainJudgmentThreshold }
        : {}),
      ...(Object.hasOwn(input, 'mainJudgmentEnabled')
        ? { mainJudgmentEnabled: input.mainJudgmentEnabled }
        : {}),
      revision: prior.revision + 1,
    });
    for (const role of Object.keys(emptyModelRoutes()) as (keyof ModelWorkspace['routes'])[])
      assertModelSelection(store.product, next.modelRoutes[role], prior.modelRoutes[role]);
    assertModelSelection(store.product, next.auxiliaryModel ?? null, prior.auxiliaryModel ?? null);
    assertModelSelection(
      store.product,
      next.selectionRevisionModel ?? null,
      prior.selectionRevisionModel ?? null
    );
    if (keepIllustrationPrompt) {
      assertModelSelection(
        store.product,
        next.illustrationPromptModel ?? null,
        priorIllustrationPrompt
      );
    }
    const judgment = next.judgment;
    let judgmentConnectionProtocol: string | undefined;
    if (
      judgment &&
      judgment.provider !== 'typesafe' &&
      !isDeepStrictEqual(judgment, prior.judgment)
    ) {
      const connection = store.product.available('connection', judgment.connectionId);
      if (!isJudgmentConnection(judgment.provider, connection))
        throw new HttpError(400, 'JUDGMENT_CONNECTION_INVALID');
      judgmentConnectionProtocol = connection.protocol;
    }

    next.judgmentPricing = next.judgmentPricing?.filter(
      (entry) => !entry.connectionId || store.product.isLive('connection', entry.connectionId)
    );

    const syncLongContext =
      judgment !== undefined &&
      judgment.provider === 'typesafe-compatible' &&
      judgmentConnectionProtocol === 'typesafe-systemone-v1' &&
      judgment.longContext !== undefined;
    const syncPricing = Object.hasOwn(input, 'judgmentPricing');
    if (syncLongContext || syncPricing) {
      for (const model of store.product.all('model')) {
        if (!isJudgmentOnlyProtocol(model.capabilityProtocol)) continue;
        let updated: typeof model | null = null;
        if (
          syncLongContext &&
          judgment.provider === 'typesafe-compatible' &&
          model.connectionId === judgment.connectionId &&
          model.modelId === judgment.modelId &&
          (model.longContext === true) !== judgment.longContext
        ) {
          const { longContext: _prevLongContext, ...rest } = updated ?? model;
          updated = { ...rest, ...(judgment.longContext ? { longContext: true } : {}) };
        }
        if (syncPricing) {
          const target: JudgmentPriceTarget = {
            provider: 'typesafe-compatible',
            connectionId: model.connectionId,
            modelId: model.modelId,
          };
          const nextPricing = judgmentPriceFor(next.judgmentPricing, target);
          const currentPricing = modelToJudgmentPricing((updated ?? model).pricing);
          if (!isDeepStrictEqual(currentPricing, nextPricing)) {
            const { pricing: _prevPricing, ...rest } = updated ?? model;
            updated = nextPricing ? { ...rest, pricing: structuredClone(nextPricing) } : rest;
          }
        }
        if (updated) {
          store.product.saveInTransaction('model', updated, model.id, model.revision);
        }
      }
    }
    savePromptWorkspace(store, next);
    if (hasIllustrationPromptInput || promotedLegacy) {
      clearLegacyIllustrationPromptModels(store);
    }
    if (hasIllustrationPromptInput) {
      store.invalidated('illustration-settings');
    }
    recordPromptWorkspaceUpdate(store.db);
    return modelWorkspace(store);
  });
}

export function updatePromptWorkspace(
  store: Store,
  b: UpdatePromptWorkspace,
  source?: { role: PromptRole; id: string } | 'restore',
  inTransaction = false
): PromptWorkspace {
  const apply = () => {
    const prior = promptWorkspace(store);
    if (b.expectedRevision !== undefined) assertRevision(prior.revision, b.expectedRevision);
    const restoring = source === 'restore' ? savedWorkspace(store) : undefined;
    const updates = Object.fromEntries(
      roles
        .filter((role) => b[role] !== undefined)
        .map((role) => {
          const incoming = validateCurrentPrompt(b[role], role);
          try {
            incoming.program = validateMainWritingProgram(incoming.program, role, {
              editable: true,
            });
          } catch (error) {
            if (error instanceof ValidationError) throw validationAppError(error);
            throw error;
          }
          incoming.values = resolveEditablePromptValues(incoming.program, incoming.values);
          if (restoring) assertWorkspaceRestoreSource(restoring[role], prior[role], incoming);
          else if (incoming.presetId !== undefined && incoming.presetId !== prior[role].presetId)
            throw new HttpError(400, 'Prompt preset source can only change when applying a preset');
          const applying = source !== 'restore' && source?.role === role;
          const presetId = applying ? source.id : prior[role].presetId;
          if (
            !applying &&
            !restoring &&
            incoming.presetRevision !== undefined &&
            incoming.presetRevision !== prior[role].presetRevision
          )
            throw new AppError(409, 'REVISION_CONFLICT');
          const defaults =
            restoring && incoming.defaultValues
              ? incoming.defaultValues
              : prior[role].defaultValues;
          if (
            !applying &&
            (!isDeepStrictEqual(incoming.program, prior[role].program) ||
              incoming.title !== prior[role].title ||
              !isDeepStrictEqual(defaults, prior[role].defaultValues))
          ) {
            store.product.promptPreset(
              {
                title: incoming.title,
                role,
                program: incoming.program,
                values: reconcilePromptValues(incoming.program, defaults).values,
                expectedRevision: prior[role].presetRevision,
              },
              presetId,
              true
            );
          }
          const raw = record(b[role]);
          const overrides =
            restoring && incoming.optionValues
              ? incoming.optionValues
              : applying || Object.keys(record(raw.values)).length === 0
                ? {}
                : Object.hasOwn(raw, 'optionValues') &&
                    !isDeepStrictEqual(incoming.optionValues, prior[role].optionValues)
                  ? incoming.optionValues!
                  : {
                      ...prior[role].optionValues,
                      ...Object.fromEntries(
                        Object.entries(incoming.values).filter(
                          ([id, value]) => !isDeepStrictEqual(value, prior[role].values[id])
                        )
                      ),
                    };
          const next = resolveSelection(store, { presetId: presetId!, values: overrides }, role);
          return [role, next];
        })
    );
    const result = validatePromptWorkspace({
      ...prior,
      ...updates,
      ...(Object.hasOwn(b, 'mainJudgmentThreshold')
        ? { mainJudgmentThreshold: b.mainJudgmentThreshold }
        : {}),
      ...(b.translationPolicy !== undefined ? { translationPolicy: b.translationPolicy } : {}),
      ...(Object.hasOwn(b, 'mainJudgmentEnabled')
        ? { mainJudgmentEnabled: b.mainJudgmentEnabled }
        : {}),
      revision: prior.revision + 1,
    });
    savePromptWorkspace(store, result, prior);
    recordPromptWorkspaceUpdate(store.db);
    return result;
  };
  return inTransaction ? apply() : store.transaction(apply);
}

export function freezeCurrentPrompts(
  workspace: ChatPromptWorkspace
): Pick<
  ProfileSnapshot,
  'prompts' | 'promptPresets' | 'promptControls' | 'promptWorkspaceRevision' | 'promptOptionOwner'
> {
  const promptPresets: NonNullable<ProfileSnapshot['promptPresets']> = {};
  const prompts: NonNullable<ProfileSnapshot['prompts']> = {};
  const promptControls: NonNullable<ProfileSnapshot['promptControls']> = {};
  for (const role of roles) {
    const {
      presetId: _presetId,
      presetRevision: _presetRevision,
      optionValues: _optionValues,
      defaultValues: _defaultValues,
      ...current
    } = workspace[role];
    const preset = {
      ...structuredClone(current),
      id:
        role === 'main'
          ? (workspace.pinnedMainPreset?.id ?? 'current-main')
          : 'current-translation',
      revision:
        role === 'main'
          ? (workspace.pinnedMainPreset?.revision ?? workspace.revision)
          : workspace.revision,
      role,
    };
    promptPresets[role] = preset;
    prompts[role] = { id: preset.id, revision: preset.revision };
    promptControls[`${preset.id}@${preset.revision}`] = {
      values: structuredClone(current.values),
      combinations: [],
    };
  }
  return {
    prompts,
    promptPresets,
    promptControls,
    promptWorkspaceRevision: workspace.revision,
    promptOptionOwner: promptOptionOwner(workspace.main),
  };
}

export function applyWorkspacePromptPreset(
  store: Store,
  { expectedRevision, role, presetId }: ApplyPromptPreset
) {
  return store.transaction(() => {
    if (expectedRevision !== undefined) {
      assertRevision(promptWorkspace(store).revision, expectedRevision);
    }
    const preset = store.product.available('prompt-preset', presetId);
    if (preset.role !== role) throw new HttpError(400, 'Prompt role mismatch');
    return updatePromptWorkspace(
      store,
      {
        expectedRevision,
        [role]: {
          title: preset.title,
          program: preset.program,
          values: preset.values ?? {},
          defaultValues: resolvePromptValues(preset.program, preset.values ?? {}),
        },
      },
      { role, id: preset.id },
      true
    );
  });
}

export function promptWorkspaceRoutes(app: FastifyInstance, store: Store, publishAll: () => void) {
  promptCombinationRoutes(app, store, () => promptWorkspace(store));
  const publishResult = <T>(result: T): T => {
    publishAll();
    return result;
  };
  const endpoints = promptEndpoints,
    operations = promptOperations;
  registerEndpoint(app, endpoints.readModelWorkspace, operations.readModelWorkspace, () =>
    modelWorkspace(store)
  );
  registerEndpoint(app, endpoints.updateModelWorkspace, operations.updateModelWorkspace, (input) =>
    publishResult(updateModelWorkspace(store, input))
  );
  registerEndpoint(app, endpoints.readWorkspace, operations.readWorkspace, () =>
    promptWorkspace(store)
  );
  registerEndpoint(app, endpoints.applyPreset, operations.applyPreset, (input) =>
    publishResult(applyWorkspacePromptPreset(store, input))
  );
}

export function applyPromptCombination(
  store: Store,
  { expectedRevision, role, combinationId }: ApplyPromptCombination
) {
  return store.transaction(() => {
    const workspace = promptWorkspace(store);
    if (expectedRevision !== undefined) assertRevision(workspace.revision, expectedRevision);
    const preset = store.product.available('prompt-combination', combinationId);
    if (preset.role !== role) throw new HttpError(400, 'Prompt role mismatch');
    const current = workspace[role];
    if (!matchesPromptCombination(preset, combinationOwner(current, role), role, current.program))
      throw new AppError(409, 'PROMPT_COMBINATION_MISMATCH');
    return updatePromptWorkspace(
      store,
      {
        expectedRevision,
        [role]: { ...current, values: preset.values, optionValues: preset.values },
      },
      undefined,
      true
    );
  });
}
