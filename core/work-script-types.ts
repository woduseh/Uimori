import type { CustomViewPlacement } from './custom-views.js';
import type { Json } from './transport.js';
import { ValidationError } from './validation-error.js';

export const WORK_SCRIPT_HOST_API_VERSION = 'host-v1' as const;
export type WorkScriptHostApiVersion = typeof WORK_SCRIPT_HOST_API_VERSION;

export const NATIVE_WORK_SCRIPT_LANGUAGES = ['js', 'ts'] as const;
export type NativeWorkScriptLanguage = (typeof NATIVE_WORK_SCRIPT_LANGUAGES)[number];

export const NATIVE_WORK_SCRIPT_HOOK_NAMES = [
  'onAction',
  'onTurnCommitted',
  'renderView',
  'projectContext',
  'renderOpening',
] as const;
export type WorkScriptHookName = (typeof NATIVE_WORK_SCRIPT_HOOK_NAMES)[number];

export const NATIVE_WORK_MAX_SCRIPT_MODULES = 64;
export const NATIVE_WORK_MAX_SCRIPT_MODULE_CHARS = 2_000_000;
export const NATIVE_WORK_MAX_SCRIPT_TOTAL_CHARS = 4_000_000;
export const NATIVE_WORK_SCRIPT_AUX_DEFAULT_MAX_CALLS = 2;
export const NATIVE_WORK_SCRIPT_AUX_HARD_MAX_CALLS = 6;
export const NATIVE_WORK_SCRIPT_AUX_DEFAULT_MAX_OUTPUT_TOKENS = 1_024;
export const NATIVE_WORK_SCRIPT_AUX_HARD_MAX_OUTPUT_TOKENS = 65_536;
export const NATIVE_WORK_SCRIPT_DEFAULT_MEMORY_BYTES = 64 * 1024 * 1024;
export const NATIVE_WORK_SCRIPT_DEFAULT_STACK_BYTES = 1 * 1024 * 1024;
export const NATIVE_WORK_SCRIPT_MAX_PROJECT_CONTEXT_CHARS = 16_000;
export const NATIVE_WORK_SCRIPT_MAX_RENDER_VIEW_CHARS = 512_000;
export const NATIVE_WORK_SCRIPT_MAX_RENDER_VIEW_CSS_CHARS = 100_000;
export const NATIVE_WORK_SCRIPT_MAX_LOGS = 50;
export const NATIVE_WORK_SCRIPT_MAX_LOG_LINE_CHARS = 500;

export const NATIVE_WORK_SCRIPT_TIMEOUTS_MS = {
  renderView: 1_500,
  projectContext: 3_000,
  renderOpening: 3_000,
  onAction: 5_000,
  onActionAux: 45_000,
  onTurnCommitted: 5_000,
  onTurnCommittedAux: 45_000,
} as const;

export const SCRIPT_MODULE_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_./-]{0,119}\.(?:js|mjs|ts|mts)$/u;

export type NativeWorkScriptModule = {
  id: string;
  source: string;
  language?: NativeWorkScriptLanguage;
};

export type NativeWorkScriptAuxPolicy = {
  enabled?: boolean;
  maxCallsPerHook?: number;
  maxOutputTokens?: number;
};

export type NativeWorkScripts = {
  entry?: string;
  modules: NativeWorkScriptModule[];
  aux?: NativeWorkScriptAuxPolicy;
};

export type CompiledWorkScriptModule = {
  id: string;
  js: string;
};

export type ReaderWorkScriptBundle = {
  digest: string;
  entry: string;
  modules: CompiledWorkScriptModule[];
  hooks: WorkScriptHookName[];
  auxEnabled: boolean;
};

export type WorkScriptLimits = {
  memoryLimitBytes?: number;
  maxStackSizeBytes?: number;
  timeoutMs?: number;
  maxLogs?: number;
};

export type WorkScriptOpeningSummary = {
  id: string;
  title: string;
  routeId?: string;
  language?: string;
  group?: string;
  summary?: string;
  tags?: string[];
  recommended?: boolean;
  coverUrl?: string;
  hidden?: boolean;
};

export type WorkScriptMeta = {
  hostApi?: WorkScriptHostApiVersion;
  chatId?: string;
  sourceId?: string | null;
  canChangeOpening: boolean;
  openingId: string | null;
  openingTitle: string | null;
  userName: string;
  sceneCount: number;
  turnNumber: number;
  bgm: string | null;
  openings: WorkScriptOpeningSummary[];
};

export type WorkScriptImageEntry = {
  id: string;
  title: string;
  url: string;
  role?: string;
  entitySlug?: string;
  expression?: string;
  outfitId?: string;
  event?: string;
  tags?: string[];
  aliases?: string[];
};

export type WorkScriptEntitySummary = {
  id: string;
  slug: string;
  kind: string;
  name: string;
  aliases: string[];
  outfits?: { id: string; name: string }[];
};

export type WorkScriptAudioSummary = {
  tracks: {
    id: string;
    kind: 'bgm' | 'sfx';
    title: string;
    subtitle?: string;
    aliases?: string[];
    tags?: string[];
  }[];
  themes: Record<string, { label: string; trackIds: string[] }>;
};

export type WorkScriptUiEffect =
  | { type: 'playSfx'; track: string }
  | { type: 'playBgm'; track: string | null; persist?: boolean }
  | { type: 'openDock'; tag: string }
  | { type: 'closeDock'; tag?: string }
  | { type: 'toggleDock'; tag: string }
  | { type: 'openModal'; modalId: string }
  | { type: 'closeModal'; modalId?: string }
  | { type: 'switchTab'; group?: string; tabId: string }
  | { type: 'openPanel'; panel: 'directing' | 'controls' | 'narrative' }
  | { type: 'prefillComposer'; text: string; mode?: 'insert' | 'replace' }
  | { type: 'notify'; message: string };

export type WorkScriptAuxMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string;
};

export type WorkScriptAuxRequest = {
  system?: string;
  prompt?: string;
  messages?: WorkScriptAuxMessage[];
  format?: 'text' | 'json';
  maxOutputTokens?: number;
  temperature?: number;
};

export type WorkScriptAuxResponse =
  | {
      ok: true;
      text: string;
      json?: Json;
      usage: {
        inputTokens: number | null;
        outputTokens: number | null;
        costUsd: number | null;
      };
    }
  | {
      ok: false;
      error: string;
    };

export type WorkScriptEvalHost = {
  rollDie?: (sides: number) => number;
  askAux?: (request: WorkScriptAuxRequest, signal?: AbortSignal) => Promise<WorkScriptAuxResponse>;
};

export type WorkScriptEvalRequest = {
  modules: readonly CompiledWorkScriptModule[];
  entry: string;
  hook: WorkScriptHookName;
  payload: Record<string, unknown>;
  limits?: WorkScriptLimits;
  host?: WorkScriptEvalHost;
};

export type WorkScriptEvalOutcome<TResult = unknown> =
  | {
      ok: true;
      hasHook: boolean;
      result: TResult | undefined;
      logs: string[];
      elapsedMs: number;
    }
  | {
      ok: false;
      code:
        | 'SCRIPT_TIMEOUT'
        | 'SCRIPT_MEMORY_LIMIT'
        | 'SCRIPT_SYNTAX_ERROR'
        | 'SCRIPT_RUNTIME_ERROR'
        | 'SCRIPT_MODULE_ERROR';
      message: string;
      logs: string[];
      elapsedMs: number;
    };

export type WorkScriptExportInspection =
  | {
      ok: true;
      hooks: WorkScriptHookName[];
      exports: string[];
      logs: string[];
      elapsedMs: number;
    }
  | {
      ok: false;
      code:
        | 'SCRIPT_TIMEOUT'
        | 'SCRIPT_MEMORY_LIMIT'
        | 'SCRIPT_SYNTAX_ERROR'
        | 'SCRIPT_RUNTIME_ERROR'
        | 'SCRIPT_MODULE_ERROR';
      message: string;
      logs: string[];
      elapsedMs: number;
    };

export interface WorkScriptEngineAdapter {
  readonly id: string;
  evaluateHook<TResult = unknown>(
    request: WorkScriptEvalRequest
  ): Promise<WorkScriptEvalOutcome<TResult>>;
  inspectExports(
    modules: readonly CompiledWorkScriptModule[],
    entry: string,
    limits?: WorkScriptLimits
  ): Promise<WorkScriptExportInspection>;
}

export type WorkScriptRecentScene = {
  sourceId: string;
  text: string;
};

export type ScriptRenderViewPayload = {
  tag: string;
  placement: CustomViewPlacement;
  props: Record<string, string>;
  slots: Record<string, string>;
  state: Record<string, unknown>;
  controls: Record<string, unknown>;
  meta: WorkScriptMeta;
  work: { id: string; title: string; openingIds: string[]; openings: WorkScriptOpeningSummary[] };
  imageAliases: Record<string, string>;
  images: WorkScriptImageEntry[];
  audio: WorkScriptAudioSummary;
  entities: WorkScriptEntitySummary[];
  sceneText?: string;
  recentScenes?: WorkScriptRecentScene[];
};

const FORBIDDEN_SEGMENTS = new Set(['.', '..', '__proto__', 'constructor', 'prototype']);

function failScript(reason: string): never {
  throw new ValidationError(400, 'NATIVE_WORK_INVALID', reason);
}

export function isValidScriptModuleId(id: string): boolean {
  if (!SCRIPT_MODULE_ID_PATTERN.test(id)) return false;
  if (id.includes('//') || id.includes('\\')) return false;
  const segments = id.split('/');
  return segments.every((seg) => seg.length > 0 && !FORBIDDEN_SEGMENTS.has(seg));
}

export function inferScriptLanguage(
  moduleId: string,
  explicit?: NativeWorkScriptLanguage
): NativeWorkScriptLanguage {
  if (explicit === 'js' || explicit === 'ts') return explicit;
  return /\.(?:ts|mts)$/iu.test(moduleId) ? 'ts' : 'js';
}

export function resolveScriptEntryId(
  scripts: Pick<NativeWorkScripts, 'entry' | 'modules'>
): string {
  if (scripts.entry && scripts.modules.some((m) => m.id === scripts.entry)) {
    return scripts.entry;
  }
  const mainMod = scripts.modules.find((m) => /^main\.(?:js|mjs|ts|mts)$/iu.test(m.id));
  return mainMod?.id ?? scripts.modules[0]?.id ?? 'main.js';
}

export function validateNativeWorkScripts(value: unknown): NativeWorkScripts | undefined {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    failScript('NATIVE_WORK_SCRIPTS_OBJECT');
  }
  const raw = value as Record<string, unknown>;
  const allowed = ['entry', 'modules', 'aux'];
  if (Reflect.ownKeys(raw).some((k) => typeof k !== 'string' || !allowed.includes(k))) {
    failScript('NATIVE_WORK_SCRIPTS_FIELDS');
  }
  if (!Array.isArray(raw.modules) || raw.modules.length > NATIVE_WORK_MAX_SCRIPT_MODULES) {
    failScript('NATIVE_WORK_SCRIPTS_MODULES');
  }
  if (raw.modules.length === 0) return undefined;

  const seenIds = new Set<string>();
  let totalChars = 0;
  const modules: NativeWorkScriptModule[] = raw.modules.map((item) => {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(item))
    ) {
      failScript('NATIVE_WORK_SCRIPT_MODULE_OBJECT');
    }
    const mod = item as Record<string, unknown>;
    const modAllowed = ['id', 'source', 'language'];
    if (Reflect.ownKeys(mod).some((k) => typeof k !== 'string' || !modAllowed.includes(k))) {
      failScript('NATIVE_WORK_SCRIPT_MODULE_FIELDS');
    }
    if (typeof mod.id !== 'string' || !isValidScriptModuleId(mod.id)) {
      failScript('NATIVE_WORK_SCRIPT_MODULE_ID');
    }
    const lowerId = mod.id.toLowerCase();
    if (seenIds.has(lowerId)) {
      failScript('NATIVE_WORK_SCRIPT_MODULE_DUPLICATE_ID');
    }
    seenIds.add(lowerId);
    if (typeof mod.source !== 'string' || mod.source.length > NATIVE_WORK_MAX_SCRIPT_MODULE_CHARS) {
      failScript('NATIVE_WORK_SCRIPT_MODULE_SOURCE');
    }
    totalChars += mod.source.length;
    if (totalChars > NATIVE_WORK_MAX_SCRIPT_TOTAL_CHARS) {
      failScript('NATIVE_WORK_SCRIPT_TOTAL_SIZE');
    }
    let language: NativeWorkScriptLanguage | undefined;
    if (mod.language !== undefined) {
      if (mod.language !== 'js' && mod.language !== 'ts') {
        failScript('NATIVE_WORK_SCRIPT_MODULE_LANGUAGE');
      }
      language = mod.language;
    }
    return {
      id: mod.id,
      source: mod.source,
      ...(language !== undefined ? { language } : {}),
    };
  });

  let entry: string | undefined;
  if (raw.entry !== undefined) {
    if (typeof raw.entry !== 'string' || !modules.some((m) => m.id === raw.entry)) {
      failScript('NATIVE_WORK_SCRIPTS_ENTRY');
    }
    entry = raw.entry;
  }

  let aux: NativeWorkScriptAuxPolicy | undefined;
  if (raw.aux !== undefined) {
    if (
      !raw.aux ||
      typeof raw.aux !== 'object' ||
      Array.isArray(raw.aux) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(raw.aux))
    ) {
      failScript('NATIVE_WORK_SCRIPTS_AUX');
    }
    const rawAux = raw.aux as Record<string, unknown>;
    const auxAllowed = ['enabled', 'maxCallsPerHook', 'maxOutputTokens'];
    if (Reflect.ownKeys(rawAux).some((k) => typeof k !== 'string' || !auxAllowed.includes(k))) {
      failScript('NATIVE_WORK_SCRIPTS_AUX_FIELDS');
    }
    const parsedAux: NativeWorkScriptAuxPolicy = {};
    if (rawAux.enabled !== undefined) {
      if (typeof rawAux.enabled !== 'boolean') failScript('NATIVE_WORK_SCRIPTS_AUX_ENABLED');
      parsedAux.enabled = rawAux.enabled;
    }
    if (rawAux.maxCallsPerHook !== undefined) {
      if (
        typeof rawAux.maxCallsPerHook !== 'number' ||
        !Number.isSafeInteger(rawAux.maxCallsPerHook) ||
        rawAux.maxCallsPerHook < 1 ||
        rawAux.maxCallsPerHook > NATIVE_WORK_SCRIPT_AUX_HARD_MAX_CALLS
      ) {
        failScript('NATIVE_WORK_SCRIPTS_AUX_MAX_CALLS');
      }
      parsedAux.maxCallsPerHook = rawAux.maxCallsPerHook;
    }
    if (rawAux.maxOutputTokens !== undefined) {
      if (
        typeof rawAux.maxOutputTokens !== 'number' ||
        !Number.isSafeInteger(rawAux.maxOutputTokens) ||
        rawAux.maxOutputTokens < 64 ||
        rawAux.maxOutputTokens > NATIVE_WORK_SCRIPT_AUX_HARD_MAX_OUTPUT_TOKENS
      ) {
        failScript('NATIVE_WORK_SCRIPTS_AUX_MAX_TOKENS');
      }
      parsedAux.maxOutputTokens = rawAux.maxOutputTokens;
    }
    if (Object.keys(parsedAux).length > 0) aux = parsedAux;
  }

  return {
    ...(entry !== undefined ? { entry } : {}),
    modules,
    ...(aux ? { aux } : {}),
  };
}

/**
 * Official TypeScript declarations for Uimori Native Work scripts (QuickJS-NG Wasm ES2023 + Erasable TS).
 * Mirrored in `docs/uimori-work-script.d.ts`.
 */
export const UIMORI_WORK_SCRIPT_DTS = `// Uimori Native Work Script API (QuickJS-NG Wasm, ES2023 + Erasable TypeScript)
// Place \`/// <reference path="./uimori-work-script.d.ts" />\` or import types when authoring in TypeScript.

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface DiceRollReceipt {
  total: number;
  rolls: number[];
  modifier: number;
  sides: number;
  count: number;
  notation: string;
  rolledAt: string;
}

export interface OpeningSummary {
  id: string;
  title: string;
  routeId?: string;
  language?: string;
  group?: string;
  summary?: string;
  tags?: string[];
  recommended?: boolean;
  coverUrl?: string;
  /** True when hidden from New Story / OpeningGallery pickers (still selectable via scripts). */
  hidden?: boolean;
}

export interface WorkMeta {
  /** Host runtime API contract identifier (currently \`'host-v1'\`). */
  readonly hostApi: 'host-v1';
  chatId?: string;
  sourceId?: string | null;
  /** True only at Turn 0 (empty chat or authored opening before the first user turn). */
  canChangeOpening: boolean;
  openingId: string | null;
  openingTitle: string | null;
  userName: string;
  sceneCount: number;
  turnNumber: number;
  bgm: string | null;
  openings: readonly OpeningSummary[];
}

export interface VisibleImageEntry {
  id: string;
  title: string;
  url: string;
  role?: string;
  entitySlug?: string;
  expression?: string;
  outfitId?: string;
  event?: string;
  tags?: readonly string[];
  aliases?: readonly string[];
}

export interface VisibleEntitySummary {
  id: string;
  slug: string;
  kind: string;
  name: string;
  aliases: readonly string[];
  outfits?: readonly { id: string; name: string }[];
}

export interface WorkAudioSummary {
  tracks: readonly {
    id: string;
    kind: 'bgm' | 'sfx';
    title: string;
    subtitle?: string;
    aliases?: readonly string[];
    tags?: readonly string[];
  }[];
  themes: Readonly<Record<string, { label: string; trackIds: readonly string[] }>>;
}

export type ScriptUiEffect =
  | { type: 'playSfx'; track: string }
  | { type: 'playBgm'; track: string | null; persist?: boolean }
  | { type: 'openDock'; tag: string }
  | { type: 'closeDock'; tag?: string }
  | { type: 'toggleDock'; tag: string }
  | { type: 'openModal'; modalId: string }
  | { type: 'closeModal'; modalId?: string }
  | { type: 'switchTab'; group?: string; tabId: string }
  | { type: 'openPanel'; panel: 'directing' | 'controls' | 'narrative' }
  | { type: 'prefillComposer'; text: string; mode?: 'insert' | 'replace' }
  | { type: 'notify'; message: string };

export interface AuxLlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AuxLlmRequest {
  system?: string;
  prompt?: string;
  messages?: readonly AuxLlmMessage[];
  /** Hint for plain text or JSON output. When 'json', parsed JSON is returned in \`response.json\` if valid. */
  format?: 'text' | 'json';
  maxOutputTokens?: number;
  temperature?: number;
}

export type AuxLlmResponse =
  | {
      ok: true;
      text: string;
      json?: JsonValue;
      usage: {
        inputTokens: number | null;
        outputTokens: number | null;
        costUsd: number | null;
      };
    }
  | {
      ok: false;
      error: string;
    };

export interface CommonWorkScriptContext {
  readonly work: {
    readonly id: string;
    readonly title: string;
    readonly openingIds: readonly string[];
    readonly openings: readonly OpeningSummary[];
  };
  readonly meta: WorkMeta;
  readonly controls: Readonly<Record<string, unknown>>;
  readonly state: Record<string, unknown>;
  /** Resolve a visibility-filtered image alias/id to its safe \`/api/package-image-blobs/...\` URL, or null. */
  img(alias: string): string | null;
  /** Visibility-filtered image catalog (never includes hidden, profile-only, or restricted-entity assets). */
  readonly images: readonly VisibleImageEntry[];
  readonly audio: WorkAudioSummary;
  /** Visibility-filtered non-archived entities. */
  readonly entities: readonly VisibleEntitySummary[];
  /** Escape HTML special characters for safe template literal construction. */
  escapeHtml(value: unknown): string;
}

export interface MutableWorkStateHelpers {
  setState(key: string, value: JsonValue | undefined): void;
  patchState(patch: Record<string, JsonValue | undefined>): void;
  deleteState(key: string): void;
  incState(key: string, delta?: number, min?: number, max?: number): number;
  toggleState(key: string): boolean;
  appendState(
    key: string,
    item: JsonValue,
    options?: { maxLength?: number; dedupeBy?: string }
  ): void;
  removeStateItem(
    key: string,
    selector: number | { matchKey: string; matchValue: JsonValue }
  ): void;
  setControl(
    fieldId: string,
    value: boolean | number | string | string[] | { customText: string }
  ): void;
  toggleControl(fieldId: string): void;
  setOutfit(entityRef: string, outfitIdOrName: string | null): void;
  setBgm(trackOrThemeId: string | null): void;
  playSfx(trackId: string): void;
  rollDice(sidesOrNotation?: number | string, count?: number, modifier?: number): DiceRollReceipt;
  notify(message: string): void;
}

export interface ActionContext extends CommonWorkScriptContext, MutableWorkStateHelpers {
  readonly action: {
    readonly name: string;
    readonly payload?: unknown;
    readonly form?: Readonly<Record<string, unknown>>;
    readonly viewTag?: string;
    readonly dataset?: Readonly<Record<string, string>>;
  };
  /** Turn-0 guarded opening switch (preserves freshly updated controls and state). */
  selectOpening(openingId: string | null): void;
  /** Turn-0 guarded random opening selection. \`hidden\` defaults to \`'all'\` (includes hidden openings); use \`'only'\` for launcher-only episode pools or \`'exclude'\` for visible picker openings only. */
  randomOpening(filter?: {
    language?: string;
    group?: string;
    excludeCurrent?: boolean;
    hidden?: 'all' | 'only' | 'exclude';
  }): void;
  openDock(tag: string): void;
  closeDock(tag?: string): void;
  toggleDock(tag: string): void;
  openModal(modalId: string): void;
  closeModal(modalId?: string): void;
  switchTab(tabId: string, group?: string): void;
  openPanel(panel: 'directing' | 'controls' | 'narrative'): void;
  prefillComposer(text: string, mode?: 'insert' | 'replace'): void;
  /** Optional auxiliary LLM call (dedicated aux/script model only; logged to agent_usage). */
  askAux(request: AuxLlmRequest): Promise<AuxLlmResponse>;
}

export interface ActionResult {
  state?: Record<string, JsonValue | undefined>;
  controls?: Record<string, boolean | number | string | string[] | { customText: string }>;
  bgm?: string | null;
  sfx?: string | string[];
  notice?: string;
  openingId?: string | null;
  uiEffects?: ScriptUiEffect[];
}

export interface TurnCommittedContext extends CommonWorkScriptContext, MutableWorkStateHelpers {
  readonly trigger: 'commit' | 'edit';
  readonly turn: {
    readonly sourceId: string;
    readonly parentRevision: string | null;
    readonly requestText: string;
    readonly text: string;
    readonly turnNumber: number;
    readonly isOpening: boolean;
  };
  readonly recentTurns: readonly {
    readonly sourceId: string;
    readonly requestText: string;
    readonly text: string;
  }[];
  readonly writebackApplied: boolean;
  /** Optional auxiliary LLM call (dedicated aux/script model only; logged to agent_usage). */
  askAux(request: AuxLlmRequest): Promise<AuxLlmResponse>;
}

export interface TurnCommittedResult {
  state?: Record<string, JsonValue | undefined>;
  controls?: Record<string, boolean | number | string | string[] | { customText: string }>;
  bgm?: string | null;
  sfx?: string | string[];
  notice?: string;
}

export interface RenderViewContext extends CommonWorkScriptContext {
  readonly tag: string;
  readonly placement: 'block' | 'inline' | 'stage';
  readonly props: Readonly<Record<string, string>>;
  readonly slots: Readonly<Record<string, string>>;
  /** Prose text of the scene hosting this view (empty string when rendered outside a scene). */
  readonly sceneText: string;
  /** Up to 3 most recent scenes on the active branch ending at the current scene. */
  readonly recentScenes: readonly {
    readonly sourceId: string;
    readonly text: string;
  }[];
}

export type RenderViewResult = string | { html: string; css?: string } | null | undefined;

export interface ProjectContextContext extends CommonWorkScriptContext {
  readonly requestText: string;
  readonly turnNumber: number;
  readonly recentTurns: readonly {
    readonly sourceId: string;
    readonly requestText: string;
    readonly text: string;
  }[];
}

export type ProjectContextResult =
  | string
  | {
      briefingMd?: string;
      hintsMd?: string;
      /** Set true to omit the generic key=value workState dump when briefingMd already summarizes state. */
      suppressDefaultWorkState?: boolean;
    }
  | null
  | undefined;

export interface RenderOpeningContext extends CommonWorkScriptContext {
  readonly mode: 'apply' | 'preview';
  readonly opening: {
    readonly id: string;
    readonly title: string;
    readonly textMd: string;
    readonly card?: Record<string, unknown>;
    readonly staging?: Record<string, unknown>;
    readonly visualPresetId?: string;
    readonly hidden?: boolean;
  };
}

export type RenderOpeningResult =
  | string
  | {
      textMd: string;
      /** Applied to the opening's scene checkpoint only when mode === 'apply'. */
      statePatch?: Record<string, JsonValue | undefined>;
      bgm?: string | null;
    }
  | null
  | undefined;

export interface NativeWorkScriptExports {
  onAction?(ctx: ActionContext): ActionResult | void | Promise<ActionResult | void>;
  onTurnCommitted?(
    ctx: TurnCommittedContext
  ): TurnCommittedResult | void | Promise<TurnCommittedResult | void>;
  renderView?(ctx: RenderViewContext): RenderViewResult;
  projectContext?(ctx: ProjectContextContext): ProjectContextResult;
  renderOpening?(ctx: RenderOpeningContext): RenderOpeningResult;
}
`;
