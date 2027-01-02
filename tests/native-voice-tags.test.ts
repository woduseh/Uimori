import { describe, expect, test } from 'vitest';
import { defaultCreativePolicy } from '../core/creative-policy.js';
import type { VisibleNarrativeContext, VisibleVoiceSeed } from '../core/narrative-visibility.js';
import { countTextTokens } from '../core/text-tokens.js';
import {
  collectUnmatchedVoiceTagCandidates,
  MAX_VOICE_TOKENS,
  selectVoicesForCast,
  voiceSeedTokens,
} from '../core/voice-selection.js';

const cast = [
  { entityId: 'a', role: 'focal', reason: 'author-focal' },
  { entityId: 'b', role: 'reference', reason: 'request' },
  { entityId: 'c', role: 'absent', reason: 'opening-staging' },
  { entityId: 'd', role: 'reference', reason: 'open-thread' },
] as const;

const options = {
  policy: defaultCreativePolicy('novel'),
  request: '구조 요청을 보낸다.',
  openingStaging: { situationTags: ['ＳＴＯＲＭ'] },
  staticBaselineSeedIds: new Set(['cached']),
};

function visible(voiceSeeds: VisibleVoiceSeed[]): VisibleNarrativeContext {
  return {
    visibilityKey: 'reader',
    policyKey: 'limited',
    scope: {
      audience: 'reader',
      narration: 'limited',
      focalEntityId: 'a',
      epistemicMode: 'strict',
      authorizedSecretIds: [],
      branchHead: null,
    },
    entities: cast.map(({ entityId }) => ({
      id: entityId,
      slug: entityId,
      kind: 'character',
      name: entityId === 'a' ? '리나' : entityId,
      aliases: [],
      summaryMd: '',
      sceneBriefMd: '',
      canonDetailMd: '',
      voiceProfile: {},
      projection: {},
      sortOrder: 0,
    })),
    voiceSeeds,
    relations: [],
    disclosures: [],
    facts: [],
    openThreads: [],
    entityLocations: {},
    history: [],
    withheldSecretCount: 0,
    truthVisibleEpistemicIds: [],
  };
}

function sample(id: string, patch: Partial<VisibleVoiceSeed> = {}): VisibleVoiceSeed {
  return {
    id,
    entityId: 'a',
    title: '신호',
    textMd: '응답하라.',
    channel: 'radio',
    partnerIds: [],
    situationTags: [id],
    intentTags: [],
    priority: 0,
    ...patch,
  };
}

describe('native voice tag candidates', () => {
  test('only a tag miss can be reconsidered, under the same cast, partner and interior rules', () => {
    const context = visible([
      sample('cached'),
      sample('absent', { entityId: 'c' }),
      sample('thread', { entityId: 'd' }),
      sample('self', { partnerIds: ['a'] }),
      sample('inactive', { partnerIds: ['c', 'd'] }),
      sample('private', { entityId: 'b', channel: 'interior' }),
      sample('focal', { channel: 'interior' }),
      sample('reference', { entityId: 'b', partnerIds: ['a'] }),
      sample('blank', { situationTags: ['  '] }),
      sample('plain', { situationTags: [] }),
      sample('request', { intentTags: [' 구조 '] }),
      sample('opening', { situationTags: ['storm'] }),
    ]);
    const collect = () => collectUnmatchedVoiceTagCandidates(context, cast, options);
    const { voices, candidates } = collect();
    expect(voices).toEqual(selectVoicesForCast(context, cast, options));
    expect(voices.flatMap((voice) => voice.seeds.map((seed) => seed.id))).toEqual([
      'opening',
      'request',
      'plain',
    ]);
    expect(candidates.map(({ seed }) => seed.id)).toEqual(['reference', 'focal']);
    context.scope.narration = 'objective';
    expect(collect().candidates.map(({ seed }) => seed.id)).toEqual(['reference']);
    context.scope.narration = 'omniscient';
    expect(collect().candidates.map(({ seed }) => seed.id)).toEqual([
      'reference',
      'focal',
      'private',
    ]);
    for (const voice of ['off', 'compact'] as const) {
      const policy = defaultCreativePolicy('novel');
      policy.context.voice = voice;
      expect(
        collectUnmatchedVoiceTagCandidates(context, cast, { ...options, policy }).candidates
      ).toEqual([]);
    }
  });

  test('one representative per speaker and normalized tag set follows the automatic ranking', () => {
    const policy = defaultCreativePolicy('novel');
    policy.form = 'epistolary';
    const tagged = (id: string, patch: Partial<VisibleVoiceSeed> = {}) =>
      sample(id, { situationTags: ['night', 'fog'], ...patch });
    const seeds = [
      tagged('no-partner', { channel: 'letter', priority: 99 }),
      tagged('radio', { partnerIds: ['b'], priority: 99 }),
      tagged('low', { partnerIds: ['b'], channel: 'letter' }),
      tagged('z', { partnerIds: ['b'], channel: 'letter', priority: 1 }),
      tagged('a', {
        partnerIds: ['b'],
        channel: 'letter',
        priority: 1,
        situationTags: [' ＦＯＧ ', ''],
        intentTags: ['Night', 'fog'],
      }),
      tagged('other', { entityId: 'b' }),
    ];
    const collect = (samples: VisibleVoiceSeed[]) =>
      collectUnmatchedVoiceTagCandidates(visible(samples), cast, { ...options, policy }).candidates;
    const candidates = collect(seeds);
    expect(candidates.map(({ seed }) => seed.id)).toEqual(['a', 'other']);
    expect(candidates[0]).toEqual({
      entityId: 'a',
      entityName: '리나',
      tags: ['fog', 'night'],
      seed: {
        id: 'a',
        title: '신호',
        textMd: '응답하라.',
        channel: 'letter',
        tokens: countTextTokens('신호\n응답하라.'),
      },
    });
    expect(collect(seeds.toReversed())).toEqual(candidates);
  });

  test('a complete 500-token sample fits even if its higher-ranked alternative is too long', () => {
    const exact = sample('night', { title: '', textMd: ' x'.repeat(500) });
    const oversized = { ...exact, id: 'large', title: '제목', priority: 1 };
    expect(voiceSeedTokens(exact)).toBe(500);
    expect(voiceSeedTokens(oversized)).toBeGreaterThan(500);
    const { candidates, remainingTokens } = collectUnmatchedVoiceTagCandidates(
      visible([oversized, exact]),
      cast,
      options
    );
    expect(remainingTokens).toBe(MAX_VOICE_TOKENS);
    expect(candidates.map(({ seed }) => seed.id)).toEqual(['night']);
  });

  test('selected samples spend shared tokens and per-speaker slots, alternatives do not', () => {
    const selected = Array.from({ length: 5 }, (_, i) => sample(String(i), { situationTags: [] }));
    const context = visible([
      ...selected,
      sample('full'),
      sample('small', { entityId: 'b' }),
      sample('other', { entityId: 'b' }),
      sample('large', { entityId: 'b', textMd: '응답하라.'.repeat(8) }),
    ]);
    const cost = voiceSeedTokens(selected[0]);
    const collect = (maxVoiceTokens: number) =>
      collectUnmatchedVoiceTagCandidates(context, cast, { ...options, maxVoiceTokens });
    const { remainingTokens, candidates } = collect(cost * 6);
    expect(remainingTokens).toBe(cost);
    expect(candidates.map(({ seed }) => seed.id)).toEqual(['other', 'small']);
    expect(collect(cost * 6 - 1).candidates).toEqual([]);
    expect(collect(cost * 5)).toMatchObject({ candidates: [], remainingTokens: 0 });
  });
});
