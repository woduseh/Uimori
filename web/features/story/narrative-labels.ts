import type { CastRole } from '../../../core/cast-selection.js';
import type {
  CreativeFrame,
  CreativeMode,
  LiteraryForm,
  PerspectiveDistance,
  PerspectivePerson,
  VoiceContextMode,
} from '../../../core/creative-policy.js';
import type {
  BuiltinNarrativeEntityKind,
  BuiltinVoiceSeedChannel,
  DisclosurePolicy,
  EpistemicHolderState,
  NarrativeEntityKind,
  RelationDirection,
  RelationVisibility,
  VisibilityRule,
  VoiceSeedChannel,
} from '../../../core/narrative-entities.js';
import type {
  FactType,
  NarrativeLedgerEvent,
  PerspectiveOverride,
} from '../../../core/narrative-ledger.js';
import type { RequestPreviewSemantic } from '../../../core/request-preview.js';

export const ENTITY_KIND_LABELS: Record<BuiltinNarrativeEntityKind, string> = {
  character: '인물',
  location: '장소',
  faction: '세력',
  item: '물건',
  rule: '규칙',
  concept: '개념',
};

export const VOICE_CHANNEL_LABELS: Record<BuiltinVoiceSeedChannel, string> = {
  dialogue: '대사',
  interior: '내면',
  narration: '서술',
  letter: '편지',
};

export function formatEntityKindLabel(kind: NarrativeEntityKind): string {
  return (ENTITY_KIND_LABELS as Record<string, string>)[kind] ?? kind;
}

export function formatVoiceChannelLabel(channel: VoiceSeedChannel): string {
  return (VOICE_CHANNEL_LABELS as Record<string, string>)[channel] ?? channel;
}

export const DISCLOSURE_POLICY_LABELS: Record<DisclosurePolicy, string> = {
  strict: '엄격 비공개',
  hint_only: '단서만 허용',
  dramatic_irony: '극적 아이러니',
};

export const HOLDER_STATE_LABELS: Record<EpistemicHolderState, string> = {
  knows: '알고 있음',
  believes: '다른 사실로 믿음',
  suspects: '의심함',
  unaware: '모름',
};

export const RELATION_VISIBILITY_LABELS: Record<RelationVisibility, string> = {
  public: '공개',
  secret: '비밀',
  'known-by': '일부만 앎',
};

export const RELATION_DIRECTION_LABELS: Record<RelationDirection, string> = {
  directed: '단방향',
  mutual: '상호',
};

export const VISIBILITY_KIND_LABELS: Record<VisibilityRule['kind'], string> = {
  public: '공개',
  'known-by': '특정 인물만',
  'requires-secret': '비밀 연동',
  'author-only': '작가 전용',
};

export const FACT_TYPE_LABELS: Record<FactType, string> = {
  possession: '소지품',
  location: '위치',
  injury: '부상',
  status: '상태',
  relationship: '관계',
  event: '사건',
  world: '세계',
};

export const CAST_ROLE_LABELS: Record<CastRole, string> = {
  focal: '초점',
  present: '함께 있음',
  remote: '원격',
  mentioned: '언급',
  absent: '부재',
  background: '배경',
};

export const CREATIVE_MODE_LABELS: Record<CreativeMode, string> = {
  novel: '소설',
  roleplay: '역할극',
};

export const CREATIVE_FRAME_LABELS: Record<CreativeFrame, string> = {
  character: '캐릭터 중심',
  ensemble: '군상극과 세계관',
};

export const LITERARY_FORM_LABELS: Record<LiteraryForm, string> = {
  prose: '산문',
  epistolary: '서간체',
  other: '기타',
};

export const VOICE_MODE_LABELS: Record<VoiceContextMode, string> = {
  situational: '상황별 선택',
  compact: '요약만',
  off: '끄기',
};

export const PERSPECTIVE_PERSON_LABELS: Record<PerspectivePerson, string> = {
  auto: '자동',
  first: '1인칭',
  second: '2인칭',
  third: '3인칭',
};

export const PERSPECTIVE_DISTANCE_LABELS: Record<PerspectiveDistance, string> = {
  auto: '자동',
  limited: '제한',
  deep: '밀착',
  objective: '관찰자',
  omniscient: '전지적',
};

export function isNonFocalDistance(distance: PerspectiveDistance | undefined): boolean {
  return distance === 'omniscient' || distance === 'objective';
}

export function hasTurnFrameHeadChanged(
  expectedHeadRevision: string | null | undefined,
  latestHeadRevision: string | null | undefined
): boolean {
  return (
    expectedHeadRevision !== undefined &&
    latestHeadRevision !== undefined &&
    latestHeadRevision !== expectedHeadRevision
  );
}

export function buildPerspectivePatch(
  scope: 'turn' | 'default',
  baseDefaults: PerspectiveOverride | undefined,
  currentEditing: PerspectiveOverride,
  patch: Partial<PerspectiveOverride>,
  workBaseline?: PerspectiveOverride
): PerspectiveOverride | undefined {
  const effectiveBefore: PerspectiveOverride = {
    ...workBaseline,
    ...baseDefaults,
    ...currentEditing,
  };
  const merged: PerspectiveOverride = { ...currentEditing, ...patch };
  // Picking a focal character while effective distance is omniscient/objective
  // must also switch distance to 'limited', otherwise the server strips focalEntityId.
  const pickingFocal = typeof patch.focalEntityId === 'string' && patch.focalEntityId.length > 0;
  if (
    pickingFocal &&
    patch.distance === undefined &&
    isNonFocalDistance(merged.distance ?? effectiveBefore.distance)
  ) {
    merged.distance = 'limited';
  }
  const nextDistance =
    merged.distance ?? (scope === 'turn' ? effectiveBefore.distance : 'auto') ?? 'auto';
  const nonFocal = isNonFocalDistance(nextDistance);

  if (scope === 'default') {
    const out: PerspectiveOverride = {};
    const basePerson = workBaseline?.person ?? 'auto';
    const nextPerson = merged.person ?? basePerson;
    if (nextPerson !== basePerson || (nextPerson !== 'auto' && !workBaseline?.person)) {
      if (nextPerson !== 'auto' || workBaseline?.person) out.person = nextPerson;
    }

    const baseDistance = workBaseline?.distance ?? 'auto';
    const resolvedDistance = merged.distance ?? baseDistance;
    if (
      resolvedDistance !== baseDistance ||
      (resolvedDistance !== 'auto' && !workBaseline?.distance)
    ) {
      if (resolvedDistance !== 'auto' || workBaseline?.distance) out.distance = resolvedDistance;
    }

    const baseFocal = workBaseline?.focalEntityId ?? null;
    const nextFocal = nonFocal ? null : (merged.focalEntityId ?? null);
    if (nextFocal) {
      out.focalEntityId = nextFocal;
    } else if (nextFocal === null && baseFocal !== null) {
      out.focalEntityId = null;
    }

    const baseUnreliable = Boolean(workBaseline?.unreliableNarrator);
    const nextUnreliable = Boolean(merged.unreliableNarrator);
    if (nextUnreliable !== baseUnreliable) {
      out.unreliableNarrator = nextUnreliable;
    } else if (nextUnreliable && !workBaseline) {
      out.unreliableNarrator = true;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  const turnBase: PerspectiveOverride = { ...workBaseline, ...baseDefaults };
  const out: PerspectiveOverride = {};
  const basePerson = turnBase.person ?? 'auto';
  const nextPerson = merged.person ?? 'auto';
  if (nextPerson !== basePerson) out.person = nextPerson;

  const baseDistance = turnBase.distance ?? 'auto';
  const resolvedTurnDistance = merged.distance ?? 'auto';
  if (resolvedTurnDistance !== baseDistance) out.distance = resolvedTurnDistance;

  const baseFocal = turnBase.focalEntityId ?? null;
  const nextFocal = nonFocal ? null : (merged.focalEntityId ?? null);
  if (nextFocal !== baseFocal) out.focalEntityId = nextFocal;

  const baseUnreliable = Boolean(turnBase.unreliableNarrator);
  const nextUnreliable = Boolean(merged.unreliableNarrator);
  if (nextUnreliable !== baseUnreliable) out.unreliableNarrator = nextUnreliable;

  return Object.keys(out).length > 0 ? out : undefined;
}

export function formatPerspectiveSummary(
  perspective:
    | (PerspectiveOverride & { focalCharacterName?: string })
    | {
        person: PerspectivePerson;
        distance: PerspectiveDistance;
        focalEntityId?: string | null;
        focalCharacterName?: string;
        unreliableNarrator?: boolean;
      }
    | null
    | undefined,
  entityNameById: ReadonlyMap<string, string>
): string {
  if (!perspective) return '시점 자동';
  const person = perspective.person ?? 'auto';
  const distance = perspective.distance ?? 'auto';
  const focalName = isNonFocalDistance(distance)
    ? ''
    : perspective.focalEntityId
      ? (entityNameById.get(perspective.focalEntityId) ?? perspective.focalCharacterName ?? '')
      : (perspective.focalCharacterName ?? '');

  if (distance === 'omniscient') return '전지적 시점';
  if (person === 'auto' && distance === 'auto' && !focalName) return '시점 자동';

  const parts: string[] = [];
  if (person === 'first') {
    parts.push('1인칭');
  } else if (person === 'second') {
    parts.push('2인칭');
  } else if (person === 'third') {
    if (distance === 'deep') parts.push('3인칭 밀착');
    else if (distance === 'limited') parts.push('3인칭 제한');
    else if (distance === 'objective') parts.push('3인칭 관찰자');
    else parts.push('3인칭');
  } else if (distance !== 'auto') {
    parts.push(PERSPECTIVE_DISTANCE_LABELS[distance]);
  }

  if (focalName) parts.push(focalName);
  if (perspective.unreliableNarrator) parts.push('신뢰할 수 없는 서술자');
  return parts.length ? parts.join(', ') : '시점 자동';
}

export type SemanticZoneKey = keyof RequestPreviewSemantic['zones'];

export const SEMANTIC_ZONE_INFO: Record<SemanticZoneKey, { label: string; stability: string }> = {
  constitution: { label: '헌법과 원칙', stability: '세션 고정' },
  canon: { label: '작품 정전', stability: '세션 고정' },
  workingMemory: { label: '작업 기억', stability: '요약 고정' },
  immutableTranscript: { label: '원고 이력', stability: '누적 고정' },
  turnFrameContext: { label: '장면 문맥', stability: '매 턴 갱신' },
  turnFrameDirectives: { label: '장면 지시', stability: '매 턴 갱신' },
  currentInput: { label: '현재 입력', stability: '매 턴 갱신' },
};

export function formatAdapterLabel(adapter: RequestPreviewSemantic['adapter']): string | null {
  if (!adapter) return null;
  if (adapter.family === 'pheme') {
    const mode = adapter.dialect ? ` ${CREATIVE_MODE_LABELS[adapter.dialect]}` : '';
    return `Phēmē${mode}`;
  }
  if (adapter.family === 'uimori') return 'Uimori 기본형';
  return '사용자 프롬프트';
}

export function formatLedgerEventOpLabel(event: Pick<NarrativeLedgerEvent, 'kind' | 'op'>): string {
  if (event.kind === 'fact') {
    if (event.op === 'supersede') return '사건 수정';
    if (event.op === 'retract') return '사건 철회';
    if (event.op === 'resolve') return '사건 종결';
    return '사건 확정';
  }
  if (event.kind === 'epistemic') {
    if (event.op === 'retract') return '인식 철회';
    return '인식 변화';
  }
  if (event.op === 'resolve') return '떡밥 해결';
  if (event.op === 'retract') return '떡밥 철회';
  if (event.op === 'supersede') return '떡밥 수정';
  return '떡밥 추가';
}
