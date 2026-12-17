import {
  defaultCreativePolicy,
  validateCreativePolicy,
  type CreativeMode,
  type CreativePolicy,
} from './creative-policy.js';
import {
  decodeMultiPromptValue,
  decodeSelectCustomPromptValue,
  encodeMultiPromptValue,
  encodeSelectCustomPromptValue,
  NATIVE_PRESET_CHOICES_MAX,
  NATIVE_PRESET_CONTROLS_MAX,
  NATIVE_PRESET_CUSTOM_TEXT_DEFAULT_MAX,
  NATIVE_PRESET_CUSTOM_TEXT_MAX,
  NATIVE_PRESET_DESCRIPTION_MAX,
  NATIVE_PRESET_GROUP_MAX,
  NATIVE_PRESET_HEADING_MAX,
  NATIVE_PRESET_INTENT_MAX,
  NATIVE_PRESET_LABEL_MAX,
  NATIVE_PRESET_PLACEHOLDER_MAX,
  NATIVE_PRESET_TEMPLATE_MAX,
  NATIVE_PRESET_TEXT_DEFAULT_MAX,
  NATIVE_PRESET_TEXT_MAX,
  NATIVE_SELECT_CUSTOM_PREFIX,
  nativePresetControlFactoryDefault,
  nativePresetControlsToPromptControls,
  nativePresetControlToPromptControl,
  renderNativePresetControlDirectives,
  validateNativePresetControls,
  validateNativePresetDefaultControlValues,
  workValuesFromPromptRecord,
  workValuesToPromptRecord,
  type NativePresetBooleanControl,
  type NativePresetControl,
  type NativePresetControlMeta,
  type NativePresetControlSlot,
  type NativePresetMultiControl,
  type NativePresetSelectControl,
  type NativePresetTextControl,
  type RenderedNativePresetControls,
} from './native-preset-controls.js';
import {
  validateEditableRisuPrompt,
  validateRisuPrompt,
  type PromptValue,
  type RisuPrompt,
} from './risu-prompt.js';
import { ValidationError } from './validation-error.js';

export {
  decodeMultiPromptValue,
  decodeSelectCustomPromptValue,
  encodeMultiPromptValue,
  encodeSelectCustomPromptValue,
  NATIVE_PRESET_CHOICES_MAX,
  NATIVE_PRESET_CONTROLS_MAX,
  NATIVE_PRESET_CUSTOM_TEXT_DEFAULT_MAX,
  NATIVE_PRESET_CUSTOM_TEXT_MAX,
  NATIVE_PRESET_DESCRIPTION_MAX,
  NATIVE_PRESET_GROUP_MAX,
  NATIVE_PRESET_HEADING_MAX,
  NATIVE_PRESET_INTENT_MAX,
  NATIVE_PRESET_LABEL_MAX,
  NATIVE_PRESET_PLACEHOLDER_MAX,
  NATIVE_PRESET_TEMPLATE_MAX,
  NATIVE_PRESET_TEXT_DEFAULT_MAX,
  NATIVE_PRESET_TEXT_MAX,
  NATIVE_SELECT_CUSTOM_PREFIX,
  nativePresetControlFactoryDefault,
  nativePresetControlsToPromptControls,
  nativePresetControlToPromptControl,
  renderNativePresetControlDirectives,
  validateNativePresetControls,
  validateNativePresetDefaultControlValues,
  workValuesFromPromptRecord,
  workValuesToPromptRecord,
  type NativePresetBooleanControl,
  type NativePresetControl,
  type NativePresetControlMeta,
  type NativePresetControlSlot,
  type NativePresetMultiControl,
  type NativePresetSelectControl,
  type NativePresetTextControl,
  type RenderedNativePresetControls,
};

export const NATIVE_CREATIVE_PROGRAM_KIND = 'native-semantic' as const;
export const NATIVE_CREATIVE_SECTION_MAX_CHARS = 100_000;

export type NativeCreativeProgramOrigin = {
  family: 'pheme' | 'uimori';
  edition: string;
  sourceDigest: string;
};

export type NativeCreativeProgramV1 = {
  kind: typeof NATIVE_CREATIVE_PROGRAM_KIND;
  version: 1;
  origin?: NativeCreativeProgramOrigin;
  defaultPolicy: CreativePolicy;
  constitution: {
    welcomeMd?: string;
    creativePrinciplesMd?: string;
    characterCraftMd?: string;
    proseCraftMd?: string;
  };
  direction: {
    readerPreferencesMd?: string;
    responseStyleMd?: string;
    handoffMd?: string;
  };
  controls?: NativePresetControl[];
  defaultControlValues?: Record<string, PromptValue>;
};

export type MainWritingProgram = RisuPrompt | NativeCreativeProgramV1;

export function isNativeCreativeProgram(value: unknown): value is NativeCreativeProgramV1 {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      (value as Record<string, unknown>).kind === NATIVE_CREATIVE_PROGRAM_KIND
  );
}

const NATIVE_ROOT_KEYS = [
  'kind',
  'version',
  'origin',
  'defaultPolicy',
  'constitution',
  'direction',
  'controls',
  'defaultControlValues',
] as const;
const NATIVE_ORIGIN_KEYS = ['family', 'edition', 'sourceDigest'] as const;
const NATIVE_CONSTITUTION_KEYS = [
  'welcomeMd',
  'creativePrinciplesMd',
  'characterCraftMd',
  'proseCraftMd',
] as const;
const NATIVE_DIRECTION_KEYS = ['readerPreferencesMd', 'responseStyleMd', 'handoffMd'] as const;

function failNativeProgram(detail: string): never {
  throw new ValidationError(400, 'NATIVE_CREATIVE_PROGRAM_INVALID', detail);
}

function assertNativeObject(
  value: unknown,
  allowed: readonly string[],
  label: string
): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    failNativeProgram(`${label} must be a plain object.`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Reflect.ownKeys(record)) {
    if (typeof key !== 'string' || !allowed.includes(key)) {
      failNativeProgram(`${label} contains unknown field "${String(key)}".`);
    }
  }
  return record;
}

function assertOptionalMarkdown(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > NATIVE_CREATIVE_SECTION_MAX_CHARS) {
    failNativeProgram(
      `${label} must be a string within ${NATIVE_CREATIVE_SECTION_MAX_CHARS} chars.`
    );
  }
  return value;
}

export function validateNativeCreativeProgram(value: unknown): NativeCreativeProgramV1 {
  const root = assertNativeObject(value, NATIVE_ROOT_KEYS, 'program');
  if (root.kind !== NATIVE_CREATIVE_PROGRAM_KIND) {
    failNativeProgram('program.kind must be "native-semantic".');
  }
  if (root.version !== 1) {
    failNativeProgram('program.version must be 1.');
  }

  let origin: NativeCreativeProgramOrigin | undefined;
  if (root.origin !== undefined) {
    const rawOrigin = assertNativeObject(root.origin, NATIVE_ORIGIN_KEYS, 'program.origin');
    if (rawOrigin.family !== 'pheme' && rawOrigin.family !== 'uimori') {
      failNativeProgram('program.origin.family must be "pheme" or "uimori".');
    }
    if (
      typeof rawOrigin.edition !== 'string' ||
      !rawOrigin.edition.trim() ||
      rawOrigin.edition.length > 80
    ) {
      failNativeProgram('program.origin.edition must be a non-empty string (<= 80 chars).');
    }
    if (
      typeof rawOrigin.sourceDigest !== 'string' ||
      !/^[a-f0-9]{64}$/iu.test(rawOrigin.sourceDigest)
    ) {
      failNativeProgram('program.origin.sourceDigest must be a 64-hex SHA-256 digest.');
    }
    origin = {
      family: rawOrigin.family,
      edition: rawOrigin.edition.trim(),
      sourceDigest: rawOrigin.sourceDigest.toLowerCase(),
    };
  }

  const defaultPolicy = validateCreativePolicy(root.defaultPolicy);

  const rawConstitution = assertNativeObject(
    root.constitution,
    NATIVE_CONSTITUTION_KEYS,
    'program.constitution'
  );
  const constitution: NativeCreativeProgramV1['constitution'] = {};
  const welcomeMd = assertOptionalMarkdown(rawConstitution.welcomeMd, 'constitution.welcomeMd');
  const creativePrinciplesMd = assertOptionalMarkdown(
    rawConstitution.creativePrinciplesMd,
    'constitution.creativePrinciplesMd'
  );
  const characterCraftMd = assertOptionalMarkdown(
    rawConstitution.characterCraftMd,
    'constitution.characterCraftMd'
  );
  const proseCraftMd = assertOptionalMarkdown(
    rawConstitution.proseCraftMd,
    'constitution.proseCraftMd'
  );
  if (welcomeMd !== undefined) constitution.welcomeMd = welcomeMd;
  if (creativePrinciplesMd !== undefined) constitution.creativePrinciplesMd = creativePrinciplesMd;
  if (characterCraftMd !== undefined) constitution.characterCraftMd = characterCraftMd;
  if (proseCraftMd !== undefined) constitution.proseCraftMd = proseCraftMd;

  const rawDirection = assertNativeObject(
    root.direction,
    NATIVE_DIRECTION_KEYS,
    'program.direction'
  );
  const direction: NativeCreativeProgramV1['direction'] = {};
  const readerPreferencesMd = assertOptionalMarkdown(
    rawDirection.readerPreferencesMd,
    'direction.readerPreferencesMd'
  );
  const responseStyleMd = assertOptionalMarkdown(
    rawDirection.responseStyleMd,
    'direction.responseStyleMd'
  );
  const handoffMd = assertOptionalMarkdown(rawDirection.handoffMd, 'direction.handoffMd');
  if (readerPreferencesMd !== undefined) direction.readerPreferencesMd = readerPreferencesMd;
  if (responseStyleMd !== undefined) direction.responseStyleMd = responseStyleMd;
  if (handoffMd !== undefined) direction.handoffMd = handoffMd;

  let controls: NativePresetControl[] | undefined;
  if (root.controls !== undefined) {
    const validatedControls = validateNativePresetControls(root.controls);
    if (validatedControls.length > 0) controls = validatedControls;
  }

  let defaultControlValues: Record<string, PromptValue> | undefined;
  if (root.defaultControlValues !== undefined) {
    const validatedDefaults = validateNativePresetDefaultControlValues(
      controls ?? [],
      root.defaultControlValues
    );
    if (Object.keys(validatedDefaults).length > 0) {
      defaultControlValues = validatedDefaults;
    }
  }

  return {
    kind: NATIVE_CREATIVE_PROGRAM_KIND,
    version: 1,
    ...(origin ? { origin } : {}),
    defaultPolicy,
    constitution,
    direction,
    ...(controls ? { controls } : {}),
    ...(defaultControlValues ? { defaultControlValues } : {}),
  };
}

export function validateMainWritingProgram(
  value: unknown,
  role: 'main' | 'translation',
  options: { editable?: boolean } = {}
): MainWritingProgram {
  if (isNativeCreativeProgram(value)) {
    if (role !== 'main') {
      failNativeProgram('Native creative presets are supported only for main writing role.');
    }
    return validateNativeCreativeProgram(value);
  }
  return options.editable ? validateEditableRisuPrompt(value) : validateRisuPrompt(value);
}

export function createEmptyNativeCreativeProgram(
  mode: CreativeMode = 'novel'
): NativeCreativeProgramV1 {
  const defaultPolicy = defaultCreativePolicy(mode);
  return {
    kind: NATIVE_CREATIVE_PROGRAM_KIND,
    version: 1,
    defaultPolicy,
    constitution: {
      welcomeMd: '',
      creativePrinciplesMd:
        '작품의 흐름과 인물의 개연성을 존중하며, 불필요한 해설 없이 장면 본문을 자연스럽게 이어 갑니다.',
      characterCraftMd:
        '각 인물은 고유한 동기, 말투, 인식 범위를 지닙니다. 인물이 모르는 사실이나 아직 밝혀지지 않은 정보는 서술과 대사에 앞서 드러내지 않습니다.',
      proseCraftMd: '장면의 분위기와 리듬, 시점 거리에 맞춰 자연스러운 한국어 산문으로 묘사합니다.',
    },
    direction: {
      readerPreferencesMd: '',
      responseStyleMd: '',
      handoffMd: '',
    },
  };
}
