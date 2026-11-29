import { canonicalJson } from './canonical-json.js';
import { promptControls } from './risu-prompt.js';
import type {
  CurrentPrompt,
  PromptCombinationOwner,
  PromptRole,
  SavedPromptCombination,
} from './product.js';
import type { RisuPrompt } from './risu-prompt.js';
import type { Json } from './transport.js';

export function combinationOwner(current: CurrentPrompt, role: PromptRole): PromptCombinationOwner {
  return current.presetId ? { kind: 'preset', id: current.presetId } : { kind: 'workspace', role };
}
export function matchesPromptCombination(
  item: SavedPromptCombination,
  owner: PromptCombinationOwner,
  role: PromptRole,
  program: RisuPrompt
): boolean {
  return (
    ownsPromptCombination(item, owner, role) &&
    item.controls !== undefined &&
    canonicalJson(item.controls as unknown as Json) ===
      canonicalJson(promptControls(program) as unknown as Json)
  );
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
  program: RisuPrompt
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
        old.label !== control.label ||
        value === undefined
      )
        return [];
      if (control.type === 'select' && !control.options?.some((option) => option.value === value))
        return [];
      if (
        control.type === 'select' &&
        old.options?.find((option) => option.value === value)?.label !==
          control.options?.find((option) => option.value === value)?.label
      )
        return [];
      if (control.type === 'text' && typeof value !== 'string') return [];
      return [[control.id, value]];
    })
  );
}
