import { canonicalJson } from './canonical-json.js';
import type { MainWritingProgram } from './native-creative-program.js';
import {
  decodeMultiPromptValue,
  decodeSelectCustomPromptValue,
  encodeMultiPromptValue,
  NATIVE_PRESET_CUSTOM_TEXT_DEFAULT_MAX,
  NATIVE_SELECT_CUSTOM_PREFIX,
} from './native-preset-controls.js';
import {
  promptControls,
  resolveControlValues,
  resolveEditablePromptValues,
  type PromptControl,
  type PromptValue,
} from './risu-prompt.js';
import type {
  CurrentPrompt,
  PromptCombinationOwner,
  PromptRole,
  SavedPromptCombination,
} from './product.js';
import type { Json } from './transport.js';

export function combinationOwner(current: CurrentPrompt, role: PromptRole): PromptCombinationOwner {
  return current.presetId ? { kind: 'preset', id: current.presetId } : { kind: 'workspace', role };
}

export function comparePromptCombinationDisplayOrder(
  a: SavedPromptCombination,
  b: SavedPromptCombination
): number {
  return (
    (a.displayOrder ?? Number.MAX_SAFE_INTEGER) - (b.displayOrder ?? Number.MAX_SAFE_INTEGER) ||
    a.id.localeCompare(b.id)
  );
}

export function matchingPromptCombination(
  combinations: readonly SavedPromptCombination[],
  program: MainWritingProgram,
  effectiveValues: Record<string, PromptValue>
): SavedPromptCombination | null {
  if (!combinations.length) return null;
  const controls = promptControls(program);
  const controlIds = new Set(controls.map((control) => control.id));
  const scopedValues = Object.fromEntries(
    Object.entries(effectiveValues).filter(([key]) => controlIds.has(key))
  );
  let resolved: Record<string, PromptValue>;
  try {
    resolved = resolveControlValues(controls, scopedValues);
  } catch {
    return null;
  }
  const keys = Object.keys(resolved);
  for (const item of combinations) {
    let candidate: Record<string, PromptValue>;
    try {
      candidate = resolveControlValues(controls, item.values);
    } catch {
      continue;
    }
    if (
      keys.length === Object.keys(candidate).length &&
      keys.every((key) => resolved[key] === candidate[key])
    )
      return item;
  }
  return null;
}

export function mergePromptCombinationFixedValues(
  program: MainWritingProgram,
  fixedValues: Record<string, PromptValue>,
  combinationValues: Record<string, PromptValue>
): Record<string, PromptValue> {
  const promptControlIds = new Set(promptControls(program).map((control) => control.id));
  const preserved = Object.fromEntries(
    Object.entries(fixedValues).filter(([key]) => !promptControlIds.has(key))
  );
  return { ...preserved, ...combinationValues };
}

function selectOptionsCompatible(oldControl: PromptControl, nextControl: PromptControl): boolean {
  const oldOptions = oldControl.options ?? [];
  const nextOptions = nextControl.options ?? [];
  if (oldOptions.length !== nextOptions.length) return false;
  for (let i = 0; i < oldOptions.length; i++) {
    const prev = oldOptions[i]!;
    const curr = nextOptions[i]!;
    if (prev.value !== curr.value) return false;
    if (
      nextControl.input !== 'switch' &&
      nextOptions.some((opt, j) => j !== i && opt.label === prev.label)
    )
      return false;
  }
  return true;
}

function controlContractMatches(oldControl: PromptControl, nextControl: PromptControl): boolean {
  if (
    oldControl.id !== nextControl.id ||
    oldControl.nativeKey !== nextControl.nativeKey ||
    oldControl.type !== nextControl.type ||
    oldControl.input !== nextControl.input ||
    oldControl.allowCustomText !== nextControl.allowCustomText ||
    oldControl.maxSelected !== nextControl.maxSelected ||
    oldControl.min !== nextControl.min ||
    oldControl.max !== nextControl.max
  )
    return false;
  if (nextControl.type === 'select' || nextControl.type === 'multi')
    return selectOptionsCompatible(oldControl, nextControl);
  return true;
}

export function matchesPromptCombination(
  item: SavedPromptCombination,
  owner: PromptCombinationOwner,
  role: PromptRole,
  program: MainWritingProgram
): boolean {
  if (!ownsPromptCombination(item, owner, role) || item.controls === undefined) return false;
  const current = promptControls(program);
  if (item.controls.length !== current.length) return false;
  const currentById = new Map(current.map((control) => [control.id, control]));
  for (const oldControl of item.controls) {
    const nextControl = currentById.get(oldControl.id);
    if (!nextControl || !controlContractMatches(oldControl, nextControl)) return false;
  }
  try {
    resolveEditablePromptValues(program, item.values);
    return true;
  } catch {
    return false;
  }
}

export function ownsPromptCombination(
  item: SavedPromptCombination,
  owner: PromptCombinationOwner,
  role: PromptRole
): boolean {
  return (
    item.role === role &&
    canonicalJson(item.owner as unknown as Json) === canonicalJson(owner as unknown as Json)
  );
}

export function repairPromptCombinationValues(
  item: SavedPromptCombination,
  program: MainWritingProgram
): SavedPromptCombination['values'] {
  const previous = item.controls ?? [];
  return Object.fromEntries(
    promptControls(program).flatMap((control) => {
      const old = previous.find((entry) => entry.id === control.id);
      const value = item.values[control.id];
      if (
        !old ||
        old.type !== control.type ||
        old.input !== control.input ||
        old.nativeKey !== control.nativeKey ||
        value === undefined
      )
        return [];
      if (control.type === 'select') {
        const custom = decodeSelectCustomPromptValue(value);
        if (custom !== null) {
          if (control.allowCustomText !== true) return [];
          const trimmed = custom.replace(/\r\n?/gu, '\n').trim();
          const limit = control.customMaxLength ?? NATIVE_PRESET_CUSTOM_TEXT_DEFAULT_MAX;
          if (!trimmed || trimmed.length > limit) return [];
          return [[control.id, `${NATIVE_SELECT_CUSTOM_PREFIX}${trimmed}`]];
        }
        const nextOptions = control.options ?? [];
        if (!nextOptions.some((option) => option.value === value)) return [];
        if (control.input !== 'switch') {
          const oldLabel = old.options?.find((option) => option.value === value)?.label;
          if (
            oldLabel !== undefined &&
            nextOptions.some((option) => option.value !== value && option.label === oldLabel)
          )
            return [];
        }
        return [[control.id, value]];
      }
      if (control.type === 'multi') {
        const decoded = decodeMultiPromptValue(value);
        if (!decoded) return [];
        const nextOptions = control.options ?? [];
        const validOrder = nextOptions
          .map((option) => option.value)
          .filter((entry): entry is string => typeof entry === 'string');
        const validSet = new Set(validOrder);
        const kept = decoded.filter((entry) => {
          if (!validSet.has(entry)) return false;
          const oldLabel = old.options?.find((option) => option.value === entry)?.label;
          if (
            oldLabel !== undefined &&
            nextOptions.some((option) => option.value !== entry && option.label === oldLabel)
          )
            return false;
          return true;
        });
        const limit = control.maxSelected ?? validOrder.length;
        return [[control.id, encodeMultiPromptValue(kept.slice(0, limit), validOrder)]];
      }
      if (control.type === 'text') {
        if (typeof value !== 'string') return [];
        if (control.maxLength !== undefined && value.length > control.maxLength) return [];
        return [[control.id, value]];
      }
      if (
        control.type === 'number' &&
        (typeof value !== 'number' ||
          !Number.isFinite(value) ||
          (control.min !== undefined && value < control.min) ||
          (control.max !== undefined && value > control.max))
      )
        return [];
      if (control.type === 'boolean' && typeof value !== 'boolean') return [];
      return [[control.id, value]];
    })
  );
}
