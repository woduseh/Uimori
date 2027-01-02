import { settingFields, SettingLabel, type SettingName } from '../settings/setting-fields.js';
import { illustrationEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toUiMessage } from '../../lib/api-errors.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { IllustrationPresetSettings } from './IllustrationPresetSettings.js';
import type {
  IllustrationPresetScope,
  IllustrationPresetGenerator,
} from '../../../core/illustration-presets.js';
import {
  useSettingsSaveHandler,
  useSettingsSaveGroup,
  type SettingsSaveRegistration,
} from '../settings/useSettingsSaveHandler.js';
import { ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useId, useState } from 'react';
import { RefreshIcon } from '../../ui/ui-icons.js';
import type { Library, ModelRef } from '../../../core/product.js';
import type { IllustrationSettingsView } from '../../../core/illustration.js';
import type { SettingScope } from '../settings/settings-categories.js';
import { ComfyUiEnvironmentSection, type ComfyUiTestResult } from './ComfyUiEnvironmentSection.js';
import {
  NovelAIEnvironmentSection,
  validNovelAISettings,
  type TokenChange,
} from './NovelAIEnvironmentSection.js';
import { ILLUSTRATION_MAX_PER_SOURCE } from '../../../core/illustration-cuts.js';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { Switch } from '../../ui/BooleanControls.js';
import { Dialog } from '../../ui/Dialog.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { useModelSelection } from '../providers/model-selection.js';
import { modelOptionLabel } from '../../lib/model-labels.js';
import { useTestMode } from '../../lib/useTestMode.js';
import {
  fetchNovelAiSubscription,
  type NovelAISubscriptionResult,
} from './novelai-subscription.js';
import { useAction } from '../../lib/useAction.js';
import '../../ui/settings-actions.css';
import '../../ui/settings-layout.css';
import './illustrations.css';

type Draft = IllustrationSettingsView;

const numberGridField = (
  label: string,
  value: number,
  min: number,
  max: number,
  onChange: (value: number) => void,
  step = 1,
  hint?: string,
  setting?: SettingName
) => (
  <label className="settings-field-cell">
    <span className="settings-field-label">
      <span data-setting={setting}>{label}</span>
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

export type EnvironmentSectionProps = {
  draft: Draft;
  activeGenerator: IllustrationPresetGenerator;
  change: (next: Draft) => void;
  numberGridField: typeof numberGridField;
};

const validCutLimit = (value: number) =>
  Number.isInteger(value) && value >= 1 && value <= ILLUSTRATION_MAX_PER_SOURCE;
const clampToCutLimit = (count: number, limit: number) =>
  validCutLimit(limit) ? Math.min(count, limit) : count;

function IllustrationEnvironmentEditor({
  library,
  activeGenerator,
  onDirtyChange,
  onSaveHandlerChange,
  onSavedChange,
  onOpenModels,
  onOpenAgents,
}: {
  library: Library;
  activeGenerator: IllustrationPresetGenerator;
  onDirtyChange: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  onSavedChange: (settings: IllustrationSettingsView) => void;
  onOpenModels?: () => void;
  onOpenAgents?: () => void;
}) {
  const queryClient = useQueryClient();
  const [token, setToken] = useState<TokenChange>(undefined);
  const [draftNovelaiTest, setDraftNovelaiTest] = useState<NovelAISubscriptionResult | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [dirty, setDirty] = useState(false);
  const [confirmReload, setConfirmReload] = useState(false);
  const [operationKind, setOperationKind] = useState<'save' | 'reload'>('save');
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [test, setTest] = useState<ComfyUiTestResult | null>(null);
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
      callEndpoint(
        illustrationEndpoints.readSettings,
        undefined,
        signal
      ) as unknown as Promise<IllustrationSettingsView>,
  });
  const savedNovelaiQuery = useQuery<NovelAISubscriptionResult>({
    queryKey: queryKeys.novelaiSubscription,
    queryFn: ({ signal }) => fetchNovelAiSubscription(signal),
    enabled: false,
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
  const tokenDescription = useId();
  const referenceDescription = useId();
  const refusalFallbackId = useId();
  const refusalFallbackDescription = useId();
  const splitModelId = useId();
  const splitModelDescription = useId();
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
          <option value={selected.id} disabled>
            {(() => {
              const saved = library.models.find((item) => item.id === selected.id);
              return saved ? `${saved.title} (사용 불가)` : '사용할 수 없는 모델';
            })()}
          </option>
        )}
        {(() => {
          const visibleModels = models.filter(
            (item) => canSelect(item) || item.id === selected?.id
          );
          return visibleModels.map((item) => {
            const enabled = canSelect(item);
            return (
              <option key={item.id} value={item.id} disabled={!enabled}>
                {modelOptionLabel(item, library, {
                  includeAsync: false,
                  unavailable: !enabled,
                  candidates: visibleModels,
                })}
              </option>
            );
          });
        })()}
      </select>
    </label>
  );
  // Fixed plans omit minTargets. Preserve that contract until the user edits the range.
  const minimum = draft.automaticCountMode === 'fixed' ? 0 : draft.automaticMinTargets;
  const validAutomaticRange =
    validCutLimit(draft.automaticMaxTargets) &&
    (draft.automaticMaxTargets <= draft.maxPerSource ||
      draft.automaticMaxTargets === saved?.automaticMaxTargets) &&
    Number.isInteger(draft.automaticMinTargets) &&
    draft.automaticMinTargets >= 0 &&
    draft.automaticMinTargets <= draft.automaticMaxTargets;
  const valid =
    validCutLimit(draft.maxPerSource) &&
    validAutomaticRange &&
    Number.isInteger(draft.maxAutoRetries) &&
    draft.maxAutoRetries >= 0 &&
    draft.maxAutoRetries <= 5 &&
    Number.isInteger(draft.comfyui.timeoutMs) &&
    draft.comfyui.timeoutMs >= 10_000 &&
    Number.isInteger(draft.comfyui.pollIntervalMs) &&
    draft.comfyui.pollIntervalMs >= 250 &&
    validNovelAISettings(draft.novelai);
  const save = async () => {
    if (envAction.isRunning() || !valid) return false;
    if (!dirty) return true;
    setOperationKind('save');
    const { revision, ...body } = draft;
    const ok = await envAction.run(
      async () => {
        setMessage(null);
        const accepted = (await callEndpoint(illustrationEndpoints.updateSettings, {
          ...body,
          novelai: { ...body.novelai, model: body.novelai.model.trim() },
          ...(token === undefined
            ? {}
            : { expectedRevision: revision, novelaiToken: token === null ? null : token.trim() }),
        })) as unknown as IllustrationSettingsView;
        setSaved(accepted);
        setDraft(structuredClone(accepted));
        if (token !== undefined) {
          if (token !== null && draftNovelaiTest?.ok) {
            queryClient.setQueryData(queryKeys.novelaiSubscription, draftNovelaiTest);
          } else {
            queryClient.removeQueries({ queryKey: queryKeys.novelaiSubscription });
          }
          setDraftNovelaiTest(null);
        }
        setToken(undefined);
        setDirty(false);
        setMessage('삽화 설정을 저장했어요. 이후 예약하는 삽화 작업부터 적용해요.');
        return true;
      },
      { formatError: (caught) => toUiMessage(caught) }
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
            callEndpoint(
              illustrationEndpoints.readSettings,
              undefined,
              signal
            ) as unknown as Promise<IllustrationSettingsView>,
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
          (await callEndpoint(illustrationEndpoints.testComfyUi, {
            baseUrl: draft.comfyui.baseUrl,
            authorizationEnv: draft.comfyui.authorizationEnv,
          })) as unknown as ComfyUiTestResult
        );
      } catch {
        setTest({ ok: false, code: 'COMFYUI_UNREACHABLE' });
      }
    });
  };
  const runNovelaiTest = async () => {
    await novelaiTestAction.run(async () => {
      const draftToken = typeof token === 'string' && token.trim() ? token.trim() : undefined;
      if (draftToken) {
        setDraftNovelaiTest(null);
        setDraftNovelaiTest(await fetchNovelAiSubscription(undefined, draftToken));
        return;
      }
      const result = await fetchNovelAiSubscription();
      queryClient.setQueryData(queryKeys.novelaiSubscription, result);
    });
  };
  const changeToken = (next: TokenChange) => {
    setToken(next);
    setDirty(
      next !== undefined || (saved !== null && JSON.stringify(draft) !== JSON.stringify(saved))
    );
    setMessage(null);
    setDraftNovelaiTest(null);
  };
  const usingDraftToken = typeof token === 'string' && token.trim().length > 0;
  const shownNovelaiTest =
    token === null
      ? null
      : usingDraftToken
        ? draftNovelaiTest
        : draft.novelaiTokenConfigured
          ? (savedNovelaiQuery.data ?? null)
          : null;
  const codexModelTitle =
    codexModels.find((item) => item.id === draft.codex.model?.id)?.title ?? null;
  const resolvedPromptModelRef = draft.promptModel;
  const resolvedPromptModel = library.models.find((item) => item.id === resolvedPromptModelRef?.id);
  const promptModelSelectable = !!resolvedPromptModel && canSelect(resolvedPromptModel);
  const promptModelSummary = resolvedPromptModel
    ? promptModelSelectable
      ? resolvedPromptModel.title
      : `${resolvedPromptModel.title} (사용 불가)`
    : resolvedPromptModelRef
      ? '선택한 모델 확인 필요'
      : '미지정';
  const refusalFallbackSameAsPrompt =
    !!draft.refusalFallbackModel &&
    !!resolvedPromptModelRef &&
    draft.refusalFallbackModel.id === resolvedPromptModelRef.id;
  const splitFallbackSameAsPrompt =
    !!draft.storyboardFallbackModel &&
    !!resolvedPromptModelRef &&
    draft.storyboardFallbackModel.id === resolvedPromptModelRef.id;

  return (
    <section
      aria-label={'삽화 설정'}
      className="settings-section settings-group illustration-settings illustration-environment"
    >
      <header className="illustration-env-heading">
        <div>
          <h3>{'생성 환경'}</h3>
        </div>
      </header>
      <fieldset disabled={busy} className="illustration-environment-fields">
        <div className="settings-group-body illustration-automatic-settings">
          <div className="settings-row">
            <span className="settings-row-copy">
              <strong>{'삽화 프롬프트 모델'}</strong>
              <small>{`${promptModelSummary} (Codex, ComfyUI, NovelAI 공통 적용)`}</small>
            </span>
            {onOpenModels && (
              <span className="settings-row-control">
                <button type="button" className="secondary" onClick={onOpenModels}>
                  {promptModelSelectable ? '역할별 모델에서 변경' : '역할별 모델에서 선택'}
                </button>
              </span>
            )}
          </div>
          <div className="settings-row">
            <span className="settings-row-copy">
              <label htmlFor={refusalFallbackId}>
                <strong>{'거절 시 대체 모델 (선택)'}</strong>
              </label>
              <small id={refusalFallbackDescription}>
                {
                  '스토리보드 기획이나 프롬프트 작성이 거절로 실패했을 때 이 모델로 1회 다시 시도해요.'
                }
              </small>
              {refusalFallbackSameAsPrompt && (
                <small className="settings-row-danger-hint">
                  {'현재 삽화 프롬프트 모델과 같아요. 거절 시 우회하려면 다른 모델을 선택하세요.'}
                </small>
              )}
            </span>
            <span className="settings-row-control">
              <select
                id={refusalFallbackId}
                aria-describedby={refusalFallbackDescription}
                value={draft.refusalFallbackModel?.id ?? ''}
                onChange={(event) =>
                  change({
                    ...draft,
                    refusalFallbackModel: event.target.value ? { id: event.target.value } : null,
                  })
                }
              >
                <option value="">{'사용 안 함'}</option>
                {draft.refusalFallbackModel &&
                  !library.models.some((item) => item.id === draft.refusalFallbackModel?.id) && (
                    <option value={draft.refusalFallbackModel.id} disabled>
                      {'사용할 수 없는 모델'}
                    </option>
                  )}
                {library.models
                  .filter((item) => canSelect(item) || item.id === draft.refusalFallbackModel?.id)
                  .map((item) => {
                    const enabled = canSelect(item);
                    const detail = enabled
                      ? library.connections.find(
                          (connection) => connection.id === item.connectionId
                        )?.title
                      : '모델 또는 프로바이더 비활성';
                    return (
                      <option key={item.id} value={item.id} disabled={!enabled}>
                        {item.title}
                        {detail && detail !== item.title ? ` (${detail})` : ''}
                      </option>
                    );
                  })}
              </select>
            </span>
          </div>
          <div className="settings-row">
            <span className="settings-row-copy">
              <label htmlFor={splitModelId}>
                <strong>{'장면 분할 보조 모델 (선택)'}</strong>
              </label>
              <small id={splitModelDescription}>
                {
                  '스토리보드가 중단됐을 때 남은 문단만 골라요. 비우면 삽화 프롬프트 모델을 저강도(LOW)로 써요.'
                }
              </small>
              {splitFallbackSameAsPrompt && (
                <small className="settings-row-danger-hint">
                  {
                    '현재 삽화 프롬프트 모델과 같아요. 비워둔 상태(자동 경량화)와 동일하게 동작해요.'
                  }
                </small>
              )}
            </span>
            <span className="settings-row-control">
              <select
                id={splitModelId}
                aria-describedby={splitModelDescription}
                value={draft.storyboardFallbackModel?.id ?? ''}
                onChange={(event) =>
                  change({
                    ...draft,
                    storyboardFallbackModel: event.target.value ? { id: event.target.value } : null,
                  })
                }
              >
                <option value="">{'프롬프트 모델 사용 (자동 경량화)'}</option>
                {draft.storyboardFallbackModel &&
                  !library.models.some((item) => item.id === draft.storyboardFallbackModel?.id) && (
                    <option value={draft.storyboardFallbackModel.id}>
                      {'사용할 수 없는 모델'}
                    </option>
                  )}
                {library.models
                  .filter(
                    (item) => canSelect(item) || item.id === draft.storyboardFallbackModel?.id
                  )
                  .map((item) => {
                    const enabled = canSelect(item);
                    const detail = enabled
                      ? library.connections.find(
                          (connection) => connection.id === item.connectionId
                        )?.title
                      : '모델 또는 프로바이더 비활성';
                    return (
                      <option key={item.id} value={item.id} disabled={!enabled}>
                        {item.title}
                        {detail && detail !== item.title ? ` (${detail})` : ''}
                      </option>
                    );
                  })}
              </select>
            </span>
          </div>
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
              <SettingLabel name="autoImage" />
              {draft.automatic && draft.automaticCountMode === 'fixed' && (
                <small>
                  {
                    '기존 설정에서는 최대 컷 수만 적용해요. 최소 또는 최대 컷 수를 바꾸면 새 범위를 적용해요.'
                  }
                </small>
              )}
            </span>
            <span className="settings-row-control">
              <Switch
                aria-label={'응답 완료 후 자동 삽화 생성'}
                checked={draft.automatic}
                onChange={(event) => {
                  const automatic = event.target.checked;
                  if (automatic || validAutomaticRange || !saved) {
                    change({ ...draft, automatic });
                    return;
                  }
                  // An incomplete range cannot be fixed while its inputs are hidden.
                  change({
                    ...draft,
                    automatic,
                    automaticCountMode: saved.automaticCountMode,
                    automaticMinTargets: clampToCutLimit(
                      saved.automaticMinTargets,
                      draft.maxPerSource
                    ),
                    automaticMaxTargets: clampToCutLimit(
                      saved.automaticMaxTargets,
                      draft.maxPerSource
                    ),
                  });
                }}
              />
            </span>
          </label>
          {draft.automatic && (
            <div className="settings-field-grid">
              {numberGridField(
                settingFields.minCuts[0],
                minimum,
                0,
                draft.automaticMaxTargets,
                (value) =>
                  change({ ...draft, automaticCountMode: 'auto', automaticMinTargets: value }),
                1,
                `0~${draft.automaticMaxTargets}컷`,
                'minCuts'
              )}
              {numberGridField(
                settingFields.maxCuts[0],
                draft.automaticMaxTargets,
                1,
                draft.maxPerSource,
                (value) =>
                  change({
                    ...draft,
                    automaticCountMode: 'auto',
                    automaticMaxTargets: value,
                    automaticMinTargets: clampToCutLimit(minimum, value),
                  }),
                1,
                `1~${draft.maxPerSource}컷`,
                'maxCuts'
              )}
            </div>
          )}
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
              <SettingLabel name="codexImage" as="span" />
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
                </div>
              </div>
              <div className="settings-subblock">
                <p className="settings-subblock-title">{'프롬프트와 참조'}</p>
                <label className="settings-row settings-row-toggle">
                  <span className="settings-row-copy">
                    <SettingLabel name="refine" />
                  </span>
                  <span className="settings-row-control">
                    <Switch
                      aria-label={'그림 프롬프트 다듬기'}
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
                    <SettingLabel name="references" />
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

          <ComfyUiEnvironmentSection
            draft={draft}
            activeGenerator={activeGenerator}
            change={change}
            numberGridField={numberGridField}
            testing={testing}
            test={test}
            runTest={runTest}
          />
          <NovelAIEnvironmentSection
            draft={draft}
            activeGenerator={activeGenerator}
            change={change}
            numberGridField={numberGridField}
            token={token}
            changeToken={changeToken}
            tokenDescription={tokenDescription}
            referenceDescription={referenceDescription}
            novelaiTesting={novelaiTesting}
            runNovelaiTest={runNovelaiTest}
            shownNovelaiTest={shownNovelaiTest}
            onOpenAgents={!usingDraftToken ? onOpenAgents : undefined}
          />
        </div>
        <div
          className={`form-actions settings-save-actions settings-sticky-bar full${!dirty ? ' is-clean' : ''}`}
        >
          {dirty && (
            <span className="settings-sticky-status">{'저장하지 않은 변경이 있어요.'}</span>
          )}
          {dirty && (
            <button
              type="button"
              className="secondary"
              aria-busy={operation === 'reload'}
              onClick={() => setConfirmReload(true)}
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
      {saveError && <NoticeBanner tone="error">{saveError}</NoticeBanner>}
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
  initialScope,
  onDirtyChange,
  onSaveHandlerChange,
  onOpenModels,
  onOpenAgents,
}: {
  library: Library;
  scope: IllustrationPresetScope;
  initialScope?: SettingScope;
  onDirtyChange: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  onOpenModels?: () => void;
  onOpenAgents?: () => void;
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
        initialScope={initialScope}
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
        onOpenModels={onOpenModels}
        onOpenAgents={onOpenAgents}
      />
    </>
  );
}
