import type {
  DisclosurePolicy,
  EntityProjectionConfig,
  NarrativeEntity,
  NarrativeEntityKind,
  NarrativeEpistemic,
  NarrativeRelation,
  RelationDirection,
  RelationVisibility,
  VoiceProfile,
} from '../../../core/narrative-entities.js';
import { ApiError } from '../../lib/api.js';
import {
  DISCLOSURE_POLICY_LABELS,
  formatEntityKindLabel,
  RELATION_DIRECTION_LABELS,
  RELATION_VISIBILITY_LABELS,
} from '../story/narrative-labels.js';

export function stableEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => stableEqual(item, b[index]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined);
    const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((key) => Object.hasOwn(recB, key) && stableEqual(recA[key], recB[key]));
  }
  return false;
}

export type EntityPatchCandidate = {
  slug: string;
  kind: NarrativeEntityKind;
  name: string;
  aliases: string[];
  summaryMd: string;
  sceneBriefMd: string;
  canonDetailMd: string;
  voiceProfile: VoiceProfile;
  projection: EntityProjectionConfig;
  archived: boolean;
};

export type EntityPatchFieldKey = keyof EntityPatchCandidate;

const ENTITY_DIFF_KEYS: readonly EntityPatchFieldKey[] = [
  'slug',
  'kind',
  'name',
  'aliases',
  'summaryMd',
  'sceneBriefMd',
  'canonDetailMd',
  'voiceProfile',
  'projection',
  'archived',
];

export function diffEntityPatch(
  base: NarrativeEntity,
  candidate: EntityPatchCandidate
): {
  patch: Partial<EntityPatchCandidate>;
  baseFields: Partial<EntityPatchCandidate>;
  dirtyKeys: EntityPatchFieldKey[];
} {
  const patch: Partial<EntityPatchCandidate> = {};
  const baseFields: Partial<EntityPatchCandidate> = {};
  const dirtyKeys: EntityPatchFieldKey[] = [];
  for (const key of ENTITY_DIFF_KEYS) {
    const baseVal = base[key];
    const nextVal = candidate[key];
    if (!stableEqual(baseVal, nextVal)) {
      (patch as Record<string, unknown>)[key] = nextVal;
      (baseFields as Record<string, unknown>)[key] = baseVal;
      dirtyKeys.push(key);
    }
  }
  return { patch, baseFields, dirtyKeys };
}

export type RelationPatchCandidate = {
  fromEntityId: string;
  toEntityId: string;
  relationKind: string;
  direction: RelationDirection;
  summaryMd: string;
  voiceHintMd: string;
  visibility: RelationVisibility;
  epistemicId: string | null;
};

export type RelationPatchFieldKey = keyof RelationPatchCandidate;

const RELATION_DIFF_KEYS: readonly RelationPatchFieldKey[] = [
  'fromEntityId',
  'toEntityId',
  'relationKind',
  'direction',
  'summaryMd',
  'voiceHintMd',
  'visibility',
  'epistemicId',
];

export function diffRelationPatch(
  base: NarrativeRelation,
  candidate: RelationPatchCandidate
): {
  patch: Partial<RelationPatchCandidate>;
  baseFields: Partial<RelationPatchCandidate>;
  dirtyKeys: RelationPatchFieldKey[];
} {
  const patch: Partial<RelationPatchCandidate> = {};
  const baseFields: Partial<RelationPatchCandidate> = {};
  const dirtyKeys: RelationPatchFieldKey[] = [];
  for (const key of RELATION_DIFF_KEYS) {
    const baseVal = base[key];
    const nextVal = candidate[key];
    if (!stableEqual(baseVal, nextVal)) {
      (patch as Record<string, unknown>)[key] = nextVal;
      (baseFields as Record<string, unknown>)[key] = baseVal;
      dirtyKeys.push(key);
    }
  }
  return { patch, baseFields, dirtyKeys };
}

export type EpistemicPatchCandidate = {
  slug: string;
  subjectEntityId: string | null;
  title: string;
  truthMd: string;
  revealConditionMd: string;
  disclosurePolicy: DisclosurePolicy;
  defaultRevealed: boolean;
};

export type EpistemicPatchFieldKey = keyof EpistemicPatchCandidate;

const EPISTEMIC_DIFF_KEYS: readonly EpistemicPatchFieldKey[] = [
  'slug',
  'subjectEntityId',
  'title',
  'truthMd',
  'revealConditionMd',
  'disclosurePolicy',
  'defaultRevealed',
];

export function diffEpistemicPatch(
  base: NarrativeEpistemic,
  candidate: EpistemicPatchCandidate
): {
  patch: Partial<EpistemicPatchCandidate>;
  baseFields: Partial<EpistemicPatchCandidate>;
  dirtyKeys: EpistemicPatchFieldKey[];
} {
  const patch: Partial<EpistemicPatchCandidate> = {};
  const baseFields: Partial<EpistemicPatchCandidate> = {};
  const dirtyKeys: EpistemicPatchFieldKey[] = [];
  for (const key of EPISTEMIC_DIFF_KEYS) {
    const baseVal = base[key];
    const nextVal = candidate[key];
    if (!stableEqual(baseVal, nextVal)) {
      (patch as Record<string, unknown>)[key] = nextVal;
      (baseFields as Record<string, unknown>)[key] = baseVal;
      dirtyKeys.push(key);
    }
  }
  return { patch, baseFields, dirtyKeys };
}

export function makeUniqueSlug(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base.slice(0, 94)}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base.slice(0, 88)}-${crypto.randomUUID().slice(0, 8)}`;
}

export type GraphPatchDiff<
  TCandidate,
  TField extends string = Extract<keyof TCandidate, string>,
> = {
  patch: Partial<TCandidate>;
  baseFields: Partial<TCandidate>;
  dirtyKeys: TField[];
};

export type GraphConflictPayload<T> = {
  conflictingFields: string[];
  latest: T;
  contentRevision: number;
  mergedFields?: Record<string, unknown>;
};

export type GraphConflictState<
  TItem,
  TCandidate,
  TField extends string = Extract<keyof TCandidate, string>,
> = {
  conflictingFields: TField[];
  latest: TItem;
  localCandidate: TCandidate;
  choices: Record<string, 'local' | 'server'>;
};

/**
 * Adopts server `latest` values onto `currentDraft` for fields not in `dirtyFields`.
 * An optional `mergeSpecialField` callback can override handling for composite fields
 * (such as `voiceProfile` 3-way sub-field merges) by returning the next draft, or
 * `undefined` to fall back to the default non-dirty adoption behavior.
 */
export function adoptNonDirtyServerFields<TDraft extends object, TItem, TField extends string>({
  currentDraft,
  fields,
  dirtyFields,
  latest,
  applyField,
  mergeSpecialField,
}: {
  currentDraft: TDraft;
  fields: readonly TField[];
  dirtyFields: ReadonlySet<string>;
  latest: TItem;
  applyField: (draft: TDraft, field: TField, source: TItem) => TDraft;
  mergeSpecialField?: (
    draft: TDraft,
    field: TField,
    dirtyFields: ReadonlySet<string>,
    latest: TItem
  ) => TDraft | undefined;
}): TDraft {
  let merged = { ...currentDraft };
  for (const key of fields) {
    if (mergeSpecialField) {
      const custom = mergeSpecialField(merged, key, dirtyFields, latest);
      if (custom !== undefined) {
        merged = custom;
        continue;
      }
    }
    if (!dirtyFields.has(key)) {
      merged = applyField(merged, key, latest);
    }
  }
  return merged;
}

const VOICE_PROFILE_SUBFIELDS = [
  'baselineMd',
  'interiorityMd',
  'addressFormsMd',
  'avoidanceMd',
] as const;

function sanitizeVoiceProfileObject(value: unknown): VoiceProfile | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  const out: VoiceProfile = {};
  for (const key of VOICE_PROFILE_SUBFIELDS) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) out[key] = val;
  }
  return out;
}

/**
 * Performs 3-way sub-field merge of `voiceProfile` across `base` -> (`latest`, `local`).
 * Preserves server edits on sub-fields the local tab did not change while keeping local edits
 * on sub-fields the local tab modified.
 */
export function mergeVoiceProfileConflict(
  base: VoiceProfile | undefined,
  latest: VoiceProfile | undefined,
  local: VoiceProfile
): VoiceProfile {
  if (!base) return structuredClone(local);
  const merged: VoiceProfile = {};
  for (const key of VOICE_PROFILE_SUBFIELDS) {
    const baseVal = base[key] ?? '';
    const serverVal = latest?.[key] ?? '';
    const clientVal = local[key] ?? '';
    if (clientVal === baseVal) {
      if (serverVal) merged[key] = serverVal;
    } else if (serverVal === baseVal || serverVal === clientVal) {
      if (clientVal) merged[key] = clientVal;
    } else {
      if (clientVal) merged[key] = clientVal;
    }
  }
  return merged;
}

export function resolveEntityConflictVoiceProfile(
  base: VoiceProfile | undefined,
  latest: VoiceProfile | undefined,
  local: VoiceProfile,
  serverMergedFields?: Record<string, unknown>
): VoiceProfile {
  const fromServer = sanitizeVoiceProfileObject(serverMergedFields?.voiceProfile);
  if (fromServer) return fromServer;
  return mergeVoiceProfileConflict(base, latest, local);
}

export function parseGraphConflictError<T>(
  caught: unknown,
  expectedKind: 'entity' | 'relation' | 'epistemic'
): GraphConflictPayload<T> | null {
  if (!(caught instanceof ApiError)) return null;
  if (caught.status !== 409 || caught.code !== 'NARRATIVE_GRAPH_CONFLICT') return null;
  const params = caught.params;
  if (!params || params.kind !== expectedKind) return null;
  if (!Array.isArray(params.conflictingFields)) return null;
  if (!params.latest || typeof params.latest !== 'object') return null;
  const mergedFields =
    params.mergedFields &&
    typeof params.mergedFields === 'object' &&
    !Array.isArray(params.mergedFields)
      ? (params.mergedFields as Record<string, unknown>)
      : undefined;
  return {
    conflictingFields: params.conflictingFields.map(String),
    latest: params.latest as T,
    contentRevision: typeof params.contentRevision === 'number' ? params.contentRevision : 0,
    ...(mergedFields ? { mergedFields } : {}),
  };
}

export const ENTITY_FIELD_LABELS: Record<string, string> = {
  slug: '세부 식별자',
  kind: '항목 종류',
  name: '항목 이름',
  aliases: '별칭',
  summaryMd: '핵심 요약',
  sceneBriefMd: '장면 상태',
  canonDetailMd: '상세 설정',
  voiceProfile: '말투 프로필',
  projection: '번역, 삽화, 에셋 설정',
  archived: '보관 상태',
};

export const RELATION_FIELD_LABELS: Record<string, string> = {
  fromEntityId: '주체 항목',
  toEntityId: '대상 항목',
  relationKind: '관계 이름',
  direction: '방향',
  summaryMd: '관계 설명',
  voiceHintMd: '대화 시 어조 힌트',
  visibility: '공개 범위',
  epistemicId: '연동 비밀',
};

export const EPISTEMIC_FIELD_LABELS: Record<string, string> = {
  slug: '세부 식별자',
  subjectEntityId: '대상 항목',
  title: '비밀 제목',
  truthMd: '진실 원문',
  revealConditionMd: '공개 조건',
  disclosurePolicy: '서술자 공개 정책',
  defaultRevealed: '이야기 시작부터 모두 알고 있음',
};

export function formatEntityFieldValue(field: string, value: unknown): string {
  if (field === 'kind' && typeof value === 'string') {
    return formatEntityKindLabel(value as NarrativeEntityKind);
  }
  if (field === 'aliases' && Array.isArray(value)) {
    return value.length > 0 ? value.join(', ') : '(없음)';
  }
  if (field === 'voiceProfile' && value && typeof value === 'object') {
    const vp = value as VoiceProfile;
    const parts = [
      vp.baselineMd ? `기본 말투: ${vp.baselineMd}` : '',
      vp.interiorityMd ? `내면 서술: ${vp.interiorityMd}` : '',
      vp.addressFormsMd ? `호칭과 존대: ${vp.addressFormsMd}` : '',
      vp.avoidanceMd ? `피할 표현: ${vp.avoidanceMd}` : '',
    ].filter(Boolean);
    return parts.length > 0 ? parts.join('\n') : '(비어 있음)';
  }
  if (field === 'projection' && value && typeof value === 'object') {
    const json = JSON.stringify(value, null, 2);
    return json === '{}' ? '(비어 있음)' : json;
  }
  if (field === 'archived' && typeof value === 'boolean') {
    return value ? '보관됨' : '활성';
  }
  if (typeof value === 'string') return value.trim() ? value : '(비어 있음)';
  return value == null ? '(없음)' : String(value);
}

export function formatRelationFieldValue(
  field: string,
  value: unknown,
  lookups: {
    entityNameById: ReadonlyMap<string, string>;
    epistemicTitleById: ReadonlyMap<string, string>;
  }
): string {
  if ((field === 'fromEntityId' || field === 'toEntityId') && typeof value === 'string') {
    return lookups.entityNameById.get(value) ?? value;
  }
  if (field === 'direction' && typeof value === 'string') {
    return RELATION_DIRECTION_LABELS[value as RelationDirection] ?? value;
  }
  if (field === 'visibility' && typeof value === 'string') {
    return RELATION_VISIBILITY_LABELS[value as RelationVisibility] ?? value;
  }
  if (field === 'epistemicId') {
    if (!value || typeof value !== 'string') return '(지정 안 함)';
    return lookups.epistemicTitleById.get(value) ?? value;
  }
  if (field === 'archived' && typeof value === 'boolean') {
    return value ? '보관됨' : '활성';
  }
  if (typeof value === 'string') return value.trim() ? value : '(비어 있음)';
  return value == null ? '(없음)' : String(value);
}

export function formatEpistemicFieldValue(
  field: string,
  value: unknown,
  entityNameById: ReadonlyMap<string, string>
): string {
  if (field === 'subjectEntityId') {
    if (!value || typeof value !== 'string') return '(대상 항목 없음)';
    return entityNameById.get(value) ?? value;
  }
  if (field === 'disclosurePolicy' && typeof value === 'string') {
    return DISCLOSURE_POLICY_LABELS[value as DisclosurePolicy] ?? value;
  }
  if (field === 'defaultRevealed' && typeof value === 'boolean') {
    return value ? '예 (공개됨)' : '아니요 (비공개)';
  }
  if (field === 'archived' && typeof value === 'boolean') {
    return value ? '보관됨' : '활성';
  }
  if (typeof value === 'string') return value.trim() ? value : '(비어 있음)';
  return value == null ? '(없음)' : String(value);
}
