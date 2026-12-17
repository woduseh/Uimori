import type { NativeWork } from '../../../core/native-work.js';
import {
  isWorkSelectCustomValue,
  type NativeWorkStartSetup,
  type WorkField,
  type WorkValue,
} from '../../../core/work-fields.js';

export function rawOptionalText(value: string): string | undefined {
  return value.length > 0 ? value : undefined;
}

export function cleanOptionalText(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : undefined;
}

export function cascadeControlUpdateToStartSetup(
  setup: NativeWorkStartSetup | undefined,
  previous: WorkField,
  updated: WorkField,
  options: { renamedOption?: { from: string; to: string } } = {}
): NativeWorkStartSetup | undefined {
  if (!setup) return undefined;
  let nextSetup = setup;

  if (previous.id !== updated.id) {
    nextSetup = {
      ...nextSetup,
      controlIds: nextSetup.controlIds.map((cid) => (cid === previous.id ? updated.id : cid)),
      ...(nextSetup.presets
        ? {
            presets: nextSetup.presets.map((preset) => {
              if (!(previous.id in preset.values)) return preset;
              const { [previous.id]: moved, ...rest } = preset.values;
              return { ...preset, values: { ...rest, [updated.id]: moved! } };
            }),
          }
        : {}),
    };
  }

  if (!nextSetup.presets?.length) return nextSetup;

  if (previous.type !== updated.type) {
    return {
      ...nextSetup,
      presets: nextSetup.presets.map((preset) => {
        if (!(updated.id in preset.values)) return preset;
        const { [updated.id]: _dropped, ...rest } = preset.values;
        return { ...preset, values: rest };
      }),
    };
  }

  if (updated.type === 'select') {
    const validOptionIds = new Set(updated.options.map((option) => option.id));
    const renamed = options.renamedOption;
    return {
      ...nextSetup,
      presets: nextSetup.presets.map((preset) => {
        if (!(updated.id in preset.values)) return preset;
        const value = preset.values[updated.id];
        if (isWorkSelectCustomValue(value)) {
          if (updated.allowCustomText !== true) {
            const { [updated.id]: _dropped, ...rest } = preset.values;
            return { ...preset, values: rest };
          }
          if (
            updated.customMaxLength !== undefined &&
            value.customText.length > updated.customMaxLength
          ) {
            const clipped = value.customText.slice(0, updated.customMaxLength).trim();
            if (!clipped) {
              const { [updated.id]: _dropped, ...rest } = preset.values;
              return { ...preset, values: rest };
            }
            return {
              ...preset,
              values: { ...preset.values, [updated.id]: { customText: clipped } },
            };
          }
          return preset;
        }
        if (typeof value === 'string') {
          const nextValue = renamed && value === renamed.from ? renamed.to : value;
          if (!validOptionIds.has(nextValue)) {
            const { [updated.id]: _dropped, ...rest } = preset.values;
            return { ...preset, values: rest };
          }
          if (nextValue !== value) {
            return { ...preset, values: { ...preset.values, [updated.id]: nextValue } };
          }
          return preset;
        }
        const { [updated.id]: _dropped, ...rest } = preset.values;
        return { ...preset, values: rest };
      }),
    };
  }

  if (updated.type === 'multi') {
    const validOptionIds = new Set(updated.options.map((option) => option.id));
    const renamed = options.renamedOption;
    const maxSelected = updated.maxSelected;
    return {
      ...nextSetup,
      presets: nextSetup.presets.map((preset) => {
        if (!(updated.id in preset.values)) return preset;
        const value = preset.values[updated.id];
        if (!Array.isArray(value)) {
          const { [updated.id]: _dropped, ...rest } = preset.values;
          return { ...preset, values: rest };
        }
        const seen = new Set<string>();
        let nextList: string[] = [];
        for (const item of value) {
          const mapped = renamed && item === renamed.from ? renamed.to : item;
          if (!validOptionIds.has(mapped) || seen.has(mapped)) continue;
          seen.add(mapped);
          nextList.push(mapped);
        }
        if (maxSelected !== undefined && nextList.length > maxSelected) {
          nextList = nextList.slice(0, maxSelected);
        }
        if (value.length > 0 && nextList.length === 0) {
          const { [updated.id]: _dropped, ...rest } = preset.values;
          return { ...preset, values: rest };
        }
        if (
          nextList.length === value.length &&
          nextList.every((entry, idx) => entry === value[idx])
        ) {
          return preset;
        }
        return { ...preset, values: { ...preset.values, [updated.id]: nextList } };
      }),
    };
  }

  return nextSetup;
}

export function normalizeNativeWorkControlsForSave(work: NativeWork): NativeWork {
  if (!work.controls && !work.startSetup) return work;
  const nextControls = work.controls?.map((field): WorkField => {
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
    return withBase as WorkField;
  });

  const nextStartSetup = work.startSetup
    ? (() => {
        const title = cleanOptionalText(work.startSetup.title);
        const description = cleanOptionalText(work.startSetup.description);
        const { title: _t, description: _d, presets: rawPresets, ...setupRest } = work.startSetup;
        const presets = rawPresets?.map((preset) => {
          const summary = cleanOptionalText(preset.summary);
          const { summary: _s, ...presetRest } = preset;
          const values: Record<string, WorkValue> = {};
          for (const [key, val] of Object.entries(preset.values)) {
            if (isWorkSelectCustomValue(val)) {
              const trimmed = val.customText.trim();
              if (trimmed) values[key] = { customText: trimmed };
            } else {
              values[key] = val;
            }
          }
          return {
            ...presetRest,
            ...(summary ? { summary } : {}),
            values,
          };
        });
        return {
          ...setupRest,
          ...(title ? { title } : {}),
          ...(description ? { description } : {}),
          ...(presets?.length ? { presets } : {}),
        };
      })()
    : undefined;

  return {
    ...work,
    ...(nextControls ? { controls: nextControls } : {}),
    ...(nextStartSetup ? { startSetup: nextStartSetup } : {}),
  };
}
