import type { NarrativeEntity, NarrativeEpistemic } from './narrative-entities.js';

export type PublicSecretOverlapWarning = {
  epistemicId: string;
  epistemicSlug: string;
  entityId: string;
  entityName: string;
  field: 'summaryMd' | 'sceneBriefMd' | 'canonDetailMd';
  matchedTerm: string;
  message: string;
};

const OVERLAP_STOPWORDS = new Set([
  '그리고',
  '하지만',
  '그러나',
  '그런데',
  '때문에',
  '것이다',
  '있었다',
  '없었다',
  '사실은',
  '비밀은',
  'actually',
  'because',
  'between',
  'through',
  'without',
  'another',
  'character',
]);

function normalizeOverlapText(value: string): string {
  return value.normalize('NFKC').toLowerCase();
}

function extractDistinctiveTerms(truthMd: string, excludedNames: ReadonlySet<string>): string[] {
  const normalized = normalizeOverlapText(truthMd);
  const tokens = normalized
    .split(/[\s.,!?;:()[\]{}<>'"`~“”‘’「」『』/|\\\-_*#]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length >= 6 && !OVERLAP_STOPWORDS.has(t) && !excludedNames.has(t));
  const phrases: string[] = [];
  const rawWords = normalized
    .split(/[\s.,!?;:()[\]{}<>'"`~“”‘’「」『』/|\\]+/u)
    .map((t) => t.trim())
    .filter(Boolean);
  for (let i = 0; i + 1 < rawWords.length; i++) {
    const pair = `${rawWords[i]} ${rawWords[i + 1]}`;
    if (
      pair.length >= 6 &&
      !excludedNames.has(rawWords[i]!) &&
      !excludedNames.has(rawWords[i + 1]!) &&
      !excludedNames.has(pair)
    ) {
      phrases.push(pair);
    }
  }
  return [...new Set([...tokens, ...phrases])].sort((a, b) => b.length - a.length);
}

export function detectPublicSecretOverlap(
  entities: readonly Pick<
    NarrativeEntity,
    'id' | 'name' | 'aliases' | 'summaryMd' | 'sceneBriefMd' | 'canonDetailMd' | 'archived'
  >[],
  epistemics: readonly Pick<
    NarrativeEpistemic,
    'id' | 'slug' | 'title' | 'truthMd' | 'disclosurePolicy' | 'defaultRevealed'
  >[]
): PublicSecretOverlapWarning[] {
  const activeEntities = entities.filter((e) => !e.archived);
  if (!activeEntities.length || !epistemics.length) return [];

  const excludedNames = new Set<string>();
  for (const entity of activeEntities) {
    excludedNames.add(normalizeOverlapText(entity.name));
    for (const alias of entity.aliases) excludedNames.add(normalizeOverlapText(alias));
  }

  const warnings: PublicSecretOverlapWarning[] = [];
  const fields: readonly ('summaryMd' | 'sceneBriefMd' | 'canonDetailMd')[] = [
    'summaryMd',
    'sceneBriefMd',
    'canonDetailMd',
  ];

  for (const epistemic of epistemics) {
    if (epistemic.defaultRevealed || epistemic.disclosurePolicy !== 'strict') continue;
    const terms = extractDistinctiveTerms(epistemic.truthMd, excludedNames);
    if (!terms.length) continue;

    for (const entity of activeEntities) {
      for (const field of fields) {
        const text = normalizeOverlapText(entity[field]);
        if (!text.trim()) continue;
        const hit = terms.find((term) => text.includes(term));
        if (!hit) continue;
        warnings.push({
          epistemicId: epistemic.id,
          epistemicSlug: epistemic.slug,
          entityId: entity.id,
          entityName: entity.name,
          field,
          matchedTerm: hit,
          message: `공개 필드(${entity.name}.${field})에 비공개 비밀(${epistemic.slug})과 겹치는 표현("${hit}")이 포함되어 있어요.`,
        });
      }
    }
  }

  return warnings;
}
