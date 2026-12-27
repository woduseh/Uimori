import type { CastSelection } from './cast-selection.js';
import type { CreativePolicy } from './creative-policy.js';
import type { VoiceProfile } from './narrative-entities.js';
import type { VisibleNarrativeContext, VisibleVoiceSeed } from './narrative-visibility.js';
import type { NativeOpeningStaging } from './native-work.js';
import { countTextTokens } from './text-tokens.js';

export const MAX_VOICE_TOKENS = 10_000;
export const MAX_VOICE_SEEDS_PER_ENTITY = 5;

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

function normalizeTag(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

export function selectVoicesForCast(
  visible: VisibleNarrativeContext,
  cast: readonly CastSelection[],
  options: SelectVoicesOptions
): SelectedEntityVoice[] {
  const { policy } = options;
  if (policy.context.voice === 'off' || !cast.length) return [];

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

    const candidates: {
      voice: SelectedEntityVoice;
      seed: VisibleVoiceSeed;
      partner: boolean;
      tagged: boolean;
      letter: boolean;
    }[] = [];
    for (const seed of visible.voiceSeeds) {
      const voice = voices.get(seed.entityId);
      if (!voice || options.staticBaselineSeedIds?.has(seed.id)) continue;
      if (seed.channel === 'interior' && !allowInterior(seed.entityId)) continue;
      const partner = seed.partnerIds.length > 0;
      if (partner && !seed.partnerIds.some((id) => id !== seed.entityId && voices.has(id)))
        continue;
      const tagged = seed.situationTags.length > 0 || seed.intentTags.length > 0;
      if (tagged && !seed.situationTags.some(matchesTag) && !seed.intentTags.some(matchesTag))
        continue;
      const letter = policy.form === 'epistolary' && seed.channel === 'letter';
      candidates.push({ voice, seed, partner, tagged, letter });
    }

    // Rank once across the cast. A sample that doesn't fit consumes neither
    // the shared budget nor one of its speaker's slots.
    candidates.sort(
      (a, b) =>
        Number(b.partner) - Number(a.partner) ||
        Number(b.tagged) - Number(a.tagged) ||
        Number(b.letter) - Number(a.letter) ||
        b.seed.priority - a.seed.priority ||
        (a.seed.id < b.seed.id ? -1 : a.seed.id > b.seed.id ? 1 : 0)
    );
    for (const { voice, seed } of candidates) {
      if (remaining <= 0) break;
      if (voice.seeds.length >= MAX_VOICE_SEEDS_PER_ENTITY) continue;
      const cost = countTextTokens(
        seed.title.trim() ? `${seed.title}\n${seed.textMd}` : seed.textMd
      );
      if (cost > remaining) continue;
      remaining -= cost;
      voice.seeds.push(seed);
    }
  }

  return [...voices.values()].filter((voice) => voice.voiceProfile || voice.seeds.length);
}
