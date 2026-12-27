import type { VisibleEntity, VisibleNarrativeContext } from './narrative-visibility.js';
import type { NativeOpeningStaging, NativeWork } from './native-work.js';

// Only a declared focus or opening can establish a role. Matching a name
// chooses reference material without deciding what the character is doing.
export type CastRole = 'focal' | 'present' | 'absent' | 'reference';

export type CastSelection = {
  entityId: string;
  role: CastRole;
  reason:
    | 'author-focal'
    | 'opening-staging'
    | 'request'
    | 'recent-scene'
    | 'work-default'
    | 'open-thread';
};

export type CastSelectionResult = {
  cast: CastSelection[];
  activeLocationId?: string;
};

export type EntityMentionMatch = {
  entityId: string;
  term: string;
  suffix: string;
  start: number;
  end: number;
};

export type SelectActiveCastOptions = {
  openingStaging?: NativeOpeningStaging | null;
  request: string;
  work?: Pick<NativeWork, 'protagonistIds' | 'defaultCastIds' | 'defaultLocationId'>;
  autoInfer?: boolean;
};

const MAX_SCENE_REFERENCES = 24;

// A suffix only guards word boundaries, never presence, action or intent.
const KO_TITLES =
  '선생님|교수님|팀장님|부장님|과장님|대리님|사장님|회장님|대표님|아가씨|선배님|선배|후배|선생|교수|박사|팀장|부장|과장|대리|사장|회장|대표|전하|폐하|나리|대감|도령|형님|누님|오빠|언니|누나|동생|씨|님|군|양|형|공|경';
const KO_PARTICLES =
  '에게서|한테서|에서|으로부터|로부터|이라면|이라도|이라는|처럼|같이|보다|까지|부터|마저|조차|에게|한테|께서|이랑|으로|이여|은|는|이|가|을|를|의|에|께|와|과|랑|도|만|야|아|여|로';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const normalize = (value: string) => value.normalize('NFKC').toLowerCase();

type NamedEntity = Pick<VisibleEntity, 'id' | 'name' | 'aliases'>;
type MentionTerm = { entityId: string; term: string; pattern?: RegExp };
const matchers = new WeakMap<readonly NamedEntity[], MentionTerm[]>();

function mentionTerms(entities: readonly NamedEntity[]) {
  const cached = matchers.get(entities);
  if (cached) return cached;
  // Names and aliases share a namespace. Never break ties by database order.
  const owners = new Map<string, string | null>();
  for (const entity of entities) {
    for (const name of [entity.name, ...entity.aliases]) {
      const term = normalize(name).trim();
      if (!term || graphemes.segment(term).containing(0)?.segment === term) continue;
      const owner = owners.get(term);
      owners.set(term, owner === undefined || owner === entity.id ? entity.id : null);
    }
  }
  const terms: MentionTerm[] = [...owners].flatMap(([term, entityId]) =>
    entityId ? [{ term, entityId }] : []
  );
  terms.sort((a, b) => b.term.length - a.term.length);
  matchers.set(entities, terms);
  return terms;
}

function termPattern(term: string) {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  if (/^[a-z0-9]+$/u.test(term)) return new RegExp('(?<![a-z0-9])' + escaped + '(?!\\w)', 'gu');
  const word = '[가-힣ㄱ-ㅎㅏ-ㅣa-z0-9]';
  const ending = '((?:\\s*(?:' + KO_TITLES + '))?(?:' + KO_PARTICLES + '){0,2})';
  return new RegExp('(?<!' + word + ')' + escaped + ending + '(?!' + word + ')', 'gu');
}

export function matchEntityMentions(
  text: string,
  entities: readonly NamedEntity[]
): EntityMentionMatch[] {
  if (!text.trim() || !entities.length) return [];
  const haystack = normalize(text);
  const hits: EntityMentionMatch[] = [];
  // Terms are longest-first. Mark occupied spans once, even in a long pasted
  // manuscript that repeats one name thousands of times.
  const occupied = new Uint8Array(haystack.length);
  for (const entry of mentionTerms(entities)) {
    if (!haystack.includes(entry.term)) continue;
    const pattern = (entry.pattern ??= termPattern(entry.term));
    for (const match of haystack.matchAll(pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      if (occupied.subarray(start, end).includes(1)) continue;
      occupied.fill(1, start, end);
      hits.push({
        entityId: entry.entityId,
        term: entry.term,
        suffix: match[1]?.trim() ?? '',
        start,
        end,
      });
    }
  }
  return hits.sort((a, b) => a.start - b.start);
}

// In automatic POV, a move of a single off-screen character must not move
// everyone. A shared location needs a visible fact covering the whole group.
function sceneLocation(
  visible: VisibleNarrativeContext,
  people: ReadonlySet<string>,
  locations: ReadonlySet<string>
) {
  if (!visible.scope.focalEntityId && people.size) {
    for (let i = visible.facts.length - 1; i >= 0; i--) {
      const fact = visible.facts[i]!;
      if (fact.factType !== 'location' || !fact.locationId || !locations.has(fact.locationId))
        continue;
      const participants = new Set(fact.entityIds);
      if (fact.subjectEntityId) participants.add(fact.subjectEntityId);
      if (!participants.size) return fact.locationId;
      let overlap = 0;
      for (const id of people) if (participants.has(id)) overlap++;
      if (overlap === people.size) return fact.locationId;
      if (overlap) break; // a later solo move supersedes an older shared location
    }
  }
  return visible.currentLocationId;
}

export function selectActiveCast(
  visible: VisibleNarrativeContext,
  options: SelectActiveCastOptions
): CastSelectionResult {
  const byId = new Map(visible.entities.map((e) => [e.id, e]));
  const chosen = new Map<string, CastSelection>();
  const add = (entityId: string, reason: CastSelection['reason'], role: CastRole = 'reference') => {
    if (chosen.size >= MAX_SCENE_REFERENCES || chosen.has(entityId) || !byId.has(entityId)) return;
    chosen.set(entityId, { entityId, role, reason });
  };
  if (visible.scope.focalEntityId) add(visible.scope.focalEntityId, 'author-focal', 'focal');
  if (options.autoInfer === false) return { cast: [...chosen.values()] };

  const opening = options.openingStaging;
  const request = matchEntityMentions(options.request, visible.entities);
  const recentScene = visible.history.findLast((scene) => scene.kind === 'verbatim');
  const recent = matchEntityMentions(recentScene?.text.slice(-2_000) ?? '', visible.entities);
  const present = new Set(opening?.presentIds);
  const absent = new Set(opening?.absentIds);
  const characters = (ids: Iterable<string>) =>
    new Set([...ids].filter((id) => !absent.has(id) && byId.get(id)?.kind === 'character'));
  // Authored placement outranks a name mentioned in passing, including a
  // reference to someone explicitly absent from the opening.
  let people = characters(present);
  if (!people.size) people = characters(request.map((hit) => hit.entityId));
  if (!people.size) people = characters(recent.map((hit) => hit.entityId));
  const locations = new Set(visible.entities.filter((e) => e.kind === 'location').map((e) => e.id));
  const activeLocationId = [
    opening?.locationId,
    sceneLocation(visible, people, locations),
    options.work?.defaultLocationId,
  ].find((id) => id && locations.has(id));

  // A long request cannot displace the author's explicit roster.
  for (const id of present) if (!absent.has(id)) add(id, 'opening-staging', 'present');
  for (const id of absent) add(id, 'opening-staging', 'absent');
  for (const { entityId } of request) if (entityId !== activeLocationId) add(entityId, 'request');
  for (const { entityId } of recent)
    if (entityId !== activeLocationId) add(entityId, 'recent-scene');

  if (
    ![...chosen.values()].some(
      (entry) => entry.role !== 'absent' && byId.get(entry.entityId)?.kind === 'character'
    )
  ) {
    for (const id of [
      ...(options.work?.protagonistIds ?? []),
      ...(options.work?.defaultCastIds ?? []),
    ])
      add(id, 'work-default');
  }
  const initialIds = new Set(
    [...chosen.values()].filter((entry) => entry.role !== 'absent').map((entry) => entry.entityId)
  );
  for (const thread of visible.openThreads) {
    if (
      !opening?.activeThreadIds?.includes(thread.claimId) &&
      !thread.entityIds.some((id) => initialIds.has(id))
    )
      continue;
    for (const id of thread.entityIds) if (id !== activeLocationId) add(id, 'open-thread');
  }
  return { cast: [...chosen.values()], ...(activeLocationId ? { activeLocationId } : {}) };
}

/** Without an opening roster, use the directly relevant references for
 * gated dialogue and observations. An open thread alone supplies no audience. */
export function sceneParticipants(cast: readonly CastSelection[]) {
  const staged = cast.some((entry) => entry.role === 'present');
  return cast.filter(
    (entry) =>
      entry.role === 'focal' ||
      entry.role === 'present' ||
      (!staged &&
        entry.role === 'reference' &&
        entry.reason !== 'open-thread' &&
        entry.reason !== 'work-default')
  );
}
