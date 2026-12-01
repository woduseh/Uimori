import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import { nonBlank } from '../text.js';

const idInput = z.strictObject({ id: nonBlank(100) });
const emptyInput = z.strictObject({});
const anyObject = z.looseObject({});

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
} as const;
