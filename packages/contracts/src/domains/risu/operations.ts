import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import type { NativeTransferReceipt } from '../import-receipt.js';
import { CHAT_VARIABLE_LIMITS } from '../chat-settings/limits.js';
import { nonBlank } from '../text.js';

const risuImportKind = z.enum(['bot', 'persona', 'module']);

export const discardRisuInput = z.strictObject({
  preparedId: z.string().optional(),
  uploadId: z.string().optional(),
});

const risuImportDraft = {
  source: z.unknown().optional(),
  kind: risuImportKind.optional(),
  preparedId: z.string().optional(),
};
const hasRisuDraft = (input: { source?: unknown; preparedId?: string }) =>
  input.source !== undefined || Boolean(input.preparedId);

export const prepareRisuInput = z.strictObject(risuImportDraft).refine(hasRisuDraft);

const risuImportPreviewOutput = z.looseObject({
  preparedId: z.string().optional(),
  personaPng: z.literal(true).optional(),
  nativePersona: z.literal(true).optional(),
  kind: risuImportKind,
  digest: z.string(),
  title: z.string(),
  description: z.string(),
  format: z.enum([
    'charx',
    'character-card-json',
    'character-card-png',
    'risu-module-json',
    'risu-module-binary',
  ]),
  summary: z.strictObject({
    lore: z.int().nonnegative(),
    starts: z.int().nonnegative(),
    images: z.int().nonnegative(),
  }),
  lore: z.array(
    z.strictObject({
      id: z.string(),
      title: z.string(),
      text: z.string(),
      enabled: z.boolean(),
      loading: z.enum(['pinned', 'discoverable']),
      keys: z.string().optional(),
    })
  ),
  findings: z.array(
    z.looseObject({
      code: z.string(),
      level: z.enum(['info', 'warning', 'unsupported']),
    })
  ),
});

export const applyRisuInput = z
  .strictObject({
    ...risuImportDraft,
    idempotencyKey: nonBlank(100),
    digest: nonBlank(100),
    createChat: z.boolean().optional(),
    allowPartial: z.boolean(),
  })
  .refine(hasRisuDraft);

export type ApplyRisuInput = z.output<typeof applyRisuInput>;

const applyRisuOutput = z.looseObject({
  receipt: z.looseObject({ id: z.string(), created: z.boolean() }),
  chat: z.looseObject({ id: z.string() }).nullable(),
}) as unknown as z.ZodType<{ receipt: NativeTransferReceipt; chat: { id: string } | null }>;

export const risuNativeInteraction = z.strictObject({
  id: z.string(),
  runId: z.string(),
  kind: z.enum(['input', 'select', 'confirm']),
  prompt: z.string(),
  defaultValue: z.string().optional(),
  choices: z.array(z.string()).optional(),
});
export type RisuNativeInteraction = z.infer<typeof risuNativeInteraction>;

const unsafeVarKeys = new Set(['__proto__', 'constructor', 'prototype']);
const onboardingVarSet = z
  .custom<Record<string, string>>(
    (input) =>
      typeof input === 'object' &&
      input !== null &&
      !Array.isArray(input) &&
      !Object.keys(input).some((key) => unsafeVarKeys.has(key)),
    'Expected a plain variable object without reserved keys'
  )
  .pipe(z.record(nonBlank(1000), z.string().max(CHAT_VARIABLE_LIMITS.maxValueChars)));

export const renderRisuOnboardingInput = z.strictObject({
  chatId: nonBlank(120),
  target: z.enum(['modal', 'floating-button']),
  viewportWidth: z.number().finite().positive().max(16384).optional(),
  viewportHeight: z.number().finite().positive().max(16384).optional(),
});
export type RenderRisuOnboardingInput = z.output<typeof renderRisuOnboardingInput>;

export const renderRisuOnboardingOutput = z.strictObject({
  html: z.string(),
  issues: z.array(z.string()),
  variables: z.record(z.string(), z.string()),
  defaults: z.record(z.string(), z.string()),
  resolved: z.record(z.string(), z.string()),
  variableRevision: z.int().nonnegative(),
  done: z.boolean(),
});
export type RenderRisuOnboardingOutput = z.infer<typeof renderRisuOnboardingOutput>;

export const applyRisuOnboardingInput = z.strictObject({
  chatId: nonBlank(120),
  action: z.enum(['set-vars', 'done', 'skip']),
  set: onboardingVarSet.optional(),
  renderModal: z.boolean().optional(),
  viewportWidth: z.number().finite().positive().max(16384).optional(),
  viewportHeight: z.number().finite().positive().max(16384).optional(),
});
export type ApplyRisuOnboardingInput = z.output<typeof applyRisuOnboardingInput>;

export const applyRisuOnboardingOutput = z.strictObject({
  done: z.boolean(),
  variables: z.record(z.string(), z.string()),
  defaults: z.record(z.string(), z.string()),
  resolved: z.record(z.string(), z.string()),
  variableRevision: z.int().nonnegative(),
  html: z.string().optional(),
  issues: z.array(z.string()).optional(),
});
export type ApplyRisuOnboardingOutput = z.infer<typeof applyRisuOnboardingOutput>;

export const risuOperations = {
  discard: defineOperation(
    'risu.import.discard',
    discardRisuInput,
    z.strictObject({ discarded: z.literal(true) })
  ),
  prepare: defineOperation('risu.import.prepare', prepareRisuInput, risuImportPreviewOutput),
  apply: defineOperation('risu.import.apply', applyRisuInput, applyRisuOutput),
  listInteractions: defineOperation(
    'risu.interactions.list',
    z.strictObject({ id: nonBlank(100) }),
    z.strictObject({ interactions: z.array(risuNativeInteraction) })
  ),
  answerInteraction: defineOperation(
    'risu.interactions.answer',
    z.strictObject({
      id: nonBlank(100),
      interactionId: nonBlank(100),
      answer: z.unknown(),
    }),
    z.strictObject({ accepted: z.literal(true) })
  ),
  /** @deprecated 1.x Risu onboarding API only. Edit starting values in chat variables. */
  renderOnboarding: defineOperation(
    'risu.onboarding.render',
    renderRisuOnboardingInput,
    renderRisuOnboardingOutput
  ),
  /** @deprecated 1.x Risu onboarding API only. Edit starting values in chat variables. */
  applyOnboarding: defineOperation(
    'risu.onboarding.apply',
    applyRisuOnboardingInput,
    applyRisuOnboardingOutput
  ),
};
