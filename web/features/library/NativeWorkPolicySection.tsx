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
import { Switch } from '../../ui/BooleanControls.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import {
  DISCLOSURE_POLICY_LABELS,
  PERSPECTIVE_DISTANCE_LABELS,
  PERSPECTIVE_PERSON_LABELS,
  isNonFocalDistance,
} from '../story/narrative-labels.js';

export function NativeWorkPolicySection({
  policy,
  characters,
  onChangePolicy,
}: {
  policy: CreativePolicy;
  characters: readonly NarrativeEntity[];
  onChangePolicy: (updater: (current: CreativePolicy) => CreativePolicy) => void;
}) {
  return (
    <section className="native-work-policy-card" aria-label="집필 정책 기본값">
      <div className="native-work-policy-row">
        <span>{'집필 방식'}</span>
        <SegmentedControl
          label="집필 방식"
          size="compact"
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

      <details className="native-advanced">
        <summary>{'시점과 서술권 세부 설정'}</summary>
        <div className="entity-disclosure-body">
          <div className="native-work-grid-2">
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
              {((policy.mode === 'novel' && policy.authorship.responseUnit === 'exchange') ||
                (policy.mode === 'roleplay' &&
                  policy.authorship.responseUnit === 'manuscript')) && (
                <small className="muted">
                  {policy.mode === 'novel'
                    ? 'Phēmē 계열 프리셋에서는 소설 방식의 응답 단위가 원고 단위로 맞춰질 수 있어요.'
                    : 'Phēmē 계열 프리셋에서는 역할극 방식의 응답 단위가 상호작용 단위로 맞춰질 수 있어요.'}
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
