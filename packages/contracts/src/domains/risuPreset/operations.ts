import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import type { NativeTransferReceipt } from '../import-receipt.js';
import { nonBlank } from '../text.js';

export const applyRisuPresetInput = z.strictObject({
  idempotencyKey: nonBlank(100),
  digest: nonBlank(100),
  allowPartial: z.boolean(),
  source: z.unknown(),
});

export type ApplyRisuPresetInput = z.output<typeof applyRisuPresetInput>;

const applyRisuPresetOutput = z.looseObject({
  receipt: z.looseObject({ id: z.string(), created: z.boolean() }),
  preset: z.looseObject({ id: z.string() }),
}) as unknown as z.ZodType<{ receipt: NativeTransferReceipt; preset: { id: string } }>;

export const risuPresetOperations = {
  apply: defineOperation('risuPreset.import.apply', applyRisuPresetInput, applyRisuPresetOutput),
};
