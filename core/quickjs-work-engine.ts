import type {
  QuickJSContext,
  QuickJSDeferredPromise,
  QuickJSHandle,
  QuickJSRuntime,
  QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import {
  NATIVE_WORK_SCRIPT_DEFAULT_MEMORY_BYTES,
  NATIVE_WORK_SCRIPT_DEFAULT_STACK_BYTES,
  NATIVE_WORK_SCRIPT_HOOK_NAMES,
  NATIVE_WORK_SCRIPT_MAX_LOG_LINE_CHARS,
  NATIVE_WORK_SCRIPT_MAX_LOGS,
  NATIVE_WORK_SCRIPT_TIMEOUTS_MS,
  type CompiledWorkScriptModule,
  type WorkScriptAuxRequest,
  type WorkScriptEngineAdapter,
  type WorkScriptEvalOutcome,
  type WorkScriptEvalRequest,
  type WorkScriptExportInspection,
  type WorkScriptHookName,
  type WorkScriptLimits,
} from './work-script-types.js';

export type QuickJsModuleLoader = () => Promise<QuickJSWASMModule>;

export const NATIVE_WORK_SCRIPT_WARM_RENDER_MAX_INVOCATIONS = 500;

export type WarmRenderViewRequest = {
  digest: string;
  modules: readonly CompiledWorkScriptModule[];
  entry: string;
  payload: Record<string, unknown>;
  limits?: WorkScriptLimits;
};

export type WarmRenderViewSessionOptions = {
  maxInvocations?: number;
};

const INTERNAL_BOOTSTRAP_ID = '__uimori_bootstrap__.mjs';
const INTERNAL_INSPECT_ID = '__uimori_inspect__.mjs';
const HOOK_NAME_SET = new Set<string>(NATIVE_WORK_SCRIPT_HOOK_NAMES);

function normalizeModulePath(
  baseName: string,
  requestedName: string,
  known: ReadonlySet<string>
): string | null {
  const req = requestedName.trim().replaceAll('\\', '/');
  if (!req) return null;
  // Block URL schemes, node: builtins, absolute paths, and parent escapes.
  if (req.includes(':') || req.startsWith('/') || req.startsWith('node_modules/')) {
    return null;
  }

  let resolved: string;
  if (req.startsWith('./') || req.startsWith('../')) {
    const baseParts = baseName.replaceAll('\\', '/').split('/');
    baseParts.pop(); // drop filename
    const stack = [...baseParts];
    for (const seg of req.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (stack.length === 0) return null;
        stack.pop();
      } else {
        stack.push(seg);
      }
    }
    resolved = stack.join('/');
  } else {
    resolved = req;
  }

  if (known.has(resolved)) return resolved;
  // Allow extensionless or `.js`->`.ts` ESM imports (standard TS erasable import convention!)
  const strippedExt = resolved.replace(/\.(?:js|mjs|ts|mts)$/iu, '');
  for (const ext of ['.ts', '.mts', '.js', '.mjs']) {
    const candidate = `${strippedExt}${ext}`;
    if (known.has(candidate)) return candidate;
  }
  return null;
}

function classifyQuickJsError(
  rawMessage: string,
  timedOut: boolean
):
  | 'SCRIPT_TIMEOUT'
  | 'SCRIPT_MEMORY_LIMIT'
  | 'SCRIPT_SYNTAX_ERROR'
  | 'SCRIPT_MODULE_ERROR'
  | 'SCRIPT_RUNTIME_ERROR' {
  if (timedOut || /interrupted/iu.test(rawMessage)) return 'SCRIPT_TIMEOUT';
  if (/out of memory|memory limit/iu.test(rawMessage)) return 'SCRIPT_MEMORY_LIMIT';
  if (/SyntaxError/u.test(rawMessage)) return 'SCRIPT_SYNTAX_ERROR';
  if (/MODULE_NOT_FOUND|could not load module|export .* not found/iu.test(rawMessage)) {
    return 'SCRIPT_MODULE_ERROR';
  }
  return 'SCRIPT_RUNTIME_ERROR';
}

function formatDumpedError(dumped: unknown): string {
  if (typeof dumped === 'string') return dumped;
  if (dumped && typeof dumped === 'object') {
    const err = dumped as { name?: unknown; message?: unknown; stack?: unknown };
    const name = typeof err.name === 'string' ? err.name : 'Error';
    const message = typeof err.message === 'string' ? err.message : JSON.stringify(dumped);
    const stack =
      typeof err.stack === 'string' && err.stack.trim()
        ? `\n${err.stack.trim().slice(0, 600)}`
        : '';
    return `${name}: ${message}${stack}`;
  }
  return String(dumped);
}

/**
 * In-sandbox ES module harness executed inside QuickJS-NG.
 * Builds `ctx` with safe helper methods and returns a single JSON-encoded envelope.
 */
function buildBootstrapSource(entryId: string, hookName: WorkScriptHookName): string {
  const safeEntry = JSON.stringify(entryId);
  const safeHook = JSON.stringify(hookName);
  return `
import * as __workModule from ${safeEntry};

function __escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function __deepClone(v) {
  if (v === undefined) return undefined;
  return JSON.parse(JSON.stringify(v));
}

function __deepEq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

const __FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);

export async function __run(payloadJson) {
  const payload = JSON.parse(payloadJson);
  const hookName = ${safeHook};
  const fn =
    typeof __workModule[hookName] === 'function'
      ? __workModule[hookName]
      : __workModule.default && typeof __workModule.default[hookName] === 'function'
        ? __workModule.default[hookName]
        : null;

  if (!fn) {
    return JSON.stringify({ hasHook: false });
  }

  const state = payload.state && typeof payload.state === 'object' ? __deepClone(payload.state) : {};
  const controls = Object.freeze(
    payload.controls && typeof payload.controls === 'object' ? __deepClone(payload.controls) : {}
  );
  const imageAliases = payload.imageAliases && typeof payload.imageAliases === 'object' ? payload.imageAliases : {};
  const imageAliasesLower = Object.create(null);
  for (const [k, v] of Object.entries(imageAliases)) {
    if (typeof v === 'string') imageAliasesLower[k.toLowerCase()] = v;
  }

  const controlOps = [];
  const outfitOps = [];
  const uiEffects = [];
  const diceResults = {};
  let bgmSet = false;
  let bgmValue = null;
  let openingOp = null;

  const img = (alias) => {
    if (typeof alias !== 'string') return null;
    const trimmed = alias.trim();
    if (!trimmed) return null;
    if (typeof imageAliases[trimmed] === 'string') return imageAliases[trimmed];
    const lower = trimmed.toLowerCase();
    if (typeof imageAliasesLower[lower] === 'string') return imageAliasesLower[lower];
    return null;
  };

  const ctx = {
    work: Object.freeze(payload.work ?? { id: '', title: '', openingIds: [], openings: [] }),
    meta: Object.freeze(payload.meta ?? {
      canChangeOpening: false,
      openingId: null,
      openingTitle: null,
      userName: 'User',
      sceneCount: 0,
      turnNumber: 0,
      bgm: null,
      openings: [],
    }),
    controls,
    state,
    img,
    images: Object.freeze(Array.isArray(payload.images) ? payload.images : []),
    audio: Object.freeze(payload.audio ?? { tracks: [], themes: {} }),
    entities: Object.freeze(Array.isArray(payload.entities) ? payload.entities : []),
    escapeHtml: __escapeHtml,
  };

  if (hookName === 'renderView') {
    ctx.tag = String(payload.tag ?? '');
    ctx.placement = String(payload.placement ?? 'block');
    ctx.props = Object.freeze(payload.props ?? {});
    ctx.slots = Object.freeze(payload.slots ?? {});
    ctx.sceneText = typeof payload.sceneText === 'string' ? payload.sceneText : '';
    ctx.recentScenes = Object.freeze(
      Array.isArray(payload.recentScenes)
        ? payload.recentScenes.map((item) =>
            Object.freeze({
              sourceId: String(item?.sourceId ?? ''),
              text: String(item?.text ?? ''),
            })
          )
        : []
    );
  } else if (hookName === 'projectContext') {
    ctx.requestText = String(payload.requestText ?? '');
    ctx.turnNumber = Number(payload.turnNumber ?? 0);
    ctx.recentTurns = Object.freeze(Array.isArray(payload.recentTurns) ? payload.recentTurns : []);
  } else if (hookName === 'renderOpening') {
    ctx.mode = payload.mode === 'preview' ? 'preview' : 'apply';
    ctx.opening = Object.freeze(payload.opening ?? { id: '', title: '', textMd: '' });
  }

  if (hookName === 'onAction' || hookName === 'onTurnCommitted') {
    ctx.setState = (key, value) => {
      if (typeof key !== 'string' || !key.trim() || __FORBIDDEN.has(key)) return;
      if (value === undefined || value === null) delete state[key];
      else state[key] = __deepClone(value);
    };
    ctx.patchState = (patch) => {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return;
      for (const [k, v] of Object.entries(patch)) ctx.setState(k, v);
    };
    ctx.deleteState = (key) => {
      if (typeof key === 'string' && !__FORBIDDEN.has(key)) delete state[key];
    };
    ctx.incState = (key, delta = 1, min, max) => {
      const cur = Number(state[key]);
      let next = (Number.isFinite(cur) ? cur : 0) + Number(delta || 0);
      if (typeof min === 'number' && Number.isFinite(min)) next = Math.max(min, next);
      if (typeof max === 'number' && Number.isFinite(max)) next = Math.min(max, next);
      const rounded = Math.round(next * 1e6) / 1e6;
      ctx.setState(key, rounded);
      return rounded;
    };
    ctx.toggleState = (key) => {
      const next = !state[key];
      ctx.setState(key, next);
      return next;
    };
    ctx.appendState = (key, item, options) => {
      if (typeof key !== 'string' || !key.trim() || __FORBIDDEN.has(key)) return;
      const list = Array.isArray(state[key]) ? [...state[key]] : [];
      const maxLength =
        options && typeof options.maxLength === 'number' && options.maxLength > 0
          ? Math.min(2000, Math.floor(options.maxLength))
          : 500;
      const dedupeBy = options && typeof options.dedupeBy === 'string' ? options.dedupeBy.trim() : '';
      const cloned = __deepClone(item);
      if (dedupeBy === '$value') {
        const idx = list.findIndex((entry) => __deepEq(entry, cloned));
        if (idx >= 0) list.splice(idx, 1);
        list.push(cloned);
      } else if (dedupeBy && cloned && typeof cloned === 'object' && !Array.isArray(cloned) && Object.hasOwn(cloned, dedupeBy)) {
        const idx = list.findIndex(
          (entry) => entry && typeof entry === 'object' && !Array.isArray(entry) && __deepEq(entry[dedupeBy], cloned[dedupeBy])
        );
        if (idx >= 0) list[idx] = cloned;
        else list.push(cloned);
      } else {
        list.push(cloned);
      }
      state[key] = list.length > maxLength ? list.slice(list.length - maxLength) : list;
    };
    ctx.removeStateItem = (key, selector) => {
      if (typeof key !== 'string' || !Array.isArray(state[key])) return;
      const list = [...state[key]];
      if (typeof selector === 'number' && Number.isInteger(selector)) {
        if (selector >= 0 && selector < list.length) {
          list.splice(selector, 1);
          state[key] = list;
        }
      } else if (selector && typeof selector === 'object') {
        const mk = selector.matchKey;
        const mv = selector.matchValue;
        if (mk === '$value') {
          state[key] = list.filter((entry) => !__deepEq(entry, mv));
        } else if (typeof mk === 'string' && !__FORBIDDEN.has(mk)) {
          state[key] = list.filter(
            (entry) => !(entry && typeof entry === 'object' && !Array.isArray(entry) && __deepEq(entry[mk], mv))
          );
        }
      }
    };
    ctx.setControl = (fieldId, value) => {
      if (typeof fieldId === 'string' && fieldId.trim()) {
        controlOps.push({ type: 'setControl', fieldId: fieldId.trim(), value });
      }
    };
    ctx.toggleControl = (fieldId) => {
      if (typeof fieldId === 'string' && fieldId.trim()) {
        controlOps.push({ type: 'toggleControl', fieldId: fieldId.trim() });
      }
    };
    ctx.setOutfit = (entityRef, outfit) => {
      if (typeof entityRef === 'string' && entityRef.trim()) {
        outfitOps.push({ entity: entityRef.trim(), outfit: outfit === null ? null : String(outfit) });
      }
    };
    ctx.setBgm = (track) => {
      bgmSet = true;
      bgmValue = track === null || track === undefined || String(track).trim() === '' ? null : String(track).trim();
      if (bgmValue === null) delete state.bgm;
      else state.bgm = bgmValue;
      uiEffects.push({ type: 'playBgm', track: bgmValue, persist: true });
    };
    ctx.playSfx = (track) => {
      if (typeof track === 'string' && track.trim()) {
        uiEffects.push({ type: 'playSfx', track: track.trim() });
      }
    };
    ctx.rollDice = (sidesOrNotation = 20, countArg, modifierArg) => {
      let sides = 20;
      let count = 1;
      let modifier = 0;
      if (typeof sidesOrNotation === 'string') {
        const m = /^(\\d+)?d(\\d+)([+-]\\d+)?$/i.exec(sidesOrNotation.trim());
        if (m) {
          count = m[1] ? Number(m[1]) : 1;
          sides = Number(m[2]);
          modifier = m[3] ? Number(m[3]) : 0;
        }
      } else {
        sides = Number(sidesOrNotation) || 20;
        if (countArg !== undefined) count = Number(countArg) || 1;
        if (modifierArg !== undefined) modifier = Number(modifierArg) || 0;
      }
      sides = Math.max(2, Math.min(1000, Math.floor(sides)));
      count = Math.max(1, Math.min(20, Math.floor(count)));
      modifier = Math.max(-10000, Math.min(10000, Math.floor(modifier)));
      const rolls = [];
      let sum = 0;
      for (let i = 0; i < count; i++) {
        const r = __uimoriHostRollDie(sides);
        rolls.push(r);
        sum += r;
      }
      const total = sum + modifier;
      const modStr = modifier > 0 ? '+' + modifier : modifier < 0 ? String(modifier) : '';
      const receipt = {
        total,
        rolls,
        modifier,
        sides,
        count,
        notation: count + 'd' + sides + modStr,
        rolledAt: new Date().toISOString(),
      };
      diceResults['lastRoll'] = receipt;
      return receipt;
    };
    ctx.notify = (message) => {
      if (typeof message === 'string' && message.trim()) {
        uiEffects.push({ type: 'notify', message: message.trim().slice(0, 400) });
      }
    };
    ctx.askAux = async (request) => {
      const resJson = await __uimoriHostAskAux(JSON.stringify(request ?? {}));
      return JSON.parse(resJson);
    };
  }

  if (hookName === 'onAction') {
    ctx.action = Object.freeze(payload.action ?? { name: '' });
    ctx.selectOpening = (openingId) => {
      openingOp = {
        type: 'selectOpening',
        openingId: openingId === null || openingId === undefined || String(openingId).trim() === '' ? null : String(openingId).trim(),
      };
    };
    ctx.randomOpening = (filter) => {
      const f = filter && typeof filter === 'object' ? filter : {};
      const hidden =
        f.hidden === 'all' || f.hidden === 'only' || f.hidden === 'exclude' ? f.hidden : undefined;
      openingOp = {
        type: 'randomOpening',
        ...(typeof f.language === 'string' && f.language.trim() ? { language: f.language.trim() } : {}),
        ...(typeof f.group === 'string' && f.group.trim() ? { group: f.group.trim() } : {}),
        ...(f.excludeCurrent !== undefined ? { excludeCurrent: Boolean(f.excludeCurrent) } : {}),
        ...(hidden ? { hidden } : {}),
      };
    };
    ctx.openDock = (tag) => {
      if (typeof tag === 'string' && tag.trim()) uiEffects.push({ type: 'openDock', tag: tag.trim() });
    };
    ctx.closeDock = (tag) => {
      uiEffects.push({ type: 'closeDock', ...(typeof tag === 'string' && tag.trim() ? { tag: tag.trim() } : {}) });
    };
    ctx.toggleDock = (tag) => {
      if (typeof tag === 'string' && tag.trim()) uiEffects.push({ type: 'toggleDock', tag: tag.trim() });
    };
    ctx.openModal = (modalId) => {
      if (typeof modalId === 'string' && modalId.trim()) uiEffects.push({ type: 'openModal', modalId: modalId.trim() });
    };
    ctx.closeModal = (modalId) => {
      uiEffects.push({ type: 'closeModal', ...(typeof modalId === 'string' && modalId.trim() ? { modalId: modalId.trim() } : {}) });
    };
    ctx.switchTab = (tabId, group) => {
      if (typeof tabId === 'string' && tabId.trim()) {
        uiEffects.push({ type: 'switchTab', tabId: tabId.trim(), ...(typeof group === 'string' && group.trim() ? { group: group.trim() } : {}) });
      }
    };
    ctx.openPanel = (panel) => {
      if (panel === 'directing' || panel === 'controls' || panel === 'narrative') {
        uiEffects.push({ type: 'openPanel', panel });
      }
    };
    ctx.prefillComposer = (text, mode) => {
      if (typeof text === 'string' && text.trim()) {
        uiEffects.push({ type: 'prefillComposer', text, mode: mode === 'insert' ? 'insert' : 'replace' });
      }
    };
  }

  if (hookName === 'onTurnCommitted') {
    ctx.trigger = payload.trigger === 'edit' ? 'edit' : 'commit';
    ctx.turn = Object.freeze(payload.turn ?? { sourceId: '', parentRevision: null, requestText: '', text: '', turnNumber: 0, isOpening: false });
    ctx.recentTurns = Object.freeze(Array.isArray(payload.recentTurns) ? payload.recentTurns : []);
    ctx.writebackApplied = Boolean(payload.writebackApplied);
  }

  const returnValue = await fn(ctx);

  return JSON.stringify({
    hasHook: true,
    returnValue: returnValue === undefined ? null : returnValue,
    finalState: state,
    controlOps,
    outfitOps,
    bgmSet,
    bgmValue,
    openingOp,
    uiEffects,
    diceResults,
  });
}
`;
}

function buildInspectSource(entryId: string): string {
  const safeEntry = JSON.stringify(entryId);
  return `
import * as __workModule from ${safeEntry};
export function __inspect() {
  const names = new Set(Object.keys(__workModule));
  if (__workModule.default && typeof __workModule.default === 'object') {
    for (const key of Object.keys(__workModule.default)) {
      if (typeof __workModule.default[key] === 'function') names.add(key);
    }
  }
  const exportsList = [...names].filter((k) => k !== 'default').sort();
  const hooks = [];
  for (const h of ['onAction', 'onTurnCommitted', 'renderView', 'projectContext', 'renderOpening']) {
    if (
      typeof __workModule[h] === 'function' ||
      (__workModule.default && typeof __workModule.default[h] === 'function')
    ) {
      hooks.push(h);
    }
  }
  return JSON.stringify({ hooks, exports: exportsList });
}
`;
}

export type WorkScriptBootstrapEnvelope = {
  hasHook: boolean;
  returnValue?: unknown;
  finalState?: Record<string, unknown>;
  controlOps?: {
    type: 'setControl' | 'toggleControl';
    fieldId: string;
    value?: unknown;
  }[];
  outfitOps?: { entity: string; outfit: string | null }[];
  bgmSet?: boolean;
  bgmValue?: string | null;
  openingOp?:
    | { type: 'selectOpening'; openingId: string | null }
    | {
        type: 'randomOpening';
        language?: string;
        group?: string;
        excludeCurrent?: boolean;
        hidden?: 'all' | 'only' | 'exclude';
      }
    | null;
  uiEffects?: unknown[];
  diceResults?: Record<string, unknown>;
};

type SandboxConsoleSink = {
  logs: string[];
  maxLogs: number;
};

function attachSandboxConsoleSink(vm: QuickJSContext, sink: SandboxConsoleSink): void {
  const consoleObj = vm.newObject();
  const appendLog = (
    prefix: string,
    args: Parameters<Parameters<QuickJSContext['newFunction']>[1]>
  ) => {
    if (sink.logs.length >= sink.maxLogs) return;
    const parts: string[] = [];
    for (const arg of args) {
      try {
        const dumped = vm.dump(arg);
        parts.push(typeof dumped === 'string' ? dumped : JSON.stringify(dumped));
      } catch {
        parts.push('[unserializable]');
      }
    }
    const line = `${prefix}${parts.join(' ')}`.slice(0, NATIVE_WORK_SCRIPT_MAX_LOG_LINE_CHARS);
    sink.logs.push(line);
  };
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    const fn = vm.newFunction(level, (...args) => {
      appendLog(level === 'log' ? '' : `[${level}] `, args);
      return vm.undefined;
    });
    vm.setProp(consoleObj, level, fn);
    fn.dispose();
  }
  vm.setProp(vm.global, 'console', consoleObj);
  consoleObj.dispose();
}

function attachSandboxConsole(vm: QuickJSContext, logs: string[], maxLogs: number): void {
  attachSandboxConsoleSink(vm, { logs, maxLogs });
}

type ActiveWarmRenderSession = {
  digest: string;
  entry: string;
  memoryLimitBytes: number;
  maxStackSizeBytes: number;
  rt: QuickJSRuntime;
  vm: QuickJSContext;
  runFn: QuickJSHandle;
  consoleSink: SandboxConsoleSink;
  interruptState: {
    deadline: number;
    timedOut: boolean;
  };
  invocationCount: number;
};

/**
 * Dedicated warm `renderView` session helper that compiles and evaluates the ESM module
 * graph once per `(bundle.digest, entry)` pair and reuses the QuickJS-NG runtime across
 * renders. Resets CPU interrupt deadline, console capture, and pending microtasks on every
 * call, and disposes/recreates the runtime on digest/entry change, error, timeout, OOM, or
 * after a bounded invocation cap.
 */
export class QuickJsWarmRenderViewSession {
  private readonly getQuickJs: () => Promise<QuickJSWASMModule>;
  private readonly maxInvocations: number;
  private activeSession: ActiveWarmRenderSession | null = null;
  private generation = 0;
  private tail: Promise<void> = Promise.resolve();

  constructor(
    getQuickJs: () => Promise<QuickJSWASMModule>,
    options: WarmRenderViewSessionOptions = {}
  ) {
    this.getQuickJs = getQuickJs;
    this.maxInvocations = Math.max(
      1,
      Math.floor(options.maxInvocations ?? NATIVE_WORK_SCRIPT_WARM_RENDER_MAX_INVOCATIONS)
    );
  }

  get activeDigest(): string | null {
    return this.activeSession?.digest ?? null;
  }

  get activeEntry(): string | null {
    return this.activeSession?.entry ?? null;
  }

  get invocationCount(): number {
    return this.activeSession?.invocationCount ?? 0;
  }

  get runtimeGeneration(): number {
    return this.generation;
  }

  dispose(): void {
    const session = this.activeSession;
    this.activeSession = null;
    if (!session) return;
    try {
      if (session.runFn.alive) session.runFn.dispose();
    } catch {}
    try {
      session.vm.dispose();
    } catch {}
    try {
      session.rt.dispose();
    } catch {}
  }

  renderView<TResult = WorkScriptBootstrapEnvelope>(
    request: WarmRenderViewRequest
  ): Promise<WorkScriptEvalOutcome<TResult>> {
    const run = this.tail.then(() => this.renderViewSerial<TResult>(request));
    this.tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async renderViewSerial<TResult = WorkScriptBootstrapEnvelope>(
    request: WarmRenderViewRequest
  ): Promise<WorkScriptEvalOutcome<TResult>> {
    const started = Date.now();
    const logs: string[] = [];
    const maxLogs = request.limits?.maxLogs ?? NATIVE_WORK_SCRIPT_MAX_LOGS;
    const timeoutMs = request.limits?.timeoutMs ?? NATIVE_WORK_SCRIPT_TIMEOUTS_MS.renderView;
    const memoryLimitBytes =
      request.limits?.memoryLimitBytes ?? NATIVE_WORK_SCRIPT_DEFAULT_MEMORY_BYTES;
    const maxStackSizeBytes =
      request.limits?.maxStackSizeBytes ?? NATIVE_WORK_SCRIPT_DEFAULT_STACK_BYTES;

    const needsNewSession =
      !this.activeSession ||
      this.activeSession.digest !== request.digest ||
      this.activeSession.entry !== request.entry ||
      this.activeSession.memoryLimitBytes !== memoryLimitBytes ||
      this.activeSession.maxStackSizeBytes !== maxStackSizeBytes ||
      this.activeSession.invocationCount >= this.maxInvocations;

    if (needsNewSession) {
      this.dispose();
      const initOutcome = await this.createSession(
        request,
        logs,
        maxLogs,
        timeoutMs,
        memoryLimitBytes,
        maxStackSizeBytes,
        started
      );
      if (initOutcome) return initOutcome as WorkScriptEvalOutcome<TResult>;
    }

    const session = this.activeSession;
    if (!session) {
      return {
        ok: false,
        code: 'SCRIPT_RUNTIME_ERROR',
        message: 'Warm renderView session failed to initialize.',
        logs,
        elapsedMs: Date.now() - started,
      };
    }

    // Reset per-call console capture and CPU interrupt deadline.
    session.consoleSink.logs = logs;
    session.consoleSink.maxLogs = maxLogs;
    session.interruptState.timedOut = false;
    session.interruptState.deadline = Date.now() + timeoutMs;

    const { rt, vm, runFn } = session;
    try {
      // Drain any stale microtasks before invoking the hook.
      const preDrainErr = rt.executePendingJobs();
      if (preDrainErr.error) {
        const msg = formatDumpedError(vm.dump(preDrainErr.error));
        preDrainErr.error.dispose();
        const timedOut = session.interruptState.timedOut;
        this.dispose();
        return {
          ok: false,
          code: classifyQuickJsError(msg, timedOut),
          message: msg,
          logs,
          elapsedMs: Date.now() - started,
        };
      }

      const payloadHandle = vm.newString(JSON.stringify(request.payload));
      const callRes = vm.callFunction(runFn, vm.undefined, payloadHandle);
      payloadHandle.dispose();

      if (callRes.error) {
        const msg = formatDumpedError(vm.dump(callRes.error));
        callRes.error.dispose();
        const timedOut = session.interruptState.timedOut;
        this.dispose();
        return {
          ok: false,
          code: classifyQuickJsError(msg, timedOut),
          message: msg,
          logs,
          elapsedMs: Date.now() - started,
        };
      }

      const promiseHandle = callRes.value;
      const settledPromise = vm.resolvePromise(promiseHandle);
      promiseHandle.dispose();

      let settled = false;
      const markedSettled = settledPromise.finally(() => {
        settled = true;
      });

      const drainErr = rt.executePendingJobs();
      if (drainErr.error) {
        const msg = formatDumpedError(vm.dump(drainErr.error));
        drainErr.error.dispose();
        const timedOut = session.interruptState.timedOut;
        this.dispose();
        return {
          ok: false,
          code: classifyQuickJsError(msg, timedOut),
          message: msg,
          logs,
          elapsedMs: Date.now() - started,
        };
      }

      await Promise.resolve();
      if (!settled) {
        session.interruptState.timedOut = true;
        this.dispose();
        return {
          ok: false,
          code: 'SCRIPT_TIMEOUT',
          message: 'Script returned an unresolved promise with no pending host operation.',
          logs,
          elapsedMs: Date.now() - started,
        };
      }

      const resolved = await markedSettled;
      if (resolved.error) {
        const msg = formatDumpedError(vm.dump(resolved.error));
        resolved.error.dispose();
        const timedOut = session.interruptState.timedOut;
        this.dispose();
        return {
          ok: false,
          code: classifyQuickJsError(msg, timedOut),
          message: msg,
          logs,
          elapsedMs: Date.now() - started,
        };
      }

      const resultJson = vm.getString(resolved.value);
      resolved.value.dispose();

      // Drain any trailing microtasks scheduled after resolution so the queue stays clean.
      const postDrainErr = rt.executePendingJobs();
      if (postDrainErr.error) {
        const msg = formatDumpedError(vm.dump(postDrainErr.error));
        postDrainErr.error.dispose();
        const timedOut = session.interruptState.timedOut;
        this.dispose();
        return {
          ok: false,
          code: classifyQuickJsError(msg, timedOut),
          message: msg,
          logs,
          elapsedMs: Date.now() - started,
        };
      }

      const envelope = JSON.parse(resultJson) as WorkScriptBootstrapEnvelope;
      session.invocationCount += 1;
      if (session.invocationCount >= this.maxInvocations) {
        this.dispose();
      }
      return {
        ok: true,
        hasHook: envelope.hasHook,
        result: envelope as unknown as TResult,
        logs,
        elapsedMs: Date.now() - started,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const timedOut = session.interruptState.timedOut;
      this.dispose();
      return {
        ok: false,
        code: classifyQuickJsError(msg, timedOut),
        message: msg,
        logs,
        elapsedMs: Date.now() - started,
      };
    } finally {
      session.interruptState.deadline = Number.POSITIVE_INFINITY;
    }
  }

  private async createSession(
    request: WarmRenderViewRequest,
    logs: string[],
    maxLogs: number,
    timeoutMs: number,
    memoryLimitBytes: number,
    maxStackSizeBytes: number,
    started: number
  ): Promise<WorkScriptEvalOutcome<never> | null> {
    const moduleMap = new Map<string, string>();
    for (const m of request.modules) moduleMap.set(m.id, m.js);
    if (!moduleMap.has(request.entry)) {
      return {
        ok: false,
        code: 'SCRIPT_MODULE_ERROR',
        message: `Entry module "${request.entry}" not found.`,
        logs,
        elapsedMs: Date.now() - started,
      };
    }

    const QuickJS = await this.getQuickJs();
    const rt: QuickJSRuntime = QuickJS.newRuntime();
    const interruptState = {
      deadline: Date.now() + timeoutMs,
      timedOut: false,
    };

    rt.setMemoryLimit(memoryLimitBytes);
    rt.setMaxStackSize(maxStackSizeBytes);
    rt.setInterruptHandler(() => {
      if (Date.now() >= interruptState.deadline) {
        interruptState.timedOut = true;
        return true;
      }
      return false;
    });

    const knownIds = new Set(moduleMap.keys());
    rt.setModuleLoader(
      (name) => {
        const src = moduleMap.get(name);
        if (src === undefined) return { error: new Error(`MODULE_NOT_FOUND: ${name}`) };
        return src;
      },
      (base, req) => {
        const normalized = normalizeModulePath(base, req, knownIds);
        if (!normalized) return { error: new Error(`MODULE_NOT_FOUND: ${req}`) };
        return normalized;
      }
    );

    const vm = rt.newContext();
    let runFn: QuickJSHandle | null = null;
    try {
      const consoleSink: SandboxConsoleSink = { logs, maxLogs };
      attachSandboxConsoleSink(vm, consoleSink);

      const bootstrapRes = vm.evalCode(
        buildBootstrapSource(request.entry, 'renderView'),
        INTERNAL_BOOTSTRAP_ID,
        { type: 'module' }
      );
      if (bootstrapRes.error) {
        const msg = formatDumpedError(vm.dump(bootstrapRes.error));
        bootstrapRes.error.dispose();
        throw new Error(msg);
      }
      const ns = bootstrapRes.value;
      runFn = vm.getProp(ns, '__run');
      ns.dispose();

      // Drain any module top-level microtasks during initialization.
      const initDrainErr = rt.executePendingJobs();
      if (initDrainErr.error) {
        const msg = formatDumpedError(vm.dump(initDrainErr.error));
        initDrainErr.error.dispose();
        throw new Error(msg);
      }

      interruptState.deadline = Number.POSITIVE_INFINITY;
      this.generation += 1;
      this.activeSession = {
        digest: request.digest,
        entry: request.entry,
        memoryLimitBytes,
        maxStackSizeBytes,
        rt,
        vm,
        runFn,
        consoleSink,
        interruptState,
        invocationCount: 0,
      };
      return null;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      try {
        if (runFn?.alive) runFn.dispose();
      } catch {}
      try {
        vm.dispose();
      } catch {}
      try {
        rt.dispose();
      } catch {}
      return {
        ok: false,
        code: classifyQuickJsError(msg, interruptState.timedOut),
        message: msg,
        logs,
        elapsedMs: Date.now() - started,
      };
    }
  }
}

export class QuickJsNgWorkScriptEngine implements WorkScriptEngineAdapter {
  readonly id = 'quickjs-ng-wasm';
  private readonly loadModule: QuickJsModuleLoader;
  private modulePromise: Promise<QuickJSWASMModule> | null = null;

  constructor(loadModule: QuickJsModuleLoader) {
    this.loadModule = loadModule;
  }

  private getQuickJs(): Promise<QuickJSWASMModule> {
    if (!this.modulePromise) {
      this.modulePromise = this.loadModule().catch((err) => {
        this.modulePromise = null;
        throw err;
      });
    }
    return this.modulePromise;
  }

  createWarmRenderViewSession(
    options?: WarmRenderViewSessionOptions
  ): QuickJsWarmRenderViewSession {
    return new QuickJsWarmRenderViewSession(() => this.getQuickJs(), options);
  }

  async inspectExports(
    modules: readonly CompiledWorkScriptModule[],
    entry: string,
    limits: WorkScriptLimits = {}
  ): Promise<WorkScriptExportInspection> {
    const started = Date.now();
    const logs: string[] = [];
    const maxLogs = limits.maxLogs ?? NATIVE_WORK_SCRIPT_MAX_LOGS;
    const timeoutMs = limits.timeoutMs ?? 2_000;
    const memoryLimitBytes = limits.memoryLimitBytes ?? NATIVE_WORK_SCRIPT_DEFAULT_MEMORY_BYTES;
    const maxStackSizeBytes = limits.maxStackSizeBytes ?? NATIVE_WORK_SCRIPT_DEFAULT_STACK_BYTES;

    const moduleMap = new Map<string, string>();
    for (const m of modules) moduleMap.set(m.id, m.js);
    if (!moduleMap.has(entry)) {
      return {
        ok: false,
        code: 'SCRIPT_MODULE_ERROR',
        message: `Entry module "${entry}" not found.`,
        logs,
        elapsedMs: Date.now() - started,
      };
    }

    const QuickJS = await this.getQuickJs();
    const rt = QuickJS.newRuntime();
    let timedOut = false;
    const deadline = Date.now() + timeoutMs;
    rt.setMemoryLimit(memoryLimitBytes);
    rt.setMaxStackSize(maxStackSizeBytes);
    rt.setInterruptHandler(() => {
      if (Date.now() >= deadline) {
        timedOut = true;
        return true;
      }
      return false;
    });
    const knownIds = new Set(moduleMap.keys());
    rt.setModuleLoader(
      (name) => {
        const src = moduleMap.get(name);
        if (src === undefined) return { error: new Error(`MODULE_NOT_FOUND: ${name}`) };
        return src;
      },
      (base, req) => {
        const normalized = normalizeModulePath(base, req, knownIds);
        if (!normalized) return { error: new Error(`MODULE_NOT_FOUND: ${req}`) };
        return normalized;
      }
    );

    const vm = rt.newContext();
    try {
      attachSandboxConsole(vm, logs, maxLogs);
      const evalRes = vm.evalCode(buildInspectSource(entry), INTERNAL_INSPECT_ID, {
        type: 'module',
      });
      if (evalRes.error) {
        const msg = formatDumpedError(vm.dump(evalRes.error));
        evalRes.error.dispose();
        return {
          ok: false,
          code: classifyQuickJsError(msg, timedOut),
          message: msg,
          logs,
          elapsedMs: Date.now() - started,
        };
      }
      const ns = evalRes.value;
      const fn = vm.getProp(ns, '__inspect');
      const callRes = vm.callFunction(fn, vm.undefined);
      fn.dispose();
      ns.dispose();
      if (callRes.error) {
        const msg = formatDumpedError(vm.dump(callRes.error));
        callRes.error.dispose();
        return {
          ok: false,
          code: classifyQuickJsError(msg, timedOut),
          message: msg,
          logs,
          elapsedMs: Date.now() - started,
        };
      }
      const rawJson = vm.getString(callRes.value);
      callRes.value.dispose();
      const parsed = JSON.parse(rawJson) as { hooks: string[]; exports: string[] };
      const hooks = parsed.hooks.filter((h): h is WorkScriptHookName => HOOK_NAME_SET.has(h));
      return {
        ok: true,
        hooks,
        exports: parsed.exports,
        logs,
        elapsedMs: Date.now() - started,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        code: classifyQuickJsError(msg, timedOut),
        message: msg,
        logs,
        elapsedMs: Date.now() - started,
      };
    } finally {
      try {
        vm.dispose();
      } catch {}
      try {
        rt.dispose();
      } catch {}
    }
  }

  async evaluateHook<TResult = WorkScriptBootstrapEnvelope>(
    request: WorkScriptEvalRequest
  ): Promise<WorkScriptEvalOutcome<TResult>> {
    const started = Date.now();
    const logs: string[] = [];
    const maxLogs = request.limits?.maxLogs ?? NATIVE_WORK_SCRIPT_MAX_LOGS;
    const cpuBudgetMs = request.limits?.timeoutMs ?? 5_000;
    const memoryLimitBytes =
      request.limits?.memoryLimitBytes ?? NATIVE_WORK_SCRIPT_DEFAULT_MEMORY_BYTES;
    const maxStackSizeBytes =
      request.limits?.maxStackSizeBytes ?? NATIVE_WORK_SCRIPT_DEFAULT_STACK_BYTES;

    const moduleMap = new Map<string, string>();
    for (const m of request.modules) moduleMap.set(m.id, m.js);
    if (!moduleMap.has(request.entry)) {
      return {
        ok: false,
        code: 'SCRIPT_MODULE_ERROR',
        message: `Entry module "${request.entry}" not found.`,
        logs,
        elapsedMs: Date.now() - started,
      };
    }

    const QuickJS = await this.getQuickJs();
    const rt: QuickJSRuntime = QuickJS.newRuntime();
    let timedOut = false;
    let disposed = false;
    let activeCpuStart = Date.now();
    let accumulatedCpuMs = 0;
    let pausedForAsync = false;

    let waitingForHost = false;
    const pauseCpuTimer = () => {
      if (!pausedForAsync) {
        accumulatedCpuMs += Math.max(0, Date.now() - activeCpuStart);
        pausedForAsync = true;
      }
    };
    const resumeCpuTimer = () => {
      if (pausedForAsync) {
        activeCpuStart = Date.now();
        pausedForAsync = false;
      }
    };

    rt.setMemoryLimit(memoryLimitBytes);
    rt.setMaxStackSize(maxStackSizeBytes);
    rt.setInterruptHandler(() => {
      if (pausedForAsync) return false;
      const used = accumulatedCpuMs + Math.max(0, Date.now() - activeCpuStart);
      if (used >= cpuBudgetMs) {
        timedOut = true;
        return true;
      }
      return false;
    });

    const knownIds = new Set(moduleMap.keys());
    rt.setModuleLoader(
      (name) => {
        const src = moduleMap.get(name);
        if (src === undefined) return { error: new Error(`MODULE_NOT_FOUND: ${name}`) };
        return src;
      },
      (base, req) => {
        const normalized = normalizeModulePath(base, req, knownIds);
        if (!normalized) return { error: new Error(`MODULE_NOT_FOUND: ${req}`) };
        return normalized;
      }
    );

    const vm = rt.newContext();
    const hostAbort = new AbortController();
    const pendingDeferreds = new Set<QuickJSDeferredPromise>();
    try {
      attachSandboxConsole(vm, logs, maxLogs);

      // Host CSPRNG die roller
      const rollFn = vm.newFunction('__uimoriHostRollDie', (sidesHandle) => {
        const sides = Math.max(2, Math.min(1000, Math.floor(vm.getNumber(sidesHandle) || 20)));
        const rolled = request.host?.rollDie
          ? request.host.rollDie(sides)
          : Math.floor(Math.random() * sides) + 1;
        return vm.newNumber(rolled);
      });
      vm.setProp(vm.global, '__uimoriHostRollDie', rollFn);
      rollFn.dispose();

      // Host async aux LLM bridge (native QuickJS Promise — zero Asyncify needed!)
      const pendingHostPromises: Promise<void>[] = [];
      let pendingHostError: string | null = null;
      const drainJobs = () => {
        const jobErr = rt.executePendingJobs();
        if (jobErr.error) {
          const msg = formatDumpedError(vm.dump(jobErr.error));
          jobErr.error.dispose();
          return msg;
        }
        return null;
      };
      const auxFn = vm.newFunction('__uimoriHostAskAux', (reqJsonHandle) => {
        const reqJson = vm.getString(reqJsonHandle);
        const deferred = vm.newPromise();
        pendingDeferreds.add(deferred);
        deferred.settled.finally(() => {
          pendingDeferreds.delete(deferred);
        });
        if (!request.host?.askAux) {
          const unavailable = vm.newString(
            JSON.stringify({ ok: false, error: 'SCRIPT_AUX_UNAVAILABLE' })
          );
          deferred.resolve(unavailable);
          unavailable.dispose();
          deferred.settled.then(() => {
            if (!disposed) {
              const err = drainJobs();
              if (err && pendingHostError === null) pendingHostError = err;
            }
          });
          return deferred.handle;
        }
        let parsedReq: WorkScriptAuxRequest = {};
        try {
          parsedReq = JSON.parse(reqJson) as WorkScriptAuxRequest;
        } catch {}
        const finishHostCall = (payload: unknown) => {
          if (disposed) return;
          resumeCpuTimer();
          const handle = vm.newString(JSON.stringify(payload));
          deferred.resolve(handle);
          handle.dispose();
          const err = drainJobs();
          if (err && pendingHostError === null) pendingHostError = err;
          if (waitingForHost) pauseCpuTimer();
        };
        const work = request.host
          .askAux(parsedReq, hostAbort.signal)
          .then((response) => finishHostCall(response))
          .catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            finishHostCall({ ok: false, error: msg });
          });
        pendingHostPromises.push(work);
        return deferred.handle;
      });
      vm.setProp(vm.global, '__uimoriHostAskAux', auxFn);
      auxFn.dispose();

      const bootstrapRes = vm.evalCode(
        buildBootstrapSource(request.entry, request.hook),
        INTERNAL_BOOTSTRAP_ID,
        { type: 'module' }
      );
      if (bootstrapRes.error) {
        const msg = formatDumpedError(vm.dump(bootstrapRes.error));
        bootstrapRes.error.dispose();
        return {
          ok: false,
          code: classifyQuickJsError(msg, timedOut),
          message: msg,
          logs,
          elapsedMs: Date.now() - started,
        };
      }
      const ns = bootstrapRes.value;
      const runFn = vm.getProp(ns, '__run');
      const payloadHandle = vm.newString(JSON.stringify(request.payload));
      const callRes = vm.callFunction(runFn, vm.undefined, payloadHandle);
      payloadHandle.dispose();
      runFn.dispose();
      ns.dispose();

      if (callRes.error) {
        const msg = formatDumpedError(vm.dump(callRes.error));
        callRes.error.dispose();
        return {
          ok: false,
          code: classifyQuickJsError(msg, timedOut),
          message: msg,
          logs,
          elapsedMs: Date.now() - started,
        };
      }

      // Drive pending microtasks and resolve top-level async __run() promise.
      const promiseHandle = callRes.value;
      const settledPromise = vm.resolvePromise(promiseHandle);
      promiseHandle.dispose();

      let settled = false;
      const markedSettled = settledPromise.finally(() => {
        settled = true;
      });

      const initialDrainErr = pendingHostError ?? drainJobs();
      if (initialDrainErr) {
        return {
          ok: false,
          code: classifyQuickJsError(initialDrainErr, timedOut),
          message: initialDrainErr,
          logs,
          elapsedMs: Date.now() - started,
        };
      }

      // Await any chained host async calls (e.g. multiple sequential `await ctx.askAux(...)`)
      // while guarding against dangling never-resolving promises (`new Promise(() => {})`).
      const wallDeadline =
        started + Math.max(cpuBudgetMs, request.host?.askAux ? 45_000 : cpuBudgetMs);
      let drainedCount = 0;
      while (!settled && drainedCount < pendingHostPromises.length) {
        const batch = pendingHostPromises.slice(drainedCount);
        drainedCount = pendingHostPromises.length;
        const remainingMs = Math.max(1, wallDeadline - Date.now());
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        waitingForHost = true;
        pauseCpuTimer();
        try {
          await Promise.race([
            Promise.allSettled(batch),
            new Promise<void>((resolve) => {
              timeoutTimer = setTimeout(resolve, remainingMs);
              timeoutTimer.unref?.();
            }),
          ]);
        } finally {
          if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
          waitingForHost = false;
          resumeCpuTimer();
        }
        if (Date.now() >= wallDeadline) {
          timedOut = true;
          hostAbort.abort();
          break;
        }
        const errAfterHost = pendingHostError ?? drainJobs();
        if (errAfterHost) {
          return {
            ok: false,
            code: classifyQuickJsError(errAfterHost, timedOut),
            message: errAfterHost,
            logs,
            elapsedMs: Date.now() - started,
          };
        }
      }

      // Let the microtask queue settle if the promise already resolved inside QuickJS.
      await Promise.resolve();
      if (pendingHostError) {
        return {
          ok: false,
          code: classifyQuickJsError(pendingHostError, timedOut),
          message: pendingHostError,
          logs,
          elapsedMs: Date.now() - started,
        };
      }
      if (!settled) {
        timedOut = true;
        hostAbort.abort();
        return {
          ok: false,
          code: 'SCRIPT_TIMEOUT',
          message: 'Script returned an unresolved promise with no pending host operation.',
          logs,
          elapsedMs: Date.now() - started,
        };
      }

      const resolved = await markedSettled;

      if (resolved.error) {
        const msg = formatDumpedError(vm.dump(resolved.error));
        resolved.error.dispose();
        return {
          ok: false,
          code: classifyQuickJsError(msg, timedOut),
          message: msg,
          logs,
          elapsedMs: Date.now() - started,
        };
      }

      const resultJson = vm.getString(resolved.value);
      resolved.value.dispose();
      const envelope = JSON.parse(resultJson) as WorkScriptBootstrapEnvelope;
      return {
        ok: true,
        hasHook: envelope.hasHook,
        result: envelope as unknown as TResult,
        logs,
        elapsedMs: Date.now() - started,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        code: classifyQuickJsError(msg, timedOut),
        message: msg,
        logs,
        elapsedMs: Date.now() - started,
      };
    } finally {
      disposed = true;
      hostAbort.abort();
      for (const deferred of pendingDeferreds) {
        try {
          if (deferred.alive) deferred.resolve();
        } catch {}
      }
      pendingDeferreds.clear();
      try {
        vm.dispose();
      } catch {}
      try {
        rt.dispose();
      } catch {}
    }
  }
}
