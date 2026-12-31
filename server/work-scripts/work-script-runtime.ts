import { randomInt } from 'node:crypto';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import { botAssetsEnabled } from '../../core/chat-settings.js';
import { SOURCE_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import type { NativeWorkContent } from '../../core/content-model.js';
import {
  resolveCustomViewProps,
  sanitizeCustomViewHtml,
  type CustomViewPlacement,
} from '../../core/custom-views.js';
import type { NativeOpening } from '../../core/native-work.js';
import { renderNativeOpeningTemplate } from '../../core/opening-template.js';
import { sanitizeWorkCss } from '../../core/package-media.js';
import {
  QuickJsNgWorkScriptEngine,
  type WorkScriptBootstrapEnvelope,
} from '../../core/quickjs-work-engine.js';
import type { Settings } from '../../core/types.js';
import {
  NATIVE_WORK_SCRIPT_MAX_PROJECT_CONTEXT_CHARS,
  NATIVE_WORK_SCRIPT_MAX_RENDER_VIEW_CHARS,
  NATIVE_WORK_SCRIPT_MAX_RENDER_VIEW_CSS_CHARS,
  NATIVE_WORK_SCRIPT_TIMEOUTS_MS,
  type NativeWorkScripts,
  type ReaderWorkScriptBundle,
  type WorkScriptEngineAdapter,
  type WorkScriptExportInspection,
  type WorkScriptHookName,
  type WorkScriptUiEffect,
} from '../../core/work-script-types.js';
import { resolveRunSettings } from '../chat/chat-generation-defaults.js';
import type { Store } from '../store.js';
import { compileNativeWorkScripts, type CompiledWorkScriptBundle } from './ts-strip.js';
import {
  createWorkScriptAuxBridge,
  isWorkScriptAuxEnabled,
  type WorkScriptProviderHooks,
} from './work-script-aux-bridge.js';
import { mergeEnvelopeMutations } from './work-script-effects.js';
import { buildWorkScriptRuntimeContext } from './work-script-snapshots.js';

export { createWorkScriptAuxBridge, isWorkScriptAuxEnabled, type WorkScriptProviderHooks };
export {
  buildWorkAudioSummary,
  buildWorkOpeningSummaries,
  buildWorkScriptCatalogSnapshots,
  buildWorkScriptRuntimeContext,
} from './work-script-snapshots.js';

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
  scriptStateOwner?: 'script' | 'writer';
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
  const commits = inspected.hooks.includes('onTurnCommitted');
  if (!inspected.hooks.includes('projectContext')) {
    return { ok: true, ...(commits ? { scriptStateOwner: 'script' } : {}), logs: [] };
  }
  const scriptStateOwner = commits ? 'script' : 'writer';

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
  });

  if (!outcome.ok) {
    return { ok: false, error: outcome.message, scriptStateOwner, logs: outcome.logs };
  }
  const ret = outcome.result?.returnValue;
  if (typeof ret === 'string') {
    const trimmed = ret.trim();
    return {
      ok: true,
      ...(trimmed
        ? { briefingMd: trimmed.slice(0, NATIVE_WORK_SCRIPT_MAX_PROJECT_CONTEXT_CHARS) }
        : {}),
      scriptStateOwner,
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
      scriptStateOwner,
      logs: outcome.logs,
    };
  }
  return { ok: true, scriptStateOwner, logs: outcome.logs };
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
      textMd: renderNativeOpeningTemplate(params.opening.textMd, { userName }),
      usedScript: false,
      logs: [],
    };
  }

  const inspected = await compileAndInspectWorkScripts(scripts);
  if (!inspected.ok || !inspected.hooks.includes('renderOpening')) {
    return {
      textMd: renderNativeOpeningTemplate(params.opening.textMd, { userName }),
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
    audience: 'reader',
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
  });

  if (!outcome.ok) {
    return {
      textMd: renderNativeOpeningTemplate(params.opening.textMd, { userName }),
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
        : renderNativeOpeningTemplate(params.opening.textMd, { userName });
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
    textMd: renderNativeOpeningTemplate(params.opening.textMd, { userName }),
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
    sceneText?: string;
    recentScenes?: { sourceId: string; text: string }[];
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
    audience: 'reader',
  });

  const viewDef = params.content.work.views?.find((v) => v.tag === params.tag);
  const resolvedProps = viewDef
    ? resolveCustomViewProps(viewDef, params.props ?? {})
    : (params.props ?? {});
  let sceneText = params.sceneText ?? '';
  let recentScenes = params.recentScenes ?? [];
  if (params.sceneText === undefined && params.recentScenes === undefined && params.chatId) {
    try {
      const targetRev =
        params.sourceId !== undefined ? params.sourceId : store.chat(params.chatId).headRevision;
      if (targetRev) {
        const hist = store.history(targetRev);
        sceneText = hist[hist.length - 1]?.text ?? '';
        recentScenes = hist.slice(-3).map((item) => ({
          sourceId: item.revision,
          text: item.text,
        }));
      }
    } catch {
      sceneText = '';
      recentScenes = [];
    }
  }
  const outcome = await getServerWorkScriptEngine().evaluateHook<WorkScriptBootstrapEnvelope>({
    modules: inspected.bundle.modules,
    entry: inspected.bundle.entry,
    hook: 'renderView',
    payload: {
      ...runtimeCtx,
      tag: params.tag,
      placement: params.placement,
      props: resolvedProps,
      slots: params.slots ?? {},
      state,
      controls,
      sceneText,
      recentScenes,
    },
    limits: { timeoutMs: NATIVE_WORK_SCRIPT_TIMEOUTS_MS.renderView },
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
    audience: 'reader',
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
