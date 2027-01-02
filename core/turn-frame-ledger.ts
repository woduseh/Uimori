import type { EpistemicHolderState } from './narrative-entities.js';
import type { FactType } from './narrative-ledger.js';
import type { VisibleDisclosure, VisibleNarrativeContext } from './narrative-visibility.js';
import { countTextTokens } from './text-tokens.js';
import type { Resource } from './types.js';

export const MAX_TURN_FRAME_DISCLOSURES = 64;
export const MAX_TURN_FRAME_DISCLOSURE_TOKENS = 8_000;
export const MAX_TURN_FRAME_FACTS = 64;
export const MAX_TURN_FRAME_FACT_TOKENS = 5_000;
export const MAX_TURN_FRAME_THREADS = 48;
export const MAX_TURN_FRAME_THREAD_TOKENS = 3_200;

const LEDGER_TOTAL_TOKENS =
  MAX_TURN_FRAME_DISCLOSURE_TOKENS + MAX_TURN_FRAME_FACT_TOKENS + MAX_TURN_FRAME_THREAD_TOKENS;
const LEDGER_MAX_INPUT_SHARE = 0.45;

const EPISTEMIC_TITLE = '## 인식과 단서\n\n';
const LEDGER_TITLE = '## 현재 분기 사실과 열린 흐름\n\n';
const BUDGETS = {
  disclosures: {
    limit: MAX_TURN_FRAME_DISCLOSURES,
    tokens: MAX_TURN_FRAME_DISCLOSURE_TOKENS,
    heading: EPISTEMIC_TITLE,
    description: '공개된 인식 기록',
  },
  facts: {
    limit: MAX_TURN_FRAME_FACTS,
    tokens: MAX_TURN_FRAME_FACT_TOKENS,
    heading: LEDGER_TITLE,
    description: '분기 기록',
  },
  threads: {
    limit: MAX_TURN_FRAME_THREADS,
    tokens: MAX_TURN_FRAME_THREAD_TOKENS,
    heading: LEDGER_TITLE,
    description: '열린 흐름',
  },
};
type Section = keyof typeof BUDGETS;

const FACT_LABELS: Record<FactType, string> = {
  possession: '소지품',
  location: '위치',
  injury: '부상·상태',
  status: '상태',
  relationship: '관계',
  event: '',
  world: '세계 변화',
};
const BELIEFS: Record<EpistemicHolderState, string> = {
  knows: '알고 있음',
  believes: '다르게 믿고 있음',
  suspects: '의심함',
  unaware: '모르고 있음',
};

const HEADINGS = {
  fact: '현재까지 확인된 사실',
  thread: '열려 있는 흐름과 약속',
  'known-fact': '알고 있는 서사 사실',
  'surface-only': '현재 인식과 겉으로 드러나는 정황',
  'dramatic-irony': '서사 사실과 인물의 인식',
  authorized: '이번 장면에서 공개할 수 있는 사실 (선택)',
};

type Row = {
  kind: keyof typeof HEADINGS;
  text: string;
  refs: readonly (string | null | undefined)[];
  required?: boolean;
  holders?: number;
};

type LedgerOptions = {
  request?: string;
  referenceIds: ReadonlySet<string>;
  participantIds: ReadonlySet<string>;
  activeLocationId?: string;
  /** Optional model input token ceiling used to scale ledger budgets safely on small-context models. */
  maxInputTokens?: number;
};

function sectionBudget(section: Section, maxInputTokens?: number) {
  const base = BUDGETS[section];
  if (!maxInputTokens || maxInputTokens * LEDGER_MAX_INPUT_SHARE >= LEDGER_TOTAL_TOKENS) {
    return base;
  }
  const scale = Math.max(0.15, (maxInputTokens * LEDGER_MAX_INPUT_SHARE) / LEDGER_TOTAL_TOKENS);
  return {
    ...base,
    limit: Math.max(8, Math.floor(base.limit * scale)),
    tokens: Math.max(256, Math.floor(base.tokens * scale)),
  };
}

function disclosureRow(
  disclosure: VisibleDisclosure,
  scope: VisibleNarrativeContext['scope'],
  names: ReadonlyMap<string, string>,
  participants?: ReadonlySet<string>
): Row | undefined {
  const name = (id: string) => names.get(id) ?? id;
  const focal = scope.focalEntityId;
  const focus = (focal && names.get(focal)) || '초점 인물';
  const lines: string[] = [];
  if (disclosure.kind === 'known-fact') {
    const { authorizedForTurn, authorizedShareForTurn, intendedRecipients } = disclosure;
    const fact = `- ${disclosure.title}: ${disclosure.truthMd.trim()}`;
    // Search carries the fact itself. Recipients and individual beliefs
    // belong to the scoped scene, even for an omniscient narrator.
    if (!participants) return { kind: 'known-fact', text: fact, refs: [] };
    lines.push(fact);
    if (authorizedForTurn || authorizedShareForTurn) {
      const to = intendedRecipients?.map(name).join(', ') || '상대';
      lines.push(
        authorizedForTurn
          ? `  - 공개 대상 참고: ${to}. 공개 여부와 시점은 장면의 흐름에 맡긴다.`
          : `  - 이번 장면에서 ${to}에게 털어놓거나 밝힐 수 있음. 공개 여부와 시점은 장면의 흐름에 맡긴다.`
      );
    }
    if (scope.narration === 'omniscient') {
      for (const holder of disclosure.holderStates ?? []) {
        const detail = holder.perceivedMd?.trim();
        if (holder.state === 'knows' && !detail) continue;
        const label = BELIEFS[holder.state];
        lines.push(
          `  - ${name(holder.holderEntityId)}의 인식: ${label}${detail ? ' — ' + detail : ''}`
        );
      }
    }
    return {
      kind: authorizedForTurn ? 'authorized' : disclosure.kind,
      text: lines.join('\n'),
      refs: [disclosure.subjectEntityId],
      required: Boolean(authorizedForTurn || authorizedShareForTurn),
    };
  }

  const refs: string[] = [];
  if (disclosure.kind === 'dramatic-irony') {
    if (disclosure.subjectEntityId) refs.push(disclosure.subjectEntityId);
    lines.push(`- 사실 (${disclosure.title}): ${disclosure.truthMd.trim()}`);
    const perception = disclosure.focalPerceivedMd?.trim();
    lines.push(
      perception
        ? `  - ${focus}의 인식 (진실을 알지 못함): ${perception}`
        : `  - ${focus}의 인식: 이 사실을 알지 못함`
    );
  }
  // A reference in the entity index is not a scene participant. Never expand
  // these scene-local cues into a searchable record of a withheld secret.
  let holders = 0;
  if (participants) {
    for (const holder of disclosure.holderSurfaces) {
      const id = holder.holderEntityId;
      if (id !== focal && !participants.has(id)) continue;
      const before = lines.length;
      if (disclosure.kind === 'surface-only' && id === focal && holder.perceivedMd?.trim())
        lines.push(`- ${focus}의 현재 인식: ${holder.perceivedMd.trim()}`);
      const outward = [holder.coverStoryMd?.trim(), holder.observableBehaviorMd?.trim()]
        .filter(Boolean)
        .join(' / ');
      if (outward) lines.push(`- ${name(id)}: ${outward}`);
      if (holder.permittedCluesMd?.trim())
        lines.push(`- ${name(id)} (드러날 수 있는 단서): ${holder.permittedCluesMd.trim()}`);
      if (lines.length > before) {
        holders++;
        refs.push(id);
      }
    }
  }
  return lines.length
    ? { kind: disclosure.kind, text: lines.join('\n'), refs, holders }
    : undefined;
}

function rowsFor(visible: VisibleNarrativeContext, participants?: ReadonlySet<string>) {
  const facts: Row[] = visible.facts.map((fact) => {
    const label = FACT_LABELS[fact.factType];
    return {
      kind: 'fact',
      text: `- ${label ? '[' + label + '] ' : ''}${fact.textMd.trim()}`,
      refs: [fact.subjectEntityId, fact.locationId, ...fact.entityIds],
    };
  });
  const threads: Row[] = visible.openThreads.map((thread) => ({
    kind: 'thread',
    text: `- ${thread.title}${thread.summaryMd.trim() ? ': ' + thread.summaryMd.trim() : ''}`,
    refs: thread.entityIds,
  }));
  const disclosures: Row[] = [];
  if (visible.disclosures.length) {
    const names = new Map(visible.entities.map((e) => [e.id, e.name]));
    for (const disclosure of visible.disclosures) {
      const row = disclosureRow(disclosure, visible.scope, names, participants);
      if (row) disclosures.push(row);
    }
  }
  return { facts, threads, disclosures };
}

function blocks(rows: readonly Row[], resource = false): string {
  const groups = new Map<Row['kind'], string[]>();
  for (const row of rows) {
    const lines = groups.get(row.kind);
    if (lines) lines.push(row.text);
    else groups.set(row.kind, [row.text]);
  }
  return [...groups]
    .map(([kind, items]) => {
      const title = resource && kind === 'known-fact' ? '공개된 인식 기록' : HEADINGS[kind];
      return `${resource ? '##' : '###'} ${title}\n${items.join('\n')}`;
    })
    .join('\n\n');
}

function completeBlock(rows: readonly Row[], section: Section, maxInputTokens?: number) {
  if (!rows.length) return '';
  const { limit, tokens, heading } = sectionBudget(section, maxInputTokens);
  if (rows.length > limit) return;
  const text = blocks(rows);
  return countTextTokens(heading + text) > tokens ? undefined : text;
}

function words(text: string) {
  return (
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]{2,}/gu) ?? []
  );
}

export function renderTurnLedger(visible: VisibleNarrativeContext, options: LedgerOptions) {
  const { disclosures, facts, threads } = rowsFor(visible, options.participantIds);
  const related = new Set([
    ...options.referenceIds,
    ...options.participantIds,
    visible.scope.focalEntityId,
    options.activeLocationId ?? visible.currentLocationId,
  ]);
  const terms = new Set(words(options.request ?? ''));
  const priority = (row: Row) => {
    if (row.required) return 0;
    if (row.refs.some((id) => id && related.has(id))) return 1;
    if (terms.size && words(row.text).some((word) => terms.has(word))) return 1;
    return row.refs.some(Boolean) ? 3 : 2;
  };

  // Preserve whole entries in source order. Only explicit permission can
  // exceed the budget, never an ordinary item just because it came first.
  function selectRows(rows: Row[], section: Section) {
    const { limit, tokens, heading, description } = sectionBudget(section, options.maxInputTokens);
    const complete = completeBlock(rows, section, options.maxInputTokens);
    if (complete !== undefined) return { chosen: rows, md: complete, omitted: 0 };
    const ranked = rows
      .map((row) => ({ row, rank: priority(row) }))
      .reverse()
      .sort((a, b) => a.rank - b.rank);
    const selected = new Set<Row>();
    const note = (n: number) => `- 외 ${n}건의 ${description}은 knowledge.search로 조회 가능.`;
    let left = tokens - countTextTokens(heading + note(rows.length) + '\n');
    const headings = new Set<Row['kind']>();
    for (const { row } of ranked) {
      if (!row.required && (selected.size >= limit || left <= 0)) break;
      const label = headings.has(row.kind) ? '' : `\n### ${HEADINGS[row.kind]}\n`;
      const cost = countTextTokens(label + row.text + '\n');
      if (!row.required && cost > left) continue;
      left -= cost;
      headings.add(row.kind);
      selected.add(row);
    }
    const chosen = rows.filter((row) => selected.has(row));
    const omitted = rows.filter((row) => !selected.has(row) && row.kind !== 'surface-only').length;
    const md = [blocks(chosen), omitted ? note(omitted) : ''].filter(Boolean).join('\n');
    return { chosen, md, omitted };
  }
  const cues = selectRows(disclosures, 'disclosures');
  const events = selectRows(facts, 'facts');
  const plots = selectRows(threads, 'threads');
  const ledger = [events.md, plots.md].filter(Boolean).join('\n\n');
  const renderedDramaticIrony = cues.chosen.filter((row) => row.kind === 'dramatic-irony').length;
  return {
    epistemicsMd: cues.md ? EPISTEMIC_TITLE + cues.md : '',
    ledgerMd: ledger ? LEDGER_TITLE + ledger : '',
    hasOmittedLedgerItems: Boolean(cues.omitted || events.omitted || plots.omitted),
    counts: {
      renderedDisclosures: cues.chosen.length,
      renderedKnownFacts: cues.chosen.filter(
        (row) => row.kind === 'known-fact' || row.kind === 'authorized'
      ).length,
      renderedDramaticIrony,
      omittedDisclosures: cues.omitted,
      renderedSurfaceHolders: cues.chosen.reduce((count, row) => count + (row.holders ?? 0), 0),
      renderedFacts: events.chosen.length,
      renderedOpenThreads: plots.chosen.length,
    },
  };
}

export function projectLedgerResource(
  visible: VisibleNarrativeContext,
  contentId: string,
  chatId: string,
  contentRevision: number,
  includeLedgerResource?: boolean
): Resource | undefined {
  // A writer already knows whether the frame overflowed. Other audiences
  // must decide from their own visible records, not the writer's omission count.
  if (includeLedgerResource === false) return;
  const { disclosures, facts, threads } = rowsFor(visible);
  if (
    !includeLedgerResource &&
    completeBlock(disclosures, 'disclosures') !== undefined &&
    completeBlock(facts, 'facts') !== undefined &&
    completeBlock(threads, 'threads') !== undefined
  )
    return;
  const text = blocks([...facts, ...threads, ...disclosures], true);
  if (!text) return;
  const irony = disclosures.filter((row) => row.kind === 'dramatic-irony').length;
  const known = disclosures.length - irony;
  const details = [`확인된 사실 ${facts.length}건`, `열린 흐름 ${threads.length}건`];
  if (known) details.push(`공개된 인식 ${known}건`);
  if (irony) details.push(`극적 아이러니 ${irony}건`);
  return {
    id: `ledger:${contentId}:facts`,
    chatId,
    kind: 'lore',
    revision: contentRevision,
    title: '현재 분기 서사 기록',
    description: '현재 분기의 ' + details.join(', '),
    text,
    loading: 'discoverable',
    sourceKind: 'narrative-entity',
  };
}
