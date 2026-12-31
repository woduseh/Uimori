import { expect, test } from 'vitest';
import type { ReplayedFact, ReplayedThread } from '../core/narrative-ledger.js';
import type { VisibleDisclosure, VisibleNarrativeContext } from '../core/narrative-visibility.js';
import { executeTool } from '../core/writer-tools.js';
import { countTextTokens } from '../core/text-tokens.js';
import {
  MAX_TURN_FRAME_DISCLOSURE_TOKENS,
  MAX_TURN_FRAME_DISCLOSURES,
  MAX_TURN_FRAME_FACT_TOKENS,
  MAX_TURN_FRAME_FACTS,
  projectLedgerResource,
  renderTurnLedger,
} from '../core/turn-frame-ledger.js';

const empty: VisibleNarrativeContext = {
  visibilityKey: 'v1',
  policyKey: 'p1',
  scope: {
    audience: 'writer',
    narration: 'limited',
    epistemicMode: 'strict',
    focalEntityId: 'hero',
    authorizedSecretIds: [],
    branchHead: null,
  },
  entities: [],
  relations: [],
  disclosures: [],
  facts: [],
  openThreads: [],
  voiceSeeds: [],
  entityLocations: {},
  history: [],
  withheldSecretCount: 0,
  truthVisibleEpistemicIds: [],
};
const options = { referenceIds: new Set(['referred']), participantIds: new Set(['hero']) };
const base = {
  eventId: 'event',
  claimId: 'claim',
  sourceId: null,
  origin: 'author',
  entityIds: ['hero'],
  sourceEditedAfterEvent: false,
  visibility: { kind: 'public' },
} satisfies Partial<ReplayedFact>;
const known = {
  kind: 'known-fact',
  epistemicId: 'fact',
  subjectEntityId: 'hero',
  title: '확인한 기록',
  truthMd: '비어 있는 봉투',
} satisfies VisibleDisclosure;

test('a single oversized fact, thread or disclosure remains searchable, with no partial text or missing overflow notice', () => {
  const long = '흙빛 눈길. '.repeat(900);
  expect(countTextTokens(long)).toBeGreaterThan(MAX_TURN_FRAME_DISCLOSURE_TOKENS);
  const fact: ReplayedFact = {
    ...base,
    factType: 'event',
    textMd: '기록의첫머리 ' + long + '기록의마지막',
  };
  const thread: ReplayedThread = {
    ...base,
    status: 'open',
    title: '종소리',
    summaryMd: '흐름의첫머리 ' + long + '흐름의마지막',
  };
  const visible: VisibleNarrativeContext = {
    ...empty,
    facts: [fact],
    openThreads: [thread],
    disclosures: [{ ...known, truthMd: '인식의첫머리 ' + long + '인식의마지막' }],
  };
  const frame = renderTurnLedger(visible, options);
  expect(frame.counts).toMatchObject({
    renderedFacts: 0,
    renderedOpenThreads: 0,
    renderedDisclosures: 0,
    omittedDisclosures: 1,
  });
  expect(frame.hasOmittedLedgerItems).toBe(true);
  expect(frame.ledgerMd.match(/knowledge\.search/gu)).toHaveLength(2);
  expect(frame.epistemicsMd).toContain('knowledge.search');
  expect(frame.ledgerMd + frame.epistemicsMd).not.toMatch(/첫머리|마지막|흙빛/u);
  const resource = projectLedgerResource(visible, 'w', 'chat', 1, frame.hasOmittedLedgerItems)!;
  expect(resource.loading).toBe('discoverable');
  expect(projectLedgerResource(visible, 'w', 'chat', 1)).toEqual(resource);
  for (const query of ['기록의마지막', '흐름의마지막', '인식의마지막']) {
    const result = executeTool(
      {
        chatId: 'chat',
        parentRevision: null,
        request: '',
        settingsRevision: 1,
        settings: { maxCalls: 4 },
        history: [],
        resources: [resource],
      },
      { name: 'knowledge.search', args: { mode: 'search', query }, callId: 'search' }
    );
    expect(result.denied).toBe(false);
    expect(JSON.stringify(result.result)).toContain('ledger:w:facts');
  }
  const mixed = renderTurnLedger(
    { ...visible, facts: [{ ...fact, textMd: '짧은 기록' }, fact] },
    options
  );
  expect(mixed.ledgerMd).toContain('짧은 기록');
  expect(mixed.counts.renderedFacts).toBe(1);
});

test('older scene and request matches outrank newer global records and retain source order', () => {
  const fact: ReplayedFact = { ...base, entityIds: [], factType: 'event', textMd: '전역 정보' };
  const facts = [
    { ...fact, textMd: '안개', locationId: 'harbor' },
    { ...fact, textMd: '도장', entityIds: ['referred'] },
    { ...fact, textMd: '분실물 목록' },
    ...Array.from({ length: MAX_TURN_FRAME_FACTS }, () => fact),
  ];
  const frame = renderTurnLedger(
    { ...empty, facts },
    { ...options, request: '분실물 확인', activeLocationId: 'harbor' }
  );
  expect(frame.counts.renderedFacts).toBe(MAX_TURN_FRAME_FACTS);
  expect(frame.ledgerMd).toContain('- 안개\n- 도장\n- 분실물 목록\n- 전역 정보');
  expect(countTextTokens(frame.ledgerMd)).toBeLessThanOrEqual(MAX_TURN_FRAME_FACT_TOKENS);
});

test('new and already-known one-shot grants survive saturation and preserve the intended recipients', () => {
  const visible: VisibleNarrativeContext = {
    ...empty,
    disclosures: [
      {
        ...known,
        truthMd: '봉투 안의 쪽지',
        authorizedForTurn: true,
        intendedRecipients: ['recipient'],
      },
      {
        ...known,
        truthMd: '항구에서 온 편지',
        authorizedShareForTurn: true,
        intendedRecipients: ['listener'],
      },
      ...Array.from({ length: MAX_TURN_FRAME_DISCLOSURES }, () => known),
    ],
  };
  const frame = renderTurnLedger(visible, options);
  expect(frame.counts.renderedKnownFacts).toBe(MAX_TURN_FRAME_DISCLOSURES);
  expect(frame.counts.omittedDisclosures).toBe(2);
  for (const key of ['봉투 안의 쪽지', '항구에서 온 편지', 'listener', 'recipient'])
    expect(frame.epistemicsMd).toContain(key);
  const authorized = {
    ...known,
    truthMd: '흙빛 눈길. '.repeat(900) + '허용한 마지막 문장',
    authorizedForTurn: true,
  };
  expect(renderTurnLedger({ ...empty, disclosures: [authorized] }, options).epistemicsMd).toContain(
    '허용한 마지막 문장'
  );
});

test('a referenced bystander cannot affect surface clues, budgets, omission counts or search', () => {
  const offstage: VisibleDisclosure = {
    kind: 'surface-only',
    holderSurfaces: [{ holderEntityId: 'referred', coverStoryMd: '배경 인물의 위장 신분' }],
  };
  const visible: VisibleNarrativeContext = {
    ...empty,
    disclosures: Array.from({ length: 36 }, () => offstage),
    withheldSecretCount: 36,
  };
  expect(renderTurnLedger(visible, options)).toEqual(renderTurnLedger(empty, options));
  expect(projectLedgerResource(visible, 'w', 'c', 1)).toBeUndefined();
  const resource = projectLedgerResource(
    { ...visible, disclosures: [offstage, known] },
    'w',
    'c',
    1,
    true
  );
  expect(resource?.text).toContain(known.truthMd);
  expect(resource?.text).not.toContain('배경 인물');
});

test('omniscient beliefs and disclosure directions stay in the frame and out of searchable records', () => {
  const fact: VisibleDisclosure = {
    ...known,
    holderStates: [{ holderEntityId: 'hero', state: 'believes', perceivedMd: 'FRAME_ONLY_BELIEF' }],
    authorizedShareForTurn: true,
    intendedRecipients: ['recipient'],
  };
  const visible: VisibleNarrativeContext = {
    ...empty,
    scope: { ...empty.scope, narration: 'omniscient' },
    disclosures: [fact],
  };
  const frame = renderTurnLedger(visible, options);
  expect(frame.epistemicsMd).toContain('FRAME_ONLY_BELIEF');
  expect(frame.epistemicsMd).toContain('recipient');
  const searchable = projectLedgerResource(visible, 'w', 'chat', 1, true);
  expect(searchable?.text).toContain(known.truthMd);
  expect(searchable?.text).not.toMatch(/FRAME_ONLY_BELIEF|recipient/u);
  const reader: VisibleNarrativeContext = {
    ...visible,
    scope: { ...visible.scope, audience: 'reader' },
    disclosures: [
      {
        ...known,
        holderStates: [
          { holderEntityId: 'hero', state: 'believes', perceivedMd: '긴 오해 '.repeat(2400) },
        ],
      },
    ],
  };
  expect(projectLedgerResource(reader, 'w', 'chat', 1)).toBeUndefined();
});
