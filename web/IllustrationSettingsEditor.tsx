import { useQuery, useQueryClient } from '@tanstack/react-query';
import { formatNumber } from './format.js';

import { toUiMessage } from './api-errors.js';
import { LoadingState } from './LoadingState.js';
import { TransientNotice } from './TransientNotice.js';
import { NoticeBanner } from './NoticeBanner.js';
import { IllustrationPresetSettings } from './IllustrationPresetSettings.js';
import type {
  IllustrationPresetScope,
  IllustrationPresetGenerator,
} from '../core/illustration-presets.js';
import {
  useSettingsSaveHandler,
  useSettingsSaveGroup,
  type SettingsSaveRegistration,
} from './useSettingsSaveHandler.js';
import { ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useId, useState } from 'react';
import { RefreshIcon } from './ui-icons.js';
import { SegmentedControl } from './SegmentedControl.js';
import type { Library, ModelRef } from '../core/product.js';
import type { IllustrationSettingsView } from '../core/illustration.js';
import {
  NOVELAI_NOISE_SCHEDULES,
  NOVELAI_REFERENCE_ANLAS,
  NOVELAI_SAMPLERS,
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
} from '../core/novelai-settings.js';
import { ILLUSTRATION_MAX_PER_SOURCE } from '../core/illustration-cuts.js';
import { api, ApiError } from './api.js';
import { queryKeys } from './lib/query-client.js';
import { SaveButton } from './SaveButton.js';
import { Switch } from './BooleanControls.js';
import { Dialog } from './Dialog.js';
import { SaveConflictDialog } from './SaveConflictDialog.js';
import { DraftDiscardActions } from './DraftDiscardActions.js';
import { useModelSelection } from './model-selection.js';
import { useTestMode } from './useTestMode.js';
import { illustrationErrorMessage } from './illustration-labels.js';
import { useAction } from './useAction.js';
import './settings-actions.css';
import './settings-layout.css';
import './illustrations.css';

type Draft = IllustrationSettingsView;
type TokenChange = string | null | undefined;
const NOVELAI_SIZES = [
  { width: 832, height: 1216, label: '세로 832×1216' },
  { width: 1216, height: 832, label: '가로 1216×832' },
  { width: 896, height: 1152, label: '준세로 896×1152' },
  { width: 1152, height: 896, label: '준가로 1152×896' },
  { width: 1024, height: 1024, label: '정사각 1024×1024' },
] as const;
type NovelAITestResult = ({ ok: true } & NovelAIAccount) | { ok: false; code: string };
const validCutLimit = (value: number) =>
  Number.isInteger(value) && value >= 1 && value <= ILLUSTRATION_MAX_PER_SOURCE;
const clampToCutLimit = (count: number, limit: number) =>
  validCutLimit(limit) ? Math.min(count, limit) : count;
type TestResult =
  | {
      ok: true;
      system: { os: string | null; comfyuiVersion: string | null };
      devices: { name: string; vramTotal: number | null }[];
    }
  | { ok: false; code: string };

function NovelAIStatusPanel({ account }: { account: NovelAIAccount }) {
  const usage = account.usage;
  const anlas = account.anlas;
  const usagePercent =
    usage === null
      ? 0
      : Number.isInteger(usage.percent)
        ? usage.percent
        : Number(usage.percent.toFixed(1));
  const usageFill = usage === null ? 0 : Math.max(0, Math.min(100, usage.percent));
  const usageTone = usageFill <= 0 ? 'is-empty' : usageFill <= 20 ? 'is-low' : 'is-normal';
  const totalAnlas = anlas ? anlas.subscription + anlas.purchased : 0;
  const subscriptionShare = anlas && totalAnlas > 0 ? (anlas.subscription / totalAnlas) * 100 : 0;
  const purchasedShare = anlas && totalAnlas > 0 ? (anlas.purchased / totalAnlas) * 100 : 0;
  const recoveryLabel =
    usage === null
      ? null
      : usage.percent >= 100
        ? '최대 충전 상태'
        : usage.secondsUntilNextPercent > 0
          ? `1% 회복까지 약 ${Math.max(1, Math.ceil(usage.secondsUntilNextPercent / 60))}분`
          : '회복 시간 확인 대기';

  return (
    <section className="novelai-status-panel full" aria-label={'NovelAI 구독 및 잔여량'}>
      <header className="novelai-status-summary">
        <span className="novelai-connected-status" role="status">
          <span
            className={`novelai-status-dot${account.active ? '' : ' is-inactive'}`}
            aria-hidden="true"
          />
          {account.active ? '연결됨' : '활성 구독 없음'}
        </span>
        <span className="novelai-tier-badge">
          {account.tier
            ? `${account.tier} 구독`
            : account.active
              ? '구독 등급 미확인'
              : '비활성 계정'}
        </span>
      </header>
      {usage !== null && (
        <div className="novelai-meter-row">
          <div className="novelai-meter-heading">
            <strong>{'V5 사용량 게이지'}</strong>
            <span className="novelai-meter-value">{`${usagePercent}% 남음`}</span>
          </div>
          <div
            className="novelai-meter-track"
            role="meter"
            aria-label={'V5 사용량 게이지'}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(usageFill)}
            aria-valuetext={`${usagePercent}% 남음`}
          >
            <span
              className={`novelai-meter-fill ${usageTone}`}
              style={{ width: `${usageFill}%` }}
            />
          </div>
          <div className="novelai-meter-meta">
            {recoveryLabel && <small>{recoveryLabel}</small>}
            {account.active && account.tier === 'Opus' && <small>{'Opus V5 생성 한도'}</small>}
          </div>
        </div>
      )}
      {anlas !== null && (
        <div className="novelai-meter-row">
          <div className="novelai-meter-heading">
            <strong>{'잔여 Anlas'}</strong>
            <span className="novelai-meter-value">
              {`${formatNumber(Number(totalAnlas))} Anlas`}
            </span>
          </div>
          {totalAnlas > 0 && (
            <div className="novelai-anlas-track" aria-hidden="true">
              {anlas.subscription > 0 && (
                <span
                  className="novelai-anlas-segment is-subscription"
                  style={{ width: `${subscriptionShare}%` }}
                />
              )}
              {anlas.purchased > 0 && (
                <span
                  className="novelai-anlas-segment is-purchased"
                  style={{ width: `${purchasedShare}%` }}
                />
              )}
            </div>
          )}
          <div className="novelai-anlas-breakdown">
            <span className="novelai-anlas-item">
              <span className="novelai-anlas-swatch is-subscription" aria-hidden="true" />
              <small>{`구독 ${formatNumber(Number(anlas.subscription))}`}</small>
            </span>
            <span className="novelai-anlas-item">
              <span className="novelai-anlas-swatch is-purchased" aria-hidden="true" />
              <small>{`구매 ${formatNumber(Number(anlas.purchased))}`}</small>
            </span>
          </div>
        </div>
      )}
      {usage === null && anlas === null && (
        <p className="novelai-status-empty">
          {'연결은 정상이에요. 현재 잔여량 정보는 제공되지 않아요.'}
        </p>
      )}
    </section>
  );
}

function IllustrationEnvironmentEditor({
  library,
  activeGenerator,
  onDirtyChange,
  onSaveHandlerChange,
  onSavedChange,
}: {
  library: Library;
  activeGenerator: IllustrationPresetGenerator;
  onDirtyChange: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  onSavedChange: (settings: IllustrationSettingsView) => void;
}) {
  const queryClient = useQueryClient();
  const [token, setToken] = useState<TokenChange>(undefined);
  const [novelaiTest, setNovelaiTest] = useState<NovelAITestResult | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [dirty, setDirty] = useState(false);
  const [confirmReload, setConfirmReload] = useState(false);
  const [saveConflict, setSaveConflict] = useState(false);
  const [operationKind, setOperationKind] = useState<'save' | 'reload'>('save');
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [test, setTest] = useState<TestResult | null>(null);
  const envAction = useAction();
  const comfyTestAction = useAction();
  const novelaiTestAction = useAction();
  const busy = envAction.busy;
  const operation = busy ? operationKind : null;
  const saveError = envAction.error;
  const testing = comfyTestAction.busy;
  const novelaiTesting = novelaiTestAction.busy;
  const testMode = useTestMode();
  const { canSelect } = useModelSelection(library.models, library.connections);
  const settingsQuery = useQuery<IllustrationSettingsView>({
    queryKey: queryKeys.illustrationSettings,
    queryFn: ({ signal }) =>
      api<IllustrationSettingsView>('/illustration-settings', undefined, 'GET', signal),
  });
  const saved = settingsQuery.data ?? null;
  const loadError = reloadError ?? (settingsQuery.error ? toUiMessage(settingsQuery.error) : null);
  const setSaved = useCallback(
    (next: IllustrationSettingsView) => {
      queryClient.setQueryData(queryKeys.illustrationSettings, next);
    },
    [queryClient]
  );
  const load = useCallback(async () => {
    setReloadError(null);
    await settingsQuery.refetch();
  }, [settingsQuery.refetch]);
  useEffect(() => {
    if (saved) onSavedChange(saved);
  }, [saved, onSavedChange]);
  useEffect(() => {
    if (saved && !dirty && !busy) setDraft(structuredClone(saved));
  }, [saved, dirty, busy]);
  useEffect(() => {
    onDirtyChange(dirty || busy);
  }, [dirty, busy, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  useSettingsSaveHandler(onSaveHandlerChange, async () => (!draft ? false : save()));
  const refinementDescription = useId();
  const tokenDescription = useId();
  const referenceDescription = useId();
  if (!draft)
    return (
      <LoadingState
        presentation="region"
        loading={!loadError}
        error={loadError}
        label={'삽화 설정을 불러오는 중이에요…'}
        onRetry={() => void load()}
      />
    );
  const conflict = !!saved && saved.revision > draft.revision;
  const change = (next: Draft) => {
    setDraft(next);
    setDirty(true);
    setMessage(null);
  };
  const codexModels = library.models.filter(
    (model) =>
      library.connections.find((connection) => connection.id === model.connectionId)?.protocol ===
      'codex-app-server-v1'
  );
  const selectorField = (
    label: string,
    selected: ModelRef | null,
    models: Library['models'],
    onChange: (ref: ModelRef | null) => void,
    emptyLabel = '모델 미지정'
  ) => (
    <label className="settings-field-cell">
      <span className="settings-field-label">{label}</span>
      <select
        aria-label={label}
        value={selected?.id ?? ''}
        onChange={(event) => onChange(event.target.value ? { id: event.target.value } : null)}
      >
        <option value="">{emptyLabel}</option>
        {selected && !models.some((item) => item.id === selected.id) && (
          <option value={selected.id}>{'사용할 수 없는 모델'}</option>
        )}
        {models
          .filter((item) => canSelect(item) || item.id === selected?.id)
          .map((item) => {
            const enabled = canSelect(item);
            const detail = enabled
              ? library.connections.find((connection) => connection.id === item.connectionId)?.title
              : '모델 또는 프로바이더 비활성';
            return (
              <option key={item.id} value={item.id} disabled={!enabled}>
                {item.title}
                {detail && detail !== item.title ? ` (${detail})` : ''}
              </option>
            );
          })}
      </select>
    </label>
  );
  const numberGridField = (
    label: string,
    value: number,
    min: number,
    max: number,
    onChange: (value: number) => void,
    step = 1,
    hint?: string
  ) => (
    <label className="settings-field-cell">
      <span className="settings-field-label">
        <span>{label}</span>
        {hint && <small>{hint}</small>}
      </span>
      <input
        aria-label={label}
        type="number"
        min={min}
        max={max}
        step={step}
        value={Number.isFinite(value) ? value : ''}
        onChange={(event) => onChange(event.target.valueAsNumber)}
      />
    </label>
  );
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
  const valid =
    validCutLimit(draft.maxPerSource) &&
    validCutLimit(draft.automaticMaxTargets) &&
    Number.isInteger(draft.automaticMinTargets) &&
    draft.automaticMinTargets >= 0 &&
    draft.automaticMinTargets <= draft.automaticMaxTargets &&
    Number.isInteger(draft.maxAutoRetries) &&
    draft.maxAutoRetries >= 0 &&
    draft.maxAutoRetries <= 5 &&
    Number.isInteger(draft.comfyui.timeoutMs) &&
    draft.comfyui.timeoutMs >= 10_000 &&
    Number.isInteger(draft.comfyui.pollIntervalMs) &&
    draft.comfyui.pollIntervalMs >= 250 &&
    /^[a-z0-9][a-z0-9._-]*$/u.test(draft.novelai.model.trim()) &&
    Number.isInteger(draft.novelai.steps) &&
    draft.novelai.steps >= 1 &&
    draft.novelai.steps <= 50 &&
    Number.isFinite(draft.novelai.scale) &&
    draft.novelai.scale >= 0 &&
    draft.novelai.scale <= 10 &&
    Number.isFinite(draft.novelai.cfgRescale) &&
    draft.novelai.cfgRescale >= 0 &&
    draft.novelai.cfgRescale <= 1 &&
    Number.isFinite(draft.novelai.referenceStrength) &&
    draft.novelai.referenceStrength >= 0 &&
    draft.novelai.referenceStrength <= 5 &&
    Number.isFinite(draft.novelai.referenceFidelity) &&
    draft.novelai.referenceFidelity >= 0 &&
    draft.novelai.referenceFidelity <= 1 &&
    Number.isInteger(draft.novelai.timeoutMs) &&
    draft.novelai.timeoutMs >= 10_000 &&
    draft.novelai.timeoutMs <= 600_000;
  const save = async () => {
    if (envAction.isRunning() || !valid) return false;
    if (conflict) {
      setSaveConflict(true);
      return false;
    }
    if (!dirty) return true;
    setOperationKind('save');
    const { revision, ...body } = draft;
    const ok = await envAction.run(
      async () => {
        setMessage(null);
        const accepted = await api<IllustrationSettingsView>(
          '/illustration-settings',
          {
            expectedRevision: revision,
            ...body,
            novelai: { ...body.novelai, model: body.novelai.model.trim() },
            ...(token === undefined ? {} : { novelaiToken: token === null ? null : token.trim() }),
          },
          'PUT'
        );
        setSaved(accepted);
        setDraft(structuredClone(accepted));
        setToken(undefined);
        setDirty(false);
        setMessage('삽화 설정을 저장했어요. 이후 예약하는 삽화 작업부터 적용해요.');
        return true;
      },
      {
        formatError: (caught) =>
          caught instanceof ApiError && caught.status === 409
            ? '설정이 바뀌었어요. 최신 설정을 불러와 주세요.'
            : toUiMessage(caught),
        onError: (_shown, caught) => {
          if (caught instanceof ApiError && caught.status === 409) setSaveConflict(true);
        },
      }
    );
    return ok === true;
  };
  const reload = async () => {
    if (envAction.isRunning()) return;
    setOperationKind('reload');
    await envAction.run(async () => {
      setReloadError(null);
      setMessage(null);
      try {
        const value = await queryClient.fetchQuery<IllustrationSettingsView>({
          queryKey: queryKeys.illustrationSettings,
          queryFn: ({ signal }) =>
            api<IllustrationSettingsView>('/illustration-settings', undefined, 'GET', signal),
          staleTime: 0,
        });
        setSaved(value);
        setDraft(structuredClone(value));
        setToken(undefined);
        setDirty(false);
        setMessage(null);
        setConfirmReload(false);
      } catch {
        setReloadError('설정을 불러오지 못했어요.');
      }
    });
  };
  const runTest = async () => {
    await comfyTestAction.run(async () => {
      setTest(null);
      try {
        setTest(
          await api<TestResult>('/illustration-settings/comfyui/test', {
            baseUrl: draft.comfyui.baseUrl,
            authorizationEnv: draft.comfyui.authorizationEnv,
          })
        );
      } catch {
        setTest({ ok: false, code: 'COMFYUI_UNREACHABLE' });
      }
    });
  };
  const runNovelaiTest = async () => {
    await novelaiTestAction.run(async () => {
      setNovelaiTest(null);
      try {
        setNovelaiTest(
          await api<NovelAITestResult>(
            '/illustration-settings/novelai/test',
            typeof token === 'string' && token.trim() ? { token: token.trim() } : {}
          )
        );
      } catch {
        setNovelaiTest({ ok: false, code: 'NOVELAI_UNREACHABLE' });
      }
    });
  };
  const novelai = (patch: Partial<Draft['novelai']>) =>
    change({ ...draft, novelai: { ...draft.novelai, ...patch } });
  const changeToken = (next: TokenChange) => {
    setToken(next);
    setDirty(true);
    setMessage(null);
    setNovelaiTest(null);
  };
  const novelaiSize = NOVELAI_SIZES.find(
    (size) => size.width === draft.novelai.width && size.height === draft.novelai.height
  );
  const codexModelTitle =
    codexModels.find((item) => item.id === draft.codex.model?.id)?.title ?? null;
  const comfyHost = (() => {
    const raw = draft.comfyui.baseUrl.trim();
    if (!raw) return null;
    try {
      return new URL(raw).host;
    } catch {
      return raw;
    }
  })();
  return (
    <section
      aria-label={'삽화 설정'}
      className="settings-section settings-group illustration-settings illustration-environment"
    >
      <header className="illustration-env-heading">
        <div>
          <h3>{'생성 환경'}</h3>
          <p className="settings-group-subtitle">
            {'자동 생성 정책과 엔진별 연결, 기본 렌더 값을 설정해요.'}
          </p>
        </div>
      </header>
      <fieldset disabled={busy} className="illustration-environment-fields">
        <div className="settings-group-body illustration-automatic-settings">
          {testMode && (
            <label className="settings-row">
              <span className="settings-row-copy">
                <strong>{'테스트 생성기'}</strong>
              </span>
              <span className="settings-row-control">
                <select
                  aria-label={'테스트 삽화 생성기'}
                  value={draft.generator === 'fixture' ? 'fixture' : ''}
                  onChange={(event) =>
                    change({
                      ...draft,
                      generator: event.target.value === 'fixture' ? 'fixture' : undefined,
                    })
                  }
                >
                  <option value="">{'선택한 프리셋 사용'}</option>
                  <option value="fixture">{'모의 생성기 (테스트 모드)'}</option>
                </select>
              </span>
            </label>
          )}
          <label className="settings-row settings-row-toggle">
            <span className="settings-row-copy">
              <strong>{'자동 생성'}</strong>
              <small>{'응답이 끝나면 장면을 분석해 삽화를 자동으로 예약해요.'}</small>
            </span>
            <span className="settings-row-control">
              <Switch
                aria-label={'응답 완료 후 자동 삽화 생성'}
                checked={draft.automatic}
                onChange={(event) => change({ ...draft, automatic: event.target.checked })}
              />
            </span>
          </label>
          <div className="settings-field-grid">
            {numberGridField(
              '장면당 최대 삽화 수',
              draft.maxPerSource,
              1,
              ILLUSTRATION_MAX_PER_SOURCE,
              (value) =>
                change({
                  ...draft,
                  maxPerSource: value,
                  automaticMinTargets: clampToCutLimit(draft.automaticMinTargets, value),
                  automaticMaxTargets: clampToCutLimit(draft.automaticMaxTargets, value),
                }),
              1,
              `1~${ILLUSTRATION_MAX_PER_SOURCE}컷`
            )}
            {numberGridField(
              '자동 재시도 횟수',
              draft.maxAutoRetries,
              0,
              5,
              (value) => change({ ...draft, maxAutoRetries: value }),
              1,
              '0~5회'
            )}
          </div>
          {draft.automatic && (
            <div className="settings-field-grid cols-3 illustration-auto-targets-grid">
              <label className="settings-field-cell">
                <span className="settings-field-label">{'자동 생성 컷 수'}</span>
                <select
                  aria-label={'자동 생성 컷 수'}
                  value={draft.automaticCountMode}
                  onChange={(event) =>
                    change({
                      ...draft,
                      automaticCountMode: event.target.value as 'fixed' | 'auto',
                    })
                  }
                >
                  <option value="fixed">{'고정 상한'}</option>
                  <option value="auto">{'내용에 맞게 선택'}</option>
                </select>
              </label>
              {draft.automaticCountMode === 'auto' &&
                numberGridField(
                  '최소 컷 수',
                  draft.automaticMinTargets,
                  0,
                  draft.automaticMaxTargets,
                  (value) => change({ ...draft, automaticMinTargets: value }),
                  1,
                  `0~${draft.automaticMaxTargets}컷`
                )}
              {numberGridField(
                '자동으로 고를 최대 컷 수',
                draft.automaticMaxTargets,
                1,
                draft.maxPerSource,
                (value) =>
                  change({
                    ...draft,
                    automaticMaxTargets: value,
                    automaticMinTargets: clampToCutLimit(draft.automaticMinTargets, value),
                  }),
                1,
                `1~${draft.maxPerSource}컷`
              )}
            </div>
          )}
        </div>
        <div className="illustration-engine-panels">
          <details
            className="settings-disclosure-panel illustration-environment-disclosure"
            data-generator="codex"
            open={activeGenerator === 'codex'}
          >
            <summary>
              <ChevronRight size={16} className="settings-disclosure-chevron" aria-hidden="true" />
              <span
                className="illustration-generator-dot"
                data-generator="codex"
                aria-hidden="true"
              />
              <span>{'Codex 생성 환경'}</span>
              <span className="settings-disclosure-summary-meta">
                <span>{codexModelTitle ?? '모델 미지정'}</span>
                {activeGenerator === 'codex' && (
                  <span className="is-active-engine">{'선택된 엔진'}</span>
                )}
              </span>
            </summary>
            <fieldset className="settings-group-body illustration-environment-options">
              <div className="settings-subblock">
                <p className="settings-subblock-title">{'모델 선택'}</p>
                <div className="settings-field-grid">
                  {selectorField(
                    'Codex 삽화 모델',
                    draft.codex.model,
                    codexModels,
                    (ref) => change({ ...draft, codex: { ...draft.codex, model: ref } }),
                    codexModels.length ? '모델 미지정' : 'Codex 프로바이더의 모델 프리셋이 없어요'
                  )}
                  {selectorField('프롬프트 모델', draft.codex.promptModel, library.models, (ref) =>
                    change({ ...draft, codex: { ...draft.codex, promptModel: ref } })
                  )}
                </div>
              </div>
              <div className="settings-subblock">
                <p className="settings-subblock-title">{'프롬프트와 참조'}</p>
                <label className="settings-row settings-row-toggle">
                  <span className="settings-row-copy">
                    <strong>{'그림 프롬프트 다듬기'}</strong>
                    <small id={refinementDescription}>
                      {
                        '새 삽화에서 Codex가 초안의 장면과 구도는 유지하고, 외형과 그림체 묘사를 참고 이미지와 그림 지침에 맞춰 다듬어요.'
                      }
                    </small>
                  </span>
                  <span className="settings-row-control">
                    <Switch
                      aria-label={'그림 프롬프트 다듬기'}
                      aria-describedby={refinementDescription}
                      checked={draft.codex.refinePrompt}
                      onChange={(event) =>
                        change({
                          ...draft,
                          codex: { ...draft.codex, refinePrompt: event.target.checked },
                        })
                      }
                    />
                  </span>
                </label>
                <label className="settings-row settings-row-toggle">
                  <span className="settings-row-copy">
                    <strong>{'채팅의 참고 이미지 사용'}</strong>
                    <small>
                      {'채팅에 등록한 캐릭터와 화풍 참고 이미지를 Codex 삽화 요청에 함께 전달해요.'}
                    </small>
                  </span>
                  <span className="settings-row-control">
                    <Switch
                      aria-label={'채팅의 참고 이미지 사용'}
                      checked={draft.codex.useReferences}
                      onChange={(event) =>
                        change({
                          ...draft,
                          codex: {
                            ...draft.codex,
                            useReferences: event.target.checked,
                          },
                        })
                      }
                    />
                  </span>
                </label>
              </div>
            </fieldset>
          </details>
          <details
            className="settings-disclosure-panel illustration-environment-disclosure"
            data-generator="comfyui"
            open={activeGenerator === 'comfyui'}
          >
            <summary>
              <ChevronRight size={16} className="settings-disclosure-chevron" aria-hidden="true" />
              <span
                className="illustration-generator-dot"
                data-generator="comfyui"
                aria-hidden="true"
              />
              <span>{'ComfyUI 생성 환경'}</span>
              <span className="settings-disclosure-summary-meta">
                <span>{comfyHost ?? '주소 미설정'}</span>
                {activeGenerator === 'comfyui' && (
                  <span className="is-active-engine">{'선택된 엔진'}</span>
                )}
              </span>
            </summary>
            <fieldset className="settings-group-body illustration-environment-options">
              <div className="settings-subblock">
                <p className="settings-subblock-title">{'서버 연결'}</p>
                <div className="settings-field-grid">
                  <label className="settings-field-cell">
                    <span className="settings-field-label">{'ComfyUI 주소'}</span>
                    <input
                      aria-label={'ComfyUI 주소'}
                      type="url"
                      placeholder="http://192.168.0.10:8188"
                      value={draft.comfyui.baseUrl}
                      onChange={(event) =>
                        change({
                          ...draft,
                          comfyui: {
                            ...draft.comfyui,
                            baseUrl: event.target.value,
                          },
                        })
                      }
                    />
                  </label>
                  <label className="settings-field-cell">
                    <span className="settings-field-label">{'인증 헤더 환경변수 (선택)'}</span>
                    <input
                      aria-label={'ComfyUI 인증 환경변수'}
                      type="text"
                      placeholder="UIMORI_COMFYUI_AUTHORIZATION"
                      value={draft.comfyui.authorizationEnv}
                      onChange={(event) =>
                        change({
                          ...draft,
                          comfyui: {
                            ...draft.comfyui,
                            authorizationEnv: event.target.value,
                          },
                        })
                      }
                    />
                  </label>
                </div>
                <div className="illustration-test full">
                  <button
                    type="button"
                    className="secondary"
                    disabled={testing || !draft.comfyui.baseUrl.trim()}
                    onClick={() => void runTest()}
                  >
                    {testing ? '연결 확인 중…' : 'ComfyUI 연결 확인'}
                  </button>
                  {test && (
                    <span className="illustration-test-result" role="status">
                      {test.ok
                        ? `연결됨, ComfyUI ${test.system.comfyuiVersion ?? '버전 미확인'}, ${test.system.os ?? ''}, ${test.devices.map((device) => device.name).join(', ')}`
                        : illustrationErrorMessage(test.code)}
                    </span>
                  )}
                </div>
              </div>
              <div className="settings-subblock">
                <p className="settings-subblock-title">{'생성 옵션'}</p>
                <div className="settings-field-grid">
                  {selectorField(
                    '프롬프트 모델',
                    draft.comfyui.promptModel,
                    library.models,
                    (ref) =>
                      change({
                        ...draft,
                        comfyui: { ...draft.comfyui, promptModel: ref },
                      }),
                    '모델 미지정'
                  )}
                  {numberGridField(
                    '시간 제한 (초)',
                    draft.comfyui.timeoutMs / 1000,
                    10,
                    1800,
                    (value) =>
                      change({
                        ...draft,
                        comfyui: {
                          ...draft.comfyui,
                          timeoutMs: Math.round(value * 1000),
                        },
                      }),
                    1,
                    '10~1,800초'
                  )}
                </div>
              </div>
            </fieldset>
          </details>
          <details
            className="settings-disclosure-panel illustration-environment-disclosure"
            data-generator="novelai"
            open={activeGenerator === 'novelai'}
          >
            <summary>
              <ChevronRight size={16} className="settings-disclosure-chevron" aria-hidden="true" />
              <span
                className="illustration-generator-dot"
                data-generator="novelai"
                aria-hidden="true"
              />
              <span>{'NovelAI 생성 환경'}</span>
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
                    <strong>{'Persistent API 토큰'}</strong>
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
                        draft.novelaiTokenConfigured && token !== null
                          ? '저장된 토큰 있음'
                          : 'pst-…'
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
                    {novelaiTesting ? '연결 확인 중…' : 'NovelAI 연결과 잔여량 확인'}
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
                {novelaiTest &&
                  (novelaiTest.ok ? (
                    <NovelAIStatusPanel account={novelaiTest} />
                  ) : (
                    <p className="error novelai-test-error full" role="alert">
                      {illustrationErrorMessage(novelaiTest.code)}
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
                      <option value="nai-diffusion-5-full" />
                      <option value="nai-diffusion-5-full-medium" />
                      <option value="nai-diffusion-5-curated" />
                      <option value="nai-diffusion-4-5-full" />
                      <option value="nai-diffusion-4-5-curated" />
                    </datalist>
                  </label>
                  {selectorField(
                    '프롬프트 모델',
                    draft.novelai.promptModel,
                    library.models,
                    (ref) => novelai({ promptModel: ref })
                  )}
                </div>
                {novelAISupportsMediumEffort(draft.novelai.model) && (
                  <div className="settings-row">
                    <span className="settings-row-copy">
                      <strong>{'V5 노력도 (Effort)'}</strong>
                      <small>
                        {novelAIIsMediumEffort(draft.novelai)
                          ? 'Medium Effort는 14스텝, k_euler_ancestral, 기본 품질과 네거티브로 빠르게 생성해요.'
                          : 'High Effort는 아래 스텝, CFG 리스케일, Variety+ 설정을 모두 적용해요.'}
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
                      onChange={(event) =>
                        novelai({ sampler: event.target.value as NovelAISampler })
                      }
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
                    <strong>{'품질 태그 자동 추가'}</strong>
                    <small>
                      {
                        '끄면 NovelAI 기본 품질 태그 대신 프리셋의 고정 긍정 프롬프트가 화풍을 온전히 제어해요.'
                      }
                    </small>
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
                    <small>
                      {
                        '초반 노이즈 구간에서 CFG를 생략해 구도와 표정 변화를 넓혀요 (Medium Effort에서는 자동 해제).'
                      }
                    </small>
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
                    <strong>{'캐릭터 참조'}</strong>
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
                            <option value="character&style">
                              {'캐릭터 + 화풍 (character&style)'}
                            </option>
                          </select>
                        </label>
                        <label className="settings-field-cell">
                          <span className="settings-field-label">{'다인물 참조 우선순위'}</span>
                          <select
                            aria-label={'다인물 참조 우선순위'}
                            value={draft.novelai.referenceSelection}
                            onChange={(event) =>
                              novelai({
                                referenceSelection: event.target
                                  .value as NovelAIReferenceSelectionPolicy,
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
                          novelAIIsV5CharacterReferenceModel(draft.novelai.model.trim())
                            ? '0~5'
                            : '0~1'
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
                            <small>
                              {
                                '켜면 캐릭터 참조 이미지의 기본 복장을 우선 따라가요 (character_mainoutfit / character&style).'
                              }
                            </small>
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
                <small className="illustration-env-note">
                  {
                    'NovelAI는 연결 전 실패나 일시 혼잡(429)에만 자동 재시도를 적용해요. 전송 뒤 시간 초과나 5xx 오류는 중복 Anlas 차감을 막기 위해 자동 재시도하지 않아요.'
                  }
                </small>
              </div>
            </fieldset>
          </details>
        </div>
        <div
          className={`form-actions settings-save-actions settings-sticky-bar full${!dirty && !conflict ? ' is-clean' : ''}`}
        >
          {dirty && (
            <span className="settings-sticky-status">{'저장하지 않은 변경이 있어요.'}</span>
          )}
          {(dirty || conflict) && (
            <button
              type="button"
              className="secondary"
              aria-busy={operation === 'reload'}
              onClick={() => (dirty ? setConfirmReload(true) : void reload())}
            >
              <RefreshIcon size={18} aria-hidden="true" />
              {'저장된 설정 다시 불러오기'}
            </button>
          )}
          <SaveButton
            type="button"
            label={'삽화 설정 저장'}
            aria-busy={operation === 'save'}
            disabled={!dirty || !valid}
            onClick={save}
          />
        </div>
      </fieldset>
      <SaveConflictDialog
        open={saveConflict}
        title={'삽화 설정 저장본 확인'}
        onClose={() => setSaveConflict(false)}
        readSaved={async () => {
          const value = await api<IllustrationSettingsView>('/illustration-settings');
          return () => [
            { label: '장면당 최대 삽화 수', value: String(value.maxPerSource) },
            {
              label: '자동 생성 컷 수',
              value: value.automaticCountMode === 'auto' ? '내용에 맞게 선택' : '고정 상한',
            },
            { label: '최소 컷 수', value: String(value.automaticMinTargets) },
            { label: '자동으로 고를 최대 컷 수', value: String(value.automaticMaxTargets) },
            { label: '자동 재시도 횟수', value: String(value.maxAutoRetries) },
            { label: 'ComfyUI 주소', value: value.comfyui.baseUrl },
          ];
        }}
      />
      <Dialog
        open={confirmReload}
        title={'삽화 설정 다시 불러오기'}
        variant="confirmation"
        role="alertdialog"
        onClose={() => {
          if (!busy) setConfirmReload(false);
        }}
      >
        <p>{'저장된 설정을 불러오면 현재 초안이 사라져요.'}</p>
        {loadError && <NoticeBanner tone="error">{loadError}</NoticeBanner>}
        <DraftDiscardActions
          open={confirmReload}
          disabled={busy}
          onContinue={() => setConfirmReload(false)}
          onDiscard={reload}
          discardLabel={'초안 버리고 불러오기'}
        />
      </Dialog>
      {conflict && dirty ? (
        <NoticeBanner tone="error">{'설정이 바뀌었어요. 최신 설정을 불러와 주세요.'}</NoticeBanner>
      ) : saveError ? (
        <NoticeBanner tone="error">{saveError}</NoticeBanner>
      ) : null}
      <TransientNotice content={message} />
      {loadError && !confirmReload && (
        <NoticeBanner
          tone="error"
          actions={
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => (dirty ? setConfirmReload(true) : void reload())}
            >
              {'다시 시도'}
            </button>
          }
        >
          {loadError}
        </NoticeBanner>
      )}
    </section>
  );
}

const illustrationSections = ['presets', 'environment'] as const;
export function IllustrationSettingsEditor({
  library,
  scope,
  onDirtyChange,
  onSaveHandlerChange,
}: {
  library: Library;
  scope: IllustrationPresetScope;
  onDirtyChange: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
}) {
  const [activeGenerator, setActiveGenerator] = useState<IllustrationPresetGenerator>('codex');
  const [environment, setEnvironment] = useState<IllustrationSettingsView | null>(null);
  const [presetsDirty, setPresetsDirty] = useState(false);
  const [environmentDirty, setEnvironmentDirty] = useState(false);
  const group = useSettingsSaveGroup(illustrationSections);
  useEffect(() => {
    onDirtyChange(presetsDirty || environmentDirty);
  }, [presetsDirty, environmentDirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  useSettingsSaveHandler(onSaveHandlerChange, () =>
    group.save({ presets: presetsDirty, environment: environmentDirty })
  );
  return (
    <>
      <IllustrationPresetSettings
        library={library}
        environment={environment}
        scope={scope}
        onGeneratorChange={setActiveGenerator}
        onDirtyChange={setPresetsDirty}
        onSaveHandlerChange={group.registrations.presets}
      />
      <IllustrationEnvironmentEditor
        library={library}
        onSavedChange={setEnvironment}
        activeGenerator={activeGenerator}
        onDirtyChange={setEnvironmentDirty}
        onSaveHandlerChange={group.registrations.environment}
      />
    </>
  );
}
