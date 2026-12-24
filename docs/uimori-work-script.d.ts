// Uimori Native Work Script API (QuickJS-NG Wasm, ES2023 + Erasable TypeScript)
// Place `/// <reference path="./uimori-work-script.d.ts" />` or import types when authoring in TypeScript.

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
  /** Host runtime API contract identifier (currently `'host-v1'`). */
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
  /** Hint for plain text or JSON output. When 'json', parsed JSON is returned in `response.json` if valid. */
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
  /** Resolve a visibility-filtered image alias/id to its safe `/api/package-image-blobs/...` URL, or null. */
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
  /** Turn-0 guarded random opening selection. `hidden` defaults to `'all'` (includes hidden openings); use `'only'` for launcher-only episode pools or `'exclude'` for visible picker openings only. */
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
