import { defineEndpoint } from '../../endpoint.js';
import type { risuPresetOperations } from './operations.js';
import { RISU_IMPORT_BODY_LIMIT } from '../limits.js';

export const risuPresetEndpoints = {
  prepare: defineEndpoint<typeof risuPresetOperations.prepare>()({
    operation: 'risuPreset.import.prepare',
    method: 'POST',
    path: '/risu-preset-imports/prepare',
    bodyLimit: RISU_IMPORT_BODY_LIMIT,
  }),
  apply: defineEndpoint<typeof risuPresetOperations.apply>()({
    operation: 'risuPreset.import.apply',
    method: 'POST',
    path: '/risu-preset-imports/apply',
    bodyLimit: RISU_IMPORT_BODY_LIMIT,
    invalidates: ['library'],
  }),
};
