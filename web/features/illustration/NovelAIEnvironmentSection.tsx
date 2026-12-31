import { SettingLabel } from '../settings/setting-fields.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { ChevronRight } from 'lucide-react';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import type { IllustrationSettingsView } from '../../../core/illustration.js';
import {
  NOVELAI_NOISE_SCHEDULES,
  NOVELAI_REFERENCE_ANLAS,
  NOVELAI_SAMPLERS,
  NOVELAI_SUGGESTED_MODELS,
  novelAIIsMediumEffort,
  novelAIIsV5CharacterReferenceModel,
  novelAISupportsCharacterReference,
  novelAISupportsMediumEffort,
  novelAIUsesAnlas,
  type NovelAIAccount,
  type NovelAICharacterReferenceMode,
  type NovelAIEffort,
  type NovelAINoiseSchedule,
  type NovelAIReferenceSelectionPolicy,
  type NovelAISampler,
  type NovelAIUcPreset,
} from '../../../core/novelai-settings.js';
import { Switch } from '../../ui/BooleanControls.js';
import { illustrationErrorMessage } from './illustration-labels.js';
import { describeNovelAiAccount, type NovelAISubscriptionResult } from './novelai-subscription.js';
import type { EnvironmentSectionProps } from './IllustrationSettingsEditor.js';

export type TokenChange = string | null | undefined;
const NOVELAI_SIZES = [
  { width: 832, height: 1216, label: '세로 832×1216' },
  { width: 1216, height: 832, label: '가로 1216×832' },
  { width: 896, height: 1152, label: '준세로 896×1152' },
  { width: 1152, height: 896, label: '준가로 1152×896' },
  { width: 1024, height: 1024, label: '정사각 1024×1024' },
] as const;

function NovelAIInlineSummary({
  account,
  onOpenAgents,
}: {
  account: NovelAIAccount;
  onOpenAgents?: () => void;
}) {
  const summary = describeNovelAiAccount(account);
  return (
    <div className="novelai-inline-summary full" role="status" aria-label={'NovelAI 연결 요약'}>
      <div className="novelai-inline-summary-items">
        <span className="novelai-inline-state">
          <span
            className={`novelai-status-dot${account.active ? '' : ' is-inactive'}`}
            aria-hidden="true"
          />
          {account.active ? '연결됨' : '활성 구독 없음'}
        </span>
        <span className="novelai-inline-metric">{summary.tierLabel}</span>
        {summary.usagePercent !== null && (
          <span className="novelai-inline-metric">{`V5 ${summary.usagePercent}% 남음`}</span>
        )}
        {summary.totalAnlasLabel && (
          <span className="novelai-inline-metric">{summary.totalAnlasLabel}</span>
        )}
      </div>
      {onOpenAgents && (
        <button type="button" className="link-button" onClick={onOpenAgents}>
          {'자세히 보기'}
        </button>
      )}
    </div>
  );
}

const numberField = (
  label: string,
  value: number,
  min: number,
  max: number,
  onChange: (value: number) => void,
  step = 1,
  hint?: string
) => (
  <label className="settings-row">
    <span className="settings-row-copy">
      <strong>{label}</strong>
      {hint && <small>{hint}</small>}
    </span>
    <span className="settings-row-control">
      <input
        aria-label={label}
        type="number"
        min={min}
        max={max}
        step={step}
        value={Number.isFinite(value) ? value : ''}
        onChange={(event) => onChange(event.target.valueAsNumber)}
      />
    </span>
  </label>
);

export function validNovelAISettings(settings: IllustrationSettingsView['novelai']) {
  return (
    /^[a-z0-9][a-z0-9._-]*$/u.test(settings.model.trim()) &&
    Number.isInteger(settings.steps) &&
    settings.steps >= 1 &&
    settings.steps <= 50 &&
    Number.isFinite(settings.scale) &&
    settings.scale >= 0 &&
    settings.scale <= 10 &&
    Number.isFinite(settings.cfgRescale) &&
    settings.cfgRescale >= 0 &&
    settings.cfgRescale <= 1 &&
    Number.isFinite(settings.referenceStrength) &&
    settings.referenceStrength >= 0 &&
    settings.referenceStrength <= 5 &&
    Number.isFinite(settings.referenceFidelity) &&
    settings.referenceFidelity >= 0 &&
    settings.referenceFidelity <= 1 &&
    Number.isInteger(settings.timeoutMs) &&
    settings.timeoutMs >= 10_000 &&
    settings.timeoutMs <= 600_000
  );
}

export function NovelAIEnvironmentSection({
  draft,
  activeGenerator,
  change,
  numberGridField,
  token,
  changeToken,
  tokenDescription,
  referenceDescription,
  novelaiTesting,
  runNovelaiTest,
  shownNovelaiTest,
  onOpenAgents,
}: EnvironmentSectionProps & {
  token: TokenChange;
  changeToken: (next: TokenChange) => void;
  tokenDescription: string;
  referenceDescription: string;
  novelaiTesting: boolean;
  runNovelaiTest: () => Promise<void>;
  shownNovelaiTest: NovelAISubscriptionResult | null;
  onOpenAgents?: () => void;
}) {
  const novelai = (patch: Partial<IllustrationSettingsView['novelai']>) =>
    change({ ...draft, novelai: { ...draft.novelai, ...patch } });
  const novelaiSize = NOVELAI_SIZES.find(
    (size) => size.width === draft.novelai.width && size.height === draft.novelai.height
  );
  return (
    <details
      className="settings-disclosure-panel illustration-environment-disclosure"
      data-generator="novelai"
      open={activeGenerator === 'novelai'}
    >
      <summary>
        <ChevronRight size={16} className="settings-disclosure-chevron" aria-hidden="true" />
        <span className="illustration-generator-dot" data-generator="novelai" aria-hidden="true" />
        <SettingLabel name="novel" as="span" />
        <span className="settings-disclosure-summary-meta">
          <span>{draft.novelai.model.trim() || '모델 미지정'}</span>
          <span className={draft.novelaiTokenConfigured ? 'is-ready' : 'is-warning'}>
            {draft.novelaiTokenConfigured ? '토큰 저장됨' : '토큰 미설정'}
          </span>
          {activeGenerator === 'novelai' && (
            <span className="is-active-engine">{'선택된 엔진'}</span>
          )}
        </span>
      </summary>
      <fieldset className="settings-group-body illustration-environment-options">
        <div className="settings-subblock">
          <p className="settings-subblock-title">{'연결 및 계정'}</p>
          <label className="settings-row">
            <span className="settings-row-copy">
              <SettingLabel name="naiToken" />
              <small id={tokenDescription}>
                {token === null
                  ? '저장하면 토큰이 삭제돼요.'
                  : 'NovelAI → 설정 → 계정에서 발급해요. 비워 두면 저장된 토큰을 유지해요.'}
              </small>
            </span>
            <span className="settings-row-control">
              <input
                aria-label={'Persistent API 토큰'}
                aria-describedby={tokenDescription}
                type="password"
                autoComplete="off"
                disabled={token === null}
                placeholder={
                  draft.novelaiTokenConfigured && token !== null ? '저장된 토큰 있음' : 'pst-…'
                }
                value={typeof token === 'string' ? token : ''}
                onChange={(event) =>
                  changeToken(event.target.value.trim() ? event.target.value : undefined)
                }
              />
            </span>
          </label>
          <div className="illustration-test full">
            <button
              type="button"
              className="secondary"
              disabled={
                novelaiTesting ||
                token === null ||
                (!draft.novelaiTokenConfigured && typeof token !== 'string')
              }
              onClick={() => void runNovelaiTest()}
            >
              {novelaiTesting ? '연결 확인 중…' : '연결 확인'}
            </button>
            {draft.novelaiTokenConfigured && (
              <button
                type="button"
                className="secondary"
                onClick={() => changeToken(token === null ? undefined : null)}
              >
                {token === null ? '삭제 취소' : '저장된 토큰 삭제'}
              </button>
            )}
          </div>
          {shownNovelaiTest &&
            (shownNovelaiTest.ok ? (
              <NovelAIInlineSummary account={shownNovelaiTest} onOpenAgents={onOpenAgents} />
            ) : (
              <p className="error novelai-test-error full" role="alert">
                {illustrationErrorMessage(shownNovelaiTest.code)}
              </p>
            ))}
        </div>
        <div className="settings-subblock">
          <p className="settings-subblock-title">{'모델 및 기본 렌더 값'}</p>
          <div className="settings-field-grid">
            <label className="settings-field-cell">
              <span className="settings-field-label">{'모델 ID'}</span>
              <input
                aria-label={'모델 ID'}
                type="text"
                list={`${tokenDescription}-models`}
                spellCheck={false}
                value={draft.novelai.model}
                onChange={(event) => novelai({ model: event.target.value })}
              />
              <datalist id={`${tokenDescription}-models`}>
                {NOVELAI_SUGGESTED_MODELS.map((modelId) => (
                  <option key={modelId} value={modelId} />
                ))}
              </datalist>
            </label>
          </div>
          {novelAISupportsMediumEffort(draft.novelai.model) && (
            <div className="settings-row">
              <span className="settings-row-copy">
                <strong>{'V5 노력도 (Effort)'}</strong>
                <small>
                  {novelAIIsMediumEffort(draft.novelai)
                    ? '14스텝 빠른 생성 (하단 세부 설정 생략)'
                    : '하단 스텝, CFG, Variety+ 설정 적용'}
                </small>
              </span>
              <span className="settings-row-control">
                <SegmentedControl<NovelAIEffort>
                  label={'V5 노력도'}
                  value={novelAIIsMediumEffort(draft.novelai) ? 'medium' : 'high'}
                  disabled={draft.novelai.model.trim() === 'nai-diffusion-5-full-medium'}
                  options={[
                    { value: 'high', label: '높음 (High)' },
                    { value: 'medium', label: '보통 (14스텝)' },
                  ]}
                  onChange={(effort) => novelai({ effort })}
                />
              </span>
            </div>
          )}
          <div className="settings-field-grid cols-3">
            <label className="settings-field-cell">
              <span className="settings-field-label">{'크기'}</span>
              <select
                aria-label={'크기'}
                value={`${draft.novelai.width}x${draft.novelai.height}`}
                onChange={(event) => {
                  const [width, height] = event.target.value.split('x').map(Number);
                  novelai({ width, height });
                }}
              >
                {!novelaiSize && (
                  <option value={`${draft.novelai.width}x${draft.novelai.height}`}>
                    {`${draft.novelai.width}×${draft.novelai.height}`}
                  </option>
                )}
                {NOVELAI_SIZES.map((size) => (
                  <option key={size.label} value={`${size.width}x${size.height}`}>
                    {size.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="settings-field-cell">
              <span className="settings-field-label">{'샘플러'}</span>
              <select
                aria-label={'샘플러'}
                value={draft.novelai.sampler}
                onChange={(event) => novelai({ sampler: event.target.value as NovelAISampler })}
              >
                {NOVELAI_SAMPLERS.map((sampler) => (
                  <option key={sampler} value={sampler}>
                    {sampler}
                  </option>
                ))}
              </select>
            </label>
            <label className="settings-field-cell">
              <span className="settings-field-label">{'노이즈 스케줄'}</span>
              <select
                aria-label={'노이즈 스케줄'}
                value={draft.novelai.noiseSchedule}
                onChange={(event) =>
                  novelai({ noiseSchedule: event.target.value as NovelAINoiseSchedule })
                }
              >
                {NOVELAI_NOISE_SCHEDULES.map((schedule) => (
                  <option key={schedule} value={schedule}>
                    {schedule}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="settings-field-grid cols-3">
            {numberGridField(
              '스텝',
              draft.novelai.steps,
              1,
              50,
              (value) => novelai({ steps: value }),
              1,
              '1~50'
            )}
            {numberGridField(
              '프롬프트 가이던스',
              draft.novelai.scale,
              0,
              10,
              (value) => novelai({ scale: value }),
              0.1,
              '0~10'
            )}
            {numberGridField(
              'CFG 리스케일',
              draft.novelai.cfgRescale,
              0,
              1,
              (value) => novelai({ cfgRescale: value }),
              0.05,
              '0~1'
            )}
          </div>
          <div className="settings-row">
            <span className="settings-row-copy">
              <strong>{'기본 네거티브 프리셋'}</strong>
            </span>
            <span className="settings-row-control">
              <SegmentedControl<'0' | '1' | '2'>
                label={'기본 네거티브 프리셋'}
                value={String(draft.novelai.ucPreset)}
                options={[
                  { value: '0', label: '강함' },
                  { value: '1', label: '약함' },
                  { value: '2', label: '없음' },
                ]}
                onChange={(next) => novelai({ ucPreset: Number(next) as NovelAIUcPreset })}
              />
            </span>
          </div>
          <label className="settings-row settings-row-toggle">
            <span className="settings-row-copy">
              <SettingLabel name="qualityTags" />
            </span>
            <span className="settings-row-control">
              <Switch
                aria-label={'품질 태그 자동 추가'}
                checked={draft.novelai.qualityToggle}
                onChange={(event) => novelai({ qualityToggle: event.target.checked })}
              />
            </span>
          </label>
          <label className="settings-row settings-row-toggle">
            <span className="settings-row-copy">
              <strong>{'다양성 부스트 (Variety+)'}</strong>
              <small>{'Medium Effort에서는 자동 해제'}</small>
            </span>
            <span className="settings-row-control">
              <Switch
                aria-label={'다양성 부스트'}
                checked={draft.novelai.varietyPlus}
                onChange={(event) => novelai({ varietyPlus: event.target.checked })}
              />
            </span>
          </label>
          {novelAIUsesAnlas(draft.novelai) && (
            <NoticeBanner className="full">
              {
                'Opus 무료 생성 조건(28스텝 이하, 1024×1024 이하 면적)을 벗어나 Anlas가 소모될 수 있어요.'
              }
            </NoticeBanner>
          )}
        </div>
        <div className="settings-subblock">
          <p className="settings-subblock-title">{'캐릭터 참조 (Precise Reference)'}</p>
          <label className="settings-row settings-row-toggle">
            <span className="settings-row-copy">
              <SettingLabel name="characterRef" />
              <small id={referenceDescription}>
                {novelAISupportsCharacterReference(draft.novelai.model.trim())
                  ? `채팅의 캐릭터, 그림체, 의상(V5) 참고 이미지를 Precise Reference로 보내요. 참조 1장마다 생성할 때 ${NOVELAI_REFERENCE_ANLAS} Anlas가 들어요. Opus 무료 생성에도 붙어요.`
                  : '지금 모델은 캐릭터 참조를 지원하지 않아 보내지 않아요. V4.5와 V5 모델에서 적용돼요.'}
              </small>
            </span>
            <span className="settings-row-control">
              <Switch
                aria-label={'캐릭터 참조'}
                aria-describedby={referenceDescription}
                checked={draft.novelai.characterReference}
                onChange={(event) => novelai({ characterReference: event.target.checked })}
              />
            </span>
          </label>
          {draft.novelai.characterReference &&
            novelAISupportsCharacterReference(draft.novelai.model.trim()) && (
              <div className="illustration-reference-subgrid">
                <div className="settings-field-grid">
                  <label className="settings-field-cell">
                    <span className="settings-field-label">{'캐릭터 참조 방식'}</span>
                    <select
                      aria-label={'캐릭터 참조 방식'}
                      value={draft.novelai.referenceMode}
                      onChange={(event) =>
                        novelai({
                          referenceMode: event.target.value as NovelAICharacterReferenceMode,
                        })
                      }
                    >
                      <option value="character">{'캐릭터 외형 (character)'}</option>
                      <option value="character&style">{'캐릭터 + 화풍 (character&style)'}</option>
                    </select>
                  </label>
                  <label className="settings-field-cell">
                    <span className="settings-field-label">{'다인물 참조 우선순위'}</span>
                    <select
                      aria-label={'다인물 참조 우선순위'}
                      value={draft.novelai.referenceSelection}
                      onChange={(event) =>
                        novelai({
                          referenceSelection: event.target.value as NovelAIReferenceSelectionPolicy,
                        })
                      }
                    >
                      <option value="ai">{'AI 자동 선택'}</option>
                      <option value="prompt">{'등장 순서 우선'}</option>
                      <option value="female">{'여성 인물 우선'}</option>
                      <option value="male">{'남성 인물 우선'}</option>
                      <option value="persona">{'페르소나 우선'}</option>
                    </select>
                  </label>
                </div>
                <div className="settings-field-grid">
                  {numberGridField(
                    '참조 강도',
                    draft.novelai.referenceStrength,
                    0,
                    novelAIIsV5CharacterReferenceModel(draft.novelai.model.trim()) ? 5 : 1,
                    (value) => novelai({ referenceStrength: value }),
                    0.05,
                    novelAIIsV5CharacterReferenceModel(draft.novelai.model.trim()) ? '0~5' : '0~1'
                  )}
                  {!novelAIIsV5CharacterReferenceModel(draft.novelai.model.trim()) &&
                    numberGridField(
                      '참조 충실도 (V4.5)',
                      draft.novelai.referenceFidelity,
                      0,
                      1,
                      (value) => novelai({ referenceFidelity: value }),
                      0.05,
                      '0~1'
                    )}
                </div>
                {novelAIIsV5CharacterReferenceModel(draft.novelai.model.trim()) && (
                  <label className="settings-row settings-row-toggle">
                    <span className="settings-row-copy">
                      <strong>{'같은 의상 유지 (V5)'}</strong>
                    </span>
                    <span className="settings-row-control">
                      <Switch
                        aria-label={'같은 의상 유지'}
                        checked={draft.novelai.referencePreferSameOutfit}
                        onChange={(event) =>
                          novelai({ referencePreferSameOutfit: event.target.checked })
                        }
                      />
                    </span>
                  </label>
                )}
              </div>
            )}
        </div>
        <div className="settings-subblock">
          <p className="settings-subblock-title">{'요청 제한'}</p>
          {numberField(
            '시간 제한 (초)',
            draft.novelai.timeoutMs / 1000,
            10,
            600,
            (value) => novelai({ timeoutMs: Math.round(value * 1000) }),
            1,
            '10~600초'
          )}
        </div>
      </fieldset>
    </details>
  );
}
