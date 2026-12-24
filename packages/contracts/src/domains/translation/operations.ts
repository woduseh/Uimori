import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import { modelRefSchema } from '../prompts/operations.js';
import { revision } from '../revision.js';
import { WRITTEN_LANGUAGES } from './written-language.js';

const translationLanguage = z.enum(WRITTEN_LANGUAGES).nullable();

export const autoTranslationDefaults = z.strictObject({
  revision,
  autoTranslate: z.boolean(),
  translationLanguage,
  refusalFallbackModel: modelRefSchema.nullable(),
});
export type AutoTranslationDefaults = z.infer<typeof autoTranslationDefaults>;

export const saveAutoTranslationDefaultsInput = z.strictObject({
  expectedRevision: revision.optional(),
  autoTranslate: z.boolean(),
  translationLanguage: translationLanguage.optional(),
  refusalFallbackModel: modelRefSchema.nullable().optional(),
});
export type SaveAutoTranslationDefaults = z.infer<typeof saveAutoTranslationDefaultsInput>;

export const translationOperations = {
  readAutoTranslationDefaults: defineOperation(
    'translation.readAutoTranslationDefaults',
    z.strictObject({}),
    autoTranslationDefaults
  ),
  saveAutoTranslationDefaults: defineOperation(
    'translation.saveAutoTranslationDefaults',
    saveAutoTranslationDefaultsInput,
    autoTranslationDefaults
  ),
};
