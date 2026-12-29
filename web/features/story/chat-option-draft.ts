import type { ChatOptionState, OptionValues } from '../../../core/chat-options.js';
import {
  promptControls,
  reconcilePromptValues,
  type PromptValue,
} from '../../../core/risu-prompt.js';

export type OptionScope = 'fixed' | 'oneoff';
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
  return retained;
}

export function optionDraftValues(base: ChatOptionState, draft: OptionDraft) {
  const fixed = { ...base.fixedValues };
  const oneoff: OptionValues = {};
  for (const [id, edit] of Object.entries(draft)) {
    if ('value' in edit) {
      fixed[id] = edit.value;
      oneoff[id] = edit.value;
    } else {
      delete fixed[id];
      const control = (base.controls ?? promptControls(base.program)).find(
        (item) => item.id === id
      );
      oneoff[id] =
        base.globalValues[id] ??
        control?.default ??
        (control?.type === 'text'
          ? ''
          : control?.type === 'boolean'
            ? false
            : control?.type === 'multi'
              ? '[]'
              : '0');
    }
  }
  return { fixed, oneoff };
}

export function editOptionDraft(
  base: ChatOptionState,
  draft: OptionDraft,
  scope: OptionScope,
  values: OptionValues
): OptionDraft {
  const previous = optionDraftValues(base, draft)[scope];
  const next = { ...draft };
  for (const id of new Set([...Object.keys(previous), ...Object.keys(values)])) {
    const present = Object.hasOwn(values, id);
    if (present === Object.hasOwn(previous, id) && values[id] === previous[id]) continue;
    if (!present) {
      if (scope === 'fixed' && Object.hasOwn(base.fixedValues, id)) next[id] = { inherit: true };
      else delete next[id];
    } else if (
      scope === 'fixed' &&
      Object.hasOwn(base.fixedValues, id) &&
      values[id] === base.fixedValues[id]
    ) {
      delete next[id];
    } else next[id] = { value: values[id]! };
  }
  return next;
}
