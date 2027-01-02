export const RISU_ONBOARDING_MAX_QUESTIONS = 200;
export const RISU_ONBOARDING_MAX_OPTIONS = 200;
export const RISU_ONBOARDING_MAX_HTML_CHARS = 1_000_000;
export const RISU_ONBOARDING_MAX_TEXT_CHARS = 10_000;

export type RisuOnboardingOption = {
  label: string;
  value: string;
};

export type RisuOnboardingQuestion = {
  id: string;
  title: string;
  description: string;
  type: 'single' | 'multiple' | 'text';
  varName: string;
  required: boolean;
  options: RisuOnboardingOption[];
  placeholder: string;
};

/** @deprecated 1.x Risu onboarding compatibility. The reader no longer opens the wizard. */
export type RisuCharacterOnboarding = {
  enabled: boolean;
  mode: 'form' | 'html';
  title: string;
  description: string;
  questions: RisuOnboardingQuestion[];
  html: string;
  fullCustomHTML: boolean;
  floatingButton: boolean;
  floatingButtonHTML: string;
};

/** @deprecated 1.x Risu onboarding compatibility. The reader no longer opens the wizard. */
export type ReaderRisuOnboarding = {
  enabled: true;
  mode: 'form' | 'html';
  title: string;
  description: string;
  done: boolean;
  pending: boolean;
  fullCustomHTML: boolean;
  floatingButton: boolean;
  hasFloatingButtonHTML: boolean;
  questions?: RisuOnboardingQuestion[];
};

const str = (value: unknown, maxChars: number): string =>
  typeof value === 'string' ? value.slice(0, maxChars) : '';

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/**
 * Coerces `card.extensions.risuai.onboarding` into a normalized shape matching RisuAI's
 * `CharacterOnboarding`, or returns `undefined` when absent or not an object.
 * @deprecated 1.x compatibility view only. Preserve the original card extension on save.
 */
export function normalizeRisuOnboarding(raw: unknown): RisuCharacterOnboarding | undefined {
  const data = object(raw);
  if (!data) return undefined;
  const rawQuestions = Array.isArray(data.questions) ? data.questions : [];
  const questions: RisuOnboardingQuestion[] = [];
  for (const [index, entry] of rawQuestions.entries()) {
    if (questions.length >= RISU_ONBOARDING_MAX_QUESTIONS) break;
    const item = object(entry);
    if (!item) continue;
    const rawOptions = Array.isArray(item.options) ? item.options : [];
    const options: RisuOnboardingOption[] = [];
    for (const opt of rawOptions) {
      if (options.length >= RISU_ONBOARDING_MAX_OPTIONS) break;
      const rec = object(opt);
      if (!rec) continue;
      options.push({
        label: str(rec.label, RISU_ONBOARDING_MAX_TEXT_CHARS),
        value: str(rec.value, RISU_ONBOARDING_MAX_TEXT_CHARS),
      });
    }
    questions.push({
      id: str(item.id, 200) || `q-${index}`,
      title: str(item.title, RISU_ONBOARDING_MAX_TEXT_CHARS),
      description: str(item.description, RISU_ONBOARDING_MAX_TEXT_CHARS),
      type: item.type === 'multiple' || item.type === 'text' ? item.type : 'single',
      varName: str(item.varName, 1000),
      required: item.required === true,
      placeholder: str(item.placeholder, RISU_ONBOARDING_MAX_TEXT_CHARS),
      options,
    });
  }
  return {
    enabled: data.enabled === true,
    mode: data.mode === 'html' ? 'html' : 'form',
    title: str(data.title, RISU_ONBOARDING_MAX_TEXT_CHARS),
    description: str(data.description, RISU_ONBOARDING_MAX_TEXT_CHARS),
    html: str(data.html, RISU_ONBOARDING_MAX_HTML_CHARS),
    fullCustomHTML: data.fullCustomHTML === true,
    floatingButton: data.floatingButton === true,
    floatingButtonHTML: str(data.floatingButtonHTML, RISU_ONBOARDING_MAX_HTML_CHARS),
    questions,
  };
}

/**
 * Extracts active character onboarding from a Risu card object, or returns `null` when
 * disabled or empty (matching RisuAI's `getActiveOnboarding`).
 * @deprecated Retained for the 1.x Risu onboarding API.
 */
export function getActiveRisuOnboarding(
  card: Record<string, unknown> | undefined
): RisuCharacterOnboarding | null {
  if (!card) return null;
  const risuai = object(object(card.extensions)?.risuai);
  const onboarding = normalizeRisuOnboarding(risuai?.onboarding);
  if (!onboarding?.enabled) return null;
  if (onboarding.mode === 'html') {
    return onboarding.html.trim().length > 0 ? onboarding : null;
  }
  return onboarding.questions.length > 0 ? onboarding : null;
}

/** @deprecated 1.x Risu onboarding compatibility. The reader no longer opens the wizard. */
export function toReaderRisuOnboarding(
  onboarding: RisuCharacterOnboarding,
  done: boolean
): ReaderRisuOnboarding {
  return {
    enabled: true,
    mode: onboarding.mode,
    title: onboarding.title,
    description: onboarding.description,
    done,
    pending: !done,
    fullCustomHTML: onboarding.mode === 'html' && onboarding.fullCustomHTML,
    floatingButton: onboarding.floatingButton,
    hasFloatingButtonHTML:
      onboarding.floatingButton && onboarding.floatingButtonHTML.trim().length > 0,
    ...(onboarding.mode === 'form' ? { questions: onboarding.questions } : {}),
  };
}

export function parseOnboardingMultipleValue(value: string | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed.map((entry) => String(entry));
    }
  } catch {}
  return [value];
}

export function stringifyOnboardingMultipleValue(values: string[]): string {
  return JSON.stringify(values);
}

export function toggleOnboardingMultipleValue(current: string | undefined, value: string): string {
  const values = parseOnboardingMultipleValue(current);
  const index = values.indexOf(value);
  if (index === -1) values.push(value);
  else values.splice(index, 1);
  return stringifyOnboardingMultipleValue(values);
}

export function isOnboardingQuestionAnswered(
  question: Pick<RisuOnboardingQuestion, 'type' | 'varName'>,
  answers: Record<string, string>
): boolean {
  const value = answers[question.varName];
  if (question.type === 'multiple') {
    return parseOnboardingMultipleValue(value).length > 0;
  }
  return Boolean(value && value.trim() !== '');
}
