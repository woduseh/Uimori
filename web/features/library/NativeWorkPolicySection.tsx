import {
  defaultCreativePolicy,
  type ActionOutcomePolicy,
  type CreativeFrame,
  type CreativeMode,
  type CreativePolicy,
  type EpistemicMode,
  type LiteraryForm,
  type PerspectiveDistance,
  type PerspectivePerson,
  type ResponseUnitPolicy,
  type UserCharacterAuthorship,
  type VoiceContextMode,
} from '../../../core/creative-policy.js';
import type { NarrativeEntity } from '../../../core/narrative-entities.js';
import type { NativeWorkPolicyInheritance } from '../../../core/native-work.js';
import { Switch } from '../../ui/BooleanControls.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import {
  DISCLOSURE_POLICY_LABELS,
  PERSPECTIVE_DISTANCE_LABELS,
  PERSPECTIVE_PERSON_LABELS,
  isNonFocalDistance,
} from '../story/narrative-labels.js';

const INHERITANCE_ITEMS: readonly {
  key: keyof NativeWorkPolicyInheritance;
  label: string;
}[] = [
  { key: 'authorship', label: '집필 방식과 서술권' },
  { key: 'perspective', label: '시점과 거리' },
  { key: 'form', label: '글 형식' },
  { key: 'context', label: '인식 경계와 말투' },
];

export function NativeWorkPolicySection({
  policy,
  characters,
  onChangePolicy,
  policyInheritance,
  onChangeInheritance,
  presetMode = false,
  compact = false,
}: {
  policy: CreativePolicy;
  characters: readonly NarrativeEntity[];
  onChangePolicy: (updater: (current: CreativePolicy) => CreativePolicy) => void;
  policyInheritance?: NativeWorkPolicyInheritance;
  onChangeInheritance?: (
    updater: (current: NativeWorkPolicyInheritance) => NativeWorkPolicyInheritance
  ) => void;
  presetMode?: boolean;
  compact?: boolean;
}) {
  const inheritedCount = INHERITANCE_ITEMS.filter(
    ({ key }) => policyInheritance?.[key] === true
  ).length;

  return (
    <section
      className={`native-work-policy-card${compact ? ' is-compact' : ''}`}
      aria-label={presetMode ? '프리셋 기본 집필 방식' : '집필 정책 기본값'}
    >
      {compact && (
        <div className="studio-rail-section-head">
          <h3 className="studio-rail-section-title">{'집필 설정'}</h3>
        </div>
      )}
      <div className="native-work-policy-row">
        <span>{'집필 방식'}</span>
        <SegmentedControl
          label="집필 방식"
          size="compact"
          fullWidth={compact}
          value={policy.mode}
          options={[
            { value: 'novel', label: '소설' },
            { value: 'roleplay', label: '역할극' },
          ]}
          onChange={(nextMode: CreativeMode) => {
            const defaults = defaultCreativePolicy(nextMode);
            onChangePolicy((current) => ({
              ...defaults,
              perspective: current.perspective,
              form: current.form,
              context: current.context,
            }));
          }}
        />
      </div>

      <div className="native-work-policy-row">
        <span>{'인식 경계'}</span>
        <SegmentedControl
          label="인식 경계"
          size="compact"
          fullWidth={compact}
          value={policy.context.epistemicMode}
          options={[
            { value: 'strict', label: DISCLOSURE_POLICY_LABELS.strict },
            { value: 'hint_only', label: DISCLOSURE_POLICY_LABELS.hint_only },
            { value: 'dramatic_irony', label: DISCLOSURE_POLICY_LABELS.dramatic_irony },
          ]}
          onChange={(epistemicMode: EpistemicMode) =>
            onChangePolicy((current) => ({
              ...current,
              context: { ...current.context, epistemicMode },
            }))
          }
        />
      </div>

      {!presetMode && onChangeInheritance && (
        <details
          className="native-advanced studio-disclosure"
          data-testid="policy-inheritance-section"
        >
          <summary>
            <span>{'활성 프리셋 기본값 따르기'}</span>
            {inheritedCount > 0 && (
              <span className="studio-summary-meta">{`${inheritedCount}항목`}</span>
            )}
          </summary>
          <div className="entity-disclosure-body">
            <p className="entity-helper-text">
              {
                '프리셋 따르기를 고른 항목은 현재 적용 중인 창작 프리셋의 기본 정책을 그대로 이어받아요. 일반 .risup 프리셋과 함께 쓸 때는 정책 상속과 자동 반영이 제한돼요.'
              }
            </p>
            {INHERITANCE_ITEMS.map(({ key, label }) => {
              const inherited = policyInheritance?.[key] === true;
              return (
                <div className="native-work-policy-row" key={key}>
                  <span>{label}</span>
                  <SegmentedControl<'preset' | 'work'>
                    label={`${label} 출처`}
                    size="compact"
                    fullWidth={compact}
                    value={inherited ? 'preset' : 'work'}
                    options={[
                      { value: 'preset', label: '프리셋 따르기' },
                      { value: 'work', label: '이 작품에서 지정' },
                    ]}
                    onChange={(choice) =>
                      onChangeInheritance((current) => {
                        const next = { ...current };
                        if (choice === 'preset') next[key] = true;
                        else delete next[key];
                        return next;
                      })
                    }
                  />
                </div>
              );
            })}
          </div>
        </details>
      )}

      <details className="native-advanced studio-disclosure">
        <summary>{'시점과 서술권 세부 설정'}</summary>
        <div className="entity-disclosure-body">
          <div className={compact ? 'studio-compact-grid' : 'native-work-grid-2'}>
            <label>
              <span>{'구도'}</span>
              <select
                value={policy.frame}
                onChange={(event) =>
                  onChangePolicy((current) => ({
                    ...current,
                    frame: event.target.value as CreativeFrame,
                  }))
                }
              >
                <option value="character">{'캐릭터 중심'}</option>
                <option value="ensemble">{'군상극과 세계관'}</option>
              </select>
            </label>
            <label>
              <span>{'형식'}</span>
              <select
                value={policy.form}
                onChange={(event) =>
                  onChangePolicy((current) => ({
                    ...current,
                    form: event.target.value as LiteraryForm,
                  }))
                }
              >
                <option value="prose">{'산문'}</option>
                <option value="epistolary">{'서간체'}</option>
                <option value="other">{'기타'}</option>
              </select>
            </label>
            <label>
              <span>{'유저 캐릭터 서술권'}</span>
              <select
                value={policy.authorship.userCharacter}
                onChange={(event) =>
                  onChangePolicy((current) => ({
                    ...current,
                    authorship: {
                      ...current.authorship,
                      userCharacter: event.target.value as UserCharacterAuthorship,
                    },
                  }))
                }
              >
                <option value="reserved">{'유저 전담'}</option>
                <option value="shared">{'AI 공동 서술'}</option>
              </select>
            </label>
            <label>
              <span>{'행동 결과 판정'}</span>
              <select
                value={policy.authorship.actionOutcome}
                onChange={(event) =>
                  onChangePolicy((current) => ({
                    ...current,
                    authorship: {
                      ...current.authorship,
                      actionOutcome: event.target.value as ActionOutcomePolicy,
                    },
                  }))
                }
              >
                <option value="attempt">{'시도로 판정'}</option>
                <option value="established">{'입력대로 확정'}</option>
              </select>
            </label>
            <label>
              <span>{'응답 단위'}</span>
              <select
                value={policy.authorship.responseUnit}
                onChange={(event) =>
                  onChangePolicy((current) => ({
                    ...current,
                    authorship: {
                      ...current.authorship,
                      responseUnit: event.target.value as ResponseUnitPolicy,
                    },
                  }))
                }
              >
                <option value="exchange">{'상호작용'}</option>
                <option value="manuscript">{'원고 단위'}</option>
              </select>
              {!presetMode &&
                ((policy.mode === 'novel' && policy.authorship.responseUnit === 'exchange') ||
                  (policy.mode === 'roleplay' &&
                    policy.authorship.responseUnit === 'manuscript')) && (
                  <small className="muted">
                    {policy.mode === 'novel'
                      ? '검증된 Phēmē RISUP 프리셋에서는 소설 방식의 응답 단위가 원고 단위로 맞춰질 수 있어요.'
                      : '검증된 Phēmē RISUP 프리셋에서는 역할극 방식의 응답 단위가 상호작용 단위로 맞춰질 수 있어요.'}
                  </small>
                )}
            </label>
            <label>
              <span>{'말투 예문 공급'}</span>
              <select
                value={policy.context.voice}
                onChange={(event) =>
                  onChangePolicy((current) => ({
                    ...current,
                    context: { ...current.context, voice: event.target.value as VoiceContextMode },
                  }))
                }
              >
                <option value="situational">{'상황별 선택'}</option>
                <option value="compact">{'요약만'}</option>
                <option value="off">{'끄기'}</option>
              </select>
            </label>
            <label>
              <span>{'기본 시점 인칭'}</span>
              <select
                value={policy.perspective.person}
                onChange={(event) =>
                  onChangePolicy((current) => ({
                    ...current,
                    perspective: {
                      ...current.perspective,
                      person: event.target.value as PerspectivePerson,
                    },
                  }))
                }
              >
                {(['auto', 'first', 'second', 'third'] as const).map((person) => (
                  <option key={person} value={person}>
                    {PERSPECTIVE_PERSON_LABELS[person]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>{'기본 시점 거리'}</span>
              <select
                value={policy.perspective.distance}
                onChange={(event) => {
                  const distance = event.target.value as PerspectiveDistance;
                  onChangePolicy((current) => {
                    const nextPerspective = { ...current.perspective, distance };
                    if (isNonFocalDistance(distance)) delete nextPerspective.focalEntityId;
                    return { ...current, perspective: nextPerspective };
                  });
                }}
              >
                {(['auto', 'limited', 'deep', 'objective', 'omniscient'] as const).map(
                  (distance) => (
                    <option key={distance} value={distance}>
                      {PERSPECTIVE_DISTANCE_LABELS[distance]}
                    </option>
                  )
                )}
              </select>
            </label>
          </div>

          {characters.length > 0 && !isNonFocalDistance(policy.perspective.distance) && (
            <label>
              <span>{'기본 초점 인물'}</span>
              <select
                value={policy.perspective.focalEntityId ?? ''}
                onChange={(event) => {
                  const focalId = event.target.value;
                  onChangePolicy((current) => {
                    const nextPerspective = { ...current.perspective };
                    if (focalId) nextPerspective.focalEntityId = focalId;
                    else delete nextPerspective.focalEntityId;
                    return { ...current, perspective: nextPerspective };
                  });
                }}
              >
                <option value="">{'자동'}</option>
                {characters.map((entity) => (
                  <option key={entity.id} value={entity.id}>
                    {entity.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          <label className="native-work-switch-row">
            <span>{'신뢰할 수 없는 서술자'}</span>
            <Switch
              checked={policy.perspective.unreliableNarrator}
              onChange={(event) =>
                onChangePolicy((current) => ({
                  ...current,
                  perspective: {
                    ...current.perspective,
                    unreliableNarrator: event.target.checked,
                  },
                }))
              }
            />
          </label>

          <label className="native-work-switch-row">
            <span>{'활성 등장인물 자동 선적재'}</span>
            <Switch
              checked={policy.context.preloadActiveCast}
              onChange={(event) =>
                onChangePolicy((current) => ({
                  ...current,
                  context: { ...current.context, preloadActiveCast: event.target.checked },
                }))
              }
            />
          </label>
        </div>
      </details>
    </section>
  );
}
