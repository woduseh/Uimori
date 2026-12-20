import { canonicalJson } from './canonical-json.js';
import type { Json } from './transport.js';
import { ValidationError } from './validation-error.js';

export type WorkSelectCustomValue = {
  customText: string;
};

export type WorkValue = boolean | number | string | WorkSelectCustomValue | string[];

export type WorkValues = Record<string, WorkValue>;

export type WorkChoice = {
  id: string;
  label: string;
  /** Calm narrative intent injected when selected; omitted = neutral default (0 tokens). */
  intent?: string;
};

type WorkFieldBase = {
  id: string;
  label: string;
  group?: string;
  description?: string;
};

export type WorkBooleanField = WorkFieldBase & {
  type: 'boolean';
  default?: boolean;
  intent: string;
};

export type WorkSelectField = WorkFieldBase & {
  type: 'select';
  options: WorkChoice[];
  default?: string;
  /** true allows free-text entry stored as { customText } so it never collides with option IDs. */
  allowCustomText?: boolean;
  customPlaceholder?: string;
  customMaxLength?: number;
};

export type WorkMultiField = WorkFieldBase & {
  type: 'multi';
  options: WorkChoice[];
  default?: string[];
  maxSelected?: number;
};

export type WorkTextField = WorkFieldBase & {
  type: 'text';
  placeholder?: string;
  default?: string;
  multiline?: boolean;
  maxLength?: number;
};

export type WorkNumberField = WorkFieldBase & {
  type: 'number';
  min?: number;
  max?: number;
  step?: number;
  default?: number;
  unit?: string;
  intent?: string;
};

export type WorkField =
  | WorkBooleanField
  | WorkSelectField
  | WorkMultiField
  | WorkTextField
  | WorkNumberField;

export type WorkSession = {
  fields: WorkField[];
  initialValues: WorkValues;
};

export type FrozenWorkDirection = {
  values: WorkValues;
  digest: string;
};

export type WorkValueSummaryItem = {
  fieldId: string;
  label: string;
  group?: string;
  displayValue: string;
  isDefault: boolean;
};

export const WORK_FIELDS_MAX = 40;
export const WORK_CHOICES_MAX = 30;
export const WORK_CUSTOM_TEXT_DEFAULT_MAX = 200;
export const WORK_CUSTOM_TEXT_MAX = 500;
export const WORK_TEXT_DEFAULT_MAX = 500;
export const WORK_TEXT_MAX = 1000;
export const WORK_INTENT_MAX = 600;
export const WORK_LABEL_MAX = 120;
export const WORK_GROUP_MAX = 80;
export const WORK_DESCRIPTION_MAX = 400;
export const WORK_PLACEHOLDER_MAX = 200;
export const WORK_UNIT_MAX = 24;
export const WORK_NUMBER_ABS_MAX = 1_000_000_000;

const SAFE_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/u;
const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);

type WorkErrorCode = 'NATIVE_WORK_INVALID' | 'INVALID_REQUEST';

function fail(code: WorkErrorCode, reason: string): never {
  throw new ValidationError(400, code, reason);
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

function plainObject(
  value: unknown,
  allowed: readonly string[],
  code: WorkErrorCode,
  reason: string
): Record<string, unknown> {
  if (
    !isPlainRecord(value) ||
    Reflect.ownKeys(value).some((key) => typeof key !== 'string' || !allowed.includes(key))
  ) {
    fail(code, reason);
  }
  return value;
}

function validId(value: unknown, code: WorkErrorCode, reason: string): string {
  if (typeof value !== 'string' || !SAFE_ID_PATTERN.test(value) || FORBIDDEN_IDS.has(value)) {
    fail(code, reason);
  }
  return value;
}

function nonBlankString(value: unknown, max: number, code: WorkErrorCode, reason: string): string {
  if (typeof value !== 'string') fail(code, reason);
  const trimmed = value.replace(/\r\n?/gu, '\n').trim();
  if (!trimmed || trimmed.length > max) fail(code, reason);
  return trimmed;
}

function positiveIntInRange(
  value: unknown,
  min: number,
  max: number,
  code: WorkErrorCode,
  reason: string
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    fail(code, reason);
  }
  return value;
}

function finiteNumberInRange(
  value: unknown,
  min: number,
  max: number,
  code: WorkErrorCode,
  reason: string
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    fail(code, reason);
  }
  return Object.is(value, -0) ? 0 : value;
}

export function isWorkSelectCustomValue(value: unknown): value is WorkSelectCustomValue {
  if (!isPlainRecord(value)) return false;
  const keys = Reflect.ownKeys(value);
  return keys.length === 1 && keys[0] === 'customText' && typeof value.customText === 'string';
}

function validateWorkChoices(
  value: unknown,
  code: WorkErrorCode,
  reasonPrefix: string
): WorkChoice[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > WORK_CHOICES_MAX) {
    fail(code, `${reasonPrefix}_OPTIONS`);
  }
  const seen = new Set<string>();
  return value.map((item) => {
    const raw = plainObject(item, ['id', 'label', 'intent'], code, `${reasonPrefix}_OPTION_FIELDS`);
    const id = validId(raw.id, code, `${reasonPrefix}_OPTION_ID`);
    if (seen.has(id)) fail(code, `${reasonPrefix}_OPTION_DUPLICATE`);
    seen.add(id);
    const label = nonBlankString(raw.label, WORK_LABEL_MAX, code, `${reasonPrefix}_OPTION_LABEL`);
    const intent =
      raw.intent !== undefined
        ? nonBlankString(raw.intent, WORK_INTENT_MAX, code, `${reasonPrefix}_OPTION_INTENT`)
        : undefined;
    return {
      id,
      label,
      ...(intent !== undefined ? { intent } : {}),
    };
  });
}

export function validateWorkFields(
  value: unknown,
  options: { errorCode?: WorkErrorCode } = {}
): WorkField[] {
  const code = options.errorCode ?? 'NATIVE_WORK_INVALID';
  if (!Array.isArray(value) || value.length > WORK_FIELDS_MAX) {
    fail(code, 'WORK_FIELDS_LIMIT');
  }
  const seenIds = new Set<string>();
  return value.map((item) => {
    if (!isPlainRecord(item)) fail(code, 'WORK_FIELD_OBJECT');
    const type = item.type;
    if (
      type !== 'boolean' &&
      type !== 'select' &&
      type !== 'multi' &&
      type !== 'text' &&
      type !== 'number'
    ) {
      fail(code, 'WORK_FIELD_TYPE');
    }
    const baseAllowed = ['id', 'type', 'label', 'group', 'description'];
    const typeAllowed: Record<WorkField['type'], readonly string[]> = {
      boolean: ['default', 'intent'],
      select: ['options', 'default', 'allowCustomText', 'customPlaceholder', 'customMaxLength'],
      multi: ['options', 'default', 'maxSelected'],
      text: ['placeholder', 'default', 'multiline', 'maxLength'],
      number: ['min', 'max', 'step', 'default', 'unit', 'intent'],
    };
    const raw = plainObject(
      item,
      [...baseAllowed, ...typeAllowed[type]],
      code,
      'WORK_FIELD_FIELDS'
    );
    const id = validId(raw.id, code, 'WORK_FIELD_ID');
    if (seenIds.has(id)) fail(code, 'WORK_FIELD_DUPLICATE_ID');
    seenIds.add(id);
    const label = nonBlankString(raw.label, WORK_LABEL_MAX, code, 'WORK_FIELD_LABEL');
    const group =
      raw.group !== undefined
        ? nonBlankString(raw.group, WORK_GROUP_MAX, code, 'WORK_FIELD_GROUP')
        : undefined;
    const description =
      raw.description !== undefined
        ? nonBlankString(raw.description, WORK_DESCRIPTION_MAX, code, 'WORK_FIELD_DESCRIPTION')
        : undefined;
    const base: WorkFieldBase = {
      id,
      label,
      ...(group !== undefined ? { group } : {}),
      ...(description !== undefined ? { description } : {}),
    };

    if (type === 'boolean') {
      const intent = nonBlankString(raw.intent, WORK_INTENT_MAX, code, 'WORK_FIELD_BOOLEAN_INTENT');
      if (raw.default !== undefined && typeof raw.default !== 'boolean') {
        fail(code, 'WORK_FIELD_BOOLEAN_DEFAULT');
      }
      return {
        ...base,
        type: 'boolean',
        intent,
        ...(raw.default !== undefined ? { default: raw.default } : {}),
      };
    }

    if (type === 'select') {
      const optionsList = validateWorkChoices(raw.options, code, 'WORK_FIELD_SELECT');
      const optionIds = new Set(optionsList.map((choice) => choice.id));
      let defaultId: string | undefined;
      if (raw.default !== undefined) {
        defaultId = validId(raw.default, code, 'WORK_FIELD_SELECT_DEFAULT');
        if (!optionIds.has(defaultId)) fail(code, 'WORK_FIELD_SELECT_DEFAULT_REFERENCE');
      }
      let allowCustomText: boolean | undefined;
      if (raw.allowCustomText !== undefined) {
        if (typeof raw.allowCustomText !== 'boolean') fail(code, 'WORK_FIELD_SELECT_ALLOW_CUSTOM');
        allowCustomText = raw.allowCustomText;
      }
      const customPlaceholder =
        raw.customPlaceholder !== undefined
          ? nonBlankString(
              raw.customPlaceholder,
              WORK_PLACEHOLDER_MAX,
              code,
              'WORK_FIELD_SELECT_CUSTOM_PLACEHOLDER'
            )
          : undefined;
      const customMaxLength =
        raw.customMaxLength !== undefined
          ? positiveIntInRange(
              raw.customMaxLength,
              1,
              WORK_CUSTOM_TEXT_MAX,
              code,
              'WORK_FIELD_SELECT_CUSTOM_MAX_LENGTH'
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
      const optionsList = validateWorkChoices(raw.options, code, 'WORK_FIELD_MULTI');
      const optionIds = new Set(optionsList.map((choice) => choice.id));
      const maxSelected =
        raw.maxSelected !== undefined
          ? positiveIntInRange(
              raw.maxSelected,
              1,
              optionsList.length,
              code,
              'WORK_FIELD_MULTI_MAX_SELECTED'
            )
          : undefined;
      let defaultList: string[] | undefined;
      if (raw.default !== undefined) {
        if (!Array.isArray(raw.default)) fail(code, 'WORK_FIELD_MULTI_DEFAULT');
        const seenDefault = new Set<string>();
        defaultList = raw.default.map((entry) => {
          const optionId = validId(entry, code, 'WORK_FIELD_MULTI_DEFAULT_ITEM');
          if (!optionIds.has(optionId) || seenDefault.has(optionId)) {
            fail(code, 'WORK_FIELD_MULTI_DEFAULT_REFERENCE');
          }
          seenDefault.add(optionId);
          return optionId;
        });
        if (defaultList.length > (maxSelected ?? optionsList.length)) {
          fail(code, 'WORK_FIELD_MULTI_DEFAULT_LIMIT');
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

    if (type === 'number') {
      const min =
        raw.min !== undefined
          ? finiteNumberInRange(
              raw.min,
              -WORK_NUMBER_ABS_MAX,
              WORK_NUMBER_ABS_MAX,
              code,
              'WORK_FIELD_NUMBER_MIN'
            )
          : undefined;
      const max =
        raw.max !== undefined
          ? finiteNumberInRange(
              raw.max,
              -WORK_NUMBER_ABS_MAX,
              WORK_NUMBER_ABS_MAX,
              code,
              'WORK_FIELD_NUMBER_MAX'
            )
          : undefined;
      if (min !== undefined && max !== undefined && min > max) {
        fail(code, 'WORK_FIELD_NUMBER_RANGE');
      }
      const step =
        raw.step !== undefined
          ? finiteNumberInRange(raw.step, 1e-6, WORK_NUMBER_ABS_MAX, code, 'WORK_FIELD_NUMBER_STEP')
          : undefined;
      let defaultNum: number | undefined;
      if (raw.default !== undefined) {
        defaultNum = finiteNumberInRange(
          raw.default,
          min ?? -WORK_NUMBER_ABS_MAX,
          max ?? WORK_NUMBER_ABS_MAX,
          code,
          'WORK_FIELD_NUMBER_DEFAULT'
        );
      }
      const unit =
        raw.unit !== undefined
          ? nonBlankString(raw.unit, WORK_UNIT_MAX, code, 'WORK_FIELD_NUMBER_UNIT')
          : undefined;
      const intent =
        raw.intent !== undefined
          ? nonBlankString(raw.intent, WORK_INTENT_MAX, code, 'WORK_FIELD_NUMBER_INTENT')
          : undefined;
      return {
        ...base,
        type: 'number',
        ...(min !== undefined ? { min } : {}),
        ...(max !== undefined ? { max } : {}),
        ...(step !== undefined ? { step } : {}),
        ...(defaultNum !== undefined ? { default: defaultNum } : {}),
        ...(unit !== undefined ? { unit } : {}),
        ...(intent !== undefined ? { intent } : {}),
      };
    }

    const placeholder =
      raw.placeholder !== undefined
        ? nonBlankString(raw.placeholder, WORK_PLACEHOLDER_MAX, code, 'WORK_FIELD_TEXT_PLACEHOLDER')
        : undefined;
    let multiline: boolean | undefined;
    if (raw.multiline !== undefined) {
      if (typeof raw.multiline !== 'boolean') fail(code, 'WORK_FIELD_TEXT_MULTILINE');
      multiline = raw.multiline;
    }
    const maxLength =
      raw.maxLength !== undefined
        ? positiveIntInRange(raw.maxLength, 1, WORK_TEXT_MAX, code, 'WORK_FIELD_TEXT_MAX_LENGTH')
        : undefined;
    const effectiveMax = maxLength ?? WORK_TEXT_DEFAULT_MAX;
    let defaultText: string | undefined;
    if (raw.default !== undefined) {
      if (typeof raw.default !== 'string') fail(code, 'WORK_FIELD_TEXT_DEFAULT');
      const normalized = raw.default.replace(/\r\n?/gu, '\n').trim();
      if (normalized.length > effectiveMax) fail(code, 'WORK_FIELD_TEXT_DEFAULT_LENGTH');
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

export function defaultWorkNumberValue(field: WorkNumberField): number {
  if (field.default !== undefined) return field.default;
  if (field.min !== undefined && field.max !== undefined) {
    if (0 >= field.min && 0 <= field.max) return 0;
    return field.min;
  }
  if (field.min !== undefined) return Math.max(0, field.min);
  if (field.max !== undefined) return Math.min(0, field.max);
  return 0;
}

export function defaultWorkValues(fields: readonly WorkField[]): WorkValues {
  const out: WorkValues = {};
  for (const field of fields) {
    if (field.type === 'boolean') {
      out[field.id] = field.default ?? false;
    } else if (field.type === 'select') {
      out[field.id] = field.default ?? field.options[0]!.id;
    } else if (field.type === 'multi') {
      out[field.id] = [...(field.default ?? [])];
    } else if (field.type === 'number') {
      out[field.id] = defaultWorkNumberValue(field);
    } else {
      out[field.id] = field.default ?? '';
    }
  }
  return out;
}

export function normalizeWorkValues(
  fields: readonly WorkField[],
  raw?: unknown,
  options: { partial?: boolean; base?: WorkValues; errorCode?: WorkErrorCode } = {}
): WorkValues {
  const code = options.errorCode ?? 'INVALID_REQUEST';
  const fieldById = new Map(fields.map((field) => [field.id, field]));
  const result: WorkValues = options.partial
    ? {}
    : structuredClone(options.base ?? defaultWorkValues(fields));

  if (raw === undefined) {
    return result;
  }
  if (!isPlainRecord(raw)) {
    fail(code, 'WORK_VALUES_OBJECT');
  }

  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== 'string' || FORBIDDEN_IDS.has(key)) {
      fail(code, 'WORK_VALUES_KEY');
    }
    const field = fieldById.get(key);
    if (!field) {
      fail(code, `WORK_VALUES_UNKNOWN_FIELD:${key}`);
    }
    const value = raw[key];
    if (field.type === 'boolean') {
      if (typeof value !== 'boolean') fail(code, `WORK_VALUE_BOOLEAN:${key}`);
      result[key] = value;
      continue;
    }
    if (field.type === 'select') {
      if (typeof value === 'string') {
        if (!field.options.some((option) => option.id === value)) {
          fail(code, `WORK_VALUE_SELECT_OPTION:${key}`);
        }
        result[key] = value;
        continue;
      }
      if (isWorkSelectCustomValue(value)) {
        if (field.allowCustomText !== true) {
          fail(code, `WORK_VALUE_SELECT_CUSTOM_DISABLED:${key}`);
        }
        const trimmed = value.customText.replace(/\r\n?/gu, '\n').trim();
        const limit = field.customMaxLength ?? WORK_CUSTOM_TEXT_DEFAULT_MAX;
        if (!trimmed || trimmed.length > limit) {
          fail(code, `WORK_VALUE_SELECT_CUSTOM_LENGTH:${key}`);
        }
        result[key] = { customText: trimmed };
        continue;
      }
      fail(code, `WORK_VALUE_SELECT:${key}`);
    }
    if (field.type === 'multi') {
      if (!Array.isArray(value)) fail(code, `WORK_VALUE_MULTI:${key}`);
      const optionIds = new Set(field.options.map((option) => option.id));
      const seen = new Set<string>();
      const normalized: string[] = [];
      for (const entry of value) {
        if (typeof entry !== 'string' || !optionIds.has(entry) || seen.has(entry)) {
          fail(code, `WORK_VALUE_MULTI_ITEM:${key}`);
        }
        seen.add(entry);
        normalized.push(entry);
      }
      const limit = field.maxSelected ?? field.options.length;
      if (normalized.length > limit) {
        fail(code, `WORK_VALUE_MULTI_LIMIT:${key}`);
      }
      result[key] = normalized;
      continue;
    }
    if (field.type === 'number') {
      const normalized = finiteNumberInRange(
        value,
        field.min ?? -WORK_NUMBER_ABS_MAX,
        field.max ?? WORK_NUMBER_ABS_MAX,
        code,
        `WORK_VALUE_NUMBER:${key}`
      );
      result[key] = normalized;
      continue;
    }
    if (typeof value !== 'string') fail(code, `WORK_VALUE_TEXT:${key}`);
    const trimmed = value.replace(/\r\n?/gu, '\n').trim();
    const limit = field.maxLength ?? WORK_TEXT_DEFAULT_MAX;
    if (trimmed.length > limit) {
      fail(code, `WORK_VALUE_TEXT_LENGTH:${key}`);
    }
    result[key] = trimmed;
  }

  return result;
}

export function validateWorkSession(
  value: unknown,
  options: { errorCode?: WorkErrorCode } = {}
): WorkSession {
  const code = options.errorCode ?? 'INVALID_REQUEST';
  const raw = plainObject(value, ['fields', 'initialValues'], code, 'WORK_SESSION_FIELDS');
  const fields = validateWorkFields(raw.fields, { errorCode: code });
  if (fields.length === 0) fail(code, 'WORK_SESSION_EMPTY_FIELDS');
  const initialValues = normalizeWorkValues(fields, raw.initialValues, { errorCode: code });
  return { fields, initialValues };
}

export function escapeWorkText(text: string): string {
  return text.replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
}

export function renderWorkDirection(fields: readonly WorkField[], values: WorkValues): string {
  const lines: string[] = [];
  for (const field of fields) {
    const value = values[field.id];
    if (value === undefined) continue;
    if (field.type === 'boolean') {
      if (value === true) {
        const intent = field.intent.trim();
        if (intent) lines.push(escapeWorkText(intent));
      }
      continue;
    }
    if (field.type === 'select') {
      if (typeof value === 'string') {
        const option = field.options.find((item) => item.id === value);
        const intent = option?.intent?.trim();
        if (intent) lines.push(escapeWorkText(intent));
      } else if (isWorkSelectCustomValue(value)) {
        const trimmed = value.customText.replace(/\r\n?/gu, '\n').trim();
        if (trimmed) {
          lines.push(`- ${escapeWorkText(field.label)}: ${escapeWorkText(trimmed)}`);
        }
      }
      continue;
    }
    if (field.type === 'multi') {
      if (Array.isArray(value) && value.length > 0) {
        const selected = new Set(value);
        for (const option of field.options) {
          if (!selected.has(option.id)) continue;
          const intent = option.intent?.trim();
          if (intent) lines.push(escapeWorkText(intent));
        }
      }
      continue;
    }
    if (field.type === 'number') {
      if (typeof value === 'number' && Number.isFinite(value)) {
        const formatted = `${value}${field.unit ?? ''}`;
        const intent = field.intent?.trim();
        if (intent) {
          const rendered = intent.includes('{{value}}')
            ? intent.replaceAll('{{value}}', () => formatted)
            : `- ${field.label}: ${formatted} — ${intent}`;
          lines.push(escapeWorkText(rendered));
        } else {
          lines.push(`- ${escapeWorkText(field.label)}: ${escapeWorkText(formatted)}`);
        }
      }
      continue;
    }
    if (typeof value === 'string') {
      const trimmed = value.replace(/\r\n?/gu, '\n').trim();
      if (trimmed) {
        lines.push(`- ${escapeWorkText(field.label)}: ${escapeWorkText(trimmed)}`);
      }
    }
  }
  if (lines.length === 0) return '';
  return `<work_direction>\n${lines.join('\n')}\n</work_direction>`;
}

export const renderWorkDirectionMd = renderWorkDirection;

export function canonicalWorkDirectionPayload(
  fields: readonly WorkField[],
  values: WorkValues
): string {
  const normalized = normalizeWorkValues(fields, values);
  return canonicalJson({
    values: normalized,
    rendered: renderWorkDirection(fields, normalized),
  } as unknown as Json);
}

export function areWorkValuesEqual(
  fields: readonly WorkField[],
  left: WorkValues,
  right: WorkValues
): boolean {
  for (const field of fields) {
    const a = left[field.id];
    const b = right[field.id];
    if (field.type === 'boolean' || field.type === 'text' || field.type === 'number') {
      if (a !== b) return false;
      continue;
    }
    if (field.type === 'select') {
      if (isWorkSelectCustomValue(a) && isWorkSelectCustomValue(b)) {
        if (a.customText !== b.customText) return false;
      } else if (a !== b) {
        return false;
      }
      continue;
    }
    const listA = Array.isArray(a) ? a : [];
    const listB = Array.isArray(b) ? b : [];
    if (listA.length !== listB.length) return false;
    const setB = new Set(listB);
    if (listA.some((item) => !setB.has(item))) return false;
  }
  return true;
}

export function summarizeWorkValues(
  fields: readonly WorkField[],
  values: WorkValues
): WorkValueSummaryItem[] {
  const defaults = defaultWorkValues(fields);
  return fields.map((field) => {
    const value = values[field.id] ?? defaults[field.id];
    const base = {
      fieldId: field.id,
      label: field.label,
      ...(field.group ? { group: field.group } : {}),
    };
    if (field.type === 'boolean') {
      const current = value === true;
      return {
        ...base,
        displayValue: current ? '켜짐' : '꺼짐',
        isDefault: current === (defaults[field.id] === true),
      };
    }
    if (field.type === 'select') {
      if (isWorkSelectCustomValue(value)) {
        return {
          ...base,
          displayValue: value.customText,
          isDefault: false,
        };
      }
      const id = typeof value === 'string' ? value : String(defaults[field.id] ?? '');
      const option = field.options.find((item) => item.id === id);
      return {
        ...base,
        displayValue: option?.label ?? id,
        isDefault: id === defaults[field.id],
      };
    }
    if (field.type === 'multi') {
      const defaultValue = defaults[field.id];
      const selected = new Set(Array.isArray(value) ? value : []);
      const defaultSelected = new Set(Array.isArray(defaultValue) ? defaultValue : []);
      const labels = field.options
        .filter((item) => selected.has(item.id))
        .map((item) => item.label);
      const isDefault =
        selected.size === defaultSelected.size &&
        [...selected].every((item) => defaultSelected.has(item));
      return {
        ...base,
        displayValue: labels.length > 0 ? labels.join(', ') : '선택 없음',
        isDefault,
      };
    }
    if (field.type === 'number') {
      const defaultNum =
        typeof defaults[field.id] === 'number' ? (defaults[field.id] as number) : 0;
      const num = typeof value === 'number' && Number.isFinite(value) ? value : defaultNum;
      return {
        ...base,
        displayValue: field.unit ? `${num}${field.unit}` : String(num),
        isDefault: num === defaultNum,
      };
    }
    const text = typeof value === 'string' ? value.trim() : '';
    const defaultValue = defaults[field.id];
    const defaultText = typeof defaultValue === 'string' ? defaultValue.trim() : '';
    return {
      ...base,
      displayValue: text || '비어 있음',
      isDefault: text === defaultText,
    };
  });
}
