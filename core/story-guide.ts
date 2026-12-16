import { STORY_GUIDE_LIMITS } from '#contracts';
export const STORY_GUIDE_CARD_LIMITS = {
  name: 100,
  alias: 80,
  catchphrase: 120,
  speechRegister: 8_000,
  relationships: 8_000,
  coreTraits: 8_000,
} as const;
export type StoryGuideConfig = {
  enabled: boolean;
  work: string;
  reference: string;
  position: string;
  followCanon: boolean;
  webSearch: boolean;
};
export type StoryGuideCardBasis = {
  sourceId: string;
  historyDigest: string;
};
export type StoryGuideCharacterCard = {
  id: string;
  name: string;
  aliases: string[];
  speechRegister: string;
  catchphrases: string[];
  relationships: string;
  coreTraits: string;
  updatedAt: string;
  policyHash?: string;
  basis?: StoryGuideCardBasis;
};
export type StoryGuideBrief = {
  fingerprint: string;
  text: string;
  createdAt: string;
  parentRevision: string | null;
  configRevision: number;
  origin?: 'preview' | 'run';
  sceneContextKey?: string;
  policyHash?: string;
  cardPolicyHash?: string;
  cardBasis?: StoryGuideCardBasis;
  runId?: string;
  modelTitle: string;
  webSearch?: import('./helper-web-search.js').ProviderWebSearch;
};
export type StoryGuideState = {
  revision: number;
  config: StoryGuideConfig;
  brief: StoryGuideBrief | null;
  cards: StoryGuideCharacterCard[];
};
export type StoryGuideDetail = StoryGuideState & {
  latestRun?: { status: string; used: boolean; error?: string };
};
export type StoryGuideSnapshot = Pick<StoryGuideState, 'revision' | 'config'> & {
  brief?: StoryGuideBrief;
  cards?: StoryGuideCharacterCard[];
  error?: string;
};
export { STORY_GUIDE_LIMITS };
export const defaultStoryGuideConfig = (): StoryGuideConfig => ({
  enabled: false,
  work: '',
  reference: '',
  position: '',
  followCanon: false,
  webSearch: false,
});

export function normalizeStoryGuideConfig(value: unknown): StoryGuideConfig {
  const input = value as StoryGuideConfig | null;
  if (
    !input ||
    Array.isArray(input) ||
    typeof input.enabled !== 'boolean' ||
    typeof input.followCanon !== 'boolean' ||
    (input.webSearch !== undefined && typeof input.webSearch !== 'boolean') ||
    Object.entries(STORY_GUIDE_LIMITS).some(([key, limit]) => {
      const text = input[key as keyof typeof STORY_GUIDE_LIMITS];
      return typeof text !== 'string' || text.length > limit;
    })
  )
    throw Object.assign(new Error('Invalid story guide settings'), { statusCode: 400 });
  return {
    enabled: input.enabled,
    work: input.work,
    reference: input.reference,
    position: input.position,
    followCanon: input.followCanon,
    webSearch: input.webSearch ?? false,
  };
}

export const STORY_GUIDE_MAX_CARDS = 120;

export function compareStoryGuideCardRecency(
  a: Pick<StoryGuideCharacterCard, 'updatedAt' | 'id'>,
  aIndex: number,
  b: Pick<StoryGuideCharacterCard, 'updatedAt' | 'id'>,
  bIndex: number
): number {
  const tsA = Date.parse(a.updatedAt);
  const tsB = Date.parse(b.updatedAt);
  const validA = Number.isFinite(tsA);
  const validB = Number.isFinite(tsB);
  if (validA !== validB) return validA ? 1 : -1;
  if (validA && validB && tsA !== tsB) return tsA > tsB ? 1 : -1;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? 1 : -1;
  if (aIndex !== bIndex) return aIndex > bIndex ? 1 : -1;
  return a.id > b.id ? 1 : a.id < b.id ? -1 : 0;
}

export function storyGuideCardScopeKey(
  card: Pick<StoryGuideCharacterCard, 'policyHash' | 'basis'>
): string {
  const policy = card.policyHash ?? '';
  const basis = card.basis ? `${card.basis.sourceId}:${card.basis.historyDigest}` : '';
  return `${policy}\0${basis}`;
}

export function normalizeStoryGuideCardBasis(raw: unknown): StoryGuideCardBasis | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const sourceId = typeof obj.sourceId === 'string' ? obj.sourceId.trim() : '';
  const historyDigest = typeof obj.historyDigest === 'string' ? obj.historyDigest.trim() : '';
  if (!sourceId || sourceId.length > 100 || !/^[a-f0-9]{64}$/iu.test(historyDigest)) {
    return undefined;
  }
  return {
    sourceId,
    historyDigest: historyDigest.toLowerCase(),
  };
}

export function normalizeStoryGuideCards(raw: unknown): StoryGuideCharacterCard[] {
  if (!Array.isArray(raw)) return [];
  const out: StoryGuideCharacterCard[] = [];
  const seen = new Set<string>();
  const usedIds = new Set<string>();
  const now = new Date().toISOString();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const name =
      typeof obj.name === 'string' ? obj.name.trim().slice(0, STORY_GUIDE_CARD_LIMITS.name) : '';
    if (!name) continue;
    const key = name.toLowerCase();
    const policyHash =
      typeof obj.policyHash === 'string' && /^[a-f0-9]{1,64}$/iu.test(obj.policyHash.trim())
        ? obj.policyHash.trim().toLowerCase()
        : undefined;
    const basis = normalizeStoryGuideCardBasis(obj.basis);
    const dedupeKey = `${key}\0${storyGuideCardScopeKey({ policyHash, basis })}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const aliases = Array.isArray(obj.aliases)
      ? obj.aliases
          .filter((entry): entry is string => typeof entry === 'string')
          .map((entry) => entry.trim().slice(0, STORY_GUIDE_CARD_LIMITS.alias))
          .filter((entry) => entry.length > 0 && entry.toLowerCase() !== key)
          .slice(0, 12)
      : [];
    const catchphrases = Array.isArray(obj.catchphrases)
      ? obj.catchphrases
          .filter((entry): entry is string => typeof entry === 'string')
          .map((entry) => entry.trim().slice(0, STORY_GUIDE_CARD_LIMITS.catchphrase))
          .filter(Boolean)
          .slice(0, 12)
      : [];
    let cardId =
      typeof obj.id === 'string' && obj.id.trim()
        ? obj.id.trim().slice(0, 80)
        : `card-${i + 1}-${key.slice(0, 24)}`;
    if (usedIds.has(cardId)) {
      let suffix = 2;
      while (usedIds.has(`${cardId.slice(0, 72)}-${suffix}`)) suffix++;
      cardId = `${cardId.slice(0, 72)}-${suffix}`;
    }
    usedIds.add(cardId);
    out.push({
      id: cardId,
      name,
      aliases,
      speechRegister:
        typeof obj.speechRegister === 'string'
          ? obj.speechRegister.trim().slice(0, STORY_GUIDE_CARD_LIMITS.speechRegister)
          : '',
      catchphrases,
      relationships:
        typeof obj.relationships === 'string'
          ? obj.relationships.trim().slice(0, STORY_GUIDE_CARD_LIMITS.relationships)
          : '',
      coreTraits:
        typeof obj.coreTraits === 'string'
          ? obj.coreTraits.trim().slice(0, STORY_GUIDE_CARD_LIMITS.coreTraits)
          : '',
      updatedAt: typeof obj.updatedAt === 'string' && obj.updatedAt.trim() ? obj.updatedAt : now,
      ...(policyHash ? { policyHash } : {}),
      ...(basis ? { basis } : {}),
    });
  }
  if (out.length <= STORY_GUIDE_MAX_CARDS) return out;
  const keptIndices = new Set(
    out
      .map((card, index) => ({ card, index }))
      .sort((a, b) => compareStoryGuideCardRecency(b.card, b.index, a.card, a.index))
      .slice(0, STORY_GUIDE_MAX_CARDS)
      .map((entry) => entry.index)
  );
  return out.filter((_, index) => keptIndices.has(index));
}

export function matchCachedCharacterCards(
  cards: readonly StoryGuideCharacterCard[],
  text: string
): StoryGuideCharacterCard[] {
  const haystack = text.toLowerCase();
  if (!haystack.trim() || !cards.length) return [];
  return cards.filter((card) => {
    const terms = [card.name, ...card.aliases]
      .map((term) => term.trim().toLowerCase())
      .filter(
        (term) => term.length >= 2 || /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u.test(term)
      );
    return terms.some((term) => haystack.includes(term));
  });
}

export function renderCharacterCardsBrief(
  cards: readonly StoryGuideCharacterCard[],
  config: StoryGuideConfig
): string {
  const lines: string[] = [];
  if (config.work.trim()) lines.push(`Work: ${config.work.trim()}`);
  if (config.position.trim()) lines.push(`Position / spoiler boundary: ${config.position.trim()}`);
  lines.push('[Cached Character Voice Cards]');
  for (const card of cards) {
    const header = card.aliases.length ? `${card.name} (${card.aliases.join(', ')})` : card.name;
    lines.push(`### ${header}`);
    if (card.speechRegister) lines.push(`- Speech register: ${card.speechRegister}`);
    if (card.catchphrases.length) lines.push(`- Catchphrases: ${card.catchphrases.join(' / ')}`);
    if (card.relationships) lines.push(`- Relationships: ${card.relationships}`);
    if (card.coreTraits) lines.push(`- Core traits: ${card.coreTraits}`);
  }
  return lines.join('\n').trim();
}
