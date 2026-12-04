import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import type { NativeTransferReceipt } from '../import-receipt.js';
import { nonBlank } from '../text.js';

export const prepareRisuPresetInput = z.strictObject({
  source: z.unknown(),
});

const prepareRisuPresetOutput = z.strictObject({
  digest: z.string(),
  title: z.string(),
  format: z.enum(['risu-preset-json', 'risu-preset-project-zip', 'risu-preset-binary']),
  summary: z.strictObject({
    blocks: z.int().nonnegative(),
    controls: z.int().nonnegative(),
    regex: z.int().nonnegative(),
  }),
  findings: z.array(
    z.looseObject({
      code: z.string(),
      level: z.enum(['warning', 'unsupported']),
    })
  ),
});

export const applyRisuPresetInput = z.strictObject({
  idempotencyKey: nonBlank(100),
  digest: nonBlank(100),
  allowPartial: z.boolean(),
  source: z.unknown(),
});

const applyRisuPresetOutput = z.looseObject({
  receipt: z.looseObject({ id: z.string(), created: z.boolean() }),
  preset: z.looseObject({ id: z.string() }),
}) as unknown as z.ZodType<{ receipt: NativeTransferReceipt; preset: { id: string } }>;

export const risuPresetOperations = {
  prepare: defineOperation(
    'risuPreset.import.prepare',
    prepareRisuPresetInput,
    prepareRisuPresetOutput
  ),
  apply: defineOperation('risuPreset.import.apply', applyRisuPresetInput, applyRisuPresetOutput),
};
