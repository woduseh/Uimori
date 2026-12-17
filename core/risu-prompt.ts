import { EXECUTION_INPUT_MAX_CHARS } from './content-limits.js';
import { validateRequestFile, type RequestFilePart } from './request-files.js';
import { stripDeprecatedRisuPresetFields } from './risu-deprecated-fields.js';
import {
  validateRequestImage,
  type RequestImage,
  type RequestImagePart,
} from './request-images.js';
import {
  validateNativeRisuPreset,
  nativeRisuPresetControls,
  nativeRisuBlockEnabled,
  NATIVE_RISU_PRESET_BLOCKS,
  type NativeRisuPreset,
} from './risu-native-preset.js';
import { nativeChatMlMessages, type NativePromptMessage } from './risu-native-messages.js';
import { jsonStringSize } from './prompt-values.js';
import {
  SEMANTIC_PROMPT_IR_VERSION,
  validateFlattenedSemanticOrigin,
  validateSemanticLayout,
  validateSemanticPromptMeta,
  type SemanticLayout,
  type SemanticPromptIRVersion,
  type SemanticPromptMeta,
} from './semantic-prompt-ir.js';
import {
  decodeMultiPromptValue,
  decodeSelectCustomPromptValue,
  encodeMultiPromptValue,
  NATIVE_PRESET_CUSTOM_TEXT_DEFAULT_MAX,
  NATIVE_PRESET_CUSTOM_TEXT_MAX,
  NATIVE_PRESET_DESCRIPTION_MAX,
  NATIVE_PRESET_PLACEHOLDER_MAX,
  NATIVE_PRESET_TEXT_MAX,
  NATIVE_SELECT_CUSTOM_PREFIX,
  nativePresetControlsToPromptControls,
  type NativePresetControl,
} from './native-preset-controls.js';
import type { ResolvedProviderPrompt } from './provider-prompt.js';
export type PromptValue = string | number | boolean | null;
export type PromptRoleName = 'system' | 'user' | 'assistant';
export type PromptControl = {
  id: string;
  nativeKey?: string;
  label: string;
  type: 'select' | 'text' | 'number' | 'boolean' | 'multi';
  input?: 'text' | 'textarea' | 'switch';
  default: PromptValue;
  options?: { label: string; value: PromptValue }[];
  allowCustomText?: boolean;
  customPlaceholder?: string;
  customMaxLength?: number;
  maxSelected?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  description?: string;
  group?: string;
};
export type RisuPrompt = {
  version: 1;
  nativeRisuPreset: NativeRisuPreset;
  execution?: { storySubmission: boolean };
};
export type PromptCombination = { id: string; title: string; values: Record<string, PromptValue> };
export type ChatPromptControls = {
  values: Record<string, PromptValue>;
  combinations: PromptCombination[];
  selectedCombinationId?: string;
};
export type LogicalMessage = {
  id: string;
  role: PromptRoleName;
  content: ({ type: 'text'; text: string } | RequestImagePart | RequestFilePart)[];
  completion: 'complete' | 'prefill';
  provenance: {
    blockId: string;
    origin: 'prompt' | 'history' | 'current';
    sourceRevision?: string;
    sourceHash?: string;
    runId?: string;
    sourceMessageId?: string;
  };
};
export type PromptCacheAnchor = {
  blockId: string;
  afterMessageId: string;
  policy: 'prefer' | 'require';
};
export type LegacyPromptCompilerVersion = 'risu-native-prompt-2';
export type PromptCompilerVersion = LegacyPromptCompilerVersion | SemanticPromptIRVersion;
export const PROMPT_COMPILER_VERSION: LegacyPromptCompilerVersion = 'risu-native-prompt-2';
export const PROMPT_COMPILER_VERSIONS: ReadonlySet<unknown> = new Set([
  PROMPT_COMPILER_VERSION,
  SEMANTIC_PROMPT_IR_VERSION,
]);
export type PromptCompilation = {
  usedSlots?: string[];
  execution?: { storySubmission: boolean };
  compilerVersion: PromptCompilerVersion;
  values: Record<string, PromptValue>;
  messages: LogicalMessage[];
  cachePlan: PromptCacheAnchor[];
  layout?: SemanticLayout;
  meta?: SemanticPromptMeta;
  trace: { blockId: string; included: boolean; messageIds: string[]; reason?: string }[];
  historyScope: 'm2-recent-or-full';
  warnings: string[];
};
export type PromptHistoryMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  sourceRevision?: string;
  sourceHash?: string;
  runId?: string;
  sourceKind?: 'authored-start';
  current?: boolean;
  requestImages?: RequestImage[];
};
export type ProviderPrompt = ResolvedProviderPrompt;
export class RisuPromptError extends Error {
  readonly statusCode = 400;
  readonly code: string;
  readonly blockId?: string;
  readonly slotName?: string;
  constructor(code: string, blockId?: string, slotName?: string) {
    super(`${code}${blockId ? ` (${blockId})` : ''}`);
    this.code = code;
    this.blockId = blockId;
    this.slotName = slotName;
    this.name = 'RisuPromptError';
  }
}
export const risuPromptAppErrorCode = (error: RisuPromptError) =>
  error.code === 'NATIVE_PRESET_RISU_HOOK_INCOMPATIBLE'
    ? ('NATIVE_PRESET_RISU_HOOK_INCOMPATIBLE' as const)
    : error.code === 'PROMPT_PROGRAM_LIMIT' || error.code === 'PROMPT_TIME_LIMIT'
      ? ('RISU_PROMPT_TOO_LARGE' as const)
      : ('RISU_PROMPT_INVALID' as const);
function fail(code: string, blockId?: string): never {
  throw new RisuPromptError(code, blockId);
}
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
function object(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!isObject(value) || Object.keys(value).some((key) => !allowed.includes(key)))
    return fail('PROMPT_INVALID_FIELDS');
  return value;
}
function str(value: unknown, max = 200): asserts value is string {
  if (typeof value !== 'string' || value.length > max) fail('PROMPT_INVALID_STRING');
}
function id(value: unknown): asserts value is string {
  str(value, 160);
  if (!value || !/^[a-zA-Z0-9_.:-]+$/u.test(value)) fail('PROMPT_INVALID_ID');
}
function controlKey(value: unknown): asserts value is string {
  str(value, 1500);
  if (!value || /\p{Cc}/u.test(value)) fail('PROMPT_INVALID_ID');
}
function primitive(value: unknown): asserts value is PromptValue {
  if (
    (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) ||
    (typeof value === 'number' && !Number.isFinite(value))
  )
    fail('PROMPT_INVALID_VALUE');
}
function inspectPromptData(value: unknown, limit = EXECUTION_INPUT_MAX_CHARS): void {
  const pending: { value: unknown; leave?: boolean }[] = [{ value }],
    active = new Set<object>();
  let size = 0,
    nodes = 0;
  const started = performance.now();
  while (pending.length) {
    if (++nodes % 128 === 0 && performance.now() - started > 1000) fail('PROMPT_TIME_LIMIT');
    if (nodes > 500_000) fail('PROMPT_PROGRAM_LIMIT');
    const item = pending.pop()!,
      v = item.value;
    if (item.leave) {
      active.delete(v as object);
      continue;
    }
    if (v === undefined) continue;
    if (v === null) size += 4;
    else if (typeof v === 'string') {
      if (v.length > limit) fail('PROMPT_PROGRAM_LIMIT');
      size += jsonStringSize(v);
    } else if (typeof v === 'number') {
      if (!Number.isFinite(v)) fail('PROMPT_INVALID_VALUE');
      size += String(v).length;
    } else if (typeof v === 'boolean') size += v ? 4 : 5;
    else if (typeof v === 'object') {
      if (active.has(v)) fail('PROMPT_CYCLIC_VALUE');
      const array = Array.isArray(v),
        prototype = Object.getPrototypeOf(v);
      if (
        (!array && prototype !== Object.prototype && prototype !== null) ||
        Object.getOwnPropertySymbols(v).length
      )
        fail('PROMPT_INVALID_FIELDS');
      const keys = Object.keys(v);
      active.add(v);
      pending.push({ value: v, leave: true });
      size += 2;
      let entries = 0;
      for (const key of keys) {
        const d = Object.getOwnPropertyDescriptor(v, key)!;
        if (!Object.hasOwn(d, 'value')) fail('PROMPT_INVALID_FIELDS');
        if (d.value === undefined && !array) continue;
        if (entries++) size++;
        if (!array) {
          if (key.length > limit) fail('PROMPT_PROGRAM_LIMIT');
          size += jsonStringSize(key) + 1;
        }
        pending.push({ value: d.value });
      }
    } else fail('PROMPT_INVALID_FIELDS');
    if (size > limit) fail('PROMPT_PROGRAM_LIMIT');
  }
}
export function validateProviderPrompt(value: unknown): asserts value is ProviderPrompt {
  inspectPromptData(value);
  if (!isObject(value)) fail('PROMPT_INVALID_FIELDS');
  const semantic = value.compilerVersion === SEMANTIC_PROMPT_IR_VERSION;
  const p = object(
    value,
    semantic
      ? ['compilerVersion', 'messages', 'cachePlan', 'layout', 'meta']
      : ['compilerVersion', 'messages', 'cachePlan', 'values', 'semanticOrigin']
  );
  if (
    !PROMPT_COMPILER_VERSIONS.has(p.compilerVersion) ||
    !Array.isArray(p.messages) ||
    p.messages.length < 1 ||
    !Array.isArray(p.cachePlan) ||
    (!semantic && !isObject(p.values))
  )
    fail('PROMPT_INVALID_COMPILED');
  const ids = new Set<string>();
  for (const raw of p.messages) {
    const m = object(raw, ['id', 'role', 'content', 'completion', 'provenance']);
    id(m.id);
    if (ids.has(m.id)) fail('PROMPT_DUPLICATE_MESSAGE');
    ids.add(m.id);
    if (
      !['system', 'user', 'assistant'].includes(String(m.role)) ||
      !['complete', 'prefill'].includes(String(m.completion)) ||
      !Array.isArray(m.content) ||
      m.content.length < 1
    )
      fail('PROMPT_INVALID_MESSAGE');
    for (const part of m.content) {
      if (isObject(part) && part.type === 'image') {
        const c = object(part, ['type', 'image']);
        if (m.role !== 'user' || m.completion !== 'complete') fail('PROMPT_INVALID_IMAGE');
        try {
          validateRequestImage(c.image);
        } catch {
          fail('PROMPT_INVALID_IMAGE');
        }
      } else if (isObject(part) && part.type === 'file') {
        const c = object(part, ['type', 'file']);
        if (m.role !== 'user' || m.completion !== 'complete') fail('PROMPT_INVALID_FILE');
        try {
          validateRequestFile(c.file);
        } catch {
          fail('PROMPT_INVALID_FILE');
        }
      } else {
        const c = object(part, ['type', 'text']);
        if (c.type !== 'text') fail('PROMPT_INVALID_MESSAGE');
        str(c.text, EXECUTION_INPUT_MAX_CHARS);
      }
    }
    const provenance = object(m.provenance, [
      'blockId',
      'origin',
      'sourceRevision',
      'sourceHash',
      'runId',
      'sourceMessageId',
    ]);
    id(provenance.blockId);
    if (!['prompt', 'history', 'current'].includes(String(provenance.origin)))
      fail('PROMPT_INVALID_PROVENANCE');
    for (const key of ['sourceRevision', 'sourceHash', 'runId', 'sourceMessageId'])
      if (provenance[key] !== undefined) str(provenance[key]);
  }
  for (const raw of p.cachePlan) {
    const a = object(raw, ['blockId', 'afterMessageId', 'policy']);
    id(a.blockId);
    id(a.afterMessageId);
    if (!ids.has(a.afterMessageId) || !['prefer', 'require'].includes(String(a.policy)))
      fail('PROMPT_INVALID_CACHE');
  }
  if (semantic) {
    validateSemanticLayout(
      p.layout,
      p.messages as LogicalMessage[],
      p.cachePlan as PromptCacheAnchor[]
    );
    if (p.meta !== undefined) validateSemanticPromptMeta(p.meta);
  } else {
    for (const [key, entry] of Object.entries(p.values as Record<string, unknown>)) {
      controlKey(key);
      primitive(entry);
    }
    if (p.semanticOrigin !== undefined) {
      validateFlattenedSemanticOrigin(p.semanticOrigin);
    }
  }
}

type PromptControlsInput =
  | RisuPrompt
  | {
      kind: 'native-semantic';
      controls?: NativePresetControl[];
      defaultControlValues?: Record<string, PromptValue>;
    };

export function promptControls(program: PromptControlsInput): PromptControl[] {
  if (!('nativeRisuPreset' in program)) {
    return nativePresetControlsToPromptControls(program.controls, program.defaultControlValues);
  }
  return nativeRisuPresetControls(program.nativeRisuPreset);
}
export function validateRisuPrompt(value: unknown): RisuPrompt {
  inspectPromptData(value);
  const input = object(value, ['version', 'nativeRisuPreset', 'execution', 'collaboration']);
  if (input.version !== 1 || !input.nativeRisuPreset) fail('RISU_NATIVE_PRESET_REQUIRED');
  validateNativeRisuPreset(input.nativeRisuPreset);
  if (input.execution !== undefined) {
    const execution = object(input.execution, ['storySubmission']);
    if (typeof execution.storySubmission !== 'boolean') fail('PROMPT_INVALID_EXECUTION');
  }
  const result = structuredClone(value) as Record<string, unknown>;
  delete result.collaboration;
  return result as RisuPrompt;
}
export function validateEditableRisuPrompt(value: unknown): RisuPrompt {
  const program = validateRisuPrompt(value);
  stripDeprecatedRisuPresetFields(program.nativeRisuPreset.preset);
  return program;
}
function canonicalizeControlValue(control: PromptControl, value: PromptValue): PromptValue {
  if (value === null) return null;
  if (control.type === 'select' && control.allowCustomText === true) {
    const custom = decodeSelectCustomPromptValue(value);
    if (custom !== null) {
      const trimmed = custom.replace(/\r\n?/gu, '\n').trim();
      return `${NATIVE_SELECT_CUSTOM_PREFIX}${trimmed}`;
    }
  }
  if (control.type === 'multi' && typeof value === 'string') {
    const decoded = decodeMultiPromptValue(value);
    if (decoded) {
      const optionOrder = (control.options ?? [])
        .map((option) => option.value)
        .filter((entry): entry is string => typeof entry === 'string');
      return encodeMultiPromptValue(decoded, optionOrder);
    }
  }
  return value;
}
export function validateControlValue(control: PromptControl, value: PromptValue): void {
  primitive(value);
  if (value === null) return;
  if (control.type === 'select') {
    if (control.options?.some((option) => option.value === value)) return;
    if (control.allowCustomText === true) {
      const custom = decodeSelectCustomPromptValue(value);
      if (custom !== null) {
        const trimmed = custom.replace(/\r\n?/gu, '\n').trim();
        const limit = control.customMaxLength ?? NATIVE_PRESET_CUSTOM_TEXT_DEFAULT_MAX;
        if (trimmed.length > 0 && trimmed.length <= limit) return;
      }
    }
    fail('PROMPT_INVALID_CONTROL_VALUE', control.id);
  }
  if (control.type === 'multi') {
    const decoded = decodeMultiPromptValue(value);
    if (!decoded) fail('PROMPT_INVALID_CONTROL_VALUE', control.id);
    const optionValues = new Set(
      (control.options ?? [])
        .map((option) => option.value)
        .filter((entry): entry is string => typeof entry === 'string')
    );
    const seen = new Set<string>();
    for (const item of decoded) {
      if (!optionValues.has(item) || seen.has(item)) {
        fail('PROMPT_INVALID_CONTROL_VALUE', control.id);
      }
      seen.add(item);
    }
    const maxSelected = control.maxSelected ?? optionValues.size;
    if (decoded.length > maxSelected) fail('PROMPT_INVALID_CONTROL_VALUE', control.id);
    return;
  }
  if (control.type === 'text') {
    if (typeof value !== 'string') fail('PROMPT_INVALID_CONTROL_VALUE', control.id);
    if (control.maxLength !== undefined && value.length > control.maxLength)
      fail('PROMPT_INVALID_CONTROL_VALUE', control.id);
    return;
  }
  if (control.type === 'boolean' && typeof value !== 'boolean')
    fail('PROMPT_INVALID_CONTROL_VALUE', control.id);
  if (
    control.type === 'number' &&
    (typeof value !== 'number' ||
      (control.min !== undefined && value < control.min) ||
      (control.max !== undefined && value > control.max))
  )
    fail('PROMPT_INVALID_CONTROL_VALUE', control.id);
}
export function validateControlDefinitions(value: unknown): PromptControl[] {
  inspectPromptData(value, 200_000);
  if (!Array.isArray(value) || value.length > 150) fail('PROMPT_INVALID_CONTROLS');
  const ids = new Set<string>();
  for (const raw of value) {
    const c = object(raw, [
      'id',
      'nativeKey',
      'label',
      'type',
      'input',
      'default',
      'options',
      'allowCustomText',
      'customPlaceholder',
      'customMaxLength',
      'maxSelected',
      'maxLength',
      'min',
      'max',
      'description',
      'group',
    ]);
    controlKey(c.id);
    if (c.nativeKey !== undefined) str(c.nativeKey, 120);
    str(c.label, 200);
    if (ids.has(c.id)) fail('PROMPT_DUPLICATE_CONTROL');
    ids.add(c.id);
    if (
      c.type !== 'select' &&
      c.type !== 'text' &&
      c.type !== 'boolean' &&
      c.type !== 'multi' &&
      c.type !== 'number'
    )
      fail('PROMPT_INVALID_CONTROL');
    if (
      c.input !== undefined &&
      !(c.type === 'text'
        ? c.input === 'text' || c.input === 'textarea'
        : c.type === 'select' && c.input === 'switch')
    )
      fail('PROMPT_INVALID_CONTROL');
    if (c.group !== undefined) str(c.group, 200);
    if (c.description !== undefined) str(c.description, NATIVE_PRESET_DESCRIPTION_MAX);
    if (c.type === 'select' || c.type === 'multi') {
      if (!Array.isArray(c.options) || c.options.length > 200) fail('PROMPT_INVALID_CONTROL');
      for (const option of c.options) {
        const o = object(option, ['label', 'value']);
        str(o.label, 200);
        primitive(o.value);
      }
    } else if (c.options !== undefined) fail('PROMPT_INVALID_CONTROL');
    if (c.allowCustomText !== undefined) {
      if (c.type !== 'select' || typeof c.allowCustomText !== 'boolean')
        fail('PROMPT_INVALID_CONTROL');
    }
    if (c.customPlaceholder !== undefined) {
      if (c.type !== 'select') fail('PROMPT_INVALID_CONTROL');
      str(c.customPlaceholder, NATIVE_PRESET_PLACEHOLDER_MAX);
    }
    if (c.customMaxLength !== undefined) {
      if (
        c.type !== 'select' ||
        typeof c.customMaxLength !== 'number' ||
        !Number.isSafeInteger(c.customMaxLength) ||
        c.customMaxLength < 1 ||
        c.customMaxLength > NATIVE_PRESET_CUSTOM_TEXT_MAX
      )
        fail('PROMPT_INVALID_CONTROL');
    }
    if (c.maxSelected !== undefined) {
      if (
        c.type !== 'multi' ||
        typeof c.maxSelected !== 'number' ||
        !Number.isSafeInteger(c.maxSelected) ||
        c.maxSelected < 1 ||
        c.maxSelected > (c.options as unknown[]).length
      )
        fail('PROMPT_INVALID_CONTROL');
    }
    if (c.maxLength !== undefined) {
      if (
        c.type !== 'text' ||
        typeof c.maxLength !== 'number' ||
        !Number.isSafeInteger(c.maxLength) ||
        c.maxLength < 1 ||
        c.maxLength > NATIVE_PRESET_TEXT_MAX
      )
        fail('PROMPT_INVALID_CONTROL');
    }
    if (c.min !== undefined) {
      if (c.type !== 'number' || typeof c.min !== 'number' || !Number.isFinite(c.min))
        fail('PROMPT_INVALID_CONTROL');
    }
    if (c.max !== undefined) {
      if (c.type !== 'number' || typeof c.max !== 'number' || !Number.isFinite(c.max))
        fail('PROMPT_INVALID_CONTROL');
    }
    validateControlValue(raw as PromptControl, c.default as PromptValue);
  }
  return structuredClone(value) as PromptControl[];
}
export function resolveControlValues(
  controls: PromptControl[],
  values: Record<string, PromptValue> = {}
): Record<string, PromptValue> {
  if (!isObject(values) || Object.keys(values).some((key) => !controls.some((c) => c.id === key)))
    fail('PROMPT_UNKNOWN_CONTROL');
  return Object.fromEntries(
    controls.map((c) => {
      const value = Object.hasOwn(values, c.id) ? (values[c.id] ?? c.default) : c.default;
      validateControlValue(c, value);
      return [c.id, canonicalizeControlValue(c, value)];
    })
  );
}
export function resolvePromptValues(
  program: PromptControlsInput,
  values: Record<string, PromptValue> = {}
): Record<string, PromptValue> {
  return resolveControlValues(promptControls(program), values);
}
export const resolveEditablePromptValues = resolvePromptValues;
export function reconcilePromptValues(
  program: PromptControlsInput | PromptControl[],
  values: Record<string, PromptValue> = {}
): { values: Record<string, PromptValue>; resetKeys: string[] } {
  const controls = Array.isArray(program) ? program : promptControls(program);
  const resetKeys = Object.keys(values).filter((key) => !controls.some((c) => c.id === key));
  const resolved = Object.fromEntries(
    controls.map((control) => {
      if (!Object.hasOwn(values, control.id))
        return [control.id, canonicalizeControlValue(control, control.default)];
      try {
        const value = values[control.id] ?? control.default;
        validateControlValue(control, value);
        return [control.id, canonicalizeControlValue(control, value)];
      } catch {
        resetKeys.push(control.id);
        return [control.id, canonicalizeControlValue(control, control.default)];
      }
    })
  );
  return { values: resolved, resetKeys };
}
export function compileRisuPrompt(
  program: RisuPrompt,
  context: {
    values?: Record<string, PromptValue>;
    slots: Record<string, string>;
    history: PromptHistoryMessage[];
    references?: {
      message: PromptHistoryMessage;
      beforeMessageId?: string;
      afterMessageId?: string;
    }[];
    examples?: NativePromptMessage[];
    controls?: PromptControl[];
    compilerVersion?: PromptCompilerVersion;
    normalizeChatSplit?: boolean;
  }
): PromptCompilation {
  validateRisuPrompt(program);
  for (const message of context.history) {
    if (
      message.sourceKind !== undefined &&
      (message.sourceKind !== 'authored-start' || message.role !== 'assistant' || message.current)
    )
      fail('PROMPT_INVALID_HISTORY_SOURCE');
  }
  if (context.compilerVersion !== undefined && context.compilerVersion !== PROMPT_COMPILER_VERSION)
    fail('PROMPT_INVALID_COMPILED');
  const values = resolveControlValues(context.controls ?? promptControls(program), context.values),
    messages: LogicalMessage[] = [],
    cachePlan: PromptCacheAnchor[] = [],
    trace: PromptCompilation['trace'] = [],
    warnings: string[] = [],
    usedSlots = new Set<string>();
  const preset = program.nativeRisuPreset.preset;
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  const role = (v: unknown): PromptRoleName =>
    v === 'user' ? 'user' : v === 'assistant' || v === 'bot' ? 'assistant' : 'system';
  const add = (id: string, content: string, messageRole: PromptRoleName) => {
    if (content)
      messages.push({
        id,
        role: messageRole,
        content: [{ type: 'text', text: content }],
        completion: 'complete',
        provenance: { blockId: id, origin: 'prompt' },
      });
  };
  const rawTemplate = preset.promptTemplate as Record<string, unknown>[];
  const normalizedChatRanges = new Map<number, { rangeStart?: unknown; rangeEnd?: unknown }>();
  if (context.normalizeChatSplit) {
    const enabledChatIndexes = rawTemplate.flatMap((block, index) =>
      nativeRisuBlockEnabled(block.type) && text(block.type) === 'chat' ? [index] : []
    );
    if (enabledChatIndexes.length === 2) {
      const firstIndex = enabledChatIndexes[0]!;
      const secondIndex = enabledChatIndexes[1]!;
      const first = rawTemplate[firstIndex]!;
      const second = rawTemplate[secondIndex]!;
      if (
        (first.rangeStart === 0 || first.rangeStart === undefined) &&
        first.rangeEnd === -2 &&
        second.rangeStart === -2 &&
        (second.rangeEnd === 'end' || second.rangeEnd === undefined)
      ) {
        normalizedChatRanges.set(firstIndex, { rangeStart: first.rangeStart, rangeEnd: -1 });
        normalizedChatRanges.set(secondIndex, { rangeStart: -1, rangeEnd: second.rangeEnd });
      }
    }
  }
  for (const [index, rawBlock] of rawTemplate.entries()) {
    const rangeOverride = normalizedChatRanges.get(index);
    const raw = rangeOverride ? { ...rawBlock, ...rangeOverride } : rawBlock;
    const id = `risu-block-${index + 1}`,
      type = text(raw.type),
      start = messages.length;
    const included = nativeRisuBlockEnabled(type);
    if (!included) {
      trace.push({ blockId: id, included: false, messageIds: [], reason: 'disabled' });
      continue;
    }
    if (!NATIVE_RISU_PRESET_BLOCKS.includes(type)) fail('RISU_NATIVE_PRESET_BLOCK', type);
    if (type === 'plain' || type === 'jailbreak' || type === 'cot') {
      const content = text(raw.text);
      add(id, content, raw.role ? role(raw.role) : 'system');
    } else if (type === 'chatML') {
      for (const [part, message] of nativeChatMlMessages(text(raw.text)).entries())
        add(`${id}:chatml-${part}`, message.text, message.role);
    } else if (type === 'chat') {
      const history: (
        | PromptHistoryMessage
        | (NativePromptMessage & { id: string; example: true })
      )[] = [
        ...(context.examples ?? []).map((item, i) => ({
          ...item,
          id: `example-${i}`,
          example: true as const,
        })),
        ...context.history,
      ];
      const size = history.length,
        offset = (n: number) => Math.min(size, Math.max(0, n < 0 ? size + n : n));
      const from =
        raw.rangeStart === -1000
          ? 0
          : offset(Number.isSafeInteger(raw.rangeStart) ? Number(raw.rangeStart) : 0);
      const to =
        raw.rangeStart === -1000 || raw.rangeEnd === 'end' || raw.rangeEnd === undefined
          ? size
          : offset(Number(raw.rangeEnd));
      if (!Number.isSafeInteger(to) || from > to) fail('PROMPT_REVERSED_HISTORY', id);
      for (const item of history.slice(from, to)) {
        if ('example' in item) {
          add(`${id}:${item.id}`, item.text, item.role);
          continue;
        }
        messages.push({
          id: `${id}:${item.id}`,
          role: item.role,
          content: [
            { type: 'text', text: item.text },
            ...(item.requestImages ?? []).map(
              (image): RequestImagePart => ({
                type: 'image',
                image: structuredClone(image),
              })
            ),
          ],
          completion: 'complete',
          provenance: {
            blockId: id,
            origin: item.current ? 'current' : 'history',
            sourceMessageId: item.id,
            ...(item.sourceRevision ? { sourceRevision: item.sourceRevision } : {}),
            ...(item.sourceHash ? { sourceHash: item.sourceHash } : {}),
            ...(item.runId ? { runId: item.runId } : {}),
          },
        });
      }
    } else if (type === 'cache') {
      const depth = Math.max(1, Math.min(4, Number(raw.depth) || 1));
      const anchors = messages
        .filter(
          (m) => !['user', 'assistant', 'system'].includes(text(raw.role)) || m.role === raw.role
        )
        .slice(-depth);
      if (!anchors.length) warnings.push(`PROMPT_EMPTY_CACHE_ANCHOR (${id})`);
      for (const message of anchors)
        cachePlan.push({ blockId: id, afterMessageId: message.id, policy: 'prefer' });
    } else {
      const slot = type === 'authornote' ? 'authorNote' : type;
      const content = context.slots[slot] || (type === 'authornote' ? text(raw.defaultText) : '');
      if (content) {
        usedSlots.add(slot);
        const formatted = ['persona', 'description', 'authornote'].includes(type);
        add(
          id,
          formatted && text(raw.innerFormat)
            ? text(raw.innerFormat).replace('{{slot}}', () => content)
            : content,
          formatted ? role(raw.role2) : 'system'
        );
      }
    }
    trace.push({ blockId: id, included: true, messageIds: messages.slice(start).map((m) => m.id) });
  }
  for (const reference of context.references ?? []) {
    const before = reference.beforeMessageId
      ? messages.findIndex(
          (message) => message.provenance.sourceMessageId === reference.beforeMessageId
        )
      : -1;
    const after = reference.afterMessageId
      ? messages.findIndex(
          (message) => message.provenance.sourceMessageId === reference.afterMessageId
        )
      : -1;
    const fallback = messages.findIndex(
      (message) =>
        message.provenance.origin === 'history' || message.provenance.origin === 'current'
    );
    const at =
      before >= 0 ? before : after >= 0 ? after + 1 : fallback >= 0 ? fallback : messages.length;
    const id = reference.message.id;
    if (messages.some((message) => message.id === id)) fail('PROMPT_DUPLICATE_MESSAGE', id);
    messages.splice(at, 0, {
      id,
      role: reference.message.role,
      content: [{ type: 'text', text: reference.message.text }],
      completion: 'complete',
      provenance: { blockId: id, origin: 'prompt' },
    });
    trace.push({ blockId: id, included: true, messageIds: [id] });
  }
  inspectPromptData(messages);
  return {
    usedSlots: [...usedSlots],
    ...(program.execution ? { execution: { ...program.execution } } : {}),
    compilerVersion: context.compilerVersion ?? PROMPT_COMPILER_VERSION,
    values,
    messages,
    cachePlan,
    trace,
    historyScope: 'm2-recent-or-full',
    warnings,
  };
}
