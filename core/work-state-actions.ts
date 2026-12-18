import type { Json } from './transport.js';
import { ValidationError } from './validation-error.js';
import { normalizeWorkValues, type WorkField, type WorkValues } from './work-fields.js';

function jsonDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, idx) => jsonDeepEqual(item, b[idx]));
  }
  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;
  return keysA.every(
    (k) =>
      Object.hasOwn(b, k) &&
      jsonDeepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])
  );
}

export const WORK_STATE_MAX_MUTATIONS_PER_BATCH = 64;
export const WORK_STATE_MAX_KEYS = 256;
export const WORK_STATE_MAX_JSON_BYTES = 128 * 1024;

export type DiceRollReceipt = {
  total: number;
  rolls: number[];
  modifier: number;
  sides: number;
  count: number;
  notation: string;
  rolledAt: string;
};

export type WorkStateMutationOp =
  | {
      type: 'setControl';
      fieldId: string;
      value: boolean | string | string[] | { customText: string };
    }
  | {
      type: 'toggleControl';
      fieldId: string;
    }
  | {
      type: 'setState';
      key: string;
      value: Json;
    }
  | {
      type: 'patchState';
      patch: Record<string, Json>;
    }
  | {
      type: 'incrementState';
      key: string;
      delta?: number;
      min?: number;
      max?: number;
    }
  | {
      type: 'toggleState';
      key: string;
    }
  | {
      type: 'rollDice';
      key: string;
      sides?: number;
      count?: number;
      modifier?: number;
    }
  | {
      type: 'setBgm';
      bgm: string | null;
    }
  | {
      type: 'setOutfit';
      entity: string;
      outfit: string | null;
    };

export type WorkClientUiAction =
  | WorkStateMutationOp
  | { type: 'playSfx'; track: string }
  | { type: 'playBgm'; track: string | null; persist?: boolean }
  | { type: 'openModal'; modalId: string }
  | { type: 'closeModal'; modalId?: string }
  | { type: 'switchTab'; group?: string; tabId: string }
  | { type: 'openPanel'; panel: 'directing' | 'controls' | 'narrative' }
  | { type: 'prefillComposer'; text: string; mode?: 'insert' | 'replace' }
  | { type: 'batch'; actions: WorkClientUiAction[] };

const SAFE_KEY_RE = /^[A-Za-z0-9_.-]{1,100}$/u;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function failAction(reason: string): never {
  throw new ValidationError(400, 'INVALID_REQUEST', reason);
}

function isJsonVal(val: unknown, depth = 0): val is Json {
  if (depth > 12) return false;
  if (val === null || typeof val === 'string' || typeof val === 'boolean') return true;
  if (typeof val === 'number') return Number.isFinite(val);
  if (Array.isArray(val)) return val.every((v) => isJsonVal(v, depth + 1));
  if (val !== null && typeof val === 'object') {
    return Object.entries(val as Record<string, unknown>).every(
      ([k, v]) => !FORBIDDEN_KEYS.has(k) && isJsonVal(v, depth + 1)
    );
  }
  return false;
}

function assertSafeKey(raw: unknown, label: string): string {
  if (typeof raw !== 'string') failAction(`${label}_KEY_TYPE`);
  const trimmed = raw.trim();
  if (!SAFE_KEY_RE.test(trimmed) || FORBIDDEN_KEYS.has(trimmed)) {
    failAction(`${label}_KEY_INVALID`);
  }
  return trimmed;
}

export function validateWorkStateMutationOps(raw: unknown): WorkStateMutationOp[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > WORK_STATE_MAX_MUTATIONS_PER_BATCH) {
    failAction('WORK_STATE_OPS_LIST');
  }
  return raw.map((entry): WorkStateMutationOp => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      failAction('WORK_STATE_OP_OBJECT');
    }
    const op = entry as Record<string, unknown>;
    switch (op.type) {
      case 'setControl': {
        const fieldId = assertSafeKey(op.fieldId, 'CONTROL');
        const val = op.value;
        if (
          typeof val !== 'boolean' &&
          typeof val !== 'string' &&
          !(Array.isArray(val) && val.every((v) => typeof v === 'string')) &&
          !(
            val !== null &&
            typeof val === 'object' &&
            !Array.isArray(val) &&
            typeof (val as { customText?: unknown }).customText === 'string'
          )
        ) {
          failAction('CONTROL_VALUE_INVALID');
        }
        return {
          type: 'setControl',
          fieldId,
          value: val as boolean | string | string[] | { customText: string },
        };
      }
      case 'toggleControl':
        return { type: 'toggleControl', fieldId: assertSafeKey(op.fieldId, 'CONTROL') };
      case 'setState': {
        const key = assertSafeKey(op.key, 'STATE');
        if (!isJsonVal(op.value)) failAction('STATE_VALUE_INVALID');
        return { type: 'setState', key, value: op.value };
      }
      case 'patchState': {
        if (!op.patch || typeof op.patch !== 'object' || Array.isArray(op.patch)) {
          failAction('STATE_PATCH_INVALID');
        }
        const entries = Object.entries(op.patch as Record<string, unknown>);
        if (entries.length === 0 || entries.length > 64) failAction('STATE_PATCH_SIZE');
        const patch: Record<string, Json> = {};
        for (const [k, v] of entries) {
          const safeK = assertSafeKey(k, 'STATE');
          if (!isJsonVal(v)) failAction('STATE_VALUE_INVALID');
          patch[safeK] = v;
        }
        return { type: 'patchState', patch };
      }
      case 'incrementState': {
        const key = assertSafeKey(op.key, 'STATE');
        const delta = op.delta === undefined ? 1 : Number(op.delta);
        if (!Number.isFinite(delta)) failAction('INCREMENT_DELTA_INVALID');
        const min = op.min === undefined ? undefined : Number(op.min);
        const max = op.max === undefined ? undefined : Number(op.max);
        if (min !== undefined && !Number.isFinite(min)) failAction('INCREMENT_MIN_INVALID');
        if (max !== undefined && !Number.isFinite(max)) failAction('INCREMENT_MAX_INVALID');
        if (min !== undefined && max !== undefined && min > max) failAction('INCREMENT_RANGE');
        return {
          type: 'incrementState',
          key,
          delta,
          ...(min !== undefined ? { min } : {}),
          ...(max !== undefined ? { max } : {}),
        };
      }
      case 'toggleState':
        return { type: 'toggleState', key: assertSafeKey(op.key, 'STATE') };
      case 'rollDice': {
        const key = assertSafeKey(op.key, 'DICE');
        const sides = op.sides === undefined ? 20 : Number(op.sides);
        const count = op.count === undefined ? 1 : Number(op.count);
        const modifier = op.modifier === undefined ? 0 : Number(op.modifier);
        if (!Number.isSafeInteger(sides) || sides < 2 || sides > 1000) {
          failAction('DICE_SIDES_INVALID');
        }
        if (!Number.isSafeInteger(count) || count < 1 || count > 20) {
          failAction('DICE_COUNT_INVALID');
        }
        if (!Number.isSafeInteger(modifier) || modifier < -10_000 || modifier > 10_000) {
          failAction('DICE_MODIFIER_INVALID');
        }
        return { type: 'rollDice', key, sides, count, modifier };
      }
      case 'setBgm': {
        if (op.bgm !== null && typeof op.bgm !== 'string') failAction('BGM_VALUE_INVALID');
        const bgm = typeof op.bgm === 'string' ? op.bgm.trim().slice(0, 120) || null : null;
        return { type: 'setBgm', bgm };
      }
      case 'setOutfit': {
        if (typeof op.entity !== 'string' || !op.entity.trim() || op.entity.trim().length > 120) {
          failAction('OUTFIT_ENTITY_INVALID');
        }
        if (op.outfit !== null && (typeof op.outfit !== 'string' || op.outfit.length > 120)) {
          failAction('OUTFIT_VALUE_INVALID');
        }
        const outfit = typeof op.outfit === 'string' ? op.outfit.trim() || null : null;
        return { type: 'setOutfit', entity: op.entity.trim(), outfit };
      }
      default:
        return failAction('WORK_STATE_OP_TYPE');
    }
  });
}

export function reduceWorkStateMutations(params: {
  ops: readonly WorkStateMutationOp[];
  fields: readonly WorkField[];
  baseControls: WorkValues | null;
  baseState: Readonly<Record<string, unknown>>;
  rollDie: (sides: number) => number;
  nowIso?: string;
  resolveEntitySlug?: (entityRef: string) => string;
  pruneLegacyOutfitKeys?: (
    canonicalEntityKey: string,
    existingKeys: readonly string[]
  ) => readonly string[];
}): {
  changedControls: boolean;
  nextControls: WorkValues | null;
  changedState: boolean;
  nextState: Record<string, unknown>;
  diceResults: Record<string, DiceRollReceipt>;
} {
  const { ops, fields, baseControls, baseState, rollDie } = params;
  const nowIso = params.nowIso ?? new Date().toISOString();
  const fieldById = new Map(fields.map((f) => [f.id, f]));

  let workingControls: WorkValues | null = baseControls ? structuredClone(baseControls) : null;
  let controlsTouched = false;

  const nextState: Record<string, unknown> = structuredClone(baseState);
  const diceResults: Record<string, DiceRollReceipt> = {};

  const setKey = (key: string, val: unknown) => {
    if (FORBIDDEN_KEYS.has(key)) return;
    if (val === null || val === undefined) {
      delete nextState[key];
      return;
    }
    if (!Object.hasOwn(nextState, key) && Object.keys(nextState).length >= WORK_STATE_MAX_KEYS) {
      failAction('WORK_STATE_TOO_MANY_KEYS');
    }
    nextState[key] = structuredClone(val);
  };

  for (const op of ops) {
    switch (op.type) {
      case 'setControl': {
        if (!workingControls || !fields.length) break;
        const field = fieldById.get(op.fieldId);
        if (!field) break;
        const candidate: Record<string, unknown> = { ...workingControls };
        if (field.type === 'boolean' && typeof op.value !== 'boolean') {
          candidate[field.id] = ['true', '1', 'on', 'yes'].includes(
            String(op.value).trim().toLowerCase()
          );
        } else if (field.type === 'multi' && typeof op.value === 'string') {
          candidate[field.id] = op.value
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        } else {
          candidate[field.id] = op.value;
        }
        workingControls = normalizeWorkValues(fields, candidate);
        controlsTouched = true;
        break;
      }
      case 'toggleControl': {
        if (!workingControls || !fields.length) break;
        const field = fieldById.get(op.fieldId);
        if (!field) break;
        const candidate: Record<string, unknown> = { ...workingControls };
        if (field.type === 'boolean') {
          candidate[field.id] = !workingControls[field.id];
          workingControls = normalizeWorkValues(fields, candidate);
          controlsTouched = true;
        } else if (field.type === 'select' && field.options.length > 0) {
          const currentId =
            typeof workingControls[field.id] === 'string' ? workingControls[field.id] : '';
          const idx = field.options.findIndex((o) => o.id === currentId);
          const nextOpt = field.options[(idx + 1) % field.options.length]!;
          candidate[field.id] = nextOpt.id;
          workingControls = normalizeWorkValues(fields, candidate);
          controlsTouched = true;
        }
        break;
      }
      case 'setState':
        setKey(op.key, op.value);
        break;
      case 'patchState':
        for (const [k, v] of Object.entries(op.patch)) setKey(k, v);
        break;
      case 'incrementState': {
        const curRaw = nextState[op.key];
        const cur =
          typeof curRaw === 'number' && Number.isFinite(curRaw) ? curRaw : Number(curRaw) || 0;
        const delta = op.delta ?? 1;
        if (!Number.isFinite(delta) || Math.abs(delta) > 1e12) {
          failAction('INCREMENT_DELTA_INVALID');
        }
        let nextNum = cur + delta;
        if (op.min !== undefined) nextNum = Math.max(op.min, nextNum);
        if (op.max !== undefined) nextNum = Math.min(op.max, nextNum);
        const rounded = Math.round(nextNum * 1e6) / 1e6;
        if (!Number.isFinite(rounded) || Math.abs(rounded) > 1e15) {
          failAction('INCREMENT_OVERFLOW');
        }
        setKey(op.key, rounded);
        break;
      }
      case 'toggleState': {
        const cur = nextState[op.key];
        setKey(op.key, !cur);
        break;
      }
      case 'rollDice': {
        const sides = op.sides ?? 20;
        const count = op.count ?? 1;
        const modifier = op.modifier ?? 0;
        const rolls: number[] = [];
        for (let i = 0; i < count; i++) {
          rolls.push(rollDie(sides));
        }
        const total = rolls.reduce((sum, r) => sum + r, 0) + modifier;
        const modStr = modifier > 0 ? `+${modifier}` : modifier < 0 ? `${modifier}` : '';
        const receipt: DiceRollReceipt = {
          total,
          rolls,
          modifier,
          sides,
          count,
          notation: `${count}d${sides}${modStr}`,
          rolledAt: nowIso,
        };
        diceResults[op.key] = receipt;
        setKey(op.key, receipt);
        break;
      }
      case 'setBgm': {
        if (op.bgm === null) delete nextState.bgm;
        else setKey('bgm', op.bgm);
        break;
      }
      case 'setOutfit': {
        const prevOutfits =
          nextState.outfits &&
          typeof nextState.outfits === 'object' &&
          !Array.isArray(nextState.outfits)
            ? { ...(nextState.outfits as Record<string, string>) }
            : {};
        const key = params.resolveEntitySlug ? params.resolveEntitySlug(op.entity) : op.entity;
        if (!FORBIDDEN_KEYS.has(key)) {
          if (params.pruneLegacyOutfitKeys) {
            for (const legacyKey of params.pruneLegacyOutfitKeys(key, Object.keys(prevOutfits))) {
              if (legacyKey !== key) delete prevOutfits[legacyKey];
            }
          }
          if (op.outfit === null) delete prevOutfits[key];
          else prevOutfits[key] = op.outfit;
          if (Object.keys(prevOutfits).length > 0) setKey('outfits', prevOutfits);
          else delete nextState.outfits;
        }
        break;
      }
    }
  }

  const serializedBytes = new TextEncoder().encode(JSON.stringify(nextState)).byteLength;
  if (serializedBytes > WORK_STATE_MAX_JSON_BYTES) {
    failAction('WORK_STATE_TOO_LARGE');
  }

  const changedControls = Boolean(
    controlsTouched && workingControls && !jsonDeepEqual(workingControls, baseControls)
  );
  const changedState = !jsonDeepEqual(nextState, baseState);

  return {
    changedControls,
    nextControls: workingControls,
    changedState,
    nextState,
    diceResults,
  };
}

/**
 * Parses declarative Custom View action attributes (`data-ui-action` JSON or concise shorthand
 * attributes like `data-ui-toggle-state`, `data-ui-set-state`, `data-ui-roll-dice`, `data-ui-bgm`, `data-ui-sfx`)
 * into a structured list of `WorkClientUiAction`s.
 */
export function parseDeclarativeElementActions(
  rawInput: Readonly<Record<string, string | undefined>>
): WorkClientUiAction[] {
  const dataset: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(rawInput)) {
    if (v === undefined) continue;
    if (k.toLowerCase().startsWith('data-')) {
      const camel = k
        .slice(5)
        .toLowerCase()
        .replace(/-([a-z0-9])/gu, (_, ch: string) => ch.toUpperCase());
      dataset[camel] = v;
    } else {
      dataset[k] = v;
    }
  }
  const actions: WorkClientUiAction[] = [];

  if (dataset.uiAction?.trim()) {
    try {
      const parsed = JSON.parse(dataset.uiAction) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed.slice(0, WORK_STATE_MAX_MUTATIONS_PER_BATCH)) {
          if (
            item &&
            typeof item === 'object' &&
            typeof (item as { type?: unknown }).type === 'string'
          ) {
            actions.push(item as WorkClientUiAction);
          }
        }
      } else if (
        parsed &&
        typeof parsed === 'object' &&
        typeof (parsed as { type?: unknown }).type === 'string'
      ) {
        if (
          (parsed as { type: string }).type === 'batch' &&
          Array.isArray((parsed as { actions?: unknown }).actions)
        ) {
          actions.push(
            ...(parsed as { actions: WorkClientUiAction[] }).actions.slice(
              0,
              WORK_STATE_MAX_MUTATIONS_PER_BATCH
            )
          );
        } else {
          actions.push(parsed as WorkClientUiAction);
        }
      }
    } catch {}
  }

  if (dataset.uiSetState?.trim()) {
    const idx = dataset.uiSetState.indexOf(':');
    if (idx > 0) {
      const key = dataset.uiSetState.slice(0, idx).trim();
      const rawVal = dataset.uiSetState.slice(idx + 1).trim();
      let value: Json = rawVal;
      if (rawVal === 'true') value = true;
      else if (rawVal === 'false') value = false;
      else if (rawVal === 'null') value = null;
      else if (/^[+-]?\d+(?:\.\d+)?$/u.test(rawVal)) value = Number(rawVal);
      actions.push({ type: 'setState', key, value });
    }
  }
  if (dataset.uiToggleState?.trim()) {
    actions.push({ type: 'toggleState', key: dataset.uiToggleState.trim() });
  }
  if (dataset.uiIncState?.trim()) {
    const [rawKey, rawDelta] = dataset.uiIncState.split(':');
    const key = rawKey?.trim();
    const delta = rawDelta !== undefined ? Number(rawDelta) : 1;
    if (key && Number.isFinite(delta)) {
      actions.push({ type: 'incrementState', key, delta });
    }
  }
  if (dataset.uiSetControl?.trim()) {
    const idx = dataset.uiSetControl.indexOf(':');
    if (idx > 0) {
      const fieldId = dataset.uiSetControl.slice(0, idx).trim();
      const value = dataset.uiSetControl.slice(idx + 1).trim();
      actions.push({ type: 'setControl', fieldId, value });
    }
  }
  if (dataset.uiToggleControl?.trim()) {
    actions.push({ type: 'toggleControl', fieldId: dataset.uiToggleControl.trim() });
  }
  if (dataset.uiRollDice?.trim()) {
    const [rawKey, rawNotation = '1d20'] = dataset.uiRollDice.split(':');
    const key = rawKey?.trim();
    const m = /^(\d+)?d(\d+)([+-]\d+)?$/iu.exec(rawNotation.trim());
    if (key && m) {
      actions.push({
        type: 'rollDice',
        key,
        count: m[1] ? Number(m[1]) : 1,
        sides: Number(m[2]),
        modifier: m[3] ? Number(m[3]) : 0,
      });
    }
  }
  if (dataset.uiSfx?.trim()) {
    actions.push({ type: 'playSfx', track: dataset.uiSfx.trim() });
  }
  if (dataset.uiBgm !== undefined) {
    const trimmed = dataset.uiBgm.trim();
    const track = !trimmed || trimmed === 'stop' || trimmed === 'none' ? null : trimmed;
    actions.push({ type: 'playBgm', track, persist: true });
  }
  if (dataset.uiOpenModal?.trim()) {
    actions.push({ type: 'openModal', modalId: dataset.uiOpenModal.trim() });
  }
  if (dataset.uiCloseModal !== undefined) {
    const modalId = dataset.uiCloseModal.trim() || undefined;
    actions.push({ type: 'closeModal', ...(modalId ? { modalId } : {}) });
  }
  if (dataset.uiTab?.trim()) {
    const rawTab = dataset.uiTab.trim();
    const colon = rawTab.indexOf(':');
    const explicitGroup = dataset.uiTabGroup?.trim();
    const group = explicitGroup || (colon > 0 ? rawTab.slice(0, colon).trim() : undefined);
    const tabId = colon > 0 && !explicitGroup ? rawTab.slice(colon + 1).trim() : rawTab;
    if (tabId) {
      actions.push({
        type: 'switchTab',
        ...(group ? { group } : {}),
        tabId,
      });
    }
  }
  if (dataset.uiOpenPanel?.trim()) {
    const p = dataset.uiOpenPanel.trim();
    if (p === 'directing' || p === 'controls' || p === 'narrative') {
      actions.push({ type: 'openPanel', panel: p });
    }
  }
  if (dataset.uiPrefill?.trim()) {
    const mode = dataset.uiPrefillMode === 'replace' ? 'replace' : 'insert';
    actions.push({ type: 'prefillComposer', text: dataset.uiPrefill, mode });
  }
  return actions;
}
