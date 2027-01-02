import type { ChatOptionState, OptionValues } from '../../../core/chat-options.js';
import {
  promptControls,
  reconcilePromptValues,
  type PromptValue,
} from '../../../core/risu-prompt.js';

export type OptionDraft = Record<string, { value: PromptValue } | { inherit: true }>;

export function reviewOptionDraft(
  base: ChatOptionState,
  draft: OptionDraft,
  saved: ChatOptionState
): OptionDraft {
  if (base.binding.owner !== saved.binding.owner) return {};
  const before = base.controls ?? promptControls(base.program);
  const after = saved.controls ?? promptControls(saved.program);
  const retained: OptionDraft = {};
  for (const [id, edit] of Object.entries(draft)) {
    const previous = before.find((item) => item.id === id);
    const control = after.find((item) => item.id === id);
    if (!previous || !control || previous.type !== control.type) continue;
    if ('inherit' in edit) {
      retained[id] = edit;
      continue;
    }
    const value = edit.value;
    const { values, resetKeys } = reconcilePromptValues([control], { [id]: value });
    if (resetKeys.length) continue;
    if (
      control.type === 'select' &&
      previous.options?.find((option) => option.value === (value ?? previous.default))?.label !==
        control.options?.find((option) => option.value === (value ?? control.default))?.label
    )
      continue;
    retained[id] = { value: values[id]! };
  }
  return editOptionDraft(saved, optionDraftValues(saved, retained));
}

export function optionDraftValues(base: ChatOptionState, draft: OptionDraft): OptionValues {
  const fixed = { ...base.fixedValues };
  for (const [id, edit] of Object.entries(draft)) {
    if ('value' in edit) fixed[id] = edit.value;
    else delete fixed[id];
  }
  return fixed;
}

export function editOptionDraft(base: ChatOptionState, values: OptionValues): OptionDraft {
  const draft: OptionDraft = {};
  for (const id of Object.keys(base.fixedValues)) {
    if (!Object.hasOwn(values, id)) draft[id] = { inherit: true };
  }
  for (const [id, value] of Object.entries(values)) {
    if (value !== base.fixedValues[id]) draft[id] = { value };
  }
  return draft;
}
