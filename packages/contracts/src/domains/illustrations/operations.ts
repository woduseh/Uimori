import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import { nonBlank } from '../text.js';

const idInput = z.strictObject({ id: nonBlank(100) });
const emptyInput = z.strictObject({});
const anyObject = z.looseObject({});
const cropRectSchema = z
  .strictObject({
    x: z.number().min(0).max(0.99),
    y: z.number().min(0).max(0.99),
    w: z.number().gt(0.01).max(1),
    h: z.number().gt(0.01).max(1),
  })
  .refine((rect) => rect.x + rect.w <= 1.0001 && rect.y + rect.h <= 1.0001, {
    message: 'Crop rectangle exceeds image bounds',
  });

export const illustrationOperations = {
  readSettings: defineOperation('illustrations.readSettings', emptyInput, anyObject),
  testNovelAi: defineOperation(
    'illustrations.testNovelAi',
    z.strictObject({ token: z.unknown().optional() }),
    z.looseObject({ ok: z.boolean() })
  ),
  testComfyUi: defineOperation(
    'illustrations.testComfyUi',
    z.strictObject({
      baseUrl: z.unknown().optional(),
      authorizationEnv: z.string().max(128).optional(),
    }),
    z.looseObject({ ok: z.boolean() })
  ),
  listChatIllustrations: defineOperation(
    'illustrations.listChatIllustrations',
    idInput,
    z.array(anyObject)
  ),
  listGallery: defineOperation(
    'illustrations.listGallery',
    z.strictObject({
      chatId: nonBlank(100).optional(),
      botId: nonBlank(100).optional(),
      generator: nonBlank(40).optional(),
      presetId: nonBlank(100).optional(),
      q: z.string().max(200).optional(),
      limit: z.coerce.number().int().min(1).max(120).optional(),
      cursor: nonBlank(200).optional(),
    }),
    anyObject
  ),
  readSourceUsage: defineOperation('illustrations.readSourceUsage', idInput, anyObject),
  requestPlacement: defineOperation(
    'illustrations.requestPlacement',
    z.strictObject({
      id: nonBlank(100),
      expectedSourceHash: z.string().max(200),
    }),
    anyObject
  ),
  readIllustration: defineOperation('illustrations.readIllustration', idInput, anyObject),
  retryIllustration: defineOperation('illustrations.retryIllustration', idInput, anyObject),
  reconcileIllustration: defineOperation('illustrations.reconcileIllustration', idInput, anyObject),
  cancelIllustration: defineOperation('illustrations.cancelIllustration', idInput, anyObject),
  deleteIllustration: defineOperation(
    'illustrations.deleteIllustration',
    idInput,
    z.strictObject({ deleted: z.literal(true) })
  ),
  promoteReference: defineOperation(
    'illustrations.promoteReference',
    z.strictObject({
      id: nonBlank(100),
      imageId: nonBlank(100).optional(),
      role: z.enum(['character', 'style', 'outfit']),
      profileId: nonBlank(100).optional(),
      outfitId: nonBlank(100).optional(),
      crop: cropRectSchema.optional(),
    }),
    anyObject
  ),
} as const;
