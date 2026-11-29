import {
  INPUT_TRANSLATION_LANGUAGE_CODES,
  type InputTranslationLanguage,
  type InputTranslationResult,
} from '#contracts';
import type { TranslationGuide } from './translation-guide.js';

const LANGUAGE_NAMES: Record<InputTranslationLanguage, { label: string; name: string }> = {
  en: { label: '영어', name: 'English' },
  ja: { label: '일본어', name: 'Japanese' },
  ko: { label: '한국어', name: 'Korean' },
  zh: { label: '중국어', name: 'Chinese' },
  fr: { label: '프랑스어', name: 'French' },
  de: { label: '독일어', name: 'German' },
  es: { label: '스페인어', name: 'Spanish' },
};
export const INPUT_TRANSLATION_LANGUAGES = INPUT_TRANSLATION_LANGUAGE_CODES.map((code) => ({
  code,
  ...LANGUAGE_NAMES[code],
}));
export type { InputTranslationLanguage, InputTranslationResult };
export const INPUT_TRANSLATION_CONTEXT_TOKENS = 1500;

export function inputTranslationLanguage(value: unknown) {
  return INPUT_TRANSLATION_LANGUAGES.find((language) => language.code === value);
}

export function inputTranslationContract(language: InputTranslationLanguage): string {
  const target = inputTranslationLanguage(language);
  if (!target) throw new Error(`Unknown input translation language: ${language}`);
  return `Translate only the supplied user draft into ${target.name} and return the translation alone (no commentary or wrappers). Preserve meaning, tone, viewpoint, paragraph breaks, OOC markers, Markdown/HTML, and template syntax such as {{char}}. Use optional context to disambiguate and term pairs naturally as spelling references.`;
}

export function inputTranslationTerms(draft: string, terms: TranslationGuide['terms']) {
  const lower = draft.toLowerCase();
  return terms.filter(
    (term) => lower.includes(term.source.toLowerCase()) || lower.includes(term.target.toLowerCase())
  );
}
