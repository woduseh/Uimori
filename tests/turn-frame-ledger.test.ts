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
  MAX_TURN_FRAME_THREAD_TOKENS,
  MAX_TURN_FRAME_THREADS,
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
const long = '흙빛 눈길. '.repeat(1_800);

test('each ledger section fills its own count budget before falling back to search', () => {
  const fact: ReplayedFact = { ...base, factType: 'event', textMd: '도착' };
  const thread: ReplayedThread = {
    ...base,
    entityIds: ['offstage'],
    status: 'open',
    title: '편지',
    summaryMd: '답장',
  };
  const disclosure = { ...known, subjectEntityId: 'offstage' };
  const visible = {
    ...empty,
    facts: Array.from({ length: MAX_TURN_FRAME_FACTS }, () => fact),
    openThreads: Array.from({ length: MAX_TURN_FRAME_THREADS }, () => thread),
    disclosures: Array.from({ length: MAX_TURN_FRAME_DISCLOSURES }, () => disclosure),
  };
  const counts = {
    renderedFacts: MAX_TURN_FRAME_FACTS,
    renderedOpenThreads: MAX_TURN_FRAME_THREADS,
    renderedDisclosures: MAX_TURN_FRAME_DISCLOSURES,
  };
  const full = renderTurnLedger(visible, options);
  expect(full.counts).toMatchObject(counts);
  expect(full.hasOmittedLedgerItems).toBe(false);
  expect(projectLedgerResource(visible, 'w', 'c', 1)).toBeUndefined();

  visible.facts.push(fact);
  visible.openThreads.push(thread);
  visible.disclosures.push(disclosure);
  const overflow = renderTurnLedger(visible, options);
  expect(overflow.counts).toMatchObject(counts);
  expect(overflow.ledgerMd).toContain('외 1건의 분기 기록');
  expect(overflow.ledgerMd).toContain('외 1건의 열린 흐름');
  expect(overflow.epistemicsMd).toContain('외 1건의 공개된 인식 기록');
  expect(projectLedgerResource(visible, 'w', 'c', 1)).toBeDefined();
});

test.each([
  {
    section: 'fact',
    tokens: MAX_TURN_FRAME_FACT_TOKENS,
    rows: (textMd: string) => ({ facts: [{ ...base, factType: 'event' as const, textMd }] }),
  },
  {
    section: 'thread',
    tokens: MAX_TURN_FRAME_THREAD_TOKENS,
    rows: (summaryMd: string) => ({
      openThreads: [{ ...base, status: 'open' as const, title: '답장', summaryMd }],
    }),
  },
  {
    section: 'disclosure',
    tokens: MAX_TURN_FRAME_DISCLOSURE_TOKENS,
    rows: (truthMd: string) => ({ disclosures: [{ ...known, truthMd }] }),
  },
])('$section counts headings and omits a row one token over budget', ({ tokens, rows }) => {
  const render = (text: string) => {
    const frame = renderTurnLedger({ ...empty, ...rows(text) }, options);
    return frame.ledgerMd || frame.epistemicsMd;
  };
  // Leave room for headings, then fill the remaining tokens with one-token words.
  const sample = ' x'.repeat(tokens - 100);
  const exact = sample + ' x'.repeat(tokens - countTextTokens(render(sample)));
  expect(countTextTokens(render(exact))).toBe(tokens);
  expect(render(exact + ' x')).toContain('knowledge.search');
});

test('overflow keeps scene and global facts first and smoothly fills remaining background facts without a cliff', () => {
  const fact: ReplayedFact = { ...base, factType: 'event', textMd: '장면의 사실' };
  const globalFact = { ...fact, entityIds: [], textMd: '전역 사실' };
  const background = Array.from({ length: MAX_TURN_FRAME_FACTS - 2 }, (_, i) => ({
    ...fact,
    entityIds: ['offstage'],
    textMd: `배경 #${i + 1}`,
  }));
  const facts = [fact, globalFact, ...background];
  const full = renderTurnLedger({ ...empty, facts }, options);
  expect(full.counts.renderedFacts).toBe(MAX_TURN_FRAME_FACTS);
  expect(full.hasOmittedLedgerItems).toBe(false);

  const countOverflow = [{ ...fact, entityIds: ['offstage'], textMd: '오래된 배경' }, ...facts];
  const countFrame = renderTurnLedger({ ...empty, facts: countOverflow }, options);
  expect(countFrame.counts.renderedFacts).toBe(MAX_TURN_FRAME_FACTS);
  expect(countFrame.ledgerMd).not.toContain('오래된 배경');
  expect(countFrame.ledgerMd).toContain('- 장면의 사실\n- 전역 사실\n- 배경 #1');
  expect(countFrame.ledgerMd).toContain('외 1건의 분기 기록');

  const tokenOverflow = [fact, globalFact, { ...fact, textMd: long }, ...background.slice(1)];
  const tokenFrame = renderTurnLedger({ ...empty, facts: tokenOverflow }, options);
  expect(tokenFrame.counts.renderedFacts).toBe(MAX_TURN_FRAME_FACTS - 1);
  expect(tokenFrame.ledgerMd).toContain('- 장면의 사실\n- 전역 사실\n- 배경 #2');
  expect(tokenFrame.ledgerMd).toContain('외 1건의 분기 기록');
});

test('small maxInputTokens scales ledger budgets down safely while preserving authorized disclosures', () => {
  const facts: ReplayedFact[] = Array.from({ length: 48 }, (_, i) => ({
    ...base,
    factType: 'event',
    textMd: `장면 기록 ${i + 1}: 항구의 밤바람과 선박 일지 확인 내용.`,
  }));
  const threads: ReplayedThread[] = Array.from({ length: 32 }, (_, i) => ({
    ...base,
    status: 'open',
    title: `흐름 ${i + 1}`,
    summaryMd: '아직 매듭짓지 못한 약속과 다음 목적지.',
  }));
  const disclosures: VisibleDisclosure[] = [
    {
      ...known,
      title: '1회 공개 허가',
      truthMd: '이번 장면에서 반드시 유지되어야 하는 공개 가능 진실.',
      authorizedForTurn: true,
      intendedRecipients: ['hero'],
    },
    ...Array.from({ length: 48 }, (_, i) => ({
      ...known,
      title: `인식 ${i + 1}`,
      truthMd: '오래된 항구의 공개 기록과 등장인물의 기억.',
    })),
  ];
  const visible = { ...empty, facts, openThreads: threads, disclosures };
  const compact = renderTurnLedger(visible, { ...options, maxInputTokens: 8_192 });
  const combinedTokens = countTextTokens(compact.ledgerMd + '\n' + compact.epistemicsMd);
  expect(combinedTokens).toBeLessThanOrEqual(4_000);
  expect(compact.hasOmittedLedgerItems).toBe(true);
  expect(compact.epistemicsMd).toContain('이번 장면에서 반드시 유지되어야 하는 공개 가능 진실.');
  expect(compact.ledgerMd).toContain('knowledge.search');

  const large = renderTurnLedger(visible, { ...options, maxInputTokens: 64_000 });
  expect(large.counts.renderedFacts).toBe(48);
  expect(large.counts.renderedOpenThreads).toBe(32);
  expect(large.counts.renderedDisclosures).toBe(49);
});

test('a single oversized fact, thread or disclosure remains searchable, with no partial text or missing overflow notice', () => {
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
    truthMd: long + '허용한 마지막 문장',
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
    disclosures: Array.from({ length: MAX_TURN_FRAME_DISCLOSURES + 1 }, () => offstage),
    withheldSecretCount: MAX_TURN_FRAME_DISCLOSURES + 1,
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
