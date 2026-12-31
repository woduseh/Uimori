export const REQUEST_IMAGE_MAX_COUNT = 8;
export const REQUEST_IMAGE_DIMENSION_MAX = 16383;
export const REQUEST_IMAGE_NAME_MAX_CHARS = 300;
export const INPUT_SUGGESTION_MAX_CHARS = 1_000;
export const INPUT_SUGGESTION_MAX_TURNS = 32;
export const INPUT_SUGGESTION_SLIDE_CHUNK = 8;
export const INPUT_SUGGESTION_MAX_CANDIDATES = 3;
export const INPUT_SUGGESTION_MAX_HISTORY = 12;
export const INPUT_SUGGESTION_MAX_AVOID = 8;
export const INPUT_SUGGESTION_DRAFT_PREFIX_MAX_CHARS = 2_000;
export function inputSuggestionMaxChars(draftPrefix = '') {
  return [...draftPrefix].length + INPUT_SUGGESTION_MAX_CHARS;
}
export const INPUT_SUGGESTION_MIN_TIMEOUT_SECONDS = 5;
export const INPUT_SUGGESTION_MAX_TIMEOUT_SECONDS = 300;
export const INPUT_SUGGESTION_DEFAULT_TIMEOUT_SECONDS = 120;
export const INPUT_STYLE_EXAMPLES_MAX_CHARS = 12_000;

export const INPUT_TRANSLATION_LANGUAGE_CODES = ['en', 'ja', 'ko', 'zh', 'fr', 'de', 'es'] as const;
export type InputTranslationLanguage = (typeof INPUT_TRANSLATION_LANGUAGE_CODES)[number];

export const REVISION_CONTEXTS = ['scene', 'nearby'] as const;
export type RevisionContext = (typeof REVISION_CONTEXTS)[number];

export const RESPONSE_TASK_KINDS = ['main', 'translation'] as const;
export type ResponseTaskKind = (typeof RESPONSE_TASK_KINDS)[number];
