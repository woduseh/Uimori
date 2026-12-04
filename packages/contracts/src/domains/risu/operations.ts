import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import type { NativeTransferReceipt } from '../import-receipt.js';
import { nonBlank } from '../text.js';

const risuImportKind = z.enum(['bot', 'persona', 'module']);

export const discardRisuInput = z.strictObject({
  preparedId: z.string().optional(),
  uploadId: z.string().optional(),
});

export const prepareRisuInput = z.strictObject({
  source: z.unknown().optional(),
  kind: risuImportKind.optional(),
  preparedId: z.string().optional(),
});

const risuImportPreviewOutput = z.looseObject({
  preparedId: z.string().optional(),
  kind: risuImportKind,
  digest: z.string(),
  title: z.string(),
  description: z.string(),
  format: z.enum([
    'charx',
    'character-card-json',
    'character-card-png',
    'risu-module-json',
    'risu-module-project-zip',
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

export const applyRisuInput = z.strictObject({
  idempotencyKey: nonBlank(100),
  digest: nonBlank(100),
  preparedId: z.string().optional(),
  kind: risuImportKind.optional(),
  imageHandoffIds: z.array(z.string()).max(64).optional(),
  source: z.unknown(),
  createChat: z.boolean().optional(),
  allowPartial: z.boolean(),
});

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
  choices: z.array(z.string()).optional(),
});
export type RisuNativeInteraction = z.infer<typeof risuNativeInteraction>;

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
};
