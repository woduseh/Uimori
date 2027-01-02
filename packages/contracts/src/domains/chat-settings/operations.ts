import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import { revision } from '../revision.js';
import { nonBlank } from '../text.js';
import { CHAT_VARIABLE_LIMITS } from './limits.js';

const chatId = nonBlank(120);
const chatTarget = z.strictObject({ chatId });
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);

const optionBinding = z.strictObject({ owner: nonBlank(200), definitionHash: sha256 });
const unsafeKeys = new Set(['__proto__', 'constructor', 'prototype']);
const keyedValues = <K extends z.core.$ZodRecordKey, V extends z.ZodType>(keys: K, value: V) => {
  const target = z.record(keys, value);
  return z
    .custom<z.input<typeof target>>(
      (input) =>
        typeof input === 'object' &&
        input !== null &&
        !Array.isArray(input) &&
        !Object.keys(input).some((key) => unsafeKeys.has(key)),
      'Expected an object without __proto__, constructor or prototype keys'
    )
    .pipe(target);
};
const optionValues = keyedValues(z.string(), z.unknown());
const optionsCommand = {
  expectedRevision: revision.optional(),
  operationId: nonBlank(100).optional(),
  binding: optionBinding,
  values: optionValues,
};
export const stageOptionsInput = z.strictObject({ chatId, ...optionsCommand });
export const saveFixedOptionsInput = z.strictObject({ chatId, ...optionsCommand });
export type ChatOptionsCommand = Omit<z.output<typeof saveFixedOptionsInput>, 'chatId'>;
export const cancelStagedOptionsInput = z.strictObject({
  chatId,
  pendingId: nonBlank(120),
  expectedRevision: revision.optional(),
  operationId: nonBlank(100).optional(),
});
export type ChatOptionsCancel = Omit<
  z.output<typeof cancelStagedOptionsInput>,
  'chatId' | 'pendingId'
>;
const chatOptionState = z.looseObject({
  chatId: z.string(),
  revision,
  binding: z.strictObject({ owner: z.string(), definitionHash: z.string() }),
  workspaceRevision: revision,
  pending: z.array(z.looseObject({ id: z.string() })),
  conflicts: z.array(z.enum(['fixed_definition_changed', 'pending_definition_changed'])),
});

const variableName = nonBlank(1000);
const variableValues = keyedValues(z.string(), z.string().max(CHAT_VARIABLE_LIMITS.maxValueChars))
  .refine((values) => Object.keys(values).length <= CHAT_VARIABLE_LIMITS.maxEntries)
  .refine(
    (values) =>
      Object.values(values).reduce((total, value) => total + value.length, 0) <=
      CHAT_VARIABLE_LIMITS.maxTotalChars
  );
const writeVariablesCommon = {
  expectedRevision: revision.optional().describe('Optional revision from chat.variables.read.'),
  expectedSourceHash: sha256
    .nullable()
    .optional()
    .describe('Optional sourceHash from chat.variables.read, null for a chat without scenes.'),
};
const writeVariablesPatchFields = {
  set: keyedValues(variableName, z.string().max(CHAT_VARIABLE_LIMITS.maxValueChars))
    .describe('Variable names and their new text values.')
    .optional(),
  unset: z
    .array(variableName.refine((name) => !unsafeKeys.has(name), 'Reserved variable name'))
    .max(CHAT_VARIABLE_LIMITS.maxEntries)
    .describe('Variable names whose chat value is removed.')
    .optional(),
};
const refineVariablesPatch = <
  S extends z.ZodObject<{
    set: typeof writeVariablesPatchFields.set;
    unset: typeof writeVariablesPatchFields.unset;
  }>,
>(
  schema: S
) =>
  schema
    .refine(
      (input) => Object.keys(input.set ?? {}).length > 0 || (input.unset?.length ?? 0) > 0,
      'Pass set or unset with at least one variable'
    )
    .refine((input) => {
      const set = input.set ?? {};
      return !(input.unset ?? []).some((name) => Object.hasOwn(set, name));
    }, 'A variable cannot be named in both set and unset');

export const helperWriteVariablesInput = refineVariablesPatch(
  z.strictObject({
    ...writeVariablesCommon,
    ...writeVariablesPatchFields,
  })
);
export const writeVariablesReplaceInput = z.strictObject({
  chatId,
  ...writeVariablesCommon,
  idempotencyKey: nonBlank(200).optional(),
  values: variableValues,
});
export const writeVariablesPatchInput = refineVariablesPatch(
  z.strictObject({
    chatId,
    ...writeVariablesCommon,
    idempotencyKey: nonBlank(200).optional(),
    ...writeVariablesPatchFields,
  })
);
export const writeVariablesInput = z.union([writeVariablesReplaceInput, writeVariablesPatchInput]);
export type WriteVariablesInput = z.output<typeof writeVariablesInput>;
export type ChatVariableCommand = Omit<z.output<typeof writeVariablesReplaceInput>, 'chatId'>;
export type ChatVariableView = {
  revision: number;
  values: Record<string, string>;
  defaults: Record<string, string>;
  resolved: Record<string, string>;
  origins?: Record<string, unknown>;
  toggleDeclarations?: Record<string, string>;
  sourceHash: string | null;
  pending: boolean;
  variableDefaultsError?: 'TEMPLATE_VARIABLE_DEFAULTS_LIMIT';
};
const variableView = z.looseObject({
  revision,
  values: z.record(z.string(), z.string()),
  defaults: z.record(z.string(), z.string()),
  resolved: z.record(z.string(), z.string()),
  sourceHash: z.string().nullable(),
  pending: z.boolean(),
}) as z.ZodType<ChatVariableView>;

export const chatSettingsOperations = {
  readOptions: defineOperation('chat-settings.readOptions', chatTarget, chatOptionState),
  saveFixedOptions: defineOperation(
    'chat-settings.saveFixedOptions',
    saveFixedOptionsInput,
    chatOptionState
  ),
  stageOptions: defineOperation('chat-settings.stageOptions', stageOptionsInput, chatOptionState),
  cancelStagedOptions: defineOperation(
    'chat-settings.cancelStagedOptions',
    cancelStagedOptionsInput,
    chatOptionState
  ),
  readVariables: defineOperation('chat-settings.readVariables', chatTarget, variableView),
  writeVariables: defineOperation(
    'chat-settings.writeVariables',
    writeVariablesInput,
    variableView
  ),
};
