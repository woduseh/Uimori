import {
  INPUT_TRANSLATION_LANGUAGE_CODES,
  type InputTranslationLanguage,
  type InputTranslationResult,
} from '#contracts';
import { normalizeTranslationTermKey, type TranslationGuide } from './translation-guide.js';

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

const ASCII_WORD_CHAR = /[a-z0-9]/u;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function matchesTermNeedle(normalizedDraft: string, rawNeedle: string): boolean {
  const needle = normalizeTranslationTermKey(rawNeedle);
  if (!needle) return false;
  const startsAscii = ASCII_WORD_CHAR.test(needle[0]!);
  const endsAscii = ASCII_WORD_CHAR.test(needle[needle.length - 1]!);
  if (!startsAscii && !endsAscii) return normalizedDraft.includes(needle);
  const prefix = startsAscii ? '(?<![a-z0-9])' : '';
  const suffix = endsAscii ? (needle.length >= 3 ? '(?:e?s)?(?![a-z0-9])' : '(?![a-z0-9])') : '';
  return new RegExp(`${prefix}${escapeRegExp(needle)}${suffix}`, 'u').test(normalizedDraft);
}

export function inputTranslationTerms(draft: string, terms: TranslationGuide['terms']) {
  const normalizedDraft = normalizeTranslationTermKey(draft);
  if (!normalizedDraft) return [];
  return terms.filter(
    (term) =>
      matchesTermNeedle(normalizedDraft, term.source) ||
      matchesTermNeedle(normalizedDraft, term.target)
  );
}
