import type { CastSelection } from './cast-selection.js';
import type { CreativePolicy } from './creative-policy.js';
import type { VoiceProfile } from './narrative-entities.js';
import type { VisibleNarrativeContext, VisibleVoiceSeed } from './narrative-visibility.js';
import type { NativeOpeningStaging } from './native-work.js';
import { countTextTokens } from './text-tokens.js';

export const MAX_VOICE_TOKENS = 10_000;
export const MAX_VOICE_SEEDS_PER_ENTITY = 5;
export const MAX_VOICE_TAG_SAMPLE_TOKENS = 500;

export type SelectedEntityVoice = {
  entityId: string;
  voiceProfile?: VoiceProfile;
  seeds: VisibleVoiceSeed[];
};

export type SelectVoicesOptions = {
  policy: CreativePolicy;
  request: string;
  openingStaging?: NativeOpeningStaging | null;
  staticBaselineSeedIds?: ReadonlySet<string>;
  maxVoiceTokens?: number;
};

export type UnmatchedVoiceTagCandidate = {
  entityId: string;
  entityName: string;
  tags: string[];
  seed: Pick<VisibleVoiceSeed, 'id' | 'title' | 'textMd' | 'channel'> & { tokens: number };
};

export type UnmatchedVoiceTagCandidates = {
  voices: SelectedEntityVoice[];
  candidates: UnmatchedVoiceTagCandidate[];
  remainingTokens: number;
};

type RankedVoiceSeed = {
  voice: SelectedEntityVoice;
  seed: VisibleVoiceSeed;
  partner: boolean;
  tagged: boolean;
  letter: boolean;
};

function compareVoiceSeeds(a: RankedVoiceSeed, b: RankedVoiceSeed): number {
  return (
    Number(b.partner) - Number(a.partner) ||
    Number(b.tagged) - Number(a.tagged) ||
    Number(b.letter) - Number(a.letter) ||
    b.seed.priority - a.seed.priority ||
    (a.seed.id < b.seed.id ? -1 : a.seed.id > b.seed.id ? 1 : 0)
  );
}

export function voiceSeedTokens(seed: Pick<VisibleVoiceSeed, 'title' | 'textMd'>): number {
  return countTextTokens(seed.title.trim() ? `${seed.title}\n${seed.textMd}` : seed.textMd);
}

function normalizeTag(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

export function selectVoicesForCast(
  visible: VisibleNarrativeContext,
  cast: readonly CastSelection[],
  options: SelectVoicesOptions
): SelectedEntityVoice[] {
  if (options.policy.context.voice === 'off' || !cast.length) return [];
  return selectVoiceSamples(visible, cast, options).voices;
}

export function collectUnmatchedVoiceTagCandidates(
  visible: VisibleNarrativeContext,
  cast: readonly CastSelection[],
  options: SelectVoicesOptions
): UnmatchedVoiceTagCandidates {
  const candidates: UnmatchedVoiceTagCandidate[] = [];
  if (options.policy.context.voice !== 'situational') {
    return { voices: selectVoicesForCast(visible, cast, options), candidates, remainingTokens: 0 };
  }

  const unmatched: RankedVoiceSeed[] = [];
  const { entities, voices, remainingTokens } = selectVoiceSamples(
    visible,
    cast,
    options,
    unmatched
  );
  if (!unmatched.length || remainingTokens <= 0) return { voices, candidates, remainingTokens };

  // These are alternatives. Test each against the budget left by automatic
  // selection, without reserving a slot or spending tokens until it is chosen.
  const selectedIds = new Set(voices.flatMap((voice) => voice.seeds.map((seed) => seed.id)));
  const represented = new Set<string>();
  for (const { voice, seed } of unmatched.sort(compareVoiceSeeds)) {
    if (voice.seeds.length >= MAX_VOICE_SEEDS_PER_ENTITY || selectedIds.has(seed.id)) continue;
    const tags = [
      ...new Set([...seed.situationTags, ...seed.intentTags].map(normalizeTag).filter(Boolean)),
    ].sort();
    if (!tags.length) continue;
    const key = JSON.stringify([seed.entityId, tags]);
    if (represented.has(key)) continue;
    const tokens = voiceSeedTokens(seed);
    if (tokens > MAX_VOICE_TAG_SAMPLE_TOKENS || tokens > remainingTokens) continue;
    represented.add(key);
    candidates.push({
      entityId: seed.entityId,
      entityName: entities.get(seed.entityId)!.name,
      tags,
      seed: { id: seed.id, title: seed.title, textMd: seed.textMd, channel: seed.channel, tokens },
    });
  }
  return { voices, candidates, remainingTokens };
}

function selectVoiceSamples(
  visible: VisibleNarrativeContext,
  cast: readonly CastSelection[],
  options: SelectVoicesOptions,
  unmatched?: RankedVoiceSeed[]
) {
  const { policy } = options;

  // A mention can warrant a voice sample, but it never grants access to thoughts.
  const { narration, focalEntityId } = visible.scope;
  const allowInterior = (id: string) =>
    narration === 'omniscient' || (narration === 'limited' && focalEntityId === id);
  const entities = new Map(visible.entities.map((entity) => [entity.id, entity]));
  const voices = new Map<string, SelectedEntityVoice>();
  // A requested or default speaker can supply voice without being there
  // to observe the scene. A thread link alone does not select a speaker.
  for (const { entityId, role, reason } of cast) {
    if (role === 'absent' || reason === 'open-thread') continue;
    const entity = entities.get(entityId);
    if (!entity) continue;
    const profile = { ...entity.voiceProfile };
    if (!allowInterior(entityId)) delete profile.interiorityMd;
    const voice: SelectedEntityVoice = { entityId, seeds: [] };
    if (Object.values(profile).some((text) => text?.trim())) voice.voiceProfile = profile;
    voices.set(entityId, voice);
  }

  let remaining = options.maxVoiceTokens ?? MAX_VOICE_TOKENS;
  if (policy.context.voice === 'situational' && voices.size && remaining > 0) {
    const request = normalizeTag(options.request);
    const tags = new Set((options.openingStaging?.situationTags ?? []).map(normalizeTag));
    const matchesTag = (raw: string) => {
      const tag = normalizeTag(raw);
      return tag.length > 0 && (tags.has(tag) || request.includes(tag));
    };

    const candidates: RankedVoiceSeed[] = [];
    for (const seed of visible.voiceSeeds) {
      const voice = voices.get(seed.entityId);
      if (!voice || options.staticBaselineSeedIds?.has(seed.id)) continue;
      if (seed.channel === 'interior' && !allowInterior(seed.entityId)) continue;
      const partner = seed.partnerIds.length > 0;
      if (partner && !seed.partnerIds.some((id) => id !== seed.entityId && voices.has(id)))
        continue;
      const tagged = seed.situationTags.length > 0 || seed.intentTags.length > 0;
      const matches =
        !tagged || seed.situationTags.some(matchesTag) || seed.intentTags.some(matchesTag);
      const pool = matches ? candidates : unmatched;
      if (!pool) continue;
      const letter = policy.form === 'epistolary' && seed.channel === 'letter';
      pool.push({ voice, seed, partner, tagged, letter });
    }

    // Rank once across the cast. A sample that doesn't fit consumes neither
    // the shared budget nor one of its speaker's slots.
    for (const { voice, seed } of candidates.sort(compareVoiceSeeds)) {
      if (remaining <= 0) break;
      if (voice.seeds.length >= MAX_VOICE_SEEDS_PER_ENTITY) continue;
      const cost = voiceSeedTokens(seed);
      if (cost > remaining) continue;
      remaining -= cost;
      voice.seeds.push(seed);
    }
  }

  return {
    voices: [...voices.values()].filter((voice) => voice.voiceProfile || voice.seeds.length),
    entities,
    remainingTokens: Math.max(0, remaining),
  };
}
