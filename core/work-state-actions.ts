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

export const WORK_STATE_MAX_MUTATIONS_PER_BATCH = 128;
export const WORK_STATE_MAX_KEYS = 1_024;
export const WORK_STATE_MAX_JSON_BYTES = 2 * 1024 * 1024;
export const WORK_STATE_APPEND_DEFAULT_MAX_LENGTH = 500;
export const WORK_STATE_APPEND_HARD_MAX_LENGTH = 2_000;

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
      value: boolean | number | string | string[] | { customText: string };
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
      type: 'appendState';
      key: string;
      item: Json;
      maxLength?: number;
      dedupeBy?: string;
    }
  | {
      type: 'removeStateItem';
      key: string;
      index?: number;
      matchKey?: string;
      matchValue?: Json;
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
    }
  | {
      type: 'selectOpening';
      openingId: string | null;
    }
  | {
      type: 'randomOpening';
      language?: string;
      group?: string;
      excludeCurrent?: boolean;
      hidden?: 'all' | 'only' | 'exclude';
    };

export type WorkClientUiAction =
  | WorkStateMutationOp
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
  | { type: 'scriptAction'; action: string; payload?: Json }
  | { type: 'batch'; actions: WorkClientUiAction[] };

const SAFE_KEY_RE = /^[A-Za-z0-9_.-]{1,100}$/u;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const WORK_STATE_MAX_VALUE_DEPTH = 16;

function failAction(reason: string): never {
  throw new ValidationError(400, 'INVALID_REQUEST', reason);
}

export function isValidWorkStateValue(val: unknown, depth = 0): val is Json {
  if (depth > WORK_STATE_MAX_VALUE_DEPTH) return false;
  if (val === null || typeof val === 'string' || typeof val === 'boolean') return true;
  if (typeof val === 'number') return Number.isFinite(val);
  if (Array.isArray(val)) return val.every((v) => isValidWorkStateValue(v, depth + 1));
  if (val !== null && typeof val === 'object') {
    const proto = Object.getPrototypeOf(val);
    if (proto !== Object.prototype && proto !== null) return false;
    return Object.getOwnPropertyNames(val).every(
      (k) =>
        !FORBIDDEN_KEYS.has(k) &&
        isValidWorkStateValue((val as Record<string, unknown>)[k], depth + 1)
    );
  }
  return false;
}

export function assertValidWorkState(
  value: unknown,
  options: { errorCode?: 'INVALID_REQUEST' | 'CHAT_BACKUP_INVALID' } = {}
): Record<string, unknown> {
  const code = options.errorCode ?? 'INVALID_REQUEST';
  const fail = (reason: string): never => {
    throw new ValidationError(400, code, reason);
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('WORK_STATE_OBJECT');
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    fail('WORK_STATE_OBJECT');
  }
  const topKeys = Object.getOwnPropertyNames(value);
  if (topKeys.length > WORK_STATE_MAX_KEYS) {
    fail('WORK_STATE_TOO_MANY_KEYS');
  }
  for (const key of topKeys) {
    if (
      FORBIDDEN_KEYS.has(key) ||
      !isValidWorkStateValue((value as Record<string, unknown>)[key], 0)
    ) {
      fail('STATE_VALUE_INVALID');
    }
  }
  const serializedBytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
  if (serializedBytes > WORK_STATE_MAX_JSON_BYTES) {
    fail('WORK_STATE_TOO_LARGE');
  }
  return value as Record<string, unknown>;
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
          !(typeof val === 'number' && Number.isFinite(val)) &&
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
          value: val as boolean | number | string | string[] | { customText: string },
        };
      }
      case 'toggleControl':
        return { type: 'toggleControl', fieldId: assertSafeKey(op.fieldId, 'CONTROL') };
      case 'setState': {
        const key = assertSafeKey(op.key, 'STATE');
        if (!isValidWorkStateValue(op.value)) failAction('STATE_VALUE_INVALID');
        return { type: 'setState', key, value: op.value };
      }
      case 'patchState': {
        if (!op.patch || typeof op.patch !== 'object' || Array.isArray(op.patch)) {
          failAction('STATE_PATCH_INVALID');
        }
        const entries = Object.entries(op.patch as Record<string, unknown>);
        if (entries.length === 0 || entries.length > 256) failAction('STATE_PATCH_SIZE');
        const patch: Record<string, Json> = {};
        for (const [k, v] of entries) {
          const safeK = assertSafeKey(k, 'STATE');
          if (!isValidWorkStateValue(v)) failAction('STATE_VALUE_INVALID');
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
      case 'appendState': {
        const key = assertSafeKey(op.key, 'STATE');
        if (!isValidWorkStateValue(op.item, 1)) failAction('APPEND_STATE_ITEM_INVALID');
        let maxLength: number | undefined;
        if (op.maxLength !== undefined) {
          const n = Number(op.maxLength);
          if (!Number.isSafeInteger(n) || n < 1 || n > WORK_STATE_APPEND_HARD_MAX_LENGTH) {
            failAction('APPEND_STATE_MAX_LENGTH_INVALID');
          }
          maxLength = n;
        }
        let dedupeBy: string | undefined;
        if (op.dedupeBy !== undefined) {
          if (typeof op.dedupeBy !== 'string') failAction('APPEND_STATE_DEDUPE_INVALID');
          const trimmed = op.dedupeBy.trim();
          if (trimmed !== '$value' && (!SAFE_KEY_RE.test(trimmed) || FORBIDDEN_KEYS.has(trimmed))) {
            failAction('APPEND_STATE_DEDUPE_INVALID');
          }
          dedupeBy = trimmed;
        }
        return {
          type: 'appendState',
          key,
          item: op.item,
          ...(maxLength !== undefined ? { maxLength } : {}),
          ...(dedupeBy !== undefined ? { dedupeBy } : {}),
        };
      }
      case 'removeStateItem': {
        const key = assertSafeKey(op.key, 'STATE');
        const hasIndex = op.index !== undefined;
        const hasMatch = op.matchKey !== undefined;
        if (!hasIndex && !hasMatch) failAction('REMOVE_STATE_SELECTOR_REQUIRED');
        let index: number | undefined;
        if (hasIndex) {
          const n = Number(op.index);
          if (!Number.isSafeInteger(n) || n < 0 || n > WORK_STATE_APPEND_HARD_MAX_LENGTH) {
            failAction('REMOVE_STATE_INDEX_INVALID');
          }
          index = n;
        }
        let matchKey: string | undefined;
        let matchValue: Json | undefined;
        if (hasMatch) {
          if (typeof op.matchKey !== 'string') failAction('REMOVE_STATE_MATCH_KEY_INVALID');
          const trimmed = op.matchKey.trim();
          if (trimmed !== '$value' && (!SAFE_KEY_RE.test(trimmed) || FORBIDDEN_KEYS.has(trimmed))) {
            failAction('REMOVE_STATE_MATCH_KEY_INVALID');
          }
          if (!isValidWorkStateValue(op.matchValue)) failAction('REMOVE_STATE_MATCH_VALUE_INVALID');
          matchKey = trimmed;
          matchValue = op.matchValue;
        }
        return {
          type: 'removeStateItem',
          key,
          ...(index !== undefined ? { index } : {}),
          ...(matchKey !== undefined ? { matchKey, matchValue } : {}),
        };
      }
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
      case 'selectOpening': {
        if (op.openingId !== null && typeof op.openingId !== 'string') {
          failAction('SELECT_OPENING_ID_INVALID');
        }
        const openingId =
          typeof op.openingId === 'string' ? op.openingId.trim().slice(0, 120) || null : null;
        return { type: 'selectOpening', openingId };
      }
      case 'randomOpening': {
        let language: string | undefined;
        if (op.language !== undefined) {
          if (typeof op.language !== 'string' || op.language.trim().length > 24) {
            failAction('RANDOM_OPENING_LANGUAGE_INVALID');
          }
          if (op.language.trim()) language = op.language.trim();
        }
        let group: string | undefined;
        if (op.group !== undefined) {
          if (typeof op.group !== 'string' || op.group.trim().length > 100) {
            failAction('RANDOM_OPENING_GROUP_INVALID');
          }
          if (op.group.trim()) group = op.group.trim();
        }
        const excludeCurrent =
          op.excludeCurrent !== undefined ? Boolean(op.excludeCurrent) : undefined;
        let hidden: 'all' | 'only' | 'exclude' | undefined;
        if (op.hidden !== undefined) {
          if (op.hidden !== 'all' && op.hidden !== 'only' && op.hidden !== 'exclude') {
            failAction('RANDOM_OPENING_HIDDEN_INVALID');
          }
          hidden = op.hidden;
        }
        return {
          type: 'randomOpening',
          ...(language ? { language } : {}),
          ...(group ? { group } : {}),
          ...(excludeCurrent !== undefined ? { excludeCurrent } : {}),
          ...(hidden ? { hidden } : {}),
        };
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
        } else if (field.type === 'number' && typeof op.value !== 'number') {
          const parsed = Number(op.value);
          if (!Number.isFinite(parsed)) break;
          let clamped = parsed;
          if (field.min !== undefined) clamped = Math.max(field.min, clamped);
          if (field.max !== undefined) clamped = Math.min(field.max, clamped);
          candidate[field.id] = clamped;
        } else if (field.type === 'number' && typeof op.value === 'number') {
          let clamped = op.value;
          if (field.min !== undefined) clamped = Math.max(field.min, clamped);
          if (field.max !== undefined) clamped = Math.min(field.max, clamped);
          candidate[field.id] = clamped;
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
      case 'appendState': {
        const current = Array.isArray(nextState[op.key])
          ? [...(nextState[op.key] as unknown[])]
          : [];
        const maxLength = op.maxLength ?? WORK_STATE_APPEND_DEFAULT_MAX_LENGTH;
        const clonedItem = structuredClone(op.item);
        if (op.dedupeBy === '$value') {
          const idx = current.findIndex((entry) => jsonDeepEqual(entry, clonedItem));
          if (idx >= 0) current.splice(idx, 1);
          current.push(clonedItem);
        } else if (
          op.dedupeBy &&
          clonedItem !== null &&
          typeof clonedItem === 'object' &&
          !Array.isArray(clonedItem) &&
          Object.hasOwn(clonedItem, op.dedupeBy)
        ) {
          const matchVal = (clonedItem as Record<string, unknown>)[op.dedupeBy];
          const idx = current.findIndex(
            (entry) =>
              entry !== null &&
              typeof entry === 'object' &&
              !Array.isArray(entry) &&
              Object.hasOwn(entry, op.dedupeBy!) &&
              jsonDeepEqual((entry as Record<string, unknown>)[op.dedupeBy!], matchVal)
          );
          if (idx >= 0) current[idx] = clonedItem;
          else current.push(clonedItem);
        } else {
          current.push(clonedItem);
        }
        const trimmed =
          current.length > maxLength ? current.slice(current.length - maxLength) : current;
        setKey(op.key, trimmed);
        break;
      }
      case 'removeStateItem': {
        const current = Array.isArray(nextState[op.key])
          ? [...(nextState[op.key] as unknown[])]
          : null;
        if (!current) break;
        if (op.index !== undefined) {
          if (op.index >= 0 && op.index < current.length) {
            current.splice(op.index, 1);
            setKey(op.key, current);
          }
        } else if (op.matchKey === '$value') {
          const next = current.filter((entry) => !jsonDeepEqual(entry, op.matchValue));
          if (next.length !== current.length) setKey(op.key, next);
        } else if (op.matchKey) {
          const next = current.filter(
            (entry) =>
              !(
                entry !== null &&
                typeof entry === 'object' &&
                !Array.isArray(entry) &&
                Object.hasOwn(entry, op.matchKey!) &&
                jsonDeepEqual((entry as Record<string, unknown>)[op.matchKey!], op.matchValue)
              )
          );
          if (next.length !== current.length) setKey(op.key, next);
        }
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
      case 'selectOpening':
      case 'randomOpening':
        // Handled atomically by the server route layer with Turn-0 canChangePackageStart guard.
        break;
    }
  }

  assertValidWorkState(nextState);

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
 * Parses the minimal 0ms Shadow DOM client UI wiring attributes (`data-ui-script`,
 * `data-ui-sfx`, `data-ui-tab`, `data-ui-open-modal`/`close-modal`,
 * `data-ui-open-dock`/`close-dock`/`toggle-dock`) into structured `WorkClientUiAction`s.
 * All stateful/game mutations go through `data-ui-script` -> `onAction(ctx)`.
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

  if (dataset.uiSfx?.trim()) {
    actions.push({ type: 'playSfx', track: dataset.uiSfx.trim() });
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
  if (dataset.uiOpenDock?.trim()) {
    actions.push({ type: 'openDock', tag: dataset.uiOpenDock.trim() });
  }
  if (dataset.uiCloseDock !== undefined) {
    const tag = dataset.uiCloseDock.trim() || undefined;
    actions.push({ type: 'closeDock', ...(tag ? { tag } : {}) });
  }
  if (dataset.uiToggleDock?.trim()) {
    actions.push({ type: 'toggleDock', tag: dataset.uiToggleDock.trim() });
  }
  if (dataset.uiScript?.trim()) {
    let payload: Json | undefined;
    if (dataset.uiPayload?.trim()) {
      try {
        const parsed = JSON.parse(dataset.uiPayload) as unknown;
        if (isValidWorkStateValue(parsed)) payload = parsed;
      } catch {
        payload = dataset.uiPayload;
      }
    }
    const argEntries: Record<string, Json> = {};
    for (const [k, v] of Object.entries(dataset)) {
      if (v === undefined || !k.startsWith('uiArg') || k.length <= 5) continue;
      const argName = k[5]!.toLowerCase() + k.slice(6);
      if (!FORBIDDEN_KEYS.has(argName)) {
        argEntries[argName] = v;
      }
    }
    if (Object.keys(argEntries).length > 0) {
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        payload = { ...argEntries, ...payload };
      } else if (payload === undefined) {
        payload = argEntries;
      }
    }
    actions.push({
      type: 'scriptAction',
      action: dataset.uiScript.trim(),
      ...(payload !== undefined ? { payload } : {}),
    });
  }
  return actions;
}
