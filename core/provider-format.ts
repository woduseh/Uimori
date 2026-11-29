import type { Json } from './transport.js';

export const TRANSLATION_FORMAT_INSTRUCTION =
  'Return only the complete translation, without wrappers or commentary.';
export const STRUCTURED_TRANSLATION_FORMAT_INSTRUCTION =
  'Return one JSON object matching the translation schema (no fences or commentary), with the complete translation in text and exact sourceRevision and sourceHash.';

const object = (value: unknown): value is Record<string, Json> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

export function translationJsonSchema(source: Json | undefined): Json {
  if (!object(source) || !nonempty(source.sourceRevision) || !nonempty(source.sourceHash))
    throw new Error('INVALID_TRANSLATION_SOURCE');
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      sourceRevision: { type: 'string', enum: [source.sourceRevision] },
      sourceHash: { type: 'string', enum: [source.sourceHash] },
      text: { type: 'string' },
    },
    required: ['sourceRevision', 'sourceHash', 'text'],
  };
}
