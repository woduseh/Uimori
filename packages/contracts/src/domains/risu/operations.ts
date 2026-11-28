import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import type { NativeTransferReceipt } from '../import-receipt.js';
import { nonBlank } from '../text.js';

export const applyRisuInput = z.strictObject({
  idempotencyKey: nonBlank(100),
  digest: nonBlank(100),
  preparedId: z.string().optional(),
  kind: z.enum(['bot', 'persona', 'module']).optional(),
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

export const risuOperations = {
  apply: defineOperation('risu.import.apply', applyRisuInput, applyRisuOutput),
};
