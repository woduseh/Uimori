import type { TurnDirection } from './narrative-ledger.js';
import type { VisibleEntity, VisibleNarrativeContext } from './narrative-visibility.js';
import type { NativeOpeningStaging, NativeWork } from './native-work.js';
import type { RunSnapshot } from './types.js';

export const CAST_ROLES = [
  'focal',
  'present',
  'remote',
  'mentioned',
  'absent',
  'background',
] as const;
export type CastRole = (typeof CAST_ROLES)[number];

export type CastEvidenceKind =
  | 'author-focal'
  | 'author-include'
  | 'author-exclude'
  | 'opening-staging'
  | 'current-input-active'
  | 'current-input-remote'
  | 'current-input-absent'
  | 'current-input-mention'
  | 'recent-scene-active'
  | 'ledger-location'
  | 'open-thread'
  | 'work-default'
  | 'one-hop-relation'
  | 'conservative-candidate';

export type CastSelection = {
  entityId: string;
  role: CastRole;
  confidence: 'high' | 'medium' | 'low';
  evidence: { kind: CastEvidenceKind; detail: string }[];
  selectedTiers: readonly number[];
};

export type CastSelectionResult = {
  cast: CastSelection[];
  candidates: CastSelection[];
  activeLocationId?: string;
  activeRelationIds: string[];
};

export type EntityMentionMatch = {
  entityId: string;
  term: string;
  matchedText: string;
  suffix: string;
  start: number;
  end: number;
};

export type SelectActiveCastOptions = {
  direction?: TurnDirection | null;
  openingStaging?: NativeOpeningStaging | null;
  request: string;
  history: RunSnapshot['history'];
  latestIsAuthoredOpening?: boolean;
  work?: Pick<NativeWork, 'protagonistIds' | 'defaultCastIds' | 'defaultLocationId'>;
  /** When false, skip automatic cast/location inference while still honoring explicit author direction & focal entity. */
  autoInfer?: boolean;
};

const KO_TITLES =
  '선생님|교수님|팀장님|부장님|과장님|대리님|사장님|회장님|대표님|아가씨|선배님|선배|후배|선생|교수|박사|팀장|부장|과장|대리|사장|회장|대표|전하|폐하|나리|대감|도령|형님|누님|오빠|언니|누나|동생|씨|님|군|양|형|공|경';
const KO_PARTICLES =
  '에게서|한테서|으로부터|로부터|이라면|이라도|이라는|처럼|같이|보다|까지|부터|마저|조차|에게|한테|께서|이랑|으로|이여|은|는|이|가|을|를|의|에|께|와|과|랑|도|만|야|아|여|로';

const ASCII_TERM_RE = /^[a-z0-9]+$/u;
const HANGUL_OR_CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u;

// Sia #7: Separate physical media objects ("편지를 들고/찢었다", "전화기를 들고") from actual
// remote communication actions ("전화를 걸었다/받았다", "통화", "편지를 보냈다/받았다", "문자가 왔다").
const COPRESENCE_CUE_RE =
  /(?:내\s*앞에서|내\s*앞에|앞에서|앞에\s*서|맞은편에|맞은편에서|내\s*옆에서|옆에서|옆에|곁에서|곁에|눈앞에서|문을\s*열|들어왔|들어와|앉았|앉아|건넸|건네|마주\s*앉|마주\s*보|손을\s*잡|어깨를)/iu;
const REMOTE_ACTION_RE =
  /(?:전화(?:를|가|도)?\s*(?:걸었|걸고|걸어|왔|받았|받아|했|하|연결)|전화(?:가|도)?\s+(?:와서|와\s*있)|통화(?:를|가)?\s*(?:했|하|중|끝냈|이어)|영상통화|수화기\s*너머|목소리만\s*들렸|무전(?:을|으로)|문자(?:를|가)?\s*(?:보냈|보내|왔|받았|받아|남겼)|문자(?:가|도)?\s+(?:와서|와\s*있)|메신저(?:를|로|가)?\s*(?:보냈|보내|왔|받았)|메신저(?:가|로)?\s+(?:와서|와\s*있)|편지(?:를|가)?\s*(?:보냈|보내|부쳤|부쳐|왔|도착|답장)|편지(?:가|도)?\s+(?:와서|와\s*있)|서신(?:을|이)?\s*(?:보냈|보내|왔|도착)|서신(?:이|도)?\s+(?:와서|와\s*있)|이메일(?:을|이)?\s*(?:보냈|보내|왔)|이메일(?:이|도)?\s+(?:와서|와\s*있)|전보(?:를|가)?\s*(?:보냈|왔)|발신자|답장(?:을|이)?\s*(?:보냈|왔|받았)|(?:phone\s+call|called\s+(?:on\s+the\s+phone|up)|texted|emailed|sent\s+a\s+(?:letter|message)))/iu;
const ABSENCE_CUE_RE =
  /(?:떠난|떠났다|떠나고|떠나\s*버|여기\s*없|자리에\s*없|없는|없었다|없다|부재|회상|떠올렸|떠올리|기억\s*속|예전에|죽은|사라진|멀리|돌아가신|absent|gone|left\s+behind|remembered)/iu;
const ABSENCE_CUE_FLASHBACK_RE =
  /(?:떠난|떠났다|떠나고|떠나\s*버|여기\s*없|자리에\s*없|없는|없었다|없다|부재|떠올렸|떠올리|기억\s*속|예전에|죽은|사라진|멀리|돌아가신|absent|gone|left\s+behind|remembered)/iu;
const NEGATED_LOCATION_RE =
  /(?:가지\s*않|안\s*갔|오지\s*않|안\s*왔|떠났|떠난|없었|없다|아닌|아니었)/u;
const ACTIVE_VERB_RE =
  /(?:말했|말하|말을|물었|묻|대답|대화|나눈|나누|나눴|웃었|웃으|바라보|바라봤|건네|건넸|건넨|건네주|돌려주|앉아|앉았|앉은|서\s*있|다가|손을|고개를|외쳤|속삭|불렀|부르|나타났|들어왔|열었|닫았|내밀|기댔|기대어|고개|눈을|입을|걸었|걸고|걸어|보냈|보내|받았|받아|들었|들고|꺼냈|잡았|향했|돌아봤|돌아보|돌아서|돌아섰|일어났|일어서|끄덕|찢었|찢고|읽다|읽었|읽고|따랐|따르|부었|마셨|마시|내려놓|집어\s*들|한숨을|숨을|미소\s*지|눈썹을|입술을|손짓|멈춰\s*섰|멈췄|기울였|펼쳤|접었|적었|썼다|asked|said|replied|smiled|looked|sat|stood|handed|called|sent)/iu;
const DIRECT_COPRESENCE_OBJECT_VERB_RE =
  /^\s*(?:가만히\s+|조용히\s+|말없이\s+|천천히\s+|잠시\s+|곧장\s+|물끄러미\s+|슬쩍\s+|빤히\s+)?(?:바라보|바라봤|바라본|쳐다보|쳐다봤|응시하|응시했|마주\s*보|마주\s*봤|마주했|마주치|눈을\s*맞추|눈을\s*맞췄|붙잡|잡아끌|끌어안|안았|안아|토닥|쓰다듬|밀쳤|부축|일으켜|이끌고|이끌었|데려왔|맞이했|배웅했|향해\s*(?:고개|손|미소|웃|걸|다가)|쪽으로\s*(?:고개|몸|걸|다가))/iu;
const GENITIVE_SUFFIX_RE = /(?:의)$/u;
const ACCUSATIVE_SUFFIX_RE = /(?:을|를)$/u;
const VOCATIVE_SUFFIX_RE = /(?:야|아|씨|님|선배|선배님|형|누나|언니|오빠|선생님)$/u;
const DATIVE_OR_COMITATIVE_RE = /(?:에게서|한테서|에게|한테|와|과|랑|이랑|께서|으로부터|로부터)$/u;
const SUBJECT_OR_TOPIC_RE = /(?:이|가|은|는|께서)$/u;

export const ROLE_CAPS: Readonly<Record<CastRole, number>> = {
  focal: 1,
  present: 16,
  remote: 6,
  mentioned: 12,
  absent: 8,
  background: Number.POSITIVE_INFINITY,
};

const ROLE_TIERS: Readonly<Record<CastRole, readonly number[]>> = {
  focal: [0, 1],
  present: [0, 1],
  remote: [0, 1],
  mentioned: [0],
  absent: [0],
  background: [],
};

const ROLE_ORDER: Readonly<Record<CastRole, number>> = {
  focal: 0,
  present: 1,
  remote: 2,
  mentioned: 3,
  absent: 4,
  background: 5,
};

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function graphemeCount(value: string): number {
  let count = 0;
  for (const _ of graphemeSegmenter.segment(value)) count++;
  return count;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function normalizeSearch(value: string): string {
  return value.normalize('NFKC').toLowerCase();
}

type CompiledMentionTerm = {
  entityId: string;
  term: string;
  pattern: RegExp | null;
};

type CompiledEntityMatcher = {
  terms: readonly CompiledMentionTerm[];
};

const compiledMatcherCache = new WeakMap<
  readonly Pick<VisibleEntity, 'id' | 'name' | 'aliases'>[],
  CompiledEntityMatcher
>();

function compileMentionPattern(term: string): RegExp {
  const escaped = escapeRegex(term);
  return HANGUL_OR_CJK_RE.test(term)
    ? new RegExp(
        `(?<![가-힣ㄱ-ㅎㅏ-ㅣa-z0-9])(${escaped})((?:\\s*(?:${KO_TITLES}))?(?:${KO_PARTICLES}){0,2})(?=$|[^가-힣ㄱ-ㅎㅏ-ㅣa-z0-9])`,
        'gu'
      )
    : ASCII_TERM_RE.test(term)
      ? new RegExp(`(?<![a-z0-9])(${escaped})()(?!\\w)`, 'gu')
      : new RegExp(
          `(?<![가-힣ㄱ-ㅎㅏ-ㅣa-z0-9])(${escaped})((?:\\s*(?:${KO_TITLES}))?(?:${KO_PARTICLES}){0,2})(?=$|[^가-힣ㄱ-ㅎㅏ-ㅣa-z0-9])`,
          'gu'
        );
}

function compileEntityMentionMatcher(
  entities: readonly Pick<VisibleEntity, 'id' | 'name' | 'aliases'>[]
): CompiledEntityMatcher {
  const cached = compiledMatcherCache.get(entities);
  if (cached) return cached;

  // Build owner map to guard shared / homonym aliases across entities.
  const ownerByTerm = new Map<string, Set<string>>();
  const rawTermsByEntity = new Map<string, Set<string>>();

  for (const entity of entities) {
    const terms = new Set<string>();
    for (const candidate of [entity.name, ...entity.aliases]) {
      const normalized = normalizeSearch(candidate).trim();
      if (!normalized) continue;
      if (graphemeCount(normalized) <= 1) continue;
      if (ASCII_TERM_RE.test(normalized) && normalized.length < 2) continue;
      terms.add(normalized);
      let owners = ownerByTerm.get(normalized);
      if (!owners) {
        owners = new Set();
        ownerByTerm.set(normalized, owners);
      }
      owners.add(entity.id);
    }
    rawTermsByEntity.set(entity.id, terms);
  }

  const unambiguous: CompiledMentionTerm[] = [];
  for (const [entityId, terms] of rawTermsByEntity) {
    for (const term of terms) {
      if ((ownerByTerm.get(term)?.size ?? 0) === 1) {
        unambiguous.push({ entityId, term, pattern: null });
      }
    }
  }

  // Longest-alias-first so full names ("한서하") shadow shorter aliases ("서하").
  unambiguous.sort(
    (a, b) =>
      b.term.length - a.term.length ||
      (a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0)
  );

  const matcher: CompiledEntityMatcher = { terms: unambiguous };
  compiledMatcherCache.set(entities, matcher);
  return matcher;
}

function matchWithCompiledMatcher(
  text: string,
  matcher: CompiledEntityMatcher
): EntityMentionMatch[] {
  if (!text.trim() || !matcher.terms.length) return [];
  const haystack = normalizeSearch(text);
  const occupied: { start: number; end: number }[] = [];
  const matches: EntityMentionMatch[] = [];

  for (const entry of matcher.terms) {
    if (!haystack.includes(entry.term)) continue;
    const pattern = (entry.pattern ??= compileMentionPattern(entry.term));
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(haystack)) !== null) {
      const start = m.index;
      const fullText = m[0]!;
      if (fullText.length === 0) {
        pattern.lastIndex++;
        continue;
      }
      const end = start + fullText.length;
      if (occupied.some((span) => start < span.end && end > span.start)) continue;
      occupied.push({ start, end });
      matches.push({
        entityId: entry.entityId,
        term: entry.term,
        matchedText: fullText,
        suffix: (m[2] ?? '').trim(),
        start,
        end,
      });
    }
  }

  matches.sort((a, b) => a.start - b.start || b.end - a.end);
  return matches;
}

export function matchEntityMentions(
  text: string,
  entities: readonly Pick<VisibleEntity, 'id' | 'name' | 'aliases'>[]
): EntityMentionMatch[] {
  if (!text.trim() || !entities.length) return [];
  return matchWithCompiledMatcher(text, compileEntityMentionMatcher(entities));
}

function splitClausesPreservingQuotes(text: string): string[] {
  const clauses: string[] = [];
  let current = '';
  let quoteChar: string | null = null;
  const openToClose: Record<string, string> = {
    '"': '"',
    '“': '”',
    '‘': '’',
    '「': '」',
    '『': '』',
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoteChar !== null) {
      current += ch;
      if (ch === quoteChar) quoteChar = null;
      continue;
    }
    if (Object.hasOwn(openToClose, ch)) {
      quoteChar = openToClose[ch]!;
      current += ch;
      continue;
    }
    if (ch === '.' || ch === '!' || ch === '?' || ch === '。' || ch === '\n') {
      current += ch;
      const trimmed = current.trim();
      if (trimmed) clauses.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const rest = current.trim();
  if (rest) clauses.push(rest);
  return clauses;
}

function splitSubClausesPreservingQuotes(clause: string): string[] {
  const out: string[] = [];
  let current = '';
  let quoteChar: string | null = null;
  const openToClose: Record<string, string> = {
    '"': '"',
    '“': '”',
    '‘': '’',
    '「': '」',
    '『': '』',
  };
  for (let i = 0; i < clause.length; i++) {
    const ch = clause[i]!;
    if (quoteChar !== null) {
      current += ch;
      if (ch === quoteChar) quoteChar = null;
      continue;
    }
    if (Object.hasOwn(openToClose, ch)) {
      quoteChar = openToClose[ch]!;
      current += ch;
      continue;
    }
    if (ch === ',' || ch === ';') {
      const trimmed = current.trim();
      if (trimmed) out.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const rest = current.trim();
  if (rest) out.push(rest);
  return out;
}

function isInsideQuotes(text: string, offset: number): boolean {
  let quoteChar: string | null = null;
  const openToClose: Record<string, string> = {
    '"': '"',
    '“': '”',
    '‘': '’',
    '「': '」',
    '『': '』',
  };
  for (let i = 0; i < offset && i < text.length; i++) {
    const ch = text[i]!;
    if (quoteChar !== null) {
      if (ch === quoteChar) quoteChar = null;
    } else if (Object.hasOwn(openToClose, ch)) {
      quoteChar = openToClose[ch]!;
    }
  }
  return quoteChar !== null;
}

type MentionClassification = 'present' | 'remote' | 'absent' | 'mentioned';

function classifyClauseMentions(
  clause: string,
  characterMatcher: CompiledEntityMatcher,
  options: { isFlashbackScene?: boolean } = {}
): { entityId: string; role: MentionClassification; detail: string }[] {
  const results: { entityId: string; role: MentionClassification; detail: string }[] = [];
  const subClauses = splitSubClausesPreservingQuotes(clause);
  const clauseHasQuote = /["“”「」『』]/u.test(clause);
  const absenceCueRe = options.isFlashbackScene ? ABSENCE_CUE_FLASHBACK_RE : ABSENCE_CUE_RE;

  for (const subClause of subClauses) {
    const matches = matchWithCompiledMatcher(subClause, characterMatcher);
    if (!matches.length) continue;
    const normalizedSub = normalizeSearch(subClause);

    for (let i = 0; i < matches.length; i++) {
      const match = matches[i]!;
      const prevEnd = i > 0 ? matches[i - 1]!.end : 0;
      const nextStart = i + 1 < matches.length ? matches[i + 1]!.start : normalizedSub.length;

      const beforeLocal = normalizedSub.slice(Math.max(prevEnd, match.start - 20), match.start);
      const afterLocal = normalizedSub.slice(match.end, Math.min(nextStart, match.end + 28));
      const inQuotes = isInsideQuotes(normalizedSub, match.start);

      // 0. Physical co-presence cues take precedence over remote guesses (e.g. "서하가 내 앞에서 편지를 찢었다")
      const localCopresence =
        !inQuotes && (COPRESENCE_CUE_RE.test(beforeLocal) || COPRESENCE_CUE_RE.test(afterLocal));

      // Genitive possessive ("서하의 편지를 건네며") refers to an object belonging to that person, not their presence
      if (GENITIVE_SUFFIX_RE.test(match.suffix) && !localCopresence) {
        results.push({
          entityId: match.entityId,
          role: 'mentioned',
          detail: `소유·언급 ("${match.matchedText}")`,
        });
        continue;
      }

      // 1. Check actual remote communication action cues (NEVER bare media nouns like "편지를 들고/찢었다" or "전화기를 들고")
      const localRemote =
        !localCopresence &&
        (REMOTE_ACTION_RE.test(afterLocal) || REMOTE_ACTION_RE.test(beforeLocal));
      const isCallerWithOtherTarget =
        localRemote &&
        SUBJECT_OR_TOPIC_RE.test(match.suffix) &&
        i + 1 < matches.length &&
        DATIVE_OR_COMITATIVE_RE.test(matches[i + 1]!.suffix);

      if (localRemote && !isCallerWithOtherTarget) {
        results.push({
          entityId: match.entityId,
          role: 'remote',
          detail: `원격 소통 단서 ("${match.matchedText}")`,
        });
        continue;
      }

      // 2. Check absence/memory cues directly attached to this mention (not inside active dialogue)
      const localAbsence =
        !inQuotes &&
        !localCopresence &&
        (absenceCueRe.test(afterLocal) || absenceCueRe.test(beforeLocal));
      if (localAbsence) {
        results.push({
          entityId: match.entityId,
          role: 'absent',
          detail: `부재·회상 단서 ("${match.matchedText}")`,
        });
        continue;
      }

      // 3. Direct active co-presence / speech / vocative cues
      const isVocative =
        VOCATIVE_SUFFIX_RE.test(match.suffix) &&
        (inQuotes || clauseHasQuote || /[,!?]/u.test(afterLocal));
      const isAddresseeWithSpeechOrAction =
        DATIVE_OR_COMITATIVE_RE.test(match.suffix) &&
        (localCopresence ||
          ACTIVE_VERB_RE.test(afterLocal) ||
          ACTIVE_VERB_RE.test(normalizedSub.slice(match.end)));
      const isSubjectOfAction =
        SUBJECT_OR_TOPIC_RE.test(match.suffix) &&
        (localCopresence ||
          ACTIVE_VERB_RE.test(afterLocal) ||
          ACTIVE_VERB_RE.test(normalizedSub.slice(match.end)) ||
          clauseHasQuote ||
          isCallerWithOtherTarget);

      const isAccusativeDirectCopresence =
        !inQuotes &&
        ACCUSATIVE_SUFFIX_RE.test(match.suffix) &&
        (localCopresence || DIRECT_COPRESENCE_OBJECT_VERB_RE.test(afterLocal));

      if (
        isVocative ||
        isAddresseeWithSpeechOrAction ||
        isSubjectOfAction ||
        isAccusativeDirectCopresence
      ) {
        results.push({
          entityId: match.entityId,
          role: 'present',
          detail: `현재 장면 행동·대화 ("${match.matchedText}")`,
        });
        continue;
      }

      results.push({
        entityId: match.entityId,
        role: 'mentioned',
        detail: `장면 언급 ("${match.matchedText}")`,
      });
    }
  }

  return results;
}

export function selectActiveCast(
  visible: VisibleNarrativeContext,
  options: SelectActiveCastOptions
): CastSelectionResult {
  const entitiesById = new Map(visible.entities.map((entity) => [entity.id, entity]));
  const characterEntities = visible.entities.filter((entity) => entity.kind === 'character');
  const locationEntities = visible.entities.filter((entity) => entity.kind === 'location');

  type DraftEntry = {
    entityId: string;
    role: CastRole;
    confidence: 'high' | 'medium' | 'low';
    evidence: { kind: CastEvidenceKind; detail: string }[];
    excluded: boolean;
    lockedAbsent: boolean;
    manual: boolean;
  };

  const drafts = new Map<string, DraftEntry>();
  const ensureDraft = (entityId: string): DraftEntry | undefined => {
    if (!entitiesById.has(entityId)) return undefined;
    let entry = drafts.get(entityId);
    if (!entry) {
      entry = {
        entityId,
        role: 'background',
        confidence: 'low',
        evidence: [],
        excluded: false,
        lockedAbsent: false,
        manual: false,
      };
      drafts.set(entityId, entry);
    }
    return entry;
  };

  const promote = (
    entityId: string,
    role: CastRole,
    confidence: 'high' | 'medium' | 'low',
    kind: CastEvidenceKind,
    detail: string,
    opts: { force?: boolean; lockAbsent?: boolean; manual?: boolean } = {}
  ) => {
    const entry = ensureDraft(entityId);
    if (!entry) return;
    if (entry.excluded && !opts.force) return;
    if (entry.lockedAbsent && role !== 'focal' && !opts.force) return;
    if (opts.manual) entry.manual = true;
    entry.evidence.push({ kind, detail });
    if (opts.lockAbsent) {
      entry.role = 'absent';
      entry.confidence = confidence;
      entry.lockedAbsent = true;
      return;
    }
    if (opts.force || ROLE_ORDER[role] < ROLE_ORDER[entry.role]) {
      entry.role = role;
      entry.confidence = confidence;
    } else if (role === entry.role) {
      const rank = { high: 2, medium: 1, low: 0 };
      if (rank[confidence] > rank[entry.confidence]) entry.confidence = confidence;
    }
  };

  const direction = options.direction ?? null;
  const autoInfer = options.autoInfer !== false;
  const openingStaging =
    autoInfer &&
    options.openingStaging &&
    (options.history.length === 0 ||
      (options.history.length === 1 && options.latestIsAuthoredOpening))
      ? options.openingStaging
      : null;

  let activeLocationId: string | undefined;

  // Priority 1: Explicit author TurnDirection & active focal entity (ALWAYS honored, even when autoInfer=false)
  if (direction?.excludeIds?.length) {
    for (const id of direction.excludeIds) {
      const entry = ensureDraft(id);
      if (!entry) continue;
      entry.excluded = true;
      entry.lockedAbsent = true;
      entry.manual = true;
      entry.role = 'absent';
      entry.confidence = 'high';
      entry.evidence.push({ kind: 'author-exclude', detail: '이번 턴 제외 지정' });
    }
  }
  if (visible.scope.focalEntityId && entitiesById.has(visible.scope.focalEntityId)) {
    const focalFromDirection =
      direction?.perspective?.focalEntityId === visible.scope.focalEntityId;
    promote(
      visible.scope.focalEntityId,
      'focal',
      'high',
      focalFromDirection ? 'author-focal' : 'opening-staging',
      focalFromDirection ? '시점 초점 인물 지정' : '활성 시점 초점 인물',
      { force: true, manual: true }
    );
  }
  if (direction?.includeIds?.length) {
    for (const id of direction.includeIds) {
      const entry = drafts.get(id);
      if (entry?.role === 'focal') continue;
      promote(id, 'present', 'high', 'author-include', '이번 턴 등장 지정', { manual: true });
    }
  }
  if (typeof direction?.locationId === 'string' && entitiesById.has(direction.locationId)) {
    activeLocationId = direction.locationId;
  }

  const inputRoles = new Map<string, { role: MentionClassification; detail: string }>();
  const recentSceneActiveIds: string[] = [];
  let isTerseAmbiguousInput = false;

  if (autoInfer) {
    const characterMatcher = compileEntityMentionMatcher(characterEntities);
    const locationMatcher = locationEntities.length
      ? compileEntityMentionMatcher(locationEntities)
      : null;
    // Priority 2 (Temporal Precedence — Sia #7): Current input clause analysis runs BEFORE
    // openingStaging and recent-scene so explicit current-turn actions ("그날 밤 서하가 문을 열었다",
    // "서하에게 전화를 걸었다") supersede older staging or prior-scene roles!
    const isFlashbackScene = Boolean(visible.scope.timeAnchor);
    const requestClauses = splitClausesPreservingQuotes(options.request);
    for (const clause of requestClauses) {
      for (const hit of classifyClauseMentions(clause, characterMatcher, { isFlashbackScene })) {
        const existing = inputRoles.get(hit.entityId);
        // Later definitive cues (present / remote / absent) reflect chronological state change
        // within the current turn (e.g. "서하가 들어왔다. 잠시 후 서하가 떠났다." -> absent),
        // while passive mentions never downgrade an already-established definitive role.
        if (!existing || hit.role !== 'mentioned') {
          inputRoles.set(hit.entityId, { role: hit.role, detail: hit.detail });
        }
      }
      if (!activeLocationId && locationMatcher) {
        const normalizedClause = normalizeSearch(clause);
        const locMatches = matchWithCompiledMatcher(clause, locationMatcher);
        for (const locMatch of locMatches) {
          const afterLoc = normalizedClause.slice(locMatch.end, locMatch.end + 18);
          if (NEGATED_LOCATION_RE.test(afterLoc)) continue;
          activeLocationId = locMatch.entityId;
          break;
        }
      }
    }

    for (const [entityId, hit] of inputRoles) {
      const existing = drafts.get(entityId);
      if (existing?.role === 'focal' || existing?.excluded) continue;
      // If author explicitly included this entity in TurnDirection, keep author inclusion (do not lock absent).
      const authorIncluded = Boolean(direction?.includeIds?.includes(entityId));
      if (hit.role === 'absent') {
        if (authorIncluded) {
          existing?.evidence.push({ kind: 'current-input-absent', detail: hit.detail });
        } else {
          promote(entityId, 'absent', 'high', 'current-input-absent', hit.detail, {
            lockAbsent: true,
          });
        }
      } else if (hit.role === 'remote') {
        promote(entityId, 'remote', 'high', 'current-input-remote', hit.detail);
      } else if (hit.role === 'present') {
        promote(entityId, 'present', 'high', 'current-input-active', hit.detail);
      } else {
        promote(entityId, 'mentioned', 'medium', 'current-input-mention', hit.detail);
      }
    }

    // Priority 3: Opening staging (Turn 1 or authored opening) — applies only where current input
    // has NOT already established a definitive newer role (present/remote/absent), so opening
    // absentIds never overrides "그날 밤 서하가 문을 열었다", while passive mentions still inherit staging.
    const hasDefinitiveInputRole = (id: string) => {
      const hit = inputRoles.get(id);
      return hit !== undefined && hit.role !== 'mentioned';
    };
    if (openingStaging) {
      if (openingStaging.absentIds?.length) {
        for (const id of openingStaging.absentIds) {
          if (drafts.get(id)?.role === 'focal') continue;
          if (direction?.includeIds?.includes(id)) continue;
          if (hasDefinitiveInputRole(id)) continue;
          promote(id, 'absent', 'high', 'opening-staging', '도입 장면 부재 설정', {
            lockAbsent: true,
          });
        }
      }
      if (openingStaging.presentIds?.length) {
        for (const id of openingStaging.presentIds) {
          if (drafts.get(id)?.role === 'focal') continue;
          if (hasDefinitiveInputRole(id)) continue;
          promote(id, 'present', 'high', 'opening-staging', '도입 장면 등장 인물');
        }
      }
      if (
        !activeLocationId &&
        openingStaging.locationId &&
        entitiesById.has(openingStaging.locationId)
      ) {
        activeLocationId = openingStaging.locationId;
      }
    }

    // Priority 4: Previous scene (last 2,000 chars) & post-visibility scene location (Sia #1 + v0.58.2)
    const lastScene = visible.history
      .filter(
        (scene): scene is Exclude<(typeof visible.history)[number], { kind: 'omitted' }> =>
          scene.kind !== 'omitted'
      )
      .at(-1);
    const lastSceneTail = lastScene ? lastScene.text.slice(-2_000) : '';
    if (lastSceneTail.trim()) {
      const recentClauses = splitClausesPreservingQuotes(lastSceneTail);
      const seenRecent = new Set<string>();
      for (const clause of recentClauses) {
        for (const hit of classifyClauseMentions(clause, characterMatcher)) {
          if (hit.role === 'present' && !seenRecent.has(hit.entityId)) {
            seenRecent.add(hit.entityId);
            recentSceneActiveIds.push(hit.entityId);
          }
        }
      }
      const terseRequest = graphemeCount(options.request.trim()) <= 16 && inputRoles.size === 0;
      if (!terseRequest) {
        for (const entityId of recentSceneActiveIds) {
          const existing = drafts.get(entityId);
          // Never overwrite an explicit current-input classification (e.g. "서하에게 전화를 걸었다" -> remote)
          if (inputRoles.has(entityId)) continue;
          if (existing?.role === 'focal' || existing?.lockedAbsent || existing?.excluded) continue;
          promote(
            entityId,
            'present',
            'medium',
            'recent-scene-active',
            '직전 장면에서 함께 있었음'
          );
        }
      }
    }
    if (!activeLocationId) {
      if (visible.scope.focalEntityId) {
        if (visible.currentLocationId && entitiesById.has(visible.currentLocationId)) {
          activeLocationId = visible.currentLocationId;
        }
      } else {
        // Automatic / omniscient / objective POV (no fixed focalEntityId):
        // Only apply a character-scoped location fact to the scene if it involves a character
        // actively participating in THIS scene (present/focal, or non-excluded recent-scene cast
        // on terse inputs) — NEVER an off-screen character's solo travel!
        const activeParticipantIds = new Set<string>(
          [...drafts.values()]
            .filter(
              (d) => !d.excluded && !d.lockedAbsent && (d.role === 'focal' || d.role === 'present')
            )
            .map((d) => d.entityId)
        );
        if (activeParticipantIds.size === 0) {
          for (const id of recentSceneActiveIds) {
            const draft = drafts.get(id);
            if (!draft?.excluded && !draft?.lockedAbsent) activeParticipantIds.add(id);
          }
        }
        let resolvedLedgerLocation: string | undefined;
        for (const fact of visible.facts) {
          if (
            fact.factType !== 'location' ||
            !fact.locationId ||
            !entitiesById.has(fact.locationId)
          ) {
            continue;
          }
          const referencedEntities = new Set<string>([
            ...(fact.subjectEntityId ? [fact.subjectEntityId] : []),
            ...fact.entityIds,
          ]);
          const isSceneWide = referencedEntities.size === 0;
          const involvesActiveParticipant =
            activeParticipantIds.size > 0 &&
            [...referencedEntities].some((id) => activeParticipantIds.has(id));
          if (isSceneWide || involvesActiveParticipant) {
            resolvedLedgerLocation = fact.locationId;
          }
        }
        if (resolvedLedgerLocation) {
          activeLocationId = resolvedLedgerLocation;
        } else if (visible.currentLocationId && entitiesById.has(visible.currentLocationId)) {
          activeLocationId = visible.currentLocationId;
        }
      }
    }

    // Priority 5: Active open threads (max promotion: 'mentioned', NEVER auto-summon to 'present')
    const activeActorIds = new Set(
      [...drafts.values()]
        .filter((d) => d.role === 'focal' || d.role === 'present')
        .map((d) => d.entityId)
    );
    const stagingThreadIds = new Set(openingStaging?.activeThreadIds ?? []);
    for (const thread of visible.openThreads) {
      const matchesStaging = stagingThreadIds.has(thread.claimId);
      const sharesActor = thread.entityIds.some((id) => activeActorIds.has(id));
      if (!matchesStaging && !sharesActor) continue;
      for (const entityId of thread.entityIds) {
        if (!entitiesById.has(entityId)) continue;
        if (entitiesById.get(entityId)!.kind !== 'character') continue;
        const existing = drafts.get(entityId);
        if (existing && ROLE_ORDER[existing.role] <= ROLE_ORDER.mentioned) continue;
        promote(entityId, 'mentioned', 'medium', 'open-thread', `열린 흐름(${thread.title}) 관련`);
      }
    }

    // Priority 6: Work defaults (location always; Turn 1 cast only when not terse ambiguous)
    if (!activeLocationId && options.work?.defaultLocationId) {
      if (entitiesById.has(options.work.defaultLocationId)) {
        activeLocationId = options.work.defaultLocationId;
      }
    }
    const hasAnyActiveCast = [...drafts.values()].some(
      (d) => d.role === 'focal' || d.role === 'present' || d.role === 'remote'
    );
    isTerseAmbiguousInput =
      options.request.trim().length > 0 &&
      graphemeCount(options.request.trim()) <= 16 &&
      inputRoles.size === 0 &&
      !direction?.includeIds?.length &&
      !openingStaging?.presentIds?.length;

    if (options.history.length === 0 && !hasAnyActiveCast && !isTerseAmbiguousInput) {
      const defaults = [
        ...(options.work?.protagonistIds ?? []),
        ...(options.work?.defaultCastIds ?? []),
      ];
      for (const id of defaults) {
        if (!entitiesById.has(id)) continue;
        promote(id, 'present', 'medium', 'work-default', '작품 기본 등장 인물');
      }
    }
  }

  // Enforce role caps deterministically: explicit manual staging always survives first;
  // role caps trim auto-inferred entries before touching manual author selections (Sia §2-3).
  const counts: Record<CastRole, number> = {
    focal: 0,
    present: 0,
    remote: 0,
    mentioned: 0,
    absent: 0,
    background: 0,
  };
  const confidenceRank = { high: 2, medium: 1, low: 0 };
  const allEntries = [...drafts.values()]
    .filter((d) => d.role !== 'background')
    .sort((a, b) => {
      if (ROLE_ORDER[a.role] !== ROLE_ORDER[b.role]) return ROLE_ORDER[a.role] - ROLE_ORDER[b.role];
      if (a.manual !== b.manual) return a.manual ? -1 : 1;
      if (confidenceRank[b.confidence] !== confidenceRank[a.confidence])
        return confidenceRank[b.confidence] - confidenceRank[a.confidence];
      const ea = entitiesById.get(a.entityId)!;
      const eb = entitiesById.get(b.entityId)!;
      return ea.sortOrder - eb.sortOrder || (ea.id < eb.id ? -1 : ea.id > eb.id ? 1 : 0);
    });

  const cast: CastSelection[] = [];
  for (const entry of allEntries) {
    let role = entry.role;
    if (!entry.manual && counts[role] >= ROLE_CAPS[role]) {
      role = role === 'present' || role === 'remote' ? 'mentioned' : 'background';
    }
    if (role === 'background' || (!entry.manual && counts[role] >= ROLE_CAPS[role])) continue;
    counts[role]++;
    cast.push({
      entityId: entry.entityId,
      role,
      confidence: entry.confidence,
      evidence: entry.evidence,
      selectedTiers: ROLE_TIERS[role],
    });
  }

  // Priority 7: Scene-scoped relation selection (NEVER summons, NEVER cuts arbitrarily by DB id!)
  // Strongly prioritize relations between active participants (focal/present/remote), then allow
  // relations from an active participant to explicitly mentioned/absent secondary cast, while
  // excluding completely off-stage background entities.
  const focalEntityId = cast.find((c) => c.role === 'focal')?.entityId;
  const onStageIds = new Set(
    cast.filter((c) => c.role === 'focal' || c.role === 'present').map((c) => c.entityId)
  );
  const activePrimaryIds = new Set(
    cast
      .filter((c) => c.role === 'focal' || c.role === 'present' || c.role === 'remote')
      .map((c) => c.entityId)
  );
  const secondaryCastIds = new Set(
    cast.filter((c) => c.role === 'mentioned' || c.role === 'absent').map((c) => c.entityId)
  );
  const ledgerRelationshipPairs = new Set<string>();
  for (const fact of visible.facts) {
    if (fact.factType !== 'relationship') continue;
    const ids = new Set<string>([
      ...(fact.subjectEntityId ? [fact.subjectEntityId] : []),
      ...fact.entityIds,
    ]);
    const list = [...ids];
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i]!;
        const b = list[j]!;
        ledgerRelationshipPairs.add(a < b ? `${a}\0${b}` : `${b}\0${a}`);
      }
    }
  }

  type ScoredRelation = {
    relation: (typeof visible.relations)[number];
    pairKey: string;
    score: number;
    sortTuple: [number, number, string];
  };
  const scoredRelations: ScoredRelation[] = [];

  for (const relation of visible.relations) {
    const fromPrimary = activePrimaryIds.has(relation.fromEntityId);
    const toPrimary = activePrimaryIds.has(relation.toEntityId);
    if (!fromPrimary && !toPrimary) continue;

    const bothPrimary = fromPrimary && toPrimary;
    const otherId = fromPrimary ? relation.toEntityId : relation.fromEntityId;
    const otherSecondary = !bothPrimary && secondaryCastIds.has(otherId);

    // Exclude completely off-stage / unmentioned background partners.
    if (!bothPrimary && !otherSecondary) continue;
    // For primary <-> secondary relations, only include relations renderable under the primary participant.
    if (otherSecondary && !fromPrimary && relation.direction !== 'mutual') continue;

    const bothOnStage =
      onStageIds.has(relation.fromEntityId) && onStageIds.has(relation.toEntityId);
    const touchesFocal =
      focalEntityId !== undefined &&
      (relation.fromEntityId === focalEntityId || relation.toEntityId === focalEntityId);
    const pairKey =
      relation.fromEntityId < relation.toEntityId
        ? `${relation.fromEntityId}\0${relation.toEntityId}`
        : `${relation.toEntityId}\0${relation.fromEntityId}`;

    let score = 0;
    if (bothOnStage) {
      score = 400 + (touchesFocal ? 40 : 0);
    } else if (bothPrimary) {
      score = 320 + (touchesFocal ? 40 : 0);
    } else if (inputRoles.has(otherId)) {
      score = 200 + (touchesFocal ? 20 : 0);
    } else {
      score = 120 + (touchesFocal ? 20 : 0);
    }
    if (ledgerRelationshipPairs.has(pairKey)) {
      score += 30;
    }

    const fromSort = entitiesById.get(relation.fromEntityId)?.sortOrder ?? Number.MAX_SAFE_INTEGER;
    const toSort = entitiesById.get(relation.toEntityId)?.sortOrder ?? Number.MAX_SAFE_INTEGER;
    scoredRelations.push({
      relation,
      pairKey,
      score,
      sortTuple: [Math.min(fromSort, toSort), Math.max(fromSort, toSort), relation.id],
    });
  }

  scoredRelations.sort(
    (a, b) =>
      b.score - a.score ||
      a.sortTuple[0] - b.sortTuple[0] ||
      a.sortTuple[1] - b.sortTuple[1] ||
      (a.sortTuple[2] < b.sortTuple[2] ? -1 : a.sortTuple[2] > b.sortTuple[2] ? 1 : 0)
  );

  const activeRelationIds: string[] = [];
  const pairCounts = new Map<string, number>();
  for (const { relation, pairKey } of scoredRelations) {
    if (activeRelationIds.length >= 12) break;
    const used = pairCounts.get(pairKey) ?? 0;
    if (used >= 2) continue;
    pairCounts.set(pairKey, used + 1);
    activeRelationIds.push(relation.id);
  }

  // Priority 8: Conservative candidate fallback when input is terse/ambiguous and no high-confidence non-focal present
  const hasHighNonFocalPresent = cast.some((c) => c.role === 'present' && c.confidence === 'high');
  const candidates: CastSelection[] = [];
  if (isTerseAmbiguousInput && !hasHighNonFocalPresent) {
    const candidatePool: { entityId: string; detail: string }[] = [];
    for (const id of recentSceneActiveIds) {
      candidatePool.push({ entityId: id, detail: '직전 장면에 등장했던 인물' });
    }
    for (const id of options.work?.defaultCastIds ?? []) {
      candidatePool.push({ entityId: id, detail: '작품 기본 등장 후보' });
    }
    for (const id of options.work?.protagonistIds ?? []) {
      candidatePool.push({ entityId: id, detail: '주요 인물 후보' });
    }
    if (activeLocationId) {
      for (const [id, locationId] of Object.entries(visible.entityLocations)) {
        if (locationId === activeLocationId) {
          candidatePool.push({ entityId: id, detail: '현재 장소에 머물고 있을 가능성' });
        }
      }
    }
    const seenCandidates = new Set(cast.map((c) => c.entityId));
    for (const item of candidatePool) {
      if (candidates.length >= 2) break;
      const entity = entitiesById.get(item.entityId);
      if (!entity || entity.kind !== 'character') continue;
      if (seenCandidates.has(item.entityId)) continue;
      const draft = drafts.get(item.entityId);
      if (draft?.excluded || draft?.lockedAbsent) continue;
      seenCandidates.add(item.entityId);
      candidates.push({
        entityId: item.entityId,
        role: 'mentioned',
        confidence: 'low',
        evidence: [{ kind: 'conservative-candidate', detail: item.detail }],
        selectedTiers: [0],
      });
    }
  }

  return {
    cast,
    candidates,
    ...(activeLocationId ? { activeLocationId } : {}),
    activeRelationIds,
  };
}
