import type { PromptControl, PromptValue } from './risu-prompt.js';
import { ValidationError } from './validation-error.js';
import type {
  WorkBooleanField,
  WorkChoice,
  WorkField,
  WorkMultiField,
  WorkSelectField,
  WorkTextField,
  WorkValues,
} from './work-fields.js';
import { isWorkSelectCustomValue } from './work-fields.js';

export type NativePresetControlSlot = 'response-style' | 'reader-preference';

export type NativePresetControlMeta = {
  /** Which Zone 5 volatile block this control renders into (defaults to 'response-style'). */
  slot?: NativePresetControlSlot;
  /** Optional markdown heading grouping multiple active directives together (e.g. '### Genre Influences'). */
  heading?: string;
  /** Optional template using `{{value}}` when rendering text or custom select input. */
  template?: string;
};

export type NativePresetBooleanControl = WorkBooleanField & NativePresetControlMeta;
export type NativePresetSelectControl = WorkSelectField & NativePresetControlMeta;
export type NativePresetMultiControl = WorkMultiField & NativePresetControlMeta;
export type NativePresetTextControl = WorkTextField & NativePresetControlMeta;

export type NativePresetControl =
  | NativePresetBooleanControl
  | NativePresetSelectControl
  | NativePresetMultiControl
  | NativePresetTextControl;

/**
 * Dedicated caps for Native Creative Preset declarative controls.
 * Decoupled from `WORK_FIELDS_MAX` (40) / `WORK_CHOICES_MAX` (30) so rich presets
 * like Phēmē (54 toggles / 30+ genres + user extensions) fit comfortably.
 */
export const NATIVE_PRESET_CONTROLS_MAX = 80;
export const NATIVE_PRESET_CHOICES_MAX = 60;
export const NATIVE_PRESET_CUSTOM_TEXT_DEFAULT_MAX = 200;
export const NATIVE_PRESET_CUSTOM_TEXT_MAX = 1_000;
export const NATIVE_PRESET_TEXT_DEFAULT_MAX = 2_000;
export const NATIVE_PRESET_TEXT_MAX = 8_000;
export const NATIVE_PRESET_INTENT_MAX = 1_500;
export const NATIVE_PRESET_TEMPLATE_MAX = 2_000;
export const NATIVE_PRESET_HEADING_MAX = 160;
export const NATIVE_PRESET_LABEL_MAX = 120;
export const NATIVE_PRESET_GROUP_MAX = 80;
export const NATIVE_PRESET_DESCRIPTION_MAX = 400;
export const NATIVE_PRESET_PLACEHOLDER_MAX = 200;

/**
 * Prefix encoding free-text entries of `select` (`allowCustomText: true`) controls inside
 * the existing primitive `PromptValue` (`string | number | boolean | null`) storage contract.
 * Because `WorkChoice.id` matches SAFE_ID_PATTERN (`[A-Za-z0-9_.-]`), it never contains `:`.
 */
export const NATIVE_SELECT_CUSTOM_PREFIX = 'custom:' as const;

const SAFE_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/u;
const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const SLOTS = new Set<string>(['response-style', 'reader-preference']);

function failPresetControl(detail: string): never {
  throw new ValidationError(400, 'NATIVE_CREATIVE_PROGRAM_INVALID', detail);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
      Reflect.ownKeys(value).every((key) => typeof key === 'string')
  );
}

function assertPlainObject(
  value: unknown,
  allowed: readonly string[],
  label: string
): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    failPresetControl(`${label} must be a plain object.`);
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.includes(key)) {
      failPresetControl(`${label} contains unknown field "${String(key)}".`);
    }
  }
  return value;
}

function validId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SAFE_ID_PATTERN.test(value) || FORBIDDEN_IDS.has(value)) {
    failPresetControl(`${label} must be a safe ASCII identifier (1..64 chars).`);
  }
  return value;
}

function nonBlankString(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string') failPresetControl(`${label} must be a string.`);
  const trimmed = value.replace(/\r\n?/gu, '\n').trim();
  if (!trimmed || trimmed.length > max) {
    failPresetControl(`${label} must be a non-empty string (<= ${max} chars).`);
  }
  return trimmed;
}

function positiveIntInRange(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    failPresetControl(`${label} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

export function encodeSelectCustomPromptValue(customText: string): string {
  const trimmed = customText.replace(/\r\n?/gu, '\n').trim();
  return trimmed ? `${NATIVE_SELECT_CUSTOM_PREFIX}${trimmed}` : '';
}

export function decodeSelectCustomPromptValue(value: PromptValue | undefined): string | null {
  if (typeof value !== 'string' || !value.startsWith(NATIVE_SELECT_CUSTOM_PREFIX)) return null;
  return value.slice(NATIVE_SELECT_CUSTOM_PREFIX.length);
}

export function encodeMultiPromptValue(
  selectedIds: readonly string[],
  optionOrder?: readonly string[]
): string {
  const unique = new Set<string>();
  const rawOrder: string[] = [];
  for (const item of selectedIds) {
    if (typeof item === 'string' && !unique.has(item)) {
      unique.add(item);
      rawOrder.push(item);
    }
  }
  if (!optionOrder) {
    return JSON.stringify([...rawOrder].sort());
  }
  const ordered: string[] = [];
  const placed = new Set<string>();
  for (const optionId of optionOrder) {
    if (unique.has(optionId) && !placed.has(optionId)) {
      ordered.push(optionId);
      placed.add(optionId);
    }
  }
  for (const id of rawOrder) {
    if (!placed.has(id)) ordered.push(id);
  }
  return JSON.stringify(ordered);
}

export function decodeMultiPromptValue(value: PromptValue | undefined): string[] | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) return null;
    return parsed as string[];
  } catch {
    return null;
  }
}

export function nativePresetControlFactoryDefault(control: NativePresetControl): PromptValue {
  if (control.type === 'boolean') return control.default ?? false;
  if (control.type === 'select') return control.default ?? control.options[0]!.id;
  if (control.type === 'multi') {
    return encodeMultiPromptValue(
      control.default ?? [],
      control.options.map((option) => option.id)
    );
  }
  return control.default ?? '';
}

export function nativePresetControlToPromptControl(
  control: NativePresetControl,
  defaultOverride?: PromptValue
): PromptControl {
  const fallback = nativePresetControlFactoryDefault(control);
  const resolvedDefault = defaultOverride !== undefined ? defaultOverride : fallback;
  const base = {
    id: control.id,
    label: control.label,
    ...(control.description !== undefined ? { description: control.description } : {}),
    ...(control.group !== undefined ? { group: control.group } : {}),
  };

  if (control.type === 'boolean') {
    return {
      ...base,
      type: 'boolean',
      default: typeof resolvedDefault === 'boolean' ? resolvedDefault : Boolean(fallback),
    };
  }

  if (control.type === 'select') {
    return {
      ...base,
      type: 'select',
      default: typeof resolvedDefault === 'string' ? resolvedDefault : String(fallback),
      options: control.options.map((option) => ({ label: option.label, value: option.id })),
      ...(control.allowCustomText === true ? { allowCustomText: true } : {}),
      ...(control.customPlaceholder !== undefined
        ? { customPlaceholder: control.customPlaceholder }
        : {}),
      ...(control.customMaxLength !== undefined
        ? { customMaxLength: control.customMaxLength }
        : {}),
    };
  }

  if (control.type === 'multi') {
    const optionOrder = control.options.map((option) => option.id);
    const decoded = decodeMultiPromptValue(resolvedDefault);
    return {
      ...base,
      type: 'multi',
      default: decoded ? encodeMultiPromptValue(decoded, optionOrder) : String(fallback),
      options: control.options.map((option) => ({ label: option.label, value: option.id })),
      ...(control.maxSelected !== undefined ? { maxSelected: control.maxSelected } : {}),
    };
  }

  return {
    ...base,
    type: 'text',
    input: control.multiline ? 'textarea' : 'text',
    default: typeof resolvedDefault === 'string' ? resolvedDefault : String(fallback),
    ...(control.maxLength !== undefined ? { maxLength: control.maxLength } : {}),
  };
}

export function nativePresetControlsToPromptControls(
  controls: readonly NativePresetControl[] | undefined,
  defaultControlValues?: Readonly<Record<string, PromptValue>>
): PromptControl[] {
  if (!controls?.length) return [];
  return controls.map((control) =>
    nativePresetControlToPromptControl(
      control,
      defaultControlValues && Object.hasOwn(defaultControlValues, control.id)
        ? defaultControlValues[control.id]
        : undefined
    )
  );
}

export function workValuesToPromptRecord(
  controls: readonly NativePresetControl[],
  values: WorkValues
): Record<string, PromptValue> {
  const out: Record<string, PromptValue> = {};
  for (const control of controls) {
    if (!Object.hasOwn(values, control.id)) continue;
    const raw = values[control.id];
    if (control.type === 'boolean') {
      if (typeof raw === 'boolean') out[control.id] = raw;
      continue;
    }
    if (control.type === 'select') {
      if (typeof raw === 'string') {
        out[control.id] = raw;
      } else if (isWorkSelectCustomValue(raw)) {
        const encoded = encodeSelectCustomPromptValue(raw.customText);
        out[control.id] = encoded || (control.default ?? control.options[0]!.id);
      }
      continue;
    }
    if (control.type === 'multi') {
      if (Array.isArray(raw)) {
        out[control.id] = encodeMultiPromptValue(
          raw,
          control.options.map((option) => option.id)
        );
      }
      continue;
    }
    if (typeof raw === 'string') {
      out[control.id] = raw;
    }
  }
  return out;
}

export function workValuesFromPromptRecord(
  controls: readonly NativePresetControl[],
  record: Readonly<Record<string, PromptValue>>
): WorkValues {
  const out: WorkValues = {};
  for (const control of controls) {
    const raw = Object.hasOwn(record, control.id)
      ? record[control.id]
      : nativePresetControlFactoryDefault(control);
    if (control.type === 'boolean') {
      out[control.id] = raw === true;
      continue;
    }
    if (control.type === 'select') {
      const custom = decodeSelectCustomPromptValue(raw);
      if (custom !== null && control.allowCustomText === true && custom.trim()) {
        out[control.id] = { customText: custom.trim() };
      } else if (typeof raw === 'string' && control.options.some((o) => o.id === raw)) {
        out[control.id] = raw;
      } else {
        out[control.id] = control.default ?? control.options[0]!.id;
      }
      continue;
    }
    if (control.type === 'multi') {
      const decoded = decodeMultiPromptValue(raw);
      const validIds = new Set(control.options.map((option) => option.id));
      out[control.id] = decoded
        ? decoded.filter((id) => validIds.has(id))
        : [...(control.default ?? [])];
      continue;
    }
    out[control.id] = typeof raw === 'string' ? raw : (control.default ?? '');
  }
  return out;
}

function validatePresetChoices(value: unknown, label: string): WorkChoice[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > NATIVE_PRESET_CHOICES_MAX) {
    failPresetControl(
      `${label}.options must be a non-empty array (<= ${NATIVE_PRESET_CHOICES_MAX}).`
    );
  }
  const seen = new Set<string>();
  return value.map((item, idx) => {
    const raw = assertPlainObject(item, ['id', 'label', 'intent'], `${label}.options[${idx}]`);
    const id = validId(raw.id, `${label}.options[${idx}].id`);
    if (seen.has(id)) failPresetControl(`${label}.options contains duplicate id "${id}".`);
    seen.add(id);
    const choiceLabel = nonBlankString(
      raw.label,
      NATIVE_PRESET_LABEL_MAX,
      `${label}.options[${idx}].label`
    );
    const intent =
      raw.intent !== undefined
        ? nonBlankString(raw.intent, NATIVE_PRESET_INTENT_MAX, `${label}.options[${idx}].intent`)
        : undefined;
    return {
      id,
      label: choiceLabel,
      ...(intent !== undefined ? { intent } : {}),
    };
  });
}

export function validateNativePresetControls(value: unknown): NativePresetControl[] {
  if (!Array.isArray(value) || value.length > NATIVE_PRESET_CONTROLS_MAX) {
    failPresetControl(`program.controls must be an array (<= ${NATIVE_PRESET_CONTROLS_MAX}).`);
  }
  const seenIds = new Set<string>();
  return value.map((item, idx) => {
    const labelPrefix = `program.controls[${idx}]`;
    if (!isPlainRecord(item)) failPresetControl(`${labelPrefix} must be a plain object.`);
    const type = item.type;
    if (type !== 'boolean' && type !== 'select' && type !== 'multi' && type !== 'text') {
      failPresetControl(`${labelPrefix}.type must be boolean, select, multi, or text.`);
    }
    const baseAllowed = [
      'id',
      'type',
      'label',
      'group',
      'description',
      'slot',
      'heading',
      'template',
    ];
    const typeAllowed: Record<WorkField['type'], readonly string[]> = {
      boolean: ['default', 'intent'],
      select: ['options', 'default', 'allowCustomText', 'customPlaceholder', 'customMaxLength'],
      multi: ['options', 'default', 'maxSelected'],
      text: ['placeholder', 'default', 'multiline', 'maxLength'],
    };
    const raw = assertPlainObject(item, [...baseAllowed, ...typeAllowed[type]], labelPrefix);
    const id = validId(raw.id, `${labelPrefix}.id`);
    if (seenIds.has(id)) failPresetControl(`program.controls contains duplicate id "${id}".`);
    seenIds.add(id);
    const label = nonBlankString(raw.label, NATIVE_PRESET_LABEL_MAX, `${labelPrefix}.label`);
    const group =
      raw.group !== undefined
        ? nonBlankString(raw.group, NATIVE_PRESET_GROUP_MAX, `${labelPrefix}.group`)
        : undefined;
    const description =
      raw.description !== undefined
        ? nonBlankString(
            raw.description,
            NATIVE_PRESET_DESCRIPTION_MAX,
            `${labelPrefix}.description`
          )
        : undefined;
    let slot: NativePresetControlSlot | undefined;
    if (raw.slot !== undefined) {
      if (typeof raw.slot !== 'string' || !SLOTS.has(raw.slot)) {
        failPresetControl(`${labelPrefix}.slot must be "response-style" or "reader-preference".`);
      }
      slot = raw.slot as NativePresetControlSlot;
    }
    const heading =
      raw.heading !== undefined
        ? nonBlankString(raw.heading, NATIVE_PRESET_HEADING_MAX, `${labelPrefix}.heading`)
        : undefined;
    const template =
      raw.template !== undefined
        ? nonBlankString(raw.template, NATIVE_PRESET_TEMPLATE_MAX, `${labelPrefix}.template`)
        : undefined;

    const base = {
      id,
      label,
      ...(group !== undefined ? { group } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(slot !== undefined ? { slot } : {}),
      ...(heading !== undefined ? { heading } : {}),
      ...(template !== undefined ? { template } : {}),
    };

    if (type === 'boolean') {
      const intent = nonBlankString(raw.intent, NATIVE_PRESET_INTENT_MAX, `${labelPrefix}.intent`);
      if (raw.default !== undefined && typeof raw.default !== 'boolean') {
        failPresetControl(`${labelPrefix}.default must be a boolean.`);
      }
      return {
        ...base,
        type: 'boolean',
        intent,
        ...(raw.default !== undefined ? { default: raw.default } : {}),
      };
    }

    if (type === 'select') {
      const optionsList = validatePresetChoices(raw.options, labelPrefix);
      const optionIds = new Set(optionsList.map((choice) => choice.id));
      let defaultId: string | undefined;
      if (raw.default !== undefined) {
        defaultId = validId(raw.default, `${labelPrefix}.default`);
        if (!optionIds.has(defaultId)) {
          failPresetControl(`${labelPrefix}.default must reference an existing option id.`);
        }
      }
      let allowCustomText: boolean | undefined;
      if (raw.allowCustomText !== undefined) {
        if (typeof raw.allowCustomText !== 'boolean') {
          failPresetControl(`${labelPrefix}.allowCustomText must be a boolean.`);
        }
        allowCustomText = raw.allowCustomText;
      }
      const customPlaceholder =
        raw.customPlaceholder !== undefined
          ? nonBlankString(
              raw.customPlaceholder,
              NATIVE_PRESET_PLACEHOLDER_MAX,
              `${labelPrefix}.customPlaceholder`
            )
          : undefined;
      const customMaxLength =
        raw.customMaxLength !== undefined
          ? positiveIntInRange(
              raw.customMaxLength,
              1,
              NATIVE_PRESET_CUSTOM_TEXT_MAX,
              `${labelPrefix}.customMaxLength`
            )
          : undefined;
      return {
        ...base,
        type: 'select',
        options: optionsList,
        ...(defaultId !== undefined ? { default: defaultId } : {}),
        ...(allowCustomText !== undefined ? { allowCustomText } : {}),
        ...(customPlaceholder !== undefined ? { customPlaceholder } : {}),
        ...(customMaxLength !== undefined ? { customMaxLength } : {}),
      };
    }

    if (type === 'multi') {
      const optionsList = validatePresetChoices(raw.options, labelPrefix);
      const optionIds = new Set(optionsList.map((choice) => choice.id));
      const maxSelected =
        raw.maxSelected !== undefined
          ? positiveIntInRange(raw.maxSelected, 1, optionsList.length, `${labelPrefix}.maxSelected`)
          : undefined;
      let defaultList: string[] | undefined;
      if (raw.default !== undefined) {
        if (!Array.isArray(raw.default)) {
          failPresetControl(`${labelPrefix}.default must be an array of option ids.`);
        }
        const seenDefault = new Set<string>();
        defaultList = raw.default.map((entry, defaultIdx) => {
          const optionId = validId(entry, `${labelPrefix}.default[${defaultIdx}]`);
          if (!optionIds.has(optionId) || seenDefault.has(optionId)) {
            failPresetControl(`${labelPrefix}.default contains invalid or duplicate option id.`);
          }
          seenDefault.add(optionId);
          return optionId;
        });
        if (defaultList.length > (maxSelected ?? optionsList.length)) {
          failPresetControl(`${labelPrefix}.default exceeds maxSelected.`);
        }
      }
      return {
        ...base,
        type: 'multi',
        options: optionsList,
        ...(defaultList !== undefined ? { default: defaultList } : {}),
        ...(maxSelected !== undefined ? { maxSelected } : {}),
      };
    }

    const placeholder =
      raw.placeholder !== undefined
        ? nonBlankString(
            raw.placeholder,
            NATIVE_PRESET_PLACEHOLDER_MAX,
            `${labelPrefix}.placeholder`
          )
        : undefined;
    let multiline: boolean | undefined;
    if (raw.multiline !== undefined) {
      if (typeof raw.multiline !== 'boolean') {
        failPresetControl(`${labelPrefix}.multiline must be a boolean.`);
      }
      multiline = raw.multiline;
    }
    const maxLength =
      raw.maxLength !== undefined
        ? positiveIntInRange(raw.maxLength, 1, NATIVE_PRESET_TEXT_MAX, `${labelPrefix}.maxLength`)
        : undefined;
    const effectiveMax = maxLength ?? NATIVE_PRESET_TEXT_DEFAULT_MAX;
    let defaultText: string | undefined;
    if (raw.default !== undefined) {
      if (typeof raw.default !== 'string') {
        failPresetControl(`${labelPrefix}.default must be a string.`);
      }
      const normalized = raw.default.replace(/\r\n?/gu, '\n').trim();
      if (normalized.length > effectiveMax) {
        failPresetControl(`${labelPrefix}.default exceeds maxLength (${effectiveMax}).`);
      }
      defaultText = normalized;
    }
    return {
      ...base,
      type: 'text',
      ...(placeholder !== undefined ? { placeholder } : {}),
      ...(defaultText !== undefined ? { default: defaultText } : {}),
      ...(multiline !== undefined ? { multiline } : {}),
      ...(maxLength !== undefined ? { maxLength } : {}),
    };
  });
}

export function validateNativePresetDefaultControlValues(
  controls: readonly NativePresetControl[],
  value: unknown
): Record<string, PromptValue> {
  if (!isPlainRecord(value)) {
    failPresetControl('program.defaultControlValues must be a plain object.');
  }
  const byId = new Map(controls.map((control) => [control.id, control]));
  const out: Record<string, PromptValue> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || FORBIDDEN_IDS.has(key)) {
      failPresetControl(`program.defaultControlValues contains invalid key "${String(key)}".`);
    }
    const control = byId.get(key);
    if (!control) {
      failPresetControl(`program.defaultControlValues references unknown control "${key}".`);
    }
    const raw = value[key];
    if (control.type === 'boolean') {
      if (typeof raw !== 'boolean') {
        failPresetControl(`program.defaultControlValues.${key} must be a boolean.`);
      }
      out[key] = raw;
      continue;
    }
    if (control.type === 'select') {
      if (typeof raw !== 'string') {
        failPresetControl(`program.defaultControlValues.${key} must be a string.`);
      }
      if (control.options.some((option) => option.id === raw)) {
        out[key] = raw;
        continue;
      }
      const custom = decodeSelectCustomPromptValue(raw);
      if (custom !== null && control.allowCustomText === true) {
        const trimmed = custom.replace(/\r\n?/gu, '\n').trim();
        const limit = control.customMaxLength ?? NATIVE_PRESET_CUSTOM_TEXT_DEFAULT_MAX;
        if (!trimmed || trimmed.length > limit) {
          failPresetControl(
            `program.defaultControlValues.${key} custom text must be 1..${limit} chars.`
          );
        }
        out[key] = `${NATIVE_SELECT_CUSTOM_PREFIX}${trimmed}`;
        continue;
      }
      failPresetControl(`program.defaultControlValues.${key} is not a valid option.`);
    }
    if (control.type === 'multi') {
      const decoded = decodeMultiPromptValue(raw as PromptValue);
      if (!decoded) {
        failPresetControl(
          `program.defaultControlValues.${key} must be a JSON string array of option ids.`
        );
      }
      const optionIds = new Set(control.options.map((option) => option.id));
      const seen = new Set<string>();
      for (const entry of decoded) {
        if (!optionIds.has(entry) || seen.has(entry)) {
          failPresetControl(
            `program.defaultControlValues.${key} contains invalid or duplicate option "${entry}".`
          );
        }
        seen.add(entry);
      }
      const limit = control.maxSelected ?? control.options.length;
      if (decoded.length > limit) {
        failPresetControl(`program.defaultControlValues.${key} exceeds maxSelected (${limit}).`);
      }
      out[key] = encodeMultiPromptValue(
        decoded,
        control.options.map((option) => option.id)
      );
      continue;
    }
    if (typeof raw !== 'string') {
      failPresetControl(`program.defaultControlValues.${key} must be a string.`);
    }
    const normalized = raw.replace(/\r\n?/gu, '\n').trim();
    const limit = control.maxLength ?? NATIVE_PRESET_TEXT_DEFAULT_MAX;
    if (normalized.length > limit) {
      failPresetControl(`program.defaultControlValues.${key} exceeds maxLength (${limit}).`);
    }
    out[key] = normalized;
  }
  return out;
}

export type RenderedNativePresetControls = {
  responseStyleBlocks: string[];
  readerPreferenceBlocks: string[];
};

function renderTemplate(template: string, value: string): string {
  return template.replaceAll('{{value}}', () => value).trim();
}

/**
 * Renders active declarative control values into Zone 5 volatile directive blocks.
 * Neutral/default values without an intent emit 0 tokens; Zone 1-4 prefix cache stays 100% intact.
 */
export function renderNativePresetControlDirectives(
  controls: readonly NativePresetControl[] | undefined,
  values: Readonly<Record<string, PromptValue>>
): RenderedNativePresetControls {
  if (!controls?.length) {
    return { responseStyleBlocks: [], readerPreferenceBlocks: [] };
  }

  type Bucket = { heading?: string; lines: string[] };
  const slotBuckets: Record<NativePresetControlSlot, Bucket[]> = {
    'response-style': [],
    'reader-preference': [],
  };
  const headingBuckets: Record<NativePresetControlSlot, Map<string, Bucket>> = {
    'response-style': new Map(),
    'reader-preference': new Map(),
  };

  const pushLines = (
    slot: NativePresetControlSlot,
    heading: string | undefined,
    lines: readonly string[]
  ) => {
    const clean = lines.map((line) => line.trim()).filter(Boolean);
    if (clean.length === 0) return;
    if (heading) {
      const existing = headingBuckets[slot].get(heading);
      if (existing) {
        existing.lines.push(...clean);
      } else {
        const bucket: Bucket = { heading, lines: [...clean] };
        headingBuckets[slot].set(heading, bucket);
        slotBuckets[slot].push(bucket);
      }
      return;
    }
    for (const line of clean) {
      slotBuckets[slot].push({ lines: [line] });
    }
  };

  for (const control of controls) {
    const slot: NativePresetControlSlot = control.slot ?? 'response-style';
    const raw = Object.hasOwn(values, control.id)
      ? values[control.id]
      : nativePresetControlFactoryDefault(control);
    if (raw === undefined || raw === null) continue;

    if (control.type === 'boolean') {
      if (raw === true) {
        pushLines(slot, control.heading, [control.intent]);
      }
      continue;
    }

    if (control.type === 'select') {
      const custom = decodeSelectCustomPromptValue(raw);
      if (custom !== null && control.allowCustomText === true) {
        const trimmed = custom.replace(/\r\n?/gu, '\n').trim();
        if (trimmed) {
          const line = control.template
            ? renderTemplate(control.template, trimmed)
            : `- ${control.label}: ${trimmed}`;
          pushLines(slot, control.heading, [line]);
        }
        continue;
      }
      if (typeof raw === 'string') {
        const option = control.options.find((item) => item.id === raw);
        if (option?.intent?.trim()) {
          pushLines(slot, control.heading, [option.intent]);
        }
      }
      continue;
    }

    if (control.type === 'multi') {
      const selected = decodeMultiPromptValue(raw);
      if (!selected?.length) continue;
      const selectedSet = new Set(selected);
      const lines: string[] = [];
      for (const option of control.options) {
        if (!selectedSet.has(option.id)) continue;
        if (option.intent?.trim()) lines.push(option.intent);
      }
      pushLines(slot, control.heading, lines);
      continue;
    }

    if (typeof raw === 'string') {
      const trimmed = raw.replace(/\r\n?/gu, '\n').trim();
      if (!trimmed) continue;
      const line = control.template
        ? renderTemplate(control.template, trimmed)
        : slot === 'reader-preference'
          ? trimmed
          : `- ${control.label}: ${trimmed}`;
      pushLines(slot, control.heading, [line]);
    }
  }

  const finalize = (buckets: Bucket[]): string[] =>
    buckets
      .map((bucket) =>
        bucket.heading ? `${bucket.heading}\n${bucket.lines.join('\n')}` : bucket.lines.join('\n\n')
      )
      .filter(Boolean);

  return {
    responseStyleBlocks: finalize(slotBuckets['response-style']),
    readerPreferenceBlocks: finalize(slotBuckets['reader-preference']),
  };
}
