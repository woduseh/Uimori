import type { NativeWork } from '../../../core/native-work.js';
import type { WorkField } from '../../../core/work-fields.js';

export function rawOptionalText(value: string): string | undefined {
  return value.length > 0 ? value : undefined;
}

export function cleanOptionalText(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : undefined;
}

export function normalizeNativeWorkControlsForSave(work: NativeWork): NativeWork {
  if (!work.controls) return work;
  const nextControls = work.controls.map((field): WorkField => {
    const group = cleanOptionalText(field.group);
    const description = cleanOptionalText(field.description);
    const { group: _g, description: _d, ...baseRest } = field;
    const withBase = {
      ...baseRest,
      ...(group ? { group } : {}),
      ...(description ? { description } : {}),
    };
    if (field.type === 'select') {
      const options = field.options.map((option) => {
        const intent = cleanOptionalText(option.intent);
        const { intent: _i, ...optRest } = option;
        return intent ? { ...optRest, intent } : optRest;
      });
      const customPlaceholder = cleanOptionalText(field.customPlaceholder);
      const { customPlaceholder: _cp, ...selectRest } = withBase as Extract<
        WorkField,
        { type: 'select' }
      >;
      return {
        ...selectRest,
        options,
        ...(customPlaceholder ? { customPlaceholder } : {}),
      };
    }
    if (field.type === 'multi') {
      const options = field.options.map((option) => {
        const intent = cleanOptionalText(option.intent);
        const { intent: _i, ...optRest } = option;
        return intent ? { ...optRest, intent } : optRest;
      });
      return { ...(withBase as Extract<WorkField, { type: 'multi' }>), options };
    }
    if (field.type === 'text') {
      const placeholder = cleanOptionalText(field.placeholder);
      const { placeholder: _p, ...textRest } = withBase as Extract<WorkField, { type: 'text' }>;
      return {
        ...textRest,
        ...(placeholder ? { placeholder } : {}),
      };
    }
    if (field.type === 'number') {
      const unit = cleanOptionalText(field.unit);
      const intent = cleanOptionalText(field.intent);
      const {
        unit: _u,
        intent: _i,
        ...numRest
      } = withBase as Extract<WorkField, { type: 'number' }>;
      return {
        ...numRest,
        ...(unit ? { unit } : {}),
        ...(intent ? { intent } : {}),
      };
    }
    return withBase as WorkField;
  });

  return {
    ...work,
    controls: nextControls,
  };
}
