import {
  defaultCreativePolicy,
  type CreativeMode,
  type CreativePolicy,
  type EpistemicMode,
  type NativeWorkPolicy,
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

const FRAME_LABELS: Record<CreativePolicy['frame'], string> = {
  character: '캐릭터 중심',
  ensemble: '군상극과 세계관',
};
const FORM_LABELS: Record<CreativePolicy['form'], string> = {
  prose: '산문',
  epistolary: '서간체',
  other: '기타',
};
const PRELOAD_LABEL = '관련 인물과 설정 자동 선택';
const VOICE_LABELS: Record<CreativePolicy['context']['voice'], string> = {
  situational: '상황별 선택',
  compact: '요약만',
  off: '끄기',
};

function PolicySelect<T extends string>(
  props: { label: string; options: Record<T, string> } & (
    | { inherit: true; value: T | undefined; onChange: (value: T | undefined) => void }
    | { inherit?: false; value: T; onChange: (value: T) => void }
  )
) {
  return (
    <label>
      <span>{props.label}</span>
      <select
        value={props.value ?? ''}
        onChange={(event) => {
          const value = event.target.value;
          if (props.inherit && !value) props.onChange(undefined);
          else props.onChange(value as T);
        }}
      >
        {props.inherit && <option value="">{'프리셋 따르기'}</option>}
        {(Object.keys(props.options) as T[]).map((key) => (
          <option key={key} value={key}>
            {props.options[key]}
          </option>
        ))}
      </select>
    </label>
  );
}

function WorkToggle({
  label,
  value,
  onChange,
}: {
  label: string;
  value?: boolean;
  onChange: (value: boolean | undefined) => void;
}) {
  return (
    <PolicySelect
      inherit
      label={label}
      options={{ on: '켜기', off: '끄기' }}
      value={value === undefined ? undefined : value ? 'on' : 'off'}
      onChange={(choice) => onChange(choice === undefined ? undefined : choice === 'on')}
    />
  );
}

function definedFields<T extends object>(fields: T): T | undefined {
  for (const key of Object.keys(fields) as (keyof T)[]) {
    if (fields[key] === undefined) delete fields[key];
  }
  return Object.keys(fields).length ? fields : undefined;
}

export function NativeWorkPolicySection({
  policy = {},
  characters,
  onChange,
}: {
  policy?: NativeWorkPolicy;
  characters: readonly NarrativeEntity[];
  onChange: (policy: NativeWorkPolicy | undefined) => void;
}) {
  const { perspective, context } = policy;
  const update = (change: NativeWorkPolicy) => onChange(definedFields({ ...policy, ...change }));
  const updatePerspective = (change: NativeWorkPolicy['perspective']) =>
    update({ perspective: definedFields({ ...perspective, ...change }) });
  const updateContext = (change: NativeWorkPolicy['context']) =>
    update({ context: definedFields({ ...context, ...change }) });

  const focusId = perspective?.focalEntityId;
  const focusName = perspective?.focalCharacterName;
  const focus = focusId ?? (focusName ? `@${focusName}` : '');

  return (
    <section className="native-work-policy-card is-compact" aria-label="작품별 집필 설정">
      <div className="studio-rail-section-head">
        <h3 className="studio-rail-section-title">{'작품별 집필 설정'}</h3>
      </div>
      <p className="entity-helper-text">{'채팅의 창작 프롬프트로 역할극과 소설을 전환해요.'}</p>
      <PolicySelect
        inherit
        label="구도"
        options={FRAME_LABELS}
        value={policy.frame}
        onChange={(frame) => update({ frame })}
      />
      <PolicySelect
        inherit
        label="인식 경계"
        options={DISCLOSURE_POLICY_LABELS}
        value={context?.epistemicMode}
        onChange={(epistemicMode) => updateContext({ epistemicMode })}
      />
      <details className="native-advanced studio-disclosure">
        <summary>{'시점, 형식, 말투'}</summary>
        <div className="entity-disclosure-body">
          <PolicySelect
            inherit
            label="기본 시점 인칭"
            options={PERSPECTIVE_PERSON_LABELS}
            value={perspective?.person}
            onChange={(person) => updatePerspective({ person })}
          />
          <PolicySelect
            inherit
            label="기본 시점 거리"
            options={PERSPECTIVE_DISTANCE_LABELS}
            value={perspective?.distance}
            onChange={(distance) =>
              updatePerspective({
                distance,
                ...(isNonFocalDistance(distance)
                  ? { focalEntityId: undefined, focalCharacterName: undefined }
                  : {}),
              })
            }
          />
          {(characters.length > 0 || focus) && !isNonFocalDistance(perspective?.distance) && (
            <label>
              <span>{'기본 초점 인물'}</span>
              <select
                value={focus}
                onChange={(event) =>
                  updatePerspective({
                    focalEntityId: event.target.value || undefined,
                    focalCharacterName: undefined,
                  })
                }
              >
                <option value="">{'프리셋 따르기'}</option>
                {focus && !characters.some((entity) => entity.id === focus) && (
                  <option value={focus} disabled>
                    {focusName ?? `${focusId} (해제 가능)`}
                  </option>
                )}
                {characters.map((entity) => (
                  <option key={entity.id} value={entity.id}>
                    {entity.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <WorkToggle
            label="신뢰할 수 없는 서술자"
            value={perspective?.unreliableNarrator}
            onChange={(unreliableNarrator) => updatePerspective({ unreliableNarrator })}
          />
          <PolicySelect
            inherit
            label="형식"
            options={FORM_LABELS}
            value={policy.form}
            onChange={(form) => update({ form })}
          />
          <PolicySelect
            inherit
            label="말투 예문 공급"
            options={VOICE_LABELS}
            value={context?.voice}
            onChange={(voice) => updateContext({ voice })}
          />
          <WorkToggle
            label={PRELOAD_LABEL}
            value={context?.preloadActiveCast}
            onChange={(preloadActiveCast) => updateContext({ preloadActiveCast })}
          />
        </div>
      </details>
    </section>
  );
}

export function NativePresetPolicySection({
  policy,
  onChange,
}: {
  policy: CreativePolicy;
  onChange: (policy: CreativePolicy) => void;
}) {
  const { authorship, perspective, context } = policy;
  return (
    <section className="native-work-policy-card" aria-label="프리셋 기본 집필 방식">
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
          onChange={(mode: CreativeMode) => {
            const defaults = defaultCreativePolicy(mode);
            onChange({ ...policy, mode, frame: defaults.frame, authorship: defaults.authorship });
          }}
        />
      </div>
      <div className="native-work-policy-row">
        <span>{'인식 경계'}</span>
        <SegmentedControl
          label="인식 경계"
          size="compact"
          value={context.epistemicMode}
          options={[
            { value: 'strict', label: DISCLOSURE_POLICY_LABELS.strict },
            { value: 'hint_only', label: DISCLOSURE_POLICY_LABELS.hint_only },
            { value: 'dramatic_irony', label: DISCLOSURE_POLICY_LABELS.dramatic_irony },
          ]}
          onChange={(epistemicMode: EpistemicMode) =>
            onChange({ ...policy, context: { ...context, epistemicMode } })
          }
        />
      </div>
      <details className="native-advanced studio-disclosure">
        <summary>{'시점과 서술권 세부 설정'}</summary>
        <div className="entity-disclosure-body">
          <div className="native-work-grid-2">
            <PolicySelect
              label="구도"
              options={FRAME_LABELS}
              value={policy.frame}
              onChange={(frame) => onChange({ ...policy, frame })}
            />
            <PolicySelect
              label="형식"
              options={FORM_LABELS}
              value={policy.form}
              onChange={(form) => onChange({ ...policy, form })}
            />
            <PolicySelect
              label="유저 캐릭터 서술권"
              options={{ reserved: '유저 전담', shared: 'AI 공동 서술' }}
              value={authorship.userCharacter}
              onChange={(userCharacter) =>
                onChange({ ...policy, authorship: { ...authorship, userCharacter } })
              }
            />
            <PolicySelect
              label="행동 결과 판정"
              options={{ attempt: '시도로 판정', established: '입력대로 확정' }}
              value={authorship.actionOutcome}
              onChange={(actionOutcome) =>
                onChange({ ...policy, authorship: { ...authorship, actionOutcome } })
              }
            />
            <PolicySelect
              label="응답 단위"
              options={{ exchange: '상호작용', manuscript: '원고 단위' }}
              value={authorship.responseUnit}
              onChange={(responseUnit) =>
                onChange({ ...policy, authorship: { ...authorship, responseUnit } })
              }
            />
            <PolicySelect
              label="말투 예문 공급"
              options={VOICE_LABELS}
              value={context.voice}
              onChange={(voice) => onChange({ ...policy, context: { ...context, voice } })}
            />
            <PolicySelect
              label="기본 시점 인칭"
              options={PERSPECTIVE_PERSON_LABELS}
              value={perspective.person}
              onChange={(person) =>
                onChange({ ...policy, perspective: { ...perspective, person } })
              }
            />
            <PolicySelect
              label="기본 시점 거리"
              options={PERSPECTIVE_DISTANCE_LABELS}
              value={perspective.distance}
              onChange={(distance) => {
                const next = { ...perspective, distance };
                if (isNonFocalDistance(distance)) {
                  delete next.focalEntityId;
                  delete next.focalCharacterName;
                }
                onChange({ ...policy, perspective: next });
              }}
            />
          </div>
          <label className="native-work-switch-row">
            <span>{'신뢰할 수 없는 서술자'}</span>
            <Switch
              checked={perspective.unreliableNarrator}
              onChange={(event) =>
                onChange({
                  ...policy,
                  perspective: { ...perspective, unreliableNarrator: event.target.checked },
                })
              }
            />
          </label>
          <label className="native-work-switch-row">
            <span>{PRELOAD_LABEL}</span>
            <Switch
              checked={context.preloadActiveCast}
              onChange={(event) =>
                onChange({
                  ...policy,
                  context: { ...context, preloadActiveCast: event.target.checked },
                })
              }
            />
          </label>
        </div>
      </details>
    </section>
  );
}
