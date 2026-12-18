import { randomInt } from 'node:crypto';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import { botAssetsEnabled } from '../../core/chat-settings.js';
import { SOURCE_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import type { NativeWorkContent } from '../../core/content-model.js';
import { contextBudgetForModel } from '../../core/context-budget.js';
import {
  expandMustacheTemplate,
  sanitizeCustomViewHtml,
  type CustomViewPlacement,
} from '../../core/custom-views.js';
import {
  generationFromModel,
  modelCapability,
  PROTOCOL_OPTION_VALUES,
  protocolOptionKeys,
  validateModelOptions,
} from '../../core/model-capabilities.js';
import { resolveModelPricing } from '../../core/model-pricing.js';
import type { NarrativeEntity } from '../../core/narrative-entities.js';
import type { NativeOpening, NativeWork } from '../../core/native-work.js';
import { resolveOpeningCoverImage } from '../../core/opening-gallery.js';
import { renderNativeOpeningTemplate } from '../../core/opening-template.js';
import { sanitizeWorkCss } from '../../core/package-media.js';
import {
  modelTimeoutMs,
  workspaceModelRef,
  type Connection,
  type ModelPreset,
} from '../../core/product.js';
import {
  QuickJsNgWorkScriptEngine,
  type WorkScriptBootstrapEnvelope,
} from '../../core/quickjs-work-engine.js';
import { filterReadingImageAliases } from '../../core/reading-markdown.js';
import { resolveTokenizerProfile } from '../../core/tokenizer-profiles.js';
import {
  executeProvider,
  transportConnection,
  type Json,
  type ProviderExecutionOptions,
  type ProviderRequest,
  type ProviderResult,
} from '../../core/transport.js';
import type { Settings } from '../../core/types.js';
import {
  NATIVE_WORK_SCRIPT_AUX_DEFAULT_MAX_CALLS,
  NATIVE_WORK_SCRIPT_AUX_DEFAULT_MAX_OUTPUT_TOKENS,
  NATIVE_WORK_SCRIPT_AUX_HARD_MAX_CALLS,
  NATIVE_WORK_SCRIPT_AUX_HARD_MAX_OUTPUT_TOKENS,
  NATIVE_WORK_SCRIPT_MAX_PROJECT_CONTEXT_CHARS,
  NATIVE_WORK_SCRIPT_MAX_RENDER_VIEW_CHARS,
  NATIVE_WORK_SCRIPT_MAX_RENDER_VIEW_CSS_CHARS,
  NATIVE_WORK_SCRIPT_TIMEOUTS_MS,
  type NativeWorkScripts,
  type ReaderWorkScriptBundle,
  type WorkScriptAudioSummary,
  type WorkScriptAuxMessage,
  type WorkScriptAuxRequest,
  type WorkScriptAuxResponse,
  type WorkScriptEngineAdapter,
  type WorkScriptEntitySummary,
  type WorkScriptExportInspection,
  type WorkScriptHookName,
  type WorkScriptImageEntry,
  type WorkScriptMeta,
  type WorkScriptOpeningSummary,
  type WorkScriptUiEffect,
} from '../../core/work-script-types.js';
import { resolveRunSettings } from '../chat/chat-generation-defaults.js';
import { releaseAttemptById } from '../execution/execution-retention.js';
import { readNarrativeGraph } from '../library/narrative-graph-store.js';
import { promptWorkspace } from '../library/prompt-workspace.js';
import { uncertainAttemptResult } from '../providers/usage-accounting.js';
import type { Store } from '../store.js';
import { projectNativeWorkVisualCatalog } from '../story/story-ui-assets.js';
import { compileNativeWorkScripts, type CompiledWorkScriptBundle } from './ts-strip.js';

export type WorkScriptProviderHooks = Pick<
  ProviderExecutionOptions,
  'resolveCredential' | 'executeCodex'
>;

let serverEngine: WorkScriptEngineAdapter = new QuickJsNgWorkScriptEngine(() =>
  newQuickJSWASMModuleFromVariant(import('@jitl/quickjs-ng-wasmfile-release-sync'))
);

export function getServerWorkScriptEngine(): WorkScriptEngineAdapter {
  return serverEngine;
}

const MAX_INSPECT_CACHE = 128;
const inspectCache = new Map<string, WorkScriptExportInspection>();

function cacheInspection(digest: string, result: WorkScriptExportInspection): void {
  if (inspectCache.size >= MAX_INSPECT_CACHE) {
    const oldest = inspectCache.keys().next().value;
    if (oldest !== undefined) inspectCache.delete(oldest);
  }
  inspectCache.set(digest, result);
}

export async function compileAndInspectWorkScripts(scripts: NativeWorkScripts): Promise<
  | {
      ok: true;
      bundle: CompiledWorkScriptBundle;
      hooks: WorkScriptHookName[];
      exports: string[];
      logs: string[];
    }
  | {
      ok: false;
      code: string;
      message: string;
      moduleId?: string;
      logs: string[];
    }
> {
  const compiled = compileNativeWorkScripts(scripts);
  if (!compiled.ok) {
    return {
      ok: false,
      code: compiled.code,
      message: compiled.message,
      moduleId: compiled.moduleId,
      logs: [],
    };
  }
  const cached = inspectCache.get(compiled.bundle.digest);
  const inspected =
    cached ??
    (await getServerWorkScriptEngine().inspectExports(
      compiled.bundle.modules,
      compiled.bundle.entry
    ));
  if (!cached) cacheInspection(compiled.bundle.digest, inspected);
  if (!inspected.ok) {
    return {
      ok: false,
      code: inspected.code,
      message: inspected.message,
      logs: inspected.logs,
    };
  }
  return {
    ok: true,
    bundle: compiled.bundle,
    hooks: inspected.hooks,
    exports: inspected.exports,
    logs: inspected.logs,
  };
}

export function isWorkScriptAuxEnabled(
  scripts: NativeWorkScripts | undefined,
  chatSettings?: Pick<Settings, 'workScriptAuxEnabled'>
): boolean {
  if (!scripts?.modules.length) return false;
  if (chatSettings?.workScriptAuxEnabled === false) return false;
  if (chatSettings?.workScriptAuxEnabled === true) return true;
  return scripts.aux?.enabled === true;
}

export async function buildReaderWorkScriptBundle(
  scripts: NativeWorkScripts | undefined,
  chatSettings?: Pick<Settings, 'workScriptAuxEnabled'>
): Promise<ReaderWorkScriptBundle | undefined> {
  if (!scripts?.modules.length) return undefined;
  const inspected = await compileAndInspectWorkScripts(scripts);
  if (!inspected.ok) return undefined;
  return {
    digest: inspected.bundle.digest,
    entry: inspected.bundle.entry,
    modules: inspected.bundle.modules,
    hooks: inspected.hooks,
    auxEnabled: isWorkScriptAuxEnabled(scripts, chatSettings),
  };
}

const HOOK_EXPORT_PATTERNS: readonly { hook: WorkScriptHookName; re: RegExp }[] = [
  { hook: 'onAction', re: /\bonAction\b/u },
  { hook: 'onTurnCommitted', re: /\bonTurnCommitted\b/u },
  { hook: 'renderView', re: /\brenderView\b/u },
  { hook: 'projectContext', re: /\bprojectContext\b/u },
  { hook: 'renderOpening', re: /\brenderOpening\b/u },
];

/**
 * Synchronous reader bundle builder (compiles Erasable TS -> ES2023 JS via cached Node 26
 * `stripTypeScriptTypes` so `readerDetail()` stays synchronous with 0 Wasm overhead).
 */
export function buildReaderWorkScriptBundleSync(
  scripts: NativeWorkScripts | undefined,
  chatSettings?: Pick<Settings, 'workScriptAuxEnabled'>
): ReaderWorkScriptBundle | undefined {
  if (!scripts?.modules.length) return undefined;
  const compiled = compileNativeWorkScripts(scripts);
  if (!compiled.ok) return undefined;
  const cached = inspectCache.get(compiled.bundle.digest);
  const entryJs = compiled.bundle.modules.find((m) => m.id === compiled.bundle.entry)?.js ?? '';
  const hooks: WorkScriptHookName[] = cached?.ok
    ? cached.hooks
    : HOOK_EXPORT_PATTERNS.filter(({ re }) => re.test(entryJs)).map(({ hook }) => hook);
  return {
    digest: compiled.bundle.digest,
    entry: compiled.bundle.entry,
    modules: compiled.bundle.modules,
    hooks,
    auxEnabled: isWorkScriptAuxEnabled(scripts, chatSettings),
  };
}

export function buildWorkOpeningSummaries(
  work: NativeWork,
  allowBotAssets = true
): WorkScriptOpeningSummary[] {
  return work.openings.map((opening) => {
    const cover = allowBotAssets ? resolveOpeningCoverImage(work, opening) : null;
    return {
      id: opening.id,
      title: opening.title,
      ...(opening.card?.routeId ? { routeId: opening.card.routeId } : {}),
      ...(opening.card?.language ? { language: opening.card.language } : {}),
      ...(opening.card?.group ? { group: opening.card.group } : {}),
      ...(opening.card?.summary ? { summary: opening.card.summary } : {}),
      ...(opening.card?.tags?.length ? { tags: [...opening.card.tags] } : {}),
      ...(opening.card?.recommended !== undefined ? { recommended: opening.card.recommended } : {}),
      ...(cover?.thumbnailUrl ? { coverUrl: cover.thumbnailUrl } : {}),
    };
  });
}

export function buildWorkAudioSummary(work: NativeWork): WorkScriptAudioSummary {
  const tracks = (work.audio?.tracks ?? []).map((t) => ({
    id: t.id,
    kind: t.kind,
    title: t.title,
    ...(t.subtitle ? { subtitle: t.subtitle } : {}),
    ...(t.aliases?.length ? { aliases: [...t.aliases] } : {}),
    ...(t.tags?.length ? { tags: [...t.tags] } : {}),
  }));
  const themes: WorkScriptAudioSummary['themes'] = {};
  for (const [id, theme] of Object.entries(work.audio?.themes ?? {})) {
    themes[id] = { label: theme.label, trackIds: [...theme.trackIds] };
  }
  return { tracks, themes };
}

export function buildWorkScriptCatalogSnapshots(
  store: Store,
  content: NativeWorkContent,
  options: {
    chatId?: string;
    sourceId?: string | null;
    allowBotAssets: boolean;
    audience?: 'writer' | 'story-guide';
  }
): {
  imageAliases: Record<string, string>;
  images: WorkScriptImageEntry[];
  entities: WorkScriptEntitySummary[];
} {
  const audience = options.audience ?? 'story-guide';
  const projected = projectNativeWorkVisualCatalog(store, content, options.allowBotAssets, {
    ...(options.chatId ? { chatId: options.chatId } : {}),
    ...(options.sourceId !== undefined ? { throughSourceId: options.sourceId } : {}),
    audience,
  });
  const imageAliases = options.allowBotAssets
    ? filterReadingImageAliases(Object.fromEntries(projected.urlMap.entries()))
    : {};
  const graph = readNarrativeGraph(store.db, content.id);
  const entityById = new Map(graph.entities.map((e) => [e.id, e] as const));
  const images: WorkScriptImageEntry[] = options.allowBotAssets
    ? projected.catalog.items.map((item) => {
        const entity = item.entityId ? entityById.get(item.entityId) : undefined;
        return {
          id: item.imageId,
          title: item.title,
          url: item.url,
          ...(item.role ? { role: item.role } : {}),
          ...(entity ? { entitySlug: entity.slug } : {}),
          ...(item.expression ? { expression: item.expression } : {}),
          ...(item.outfitId ? { outfitId: item.outfitId } : {}),
          ...(item.event ? { event: item.event } : {}),
          ...(item.tags?.length ? { tags: [...item.tags] } : {}),
          ...(item.aliases?.length ? { aliases: [...item.aliases] } : {}),
        };
      })
    : [];

  // Expose ONLY non-archived entity identity/outfit metadata (zero secret truth/withheld notes).
  const entities: WorkScriptEntitySummary[] = graph.entities
    .filter((e: NarrativeEntity) => !e.archived)
    .map((e) => ({
      id: e.id,
      slug: e.slug,
      kind: e.kind,
      name: e.name,
      aliases: [...e.aliases],
      ...(e.projection.illustration?.outfits?.length
        ? {
            outfits: e.projection.illustration.outfits.map((o) => ({
              id: o.id,
              name: o.name,
            })),
          }
        : {}),
    }));

  return { imageAliases, images, entities };
}

export function buildWorkScriptRuntimeContext(
  store: Store,
  params: {
    content: NativeWorkContent;
    chatId?: string;
    sourceId?: string | null;
    canChangeOpening?: boolean;
    openingId?: string | null;
    openingTitle?: string | null;
    userName?: string;
    sceneCount?: number;
    turnNumber?: number;
    bgm?: string | null;
    allowBotAssets?: boolean;
    audience?: 'writer' | 'story-guide';
  }
): {
  work: { id: string; title: string; openingIds: string[]; openings: WorkScriptOpeningSummary[] };
  meta: WorkScriptMeta;
  imageAliases: Record<string, string>;
  images: WorkScriptImageEntry[];
  audio: WorkScriptAudioSummary;
  entities: WorkScriptEntitySummary[];
} {
  const allowBotAssets = params.allowBotAssets !== false;
  const audience = params.audience ?? 'story-guide';
  const work = params.content.work;
  const openings = buildWorkOpeningSummaries(work, allowBotAssets);
  const { imageAliases, images, entities } = buildWorkScriptCatalogSnapshots(
    store,
    params.content,
    {
      chatId: params.chatId,
      sourceId: params.sourceId,
      allowBotAssets,
      audience,
    }
  );

  return {
    work: {
      id: params.content.id,
      title: params.content.title,
      openingIds: work.openings.map((o) => o.id),
      openings,
    },
    meta: {
      ...(params.chatId ? { chatId: params.chatId } : {}),
      ...(params.sourceId !== undefined ? { sourceId: params.sourceId } : {}),
      canChangeOpening: Boolean(params.canChangeOpening),
      openingId: params.openingId ?? null,
      openingTitle: params.openingTitle ?? null,
      userName: params.userName || 'User',
      sceneCount: params.sceneCount ?? 0,
      turnNumber: params.turnNumber ?? 0,
      bgm: params.bgm ?? null,
      openings,
    },
    imageAliases,
    images,
    audio: buildWorkAudioSummary(work),
    entities,
  };
}

function buildAuxProviderRequest(
  model: ModelPreset,
  connection: Connection,
  request: WorkScriptAuxRequest,
  maxOutputTokensCap: number
): ProviderRequest {
  const generation = generationFromModel(model);
  const keys = protocolOptionKeys(connection.protocol);
  if (keys.includes('cacheMode')) {
    generation.cacheMode = 'disabled';
    delete generation.cacheTtl;
  }
  const capability = modelCapability(connection.protocol, model.modelId);
  const lowest = <T extends string>(supported: readonly T[] | undefined, order: readonly T[]) =>
    order.find((value) => supported?.includes(value));
  const thinkingLevel = lowest(capability?.thinkingLevels, PROTOCOL_OPTION_VALUES.thinkingLevel);
  if (thinkingLevel && keys.includes('thinkingLevel')) generation.thinkingLevel = thinkingLevel;
  const reasoningEffort = lowest(
    capability?.reasoningEfforts,
    PROTOCOL_OPTION_VALUES.reasoningEffort
  );
  if (reasoningEffort && keys.includes('reasoningEffort')) {
    generation.reasoningEffort = reasoningEffort;
  }
  const outputEffort = lowest(capability?.outputEfforts, PROTOCOL_OPTION_VALUES.outputEffort);
  if (outputEffort && keys.includes('outputEffort')) generation.outputEffort = outputEffort;

  const requestedMaxTokens =
    typeof request.maxOutputTokens === 'number' && Number.isFinite(request.maxOutputTokens)
      ? Math.max(64, Math.min(maxOutputTokensCap, Math.floor(request.maxOutputTokens)))
      : maxOutputTokensCap;
  generation.maxOutputTokens =
    typeof generation.maxOutputTokens === 'number'
      ? Math.min(generation.maxOutputTokens, requestedMaxTokens)
      : requestedMaxTokens;

  if (
    typeof request.temperature === 'number' &&
    Number.isFinite(request.temperature) &&
    request.temperature >= 0 &&
    request.temperature <= 2
  ) {
    generation.temperature = request.temperature;
  }
  validateModelOptions(generation, connection.protocol);

  const systemParts: string[] = [];
  if (typeof request.system === 'string' && request.system.trim()) {
    systemParts.push(request.system.trim());
  }
  if (request.format === 'json') {
    systemParts.push(
      'Return strictly valid JSON only with no surrounding markdown fence or prose.'
    );
  }

  let taskText = '';
  if (Array.isArray(request.messages) && request.messages.length > 0) {
    const normalized: WorkScriptAuxMessage[] = request.messages
      .filter(
        (m): m is WorkScriptAuxMessage =>
          Boolean(m) &&
          typeof m === 'object' &&
          (m.role === 'system' || m.role === 'user' || m.role === 'assistant') &&
          typeof m.content === 'string'
      )
      .slice(0, 24);
    for (const m of normalized) {
      if (m.role === 'system') systemParts.push(m.content);
    }
    const turns = normalized.filter((m) => m.role !== 'system');
    taskText = turns
      .map((m) => (m.role === 'assistant' ? `[Assistant]\n${m.content}` : `[User]\n${m.content}`))
      .join('\n\n');
  } else if (typeof request.prompt === 'string') {
    taskText = request.prompt;
  }

  return {
    role: 'script',
    modelId: model.modelId,
    pricingSnapshot: resolveModelPricing(
      model.executionMode === 'batch' ? { ...model, executionMode: 'realtime' } : model,
      connection
    ),
    ...(model.providerOptions !== undefined
      ? { providerOptions: structuredClone(model.providerOptions) }
      : {}),
    generation,
    contextBudget: contextBudgetForModel({
      ...model,
      connection,
      tokenizer: resolveTokenizerProfile({ ...model, connection }),
    }),
    stable: { contract: systemParts.join('\n\n'), tools: [] },
    input: { task: taskText.trim() || 'Respond concisely.', controls: {} },
  };
}

function tryExtractJson(text: string): Json | undefined {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  try {
    return JSON.parse(candidate) as Json;
  } catch {
    return undefined;
  }
}

export function createWorkScriptAuxBridge(
  store: Store,
  params: {
    chatId: string;
    runId?: string | null;
    hookName: WorkScriptHookName;
    scripts: NativeWorkScripts;
    chatSettings?: Pick<Settings, 'workScriptAuxEnabled'>;
    providerHooks?: WorkScriptProviderHooks;
    signal?: AbortSignal;
  }
): (request: WorkScriptAuxRequest) => Promise<WorkScriptAuxResponse> {
  const enabled = isWorkScriptAuxEnabled(params.scripts, params.chatSettings);
  const maxCalls = Math.min(
    NATIVE_WORK_SCRIPT_AUX_HARD_MAX_CALLS,
    Math.max(1, params.scripts.aux?.maxCallsPerHook ?? NATIVE_WORK_SCRIPT_AUX_DEFAULT_MAX_CALLS)
  );
  const maxOutputTokens = Math.min(
    NATIVE_WORK_SCRIPT_AUX_HARD_MAX_OUTPUT_TOKENS,
    Math.max(
      64,
      params.scripts.aux?.maxOutputTokens ?? NATIVE_WORK_SCRIPT_AUX_DEFAULT_MAX_OUTPUT_TOKENS
    )
  );
  let callCount = 0;

  return async (request: WorkScriptAuxRequest): Promise<WorkScriptAuxResponse> => {
    if (!enabled) {
      return { ok: false, error: 'SCRIPT_AUX_DISABLED' };
    }
    if (callCount >= maxCalls) {
      return { ok: false, error: 'SCRIPT_AUX_CALL_LIMIT' };
    }
    const workspace = promptWorkspace(store);
    // Dedicated auxiliary model ONLY: scriptModel -> contextModel; NEVER falls back to main!
    const selectedRef =
      workspaceModelRef(workspace, 'script') ?? workspaceModelRef(workspace, 'context');
    if (!selectedRef) {
      return { ok: false, error: 'SCRIPT_AUX_MODEL_UNAVAILABLE' };
    }
    let model: ModelPreset;
    let connection: Connection;
    try {
      const snap = store.product.modelSnapshot(selectedRef.id, undefined, false);
      if (snap.enabled === false || snap.connection.enabled === false) {
        return { ok: false, error: 'SCRIPT_AUX_MODEL_DISABLED' };
      }
      model = snap;
      connection = store.product.authorize(snap.connection);
    } catch {
      return { ok: false, error: 'SCRIPT_AUX_MODEL_UNAVAILABLE' };
    }

    callCount++;
    const providerRequest = buildAuxProviderRequest(model, connection, request, maxOutputTokens);
    const timeoutMs = Math.min(modelTimeoutMs(model), 40_000);
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    params.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let attemptId: string | undefined;
    let result: ProviderResult | undefined;
    try {
      result = await executeProvider(transportConnection(connection), providerRequest, {
        resolveCredential: params.providerHooks?.resolveCredential,
        executeCodex: params.providerHooks?.executeCodex,
        signal: controller.signal,
        timeoutMs,
        beforeTurn: () => {
          controller.signal.throwIfAborted();
          store.product.authorize(connection);
        },
        onWire: (wire) => {
          attemptId = store.product.startAttempt(
            params.chatId,
            params.runId ?? null,
            null,
            {
              ...wire,
              nativeScript: {
                method: 'axLLM',
                event: `native-work:${params.hookName}`,
                mode: 'otherAx',
              },
            },
            {
              kind: 'script',
              retainContent: false,
            }
          );
        },
      });
      if (attemptId) {
        store.product.finishAttempt(attemptId, result);
        releaseAttemptById(store.db, attemptId);
      }
    } catch (error) {
      if (attemptId && !result) {
        store.product.finishAttempt(attemptId, uncertainAttemptResult(controller.signal.aborted));
        releaseAttemptById(store.db, attemptId);
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: controller.signal.aborted ? 'SCRIPT_AUX_TIMEOUT' : message,
      };
    } finally {
      clearTimeout(timer);
      params.signal?.removeEventListener('abort', onAbort);
    }

    if (!result || result.status !== 'completed') {
      return {
        ok: false,
        error: result?.error?.code ?? result?.status ?? 'SCRIPT_AUX_FAILED',
      };
    }
    const parsedJson = request.format === 'json' ? tryExtractJson(result.text) : undefined;
    return {
      ok: true,
      text: result.text,
      ...(parsedJson !== undefined ? { json: parsedJson } : {}),
      usage: {
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        costUsd: result.usage.costUsd,
      },
    };
  };
}

function sanitizeUiEffects(rawEffects: unknown): WorkScriptUiEffect[] {
  if (!Array.isArray(rawEffects)) return [];
  const out: WorkScriptUiEffect[] = [];
  for (const item of rawEffects.slice(0, 32)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const eff = item as Record<string, unknown>;
    switch (eff.type) {
      case 'playSfx':
        if (typeof eff.track === 'string' && eff.track.trim()) {
          out.push({ type: 'playSfx', track: eff.track.trim().slice(0, 120) });
        }
        break;
      case 'playBgm':
        if (eff.track === null || typeof eff.track === 'string') {
          const track =
            typeof eff.track === 'string' ? eff.track.trim().slice(0, 120) || null : null;
          out.push({
            type: 'playBgm',
            track,
            ...(eff.persist === false ? { persist: false } : {}),
          });
        }
        break;
      case 'openDock':
      case 'toggleDock':
        if (typeof eff.tag === 'string' && eff.tag.trim()) {
          out.push({ type: eff.type, tag: eff.tag.trim().slice(0, 40) });
        }
        break;
      case 'closeDock':
        out.push({
          type: 'closeDock',
          ...(typeof eff.tag === 'string' && eff.tag.trim()
            ? { tag: eff.tag.trim().slice(0, 40) }
            : {}),
        });
        break;
      case 'openModal':
        if (typeof eff.modalId === 'string' && eff.modalId.trim()) {
          out.push({ type: 'openModal', modalId: eff.modalId.trim().slice(0, 80) });
        }
        break;
      case 'closeModal':
        out.push({
          type: 'closeModal',
          ...(typeof eff.modalId === 'string' && eff.modalId.trim()
            ? { modalId: eff.modalId.trim().slice(0, 80) }
            : {}),
        });
        break;
      case 'switchTab':
        if (typeof eff.tabId === 'string' && eff.tabId.trim()) {
          out.push({
            type: 'switchTab',
            tabId: eff.tabId.trim().slice(0, 80),
            ...(typeof eff.group === 'string' && eff.group.trim()
              ? { group: eff.group.trim().slice(0, 80) }
              : {}),
          });
        }
        break;
      case 'openPanel':
        if (eff.panel === 'directing' || eff.panel === 'controls' || eff.panel === 'narrative') {
          out.push({ type: 'openPanel', panel: eff.panel });
        }
        break;
      case 'prefillComposer':
        if (typeof eff.text === 'string' && eff.text.trim()) {
          out.push({
            type: 'prefillComposer',
            text: eff.text.slice(0, 4_000),
            mode: eff.mode === 'insert' ? 'insert' : 'replace',
          });
        }
        break;
      case 'notify':
        if (typeof eff.message === 'string' && eff.message.trim()) {
          out.push({ type: 'notify', message: eff.message.trim().slice(0, 400) });
        }
        break;
    }
  }
  return out;
}

function mergeEnvelopeMutations(
  envelope: WorkScriptBootstrapEnvelope,
  baseState: Record<string, unknown>
): {
  nextState: Record<string, unknown>;
  controlOps: { type: 'setControl' | 'toggleControl'; fieldId: string; value?: unknown }[];
  outfitOps: { entity: string; outfit: string | null }[];
  openingOp: WorkScriptBootstrapEnvelope['openingOp'];
  uiEffects: WorkScriptUiEffect[];
  notice?: string;
} {
  const nextState: Record<string, unknown> =
    envelope.finalState &&
    typeof envelope.finalState === 'object' &&
    !Array.isArray(envelope.finalState)
      ? structuredClone(envelope.finalState)
      : structuredClone(baseState);
  const controlOps = [...(envelope.controlOps ?? [])];
  const outfitOps = [...(envelope.outfitOps ?? [])];
  let openingOp = envelope.openingOp ?? null;
  const uiEffects = sanitizeUiEffects(envelope.uiEffects);
  let notice: string | undefined;

  const ret = envelope.returnValue;
  if (ret && typeof ret === 'object' && !Array.isArray(ret)) {
    const r = ret as Record<string, unknown>;
    if (r.state && typeof r.state === 'object' && !Array.isArray(r.state)) {
      for (const [k, v] of Object.entries(r.state as Record<string, unknown>)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (v === undefined || v === null) delete nextState[k];
        else nextState[k] = structuredClone(v);
      }
    }
    if (r.controls && typeof r.controls === 'object' && !Array.isArray(r.controls)) {
      for (const [fieldId, val] of Object.entries(r.controls as Record<string, unknown>)) {
        controlOps.push({ type: 'setControl', fieldId, value: val });
      }
    }
    if (r.bgm !== undefined) {
      const bgm =
        r.bgm === null || String(r.bgm).trim() === '' ? null : String(r.bgm).trim().slice(0, 120);
      if (bgm === null) delete nextState.bgm;
      else nextState.bgm = bgm;
      uiEffects.push({ type: 'playBgm', track: bgm, persist: true });
    }
    if (typeof r.sfx === 'string' && r.sfx.trim()) {
      uiEffects.push({ type: 'playSfx', track: r.sfx.trim().slice(0, 120) });
    } else if (Array.isArray(r.sfx)) {
      for (const s of r.sfx.slice(0, 8)) {
        if (typeof s === 'string' && s.trim()) {
          uiEffects.push({ type: 'playSfx', track: s.trim().slice(0, 120) });
        }
      }
    }
    if (typeof r.notice === 'string' && r.notice.trim()) {
      notice = r.notice.trim().slice(0, 400);
    }
    if ('openingId' in r && (r.openingId === null || typeof r.openingId === 'string')) {
      openingOp = {
        type: 'selectOpening',
        openingId:
          typeof r.openingId === 'string' ? r.openingId.trim().slice(0, 120) || null : null,
      };
    }
    if (Array.isArray(r.uiEffects)) {
      uiEffects.push(...sanitizeUiEffects(r.uiEffects));
    }
  }

  for (const eff of uiEffects) {
    if (eff.type === 'notify' && !notice) notice = eff.message;
  }

  return {
    nextState,
    controlOps,
    outfitOps,
    openingOp,
    uiEffects,
    ...(notice ? { notice } : {}),
  };
}

export async function runWorkScriptProjectContext(
  store: Store,
  params: {
    content: NativeWorkContent;
    chatId: string;
    sourceId: string | null;
    workState: Record<string, unknown>;
    workControls: Record<string, unknown> | null;
    requestText: string;
    turnNumber: number;
    sceneCount: number;
    userName: string;
    openingId: string | null;
    openingTitle: string | null;
    recentTurns: { sourceId: string; requestText: string; text: string }[];
    allowBotAssets: boolean;
  }
): Promise<{
  ok: boolean;
  briefingMd?: string;
  hintsMd?: string;
  suppressDefaultWorkState?: boolean;
  error?: string;
  logs: string[];
}> {
  const scripts = params.content.work.scripts;
  if (!scripts?.modules.length) return { ok: true, logs: [] };

  const inspected = await compileAndInspectWorkScripts(scripts);
  if (!inspected.ok) return { ok: false, error: inspected.message, logs: inspected.logs };
  if (!inspected.hooks.includes('projectContext')) return { ok: true, logs: [] };

  const runtimeCtx = buildWorkScriptRuntimeContext(store, {
    content: params.content,
    chatId: params.chatId,
    sourceId: params.sourceId,
    canChangeOpening: false,
    openingId: params.openingId,
    openingTitle: params.openingTitle,
    userName: params.userName,
    sceneCount: params.sceneCount,
    turnNumber: params.turnNumber,
    bgm: typeof params.workState.bgm === 'string' ? params.workState.bgm : null,
    allowBotAssets: params.allowBotAssets,
    audience: 'writer',
  });

  const outcome = await getServerWorkScriptEngine().evaluateHook<WorkScriptBootstrapEnvelope>({
    modules: inspected.bundle.modules,
    entry: inspected.bundle.entry,
    hook: 'projectContext',
    payload: {
      ...runtimeCtx,
      state: params.workState,
      controls: params.workControls ?? {},
      requestText: params.requestText,
      turnNumber: params.turnNumber,
      recentTurns: params.recentTurns.slice(-3),
    },
    limits: { timeoutMs: NATIVE_WORK_SCRIPT_TIMEOUTS_MS.projectContext },
    host: {
      renderTemplate: (tpl, extra) =>
        renderNativeOpeningTemplate(tpl, {
          userName: params.userName,
          workState: (extra?.state as Record<string, unknown>) ?? params.workState,
          workControls: (extra?.controls as Record<string, unknown>) ?? params.workControls,
          meta: runtimeCtx.meta,
          extraVars: extra?.extra as Record<string, unknown> | undefined,
        }),
    },
  });

  if (!outcome.ok) {
    return { ok: false, error: outcome.message, logs: outcome.logs };
  }
  const ret = outcome.result?.returnValue;
  if (typeof ret === 'string') {
    const trimmed = ret.trim();
    return {
      ok: true,
      ...(trimmed
        ? { briefingMd: trimmed.slice(0, NATIVE_WORK_SCRIPT_MAX_PROJECT_CONTEXT_CHARS) }
        : {}),
      logs: outcome.logs,
    };
  }
  if (ret && typeof ret === 'object' && !Array.isArray(ret)) {
    const obj = ret as Record<string, unknown>;
    const rawBrief = typeof obj.briefingMd === 'string' ? obj.briefingMd.trim() : '';
    const rawHints = typeof obj.hintsMd === 'string' ? obj.hintsMd.trim() : '';
    const suppressDefaultWorkState = obj.suppressDefaultWorkState === true;
    const totalBudget = NATIVE_WORK_SCRIPT_MAX_PROJECT_CONTEXT_CHARS;
    const briefingMd = rawBrief ? rawBrief.slice(0, totalBudget) : undefined;
    const remaining = Math.max(0, totalBudget - (briefingMd?.length ?? 0));
    const hintsMd = rawHints && remaining > 0 ? rawHints.slice(0, remaining) : undefined;
    return {
      ok: true,
      ...(briefingMd ? { briefingMd } : {}),
      ...(hintsMd ? { hintsMd } : {}),
      ...(suppressDefaultWorkState ? { suppressDefaultWorkState: true } : {}),
      logs: outcome.logs,
    };
  }
  return { ok: true, logs: outcome.logs };
}

export async function runWorkScriptRenderOpening(
  store: Store,
  params: {
    content: NativeWorkContent;
    opening: NativeOpening;
    mode: 'apply' | 'preview';
    chatId?: string;
    userName?: string;
    workControls?: Record<string, unknown> | null;
    workState?: Record<string, unknown> | null;
    allowBotAssets?: boolean;
  }
): Promise<{
  textMd: string;
  statePatch?: Record<string, unknown>;
  bgm?: string | null;
  usedScript: boolean;
  error?: string;
  logs: string[];
}> {
  const userName = params.userName || 'User';
  const baseState = params.workState ? structuredClone(params.workState) : {};
  const baseControls = params.workControls ? structuredClone(params.workControls) : {};

  const scripts = params.content.work.scripts;
  if (!scripts?.modules.length) {
    return {
      textMd: renderNativeOpeningTemplate(params.opening.textMd, {
        userName,
        workControls: baseControls,
        workState: baseState,
        meta: {
          canChangeOpening: true,
          openingId: params.opening.id,
          openingTitle: params.opening.title,
          userName,
          sceneCount: 0,
          turnNumber: 0,
          bgm: typeof baseState.bgm === 'string' ? baseState.bgm : null,
          openings: buildWorkOpeningSummaries(params.content.work, params.allowBotAssets !== false),
        },
      }),
      usedScript: false,
      logs: [],
    };
  }

  const inspected = await compileAndInspectWorkScripts(scripts);
  if (!inspected.ok || !inspected.hooks.includes('renderOpening')) {
    return {
      textMd: renderNativeOpeningTemplate(params.opening.textMd, {
        userName,
        workControls: baseControls,
        workState: baseState,
        meta: {
          canChangeOpening: true,
          openingId: params.opening.id,
          openingTitle: params.opening.title,
          userName,
          sceneCount: 0,
          turnNumber: 0,
          bgm: typeof baseState.bgm === 'string' ? baseState.bgm : null,
          openings: buildWorkOpeningSummaries(params.content.work, params.allowBotAssets !== false),
        },
      }),
      usedScript: false,
      ...(inspected.ok ? {} : { error: inspected.message }),
      logs: inspected.logs,
    };
  }

  const runtimeCtx = buildWorkScriptRuntimeContext(store, {
    content: params.content,
    chatId: params.chatId,
    sourceId: null,
    canChangeOpening: true,
    openingId: params.opening.id,
    openingTitle: params.opening.title,
    userName,
    sceneCount: 0,
    turnNumber: 0,
    bgm: typeof baseState.bgm === 'string' ? baseState.bgm : null,
    allowBotAssets: params.allowBotAssets !== false,
    audience: 'story-guide',
  });

  const outcome = await getServerWorkScriptEngine().evaluateHook<WorkScriptBootstrapEnvelope>({
    modules: inspected.bundle.modules,
    entry: inspected.bundle.entry,
    hook: 'renderOpening',
    payload: {
      ...runtimeCtx,
      mode: params.mode,
      opening: params.opening,
      state: baseState,
      controls: baseControls,
    },
    limits: { timeoutMs: NATIVE_WORK_SCRIPT_TIMEOUTS_MS.renderOpening },
    host: {
      renderTemplate: (tpl, extra) =>
        renderNativeOpeningTemplate(tpl, {
          userName,
          workState: (extra?.state as Record<string, unknown>) ?? baseState,
          workControls: (extra?.controls as Record<string, unknown>) ?? baseControls,
          meta: runtimeCtx.meta,
          extraVars: extra?.extra as Record<string, unknown> | undefined,
        }),
    },
  });

  if (!outcome.ok) {
    return {
      textMd: renderNativeOpeningTemplate(params.opening.textMd, {
        userName,
        workControls: baseControls,
        workState: baseState,
        meta: runtimeCtx.meta,
      }),
      usedScript: false,
      error: outcome.message,
      logs: outcome.logs,
    };
  }

  const ret = outcome.result?.returnValue;
  if (typeof ret === 'string') {
    return {
      textMd: ret.slice(0, SOURCE_TEXT_MAX_CHARS),
      usedScript: true,
      logs: outcome.logs,
    };
  }
  if (ret && typeof ret === 'object' && !Array.isArray(ret)) {
    const obj = ret as Record<string, unknown>;
    const textMd =
      typeof obj.textMd === 'string'
        ? obj.textMd.slice(0, SOURCE_TEXT_MAX_CHARS)
        : renderNativeOpeningTemplate(params.opening.textMd, {
            userName,
            workControls: baseControls,
            workState: baseState,
            meta: runtimeCtx.meta,
          });
    const statePatch =
      params.mode === 'apply' &&
      obj.statePatch &&
      typeof obj.statePatch === 'object' &&
      !Array.isArray(obj.statePatch)
        ? (obj.statePatch as Record<string, unknown>)
        : undefined;
    const bgm =
      params.mode === 'apply' && 'bgm' in obj
        ? obj.bgm === null || String(obj.bgm).trim() === ''
          ? null
          : String(obj.bgm).trim().slice(0, 120)
        : undefined;
    return {
      textMd,
      ...(statePatch ? { statePatch } : {}),
      ...(bgm !== undefined ? { bgm } : {}),
      usedScript: true,
      logs: outcome.logs,
    };
  }

  return {
    textMd: renderNativeOpeningTemplate(params.opening.textMd, {
      userName,
      workControls: baseControls,
      workState: baseState,
      meta: runtimeCtx.meta,
    }),
    usedScript: false,
    logs: outcome.logs,
  };
}

export async function runWorkScriptRenderView(
  store: Store,
  params: {
    content: NativeWorkContent;
    tag: string;
    placement: CustomViewPlacement;
    props?: Record<string, string>;
    slots?: Record<string, string>;
    chatId?: string;
    sourceId?: string | null;
    workState?: Record<string, unknown>;
    workControls?: Record<string, unknown> | null;
    userName?: string;
    canChangeOpening?: boolean;
    openingId?: string | null;
    openingTitle?: string | null;
    sceneCount?: number;
    turnNumber?: number;
    allowBotAssets?: boolean;
  }
): Promise<
  | { ok: true; hasHook: boolean; html: string | null; css?: string; logs: string[] }
  | { ok: false; code: string; message: string; logs: string[] }
> {
  const scripts = params.content.work.scripts;
  if (!scripts?.modules.length) return { ok: true, hasHook: false, html: null, logs: [] };

  const inspected = await compileAndInspectWorkScripts(scripts);
  if (!inspected.ok) {
    return { ok: false, code: inspected.code, message: inspected.message, logs: inspected.logs };
  }
  if (!inspected.hooks.includes('renderView')) {
    return { ok: true, hasHook: false, html: null, logs: [] };
  }

  const state = params.workState ?? {};
  const controls = params.workControls ?? {};
  const allowBotAssets = params.allowBotAssets !== false;
  const runtimeCtx = buildWorkScriptRuntimeContext(store, {
    content: params.content,
    chatId: params.chatId,
    sourceId: params.sourceId,
    canChangeOpening: params.canChangeOpening,
    openingId: params.openingId,
    openingTitle: params.openingTitle,
    userName: params.userName,
    sceneCount: params.sceneCount,
    turnNumber: params.turnNumber,
    bgm: typeof state.bgm === 'string' ? state.bgm : null,
    allowBotAssets,
    audience: 'story-guide',
  });

  const outcome = await getServerWorkScriptEngine().evaluateHook<WorkScriptBootstrapEnvelope>({
    modules: inspected.bundle.modules,
    entry: inspected.bundle.entry,
    hook: 'renderView',
    payload: {
      ...runtimeCtx,
      tag: params.tag,
      placement: params.placement,
      props: params.props ?? {},
      slots: params.slots ?? {},
      state,
      controls,
    },
    limits: { timeoutMs: NATIVE_WORK_SCRIPT_TIMEOUTS_MS.renderView },
    host: {
      renderTemplate: (tpl, extra) =>
        expandMustacheTemplate(
          tpl,
          {
            workState: (extra?.state as Record<string, unknown>) ?? state,
            workControls: (extra?.controls as Record<string, unknown>) ?? controls,
            imageAliases: runtimeCtx.imageAliases,
            disableBotAssets: !allowBotAssets,
            meta: runtimeCtx.meta,
            extraVars: extra?.extra as Record<string, unknown> | undefined,
          },
          { escapeHtml: true, props: params.props ?? {}, slots: params.slots ?? {} }
        ),
    },
  });

  if (!outcome.ok) {
    return { ok: false, code: outcome.code, message: outcome.message, logs: outcome.logs };
  }

  const ret = outcome.result?.returnValue;
  if (ret === null || ret === undefined) {
    return { ok: true, hasHook: true, html: null, logs: outcome.logs };
  }
  let rawHtml = '';
  let rawCss: string | undefined;
  if (typeof ret === 'string') {
    rawHtml = ret;
  } else if (typeof ret === 'object' && !Array.isArray(ret)) {
    const obj = ret as Record<string, unknown>;
    if (typeof obj.html === 'string') rawHtml = obj.html;
    if (typeof obj.css === 'string') rawCss = obj.css;
  }
  const safeHtml = sanitizeCustomViewHtml(
    rawHtml.slice(0, NATIVE_WORK_SCRIPT_MAX_RENDER_VIEW_CHARS),
    { disableAssets: !allowBotAssets }
  );
  const safeCss = rawCss
    ? sanitizeWorkCss(rawCss.slice(0, NATIVE_WORK_SCRIPT_MAX_RENDER_VIEW_CSS_CHARS), undefined, {
        disableAssets: !allowBotAssets,
      })
    : undefined;
  return {
    ok: true,
    hasHook: true,
    html: safeHtml,
    ...(safeCss ? { css: safeCss } : {}),
    logs: outcome.logs,
  };
}

export async function runWorkScriptActionHook(
  store: Store,
  params: {
    content: NativeWorkContent;
    chatId: string;
    sourceId: string | null;
    actionName: string;
    payload?: unknown;
    form?: Record<string, unknown>;
    viewTag?: string;
    dataset?: Record<string, string>;
    workState: Record<string, unknown>;
    workControls: Record<string, unknown> | null;
    canChangeOpening: boolean;
    openingId: string | null;
    openingTitle: string | null;
    userName: string;
    sceneCount: number;
    turnNumber: number;
    chatSettings?: Settings;
    providerHooks?: WorkScriptProviderHooks;
    signal?: AbortSignal;
  }
): Promise<
  | {
      ok: true;
      hasHook: boolean;
      nextState: Record<string, unknown>;
      controlOps: { type: 'setControl' | 'toggleControl'; fieldId: string; value?: unknown }[];
      outfitOps: { entity: string; outfit: string | null }[];
      openingOp: WorkScriptBootstrapEnvelope['openingOp'];
      uiEffects: WorkScriptUiEffect[];
      notice?: string;
      logs: string[];
    }
  | { ok: false; code: string; message: string; logs: string[] }
> {
  const scripts = params.content.work.scripts;
  if (!scripts?.modules.length) {
    return {
      ok: true,
      hasHook: false,
      nextState: params.workState,
      controlOps: [],
      outfitOps: [],
      openingOp: null,
      uiEffects: [],
      logs: [],
    };
  }
  const inspected = await compileAndInspectWorkScripts(scripts);
  if (!inspected.ok) {
    return { ok: false, code: inspected.code, message: inspected.message, logs: inspected.logs };
  }
  if (!inspected.hooks.includes('onAction')) {
    return {
      ok: true,
      hasHook: false,
      nextState: params.workState,
      controlOps: [],
      outfitOps: [],
      openingOp: null,
      uiEffects: [],
      logs: [],
    };
  }

  const resolvedSettings = params.chatSettings
    ? resolveRunSettings(store.db, params.chatSettings)
    : undefined;
  const allowBotAssets = botAssetsEnabled(resolvedSettings);
  const runtimeCtx = buildWorkScriptRuntimeContext(store, {
    content: params.content,
    chatId: params.chatId,
    sourceId: params.sourceId,
    canChangeOpening: params.canChangeOpening,
    openingId: params.openingId,
    openingTitle: params.openingTitle,
    userName: params.userName,
    sceneCount: params.sceneCount,
    turnNumber: params.turnNumber,
    bgm: typeof params.workState.bgm === 'string' ? params.workState.bgm : null,
    allowBotAssets,
    audience: 'story-guide',
  });
  const auxEnabled = isWorkScriptAuxEnabled(scripts, params.chatSettings);
  const askAux = createWorkScriptAuxBridge(store, {
    chatId: params.chatId,
    runId: null,
    hookName: 'onAction',
    scripts,
    chatSettings: params.chatSettings,
    providerHooks: params.providerHooks,
    signal: params.signal,
  });

  const outcome = await getServerWorkScriptEngine().evaluateHook<WorkScriptBootstrapEnvelope>({
    modules: inspected.bundle.modules,
    entry: inspected.bundle.entry,
    hook: 'onAction',
    payload: {
      ...runtimeCtx,
      state: params.workState,
      controls: params.workControls ?? {},
      action: {
        name: params.actionName,
        ...(params.payload !== undefined ? { payload: params.payload } : {}),
        ...(params.form ? { form: params.form } : {}),
        ...(params.viewTag ? { viewTag: params.viewTag } : {}),
        ...(params.dataset ? { dataset: params.dataset } : {}),
      },
    },
    limits: {
      timeoutMs: auxEnabled
        ? NATIVE_WORK_SCRIPT_TIMEOUTS_MS.onActionAux
        : NATIVE_WORK_SCRIPT_TIMEOUTS_MS.onAction,
    },
    host: {
      rollDie: (sides) => randomInt(1, sides + 1),
      askAux,
      renderTemplate: (tpl, extra) =>
        expandMustacheTemplate(
          tpl,
          {
            workState: (extra?.state as Record<string, unknown>) ?? params.workState,
            workControls: (extra?.controls as Record<string, unknown>) ?? params.workControls,
            imageAliases: runtimeCtx.imageAliases,
            disableBotAssets: !allowBotAssets,
            meta: runtimeCtx.meta,
            extraVars: extra?.extra as Record<string, unknown> | undefined,
          },
          { escapeHtml: true }
        ),
    },
  });

  if (!outcome.ok) {
    return { ok: false, code: outcome.code, message: outcome.message, logs: outcome.logs };
  }
  const merged = mergeEnvelopeMutations(outcome.result!, params.workState);
  return {
    ok: true,
    hasHook: true,
    ...merged,
    logs: outcome.logs,
  };
}

export async function runWorkScriptTurnCommittedHook(
  store: Store,
  params: {
    content: NativeWorkContent;
    chatId: string;
    runId?: string | null;
    trigger: 'commit' | 'edit';
    turn: {
      sourceId: string;
      parentRevision: string | null;
      requestText: string;
      text: string;
      turnNumber: number;
      isOpening: boolean;
    };
    recentTurns: { sourceId: string; requestText: string; text: string }[];
    writebackApplied: boolean;
    workState: Record<string, unknown>;
    workControls: Record<string, unknown> | null;
    openingId: string | null;
    openingTitle: string | null;
    userName: string;
    sceneCount: number;
    chatSettings?: Settings;
    providerHooks?: WorkScriptProviderHooks;
    signal?: AbortSignal;
  }
): Promise<
  | {
      ok: true;
      hasHook: boolean;
      nextState: Record<string, unknown>;
      controlOps: { type: 'setControl' | 'toggleControl'; fieldId: string; value?: unknown }[];
      outfitOps: { entity: string; outfit: string | null }[];
      uiEffects: WorkScriptUiEffect[];
      notice?: string;
      logs: string[];
    }
  | { ok: false; code: string; message: string; logs: string[] }
> {
  const scripts = params.content.work.scripts;
  if (!scripts?.modules.length) {
    return {
      ok: true,
      hasHook: false,
      nextState: params.workState,
      controlOps: [],
      outfitOps: [],
      uiEffects: [],
      logs: [],
    };
  }
  const inspected = await compileAndInspectWorkScripts(scripts);
  if (!inspected.ok) {
    return { ok: false, code: inspected.code, message: inspected.message, logs: inspected.logs };
  }
  if (!inspected.hooks.includes('onTurnCommitted')) {
    return {
      ok: true,
      hasHook: false,
      nextState: params.workState,
      controlOps: [],
      outfitOps: [],
      uiEffects: [],
      logs: [],
    };
  }

  const resolvedSettings = params.chatSettings
    ? resolveRunSettings(store.db, params.chatSettings)
    : undefined;
  const allowBotAssets = botAssetsEnabled(resolvedSettings);
  const runtimeCtx = buildWorkScriptRuntimeContext(store, {
    content: params.content,
    chatId: params.chatId,
    sourceId: params.turn.sourceId,
    canChangeOpening: false,
    openingId: params.openingId,
    openingTitle: params.openingTitle,
    userName: params.userName,
    sceneCount: params.sceneCount,
    turnNumber: params.turn.turnNumber,
    bgm: typeof params.workState.bgm === 'string' ? params.workState.bgm : null,
    allowBotAssets,
    audience: 'writer',
  });
  const auxEnabled = isWorkScriptAuxEnabled(scripts, params.chatSettings);
  const askAux = createWorkScriptAuxBridge(store, {
    chatId: params.chatId,
    runId: params.runId ?? null,
    hookName: 'onTurnCommitted',
    scripts,
    chatSettings: params.chatSettings,
    providerHooks: params.providerHooks,
    signal: params.signal,
  });

  const outcome = await getServerWorkScriptEngine().evaluateHook<WorkScriptBootstrapEnvelope>({
    modules: inspected.bundle.modules,
    entry: inspected.bundle.entry,
    hook: 'onTurnCommitted',
    payload: {
      ...runtimeCtx,
      state: params.workState,
      controls: params.workControls ?? {},
      trigger: params.trigger,
      turn: params.turn,
      recentTurns: params.recentTurns.slice(-3),
      writebackApplied: params.writebackApplied,
    },
    limits: {
      timeoutMs: auxEnabled
        ? NATIVE_WORK_SCRIPT_TIMEOUTS_MS.onTurnCommittedAux
        : NATIVE_WORK_SCRIPT_TIMEOUTS_MS.onTurnCommitted,
    },
    host: {
      rollDie: (sides) => randomInt(1, sides + 1),
      askAux,
      renderTemplate: (tpl, extra) =>
        renderNativeOpeningTemplate(tpl, {
          userName: params.userName,
          workState: (extra?.state as Record<string, unknown>) ?? params.workState,
          workControls: (extra?.controls as Record<string, unknown>) ?? params.workControls,
          meta: runtimeCtx.meta,
          extraVars: extra?.extra as Record<string, unknown> | undefined,
        }),
    },
  });

  if (!outcome.ok) {
    return { ok: false, code: outcome.code, message: outcome.message, logs: outcome.logs };
  }
  const merged = mergeEnvelopeMutations(outcome.result!, params.workState);
  return {
    ok: true,
    hasHook: true,
    nextState: merged.nextState,
    controlOps: merged.controlOps,
    outfitOps: merged.outfitOps,
    uiEffects: merged.uiEffects,
    ...(merged.notice ? { notice: merged.notice } : {}),
    logs: outcome.logs,
  };
}
