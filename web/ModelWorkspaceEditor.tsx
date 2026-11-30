import { ChevronRight } from 'lucide-react';
import { LoadingState } from './LoadingState.js';
import { TransientNotice } from './TransientNotice.js';
import { NoticeBanner } from './NoticeBanner.js';
import { useSettingsSaveHandler, type SettingsSaveRegistration } from './useSettingsSaveHandler.js';
import { useEffect, useId, useState } from 'react';
import type { Library, ModelRef, ModelWorkspace } from '../core/product.js';
import {
  DEFAULT_HELPER_TASK_TIMEOUT_MINUTES,
  MAX_HELPER_TASK_TIMEOUT_MINUTES,
} from '../core/helper.js';
import {
  DEFAULT_JUDGMENT_SELECTION,
  OFFICIAL_JUDGMENT_MODELS,
  isJudgmentConnection,
  judgmentPriceFor,
  judgmentPriceKey,
  judgmentPriceTarget,
  type JudgmentPriceEntry,
  type JudgmentPriceTarget,
  type JudgmentSelection,
} from '../core/judgment-settings.js';
import {
  DEFAULT_SUMMARY_LENGTH,
  SUMMARY_LENGTH_VALUES,
  type SummaryLength,
} from '../core/summary-length.js';
import { promptEndpoints } from '#contracts';
import { ApiError, callEndpoint } from './api.js';
import { MAX_TRANSLATION_PREVIOUS_SCENE_TOKENS } from '../core/translation-settings.js';
import { SaveConflictDialog } from './SaveConflictDialog.js';
import { usePromptWorkspace } from './usePromptWorkspace.js';
import { useModelSelection } from './model-selection.js';
import { EditIcon, RefreshIcon, SettingsIcon } from './ui-icons.js';
import { IconButton } from './IconButton.js';
import { SaveButton } from './SaveButton.js';
import { Switch } from './BooleanControls.js';
import { Dialog } from './Dialog.js';
import { DraftDiscardActions } from './DraftDiscardActions.js';
import { JudgmentPricingEditor, judgmentPricingPayload } from './ModelPricingEditor.js';
import { pricingDraft, type ModelDraft } from './provider-model-draft.js';
import { useAction } from './useAction.js';
import './settings-actions.css';

type PriceDraft = { target: JudgmentPriceTarget; draft: ModelDraft['pricing'] };
type EditableWorkspace = ModelWorkspace & { judgmentPriceDrafts: Record<string, PriceDraft> };
const editable = (workspace: ModelWorkspace): EditableWorkspace => ({
  ...workspace,
  judgmentPriceDrafts: Object.fromEntries(
    (workspace.judgmentPricing ?? []).map(({ pricing, ...target }) => [
      judgmentPriceKey(target),
      { target, draft: pricingDraft(pricing) },
    ])
  ),
});
function judgmentPricesPayload(
  workspace: EditableWorkspace,
  currentKey: string
): JudgmentPriceEntry[] | null {
  const entries: JudgmentPriceEntry[] = [];
  for (const [key, { target, draft }] of Object.entries(workspace.judgmentPriceDrafts)) {
    const payload = judgmentPricingPayload(target.provider, draft);
    const pricing =
      payload === null ? judgmentPriceFor(workspace.judgmentPricing, target) : payload.pricing;
    if (payload === null && key === currentKey) return null;
    if (pricing) entries.push({ ...target, pricing });
  }
  return entries;
}

const judgmentProviderNames: Record<string, string> = {
  typesafe: 'TypeSafe AI / JEV',
  openai: 'OpenAI Decisions',
  gemini: 'Gemini Decisions',
};

export function ModelWorkspaceEditor({
  library,
  onDirtyChange,
  onSaveHandlerChange,
  onManage,
  onEditModel,
}: {
  library: Library;
  onDirtyChange: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  onManage: () => void;
  onEditModel: (id: string) => void;
}) {
  const { workspace, error, refresh } = usePromptWorkspace();
  const id = useId();
  const [draft, setDraft] = useState<EditableWorkspace | null>(null);
  const [dirty, setDirty] = useState(false);
  const [judgmentEdited, setJudgmentEdited] = useState(false);
  const [operationKind, setOperationKind] = useState<'save' | 'reload'>('save');
  const workspaceAction = useAction();
  const busy = workspaceAction.busy;
  const operation = busy ? operationKind : null;
  const saveError = workspaceAction.error;
  const [message, setMessage] = useState<string | null>(null);
  const [saveConflict, setSaveConflict] = useState(false);
  const [confirmReload, setConfirmReload] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const { canSelect, choices } = useModelSelection(library.models, library.connections);
  useEffect(() => {
    if (workspace && !dirty && !busy)
      setDraft((current) =>
        current && current.revision > workspace.revision
          ? current
          : editable({
              revision: workspace.revision,
              judgment: workspace.judgment ?? DEFAULT_JUDGMENT_SELECTION,
              judgmentPricing: workspace.judgmentPricing ?? [],
              summaryLength: workspace.summaryLength ?? DEFAULT_SUMMARY_LENGTH,
              titleModel: workspace.titleModel ?? null,
              helperModel: workspace.helperModel ?? null,
              helperTaskTimeoutMinutes: workspace.helperTaskTimeoutMinutes,
              contextModel: workspace.contextModel ?? null,
              scriptModel: workspace.scriptModel ?? null,
              routes: workspace.modelRoutes,
              mainJudgmentEnabled: workspace.mainJudgmentEnabled === true,
              mainJudgmentThreshold: workspace.mainJudgmentThreshold ?? 0.9,
              translationPolicy: workspace.translationPolicy,
            })
      );
  }, [workspace, dirty, busy]);
  useEffect(() => {
    onDirtyChange(dirty || busy);
  }, [dirty, busy, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  useSettingsSaveHandler(onSaveHandlerChange, async () => (!draft ? false : save()));
  if (!draft)
    return (
      <LoadingState
        presentation="region"
        loading={!error}
        error={error}
        label={'역할별 모델 설정을 불러오는 중이에요…'}
        onRetry={() => void refresh()}
      />
    );
  const conflict = !!workspace && workspace.revision > draft.revision;
  const judgment = draft.judgment ?? DEFAULT_JUDGMENT_SELECTION;
  const priceTarget = judgmentPriceTarget(judgment);
  const priceKey = judgmentPriceKey(priceTarget);
  const judgmentPrices = judgmentPricesPayload(draft, priceKey);
  const compatible =
    judgment.provider === 'openai-compatible' || judgment.provider === 'typesafe-compatible';
  const judgmentConnections =
    judgment.provider === 'typesafe'
      ? []
      : library.connections.filter((connection) =>
          isJudgmentConnection(judgment.provider, connection)
        );
  const judgmentConnection =
    judgment.provider === 'typesafe'
      ? undefined
      : judgmentConnections.find((connection) => connection.id === judgment.connectionId);
  const helperTaskTimeoutMinutes =
    draft.helperTaskTimeoutMinutes ?? DEFAULT_HELPER_TASK_TIMEOUT_MINUTES;
  const invalidHelperTaskTimeout =
    !Number.isInteger(helperTaskTimeoutMinutes) ||
    helperTaskTimeoutMinutes < 1 ||
    helperTaskTimeoutMinutes > MAX_HELPER_TASK_TIMEOUT_MINUTES;
  const previousSceneTokens = draft.translationPolicy.previousSceneTokens;
  const invalidPreviousSceneTokens =
    previousSceneTokens !== undefined &&
    (!Number.isInteger(previousSceneTokens) ||
      previousSceneTokens < 0 ||
      previousSceneTokens > MAX_TRANSLATION_PREVIOUS_SCENE_TOKENS);
  const retryProviderRefusal =
    draft.translationPolicy.retryProviderRefusal ??
    draft.translationPolicy.judgment.enabled !== false;
  const translationJudgmentEnabled = draft.translationPolicy.judgment.enabled !== false;
  const invalidMainThreshold =
    !Number.isFinite(draft.mainJudgmentThreshold) ||
    (draft.mainJudgmentThreshold ?? 0.9) <= 0.5 ||
    (draft.mainJudgmentThreshold ?? 0.9) > 1;
  const invalidTranslationThreshold =
    !Number.isFinite(draft.translationPolicy.judgment.threshold) ||
    draft.translationPolicy.judgment.threshold <= 0.5 ||
    draft.translationPolicy.judgment.threshold > 1;
  const invalidMaxCalls =
    !Number.isInteger(draft.translationPolicy.maxCalls) ||
    draft.translationPolicy.maxCalls < 2 ||
    draft.translationPolicy.maxCalls > 64;
  const invalidRetries =
    !Number.isInteger(draft.translationPolicy.maxRetries) ||
    draft.translationPolicy.maxRetries < 0 ||
    draft.translationPolicy.maxRetries > 5;
  const invalid =
    invalidHelperTaskTimeout ||
    invalidPreviousSceneTokens ||
    judgmentPrices === null ||
    (judgmentEdited &&
      judgment.provider !== 'typesafe' &&
      (!judgmentConnection || !judgment.modelId.trim())) ||
    invalidMainThreshold ||
    invalidRetries ||
    invalidMaxCalls ||
    invalidTranslationThreshold;
  async function save() {
    if (!draft || workspaceAction.isRunning() || invalid) return false;
    if (conflict) {
      setSaveConflict(true);
      return false;
    }
    if (!dirty) return true;
    setOperationKind('save');
    const ok = await workspaceAction.run(
      async () => {
        setMessage(null);
        const accepted = await callEndpoint(promptEndpoints.updateModelWorkspace, {
          expectedRevision: draft.revision,
          routes: draft.routes,
          judgment,
          judgmentPricing: judgmentPrices ?? [],
          mainJudgmentEnabled: draft.mainJudgmentEnabled === true,
          mainJudgmentThreshold: draft.mainJudgmentThreshold,
          titleModel: draft.titleModel ?? null,
          helperModel: draft.helperModel ?? null,
          helperTaskTimeoutMinutes,
          contextModel: draft.contextModel ?? null,
          summaryLength: draft.summaryLength ?? DEFAULT_SUMMARY_LENGTH,
          scriptModel: draft.scriptModel ?? null,
          translationPolicy: draft.translationPolicy,
        });
        setDraft(editable(accepted as ModelWorkspace));
        setJudgmentEdited(false);
        setDirty(false);
        setMessage('역할별 모델 설정을 저장했어요.');
        void refresh();
        return true;
      },
      {
        onError: (_shown, caught) => {
          if (caught instanceof ApiError && caught.status === 409) setSaveConflict(true);
        },
      }
    );
    return ok === true;
  }
  function change(next: EditableWorkspace) {
    setDraft(next);
    setDirty(true);
    setMessage(null);
  }
  function changeJudgment(next: JudgmentSelection) {
    if (!draft) return;
    setJudgmentEdited(true);
    change({ ...draft, judgment: next });
  }
  async function reload() {
    if (workspaceAction.isRunning()) return;
    setOperationKind('reload');
    await workspaceAction.run(async () => {
      setReloadError(null);
      try {
        const accepted = (await callEndpoint(promptEndpoints.readModelWorkspace)) as ModelWorkspace;
        setDraft(editable(accepted));
        setJudgmentEdited(false);
        setDirty(false);
        setMessage(null);
        setConfirmReload(false);
        void refresh();
      } catch {
        setReloadError('설정을 불러오지 못했어요.');
      }
    });
  }
  const selector = (
    role: string,
    label: string,
    selected: ModelRef | null,
    onChange: (ref: ModelRef | null) => void,
    hint?: string
  ) => {
    const model = library.models.find((item) => item.id === selected?.id);
    const displayLabel = label;
    const fieldId = `${id}-model-${role}`;
    return (
      <div className="settings-row model-role-setting">
        <div className="settings-row-copy">
          <label htmlFor={fieldId}>{displayLabel}</label>
          {selected && (!model || !canSelect(model)) ? (
            <small role="status">
              {'이 모델은 사용할 수 없어요. 프리셋과 프로바이더 설정을 확인해 주세요.'}
            </small>
          ) : (
            hint && <small>{hint}</small>
          )}
        </div>
        <div className="settings-row-control">
          <select
            id={fieldId}
            aria-label={role === 'main' ? '본문 모델' : label}
            value={selected?.id ?? ''}
            onChange={(event) => onChange(event.target.value ? { id: event.target.value } : null)}
          >
            <option value="">{'모델 미지정'}</option>
            {selected && !model && (
              <option value={selected.id}>{'선택한 모델 (삭제됐거나 확인 필요)'}</option>
            )}
            {library.models
              .filter((item) => canSelect(item) || item.id === selected?.id)
              .map((item) => (
                <option key={item.id} value={item.id} disabled={!canSelect(item)}>
                  {item.title} (
                  {canSelect(item)
                    ? library.connections.find((connection) => connection.id === item.connectionId)
                        ?.title
                    : '모델 또는 프로바이더 비활성'}
                  )
                </option>
              ))}
          </select>
          <IconButton
            icon={EditIcon}
            label={`${displayLabel}의 선택 모델 편집`}
            title={model ? `${displayLabel}의 선택 모델 편집` : '선택한 모델이 없어요'}
            className="secondary model-role-edit"
            disabled={!model}
            onClick={() => {
              if (model) onEditModel(model.id);
            }}
          />
        </div>
      </div>
    );
  };
  const judgmentProviderName = compatible ? '호환 API' : judgmentProviderNames[judgment.provider];
  const enabledJudgments =
    Number(draft.mainJudgmentEnabled === true) + Number(translationJudgmentEnabled);
  return (
    <section aria-label={'역할별 모델 설정'} className="settings-section model-workspace-settings">
      <fieldset disabled={busy} className="control-grid model-workspace-controls">
        <fieldset className="settings-group full model-primary-settings">
          <legend>{'핵심 작업'}</legend>
          <div className="settings-group-body">
            {selector(
              'main',
              '본문 모델',
              draft.routes.main,
              (ref) => change({ ...draft, routes: { ...draft.routes, main: ref } }),
              '새 채팅에서 장면을 집필할 때 기본으로 사용해요.'
            )}
            {selector(
              'translation',
              '번역 모델',
              draft.routes.translation,
              (ref) => change({ ...draft, routes: { ...draft.routes, translation: ref } }),
              '자동 번역과 수동 번역 요청에 사용해요.'
            )}
            {choices.length === 0 && (
              <div className="settings-row model-setup-prompt">
                <div className="settings-row-copy">
                  <strong>{'사용 가능한 모델 없음'}</strong>
                  <small>{'먼저 프로바이더와 모델 프리셋을 등록해 주세요.'}</small>
                </div>
                <div className="settings-row-control">
                  <button type="button" className="secondary" onClick={onManage}>
                    <SettingsIcon size={18} aria-hidden="true" />
                    {'프로바이더와 모델'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </fieldset>
        <fieldset className="settings-group full model-primary-settings">
          <legend>{'보조 작업'}</legend>
          <div className="settings-group-body">
            {selector(
              'helper',
              '도우미 모델',
              draft.helperModel ?? null,
              (ref) => change({ ...draft, helperModel: ref }),
              '우측 도우미 패널과 자료 편집 지원에 사용해요.'
            )}
            <div className="settings-row">
              <div className="settings-row-copy">
                <label htmlFor={`${id}-helper-task-timeout`}>{'도우미 작업 제한 시간 (분)'}</label>
                {invalidHelperTaskTimeout ? (
                  <small id={`${id}-helper-task-timeout-hint`}>
                    {`1~${MAX_HELPER_TASK_TIMEOUT_MINUTES} 사이의 정수를 입력해 주세요.`}
                  </small>
                ) : (
                  <small>{`1~${MAX_HELPER_TASK_TIMEOUT_MINUTES}분`}</small>
                )}
              </div>
              <div className="settings-row-control">
                <input
                  id={`${id}-helper-task-timeout`}
                  aria-describedby={
                    invalidHelperTaskTimeout ? `${id}-helper-task-timeout-hint` : undefined
                  }
                  aria-invalid={invalidHelperTaskTimeout || undefined}
                  type="number"
                  min={1}
                  max={MAX_HELPER_TASK_TIMEOUT_MINUTES}
                  value={Number.isNaN(helperTaskTimeoutMinutes) ? '' : helperTaskTimeoutMinutes}
                  onChange={(event) =>
                    change({ ...draft, helperTaskTimeoutMinutes: event.target.valueAsNumber })
                  }
                />
              </div>
            </div>
            {selector(
              'context',
              '컨텍스트 요약 모델',
              draft.contextModel ?? null,
              (ref) => change({ ...draft, contextModel: ref }),
              '긴 대화를 장기 기억으로 압축할 때 사용해요.'
            )}
            <div className="settings-field-grid">
              {(['conversation', 'helper'] as const).map((role) => {
                const label = role === 'conversation' ? '채팅 요약 길이' : '도우미 요약 길이';
                const selected = (draft.summaryLength ?? DEFAULT_SUMMARY_LENGTH)[role];
                return (
                  <label
                    key={role}
                    className="settings-field-cell"
                    htmlFor={`${id}-summary-${role}`}
                  >
                    <span className="settings-field-label">{label}</span>
                    <select
                      id={`${id}-summary-${role}`}
                      aria-label={label}
                      value={String(selected)}
                      onChange={(event) => {
                        const value: SummaryLength =
                          event.target.value === 'auto'
                            ? 'auto'
                            : (Number(event.target.value) as Exclude<SummaryLength, 'auto'>);
                        change({
                          ...draft,
                          summaryLength: {
                            ...(draft.summaryLength ?? DEFAULT_SUMMARY_LENGTH),
                            [role]: value,
                          },
                        });
                      }}
                    >
                      {SUMMARY_LENGTH_VALUES.map((value) => (
                        <option key={value} value={value}>
                          {value === 'auto' ? '자동 (권장)' : `${value.toLocaleString('ko')}토큰`}
                        </option>
                      ))}
                    </select>
                  </label>
                );
              })}
            </div>
            {selector(
              'title',
              '채팅 제목 모델',
              draft.titleModel ?? null,
              (ref) => change({ ...draft, titleModel: ref }),
              '첫 장면 이후 채팅 제목을 자동으로 지을 때 사용해요.'
            )}
            {selector(
              'script',
              '확장 호출 모델',
              draft.scriptModel ?? null,
              (ref) => change({ ...draft, scriptModel: ref }),
              '카드 Lua 스크립트에서 호출하는 보조 요청에 사용해요.'
            )}
          </div>
        </fieldset>
        <details className="settings-disclosure-panel full model-secondary-settings task-behavior-settings">
          <summary>
            <ChevronRight size={16} className="settings-disclosure-chevron" aria-hidden="true" />
            <span>{'작업 동작'}</span>
            <span className="settings-disclosure-summary-meta">
              <span>
                {`번역 호출 한도 ${
                  Number.isFinite(draft.translationPolicy.maxCalls)
                    ? draft.translationPolicy.maxCalls
                    : '확인 필요'
                }회`}
              </span>
              <span>{`거절 감지 ${enabledJudgments}/2`}</span>
            </span>
          </summary>
          <div className="settings-group-body task-behavior-settings-body">
            <section aria-labelledby="translation-task-heading" className="settings-subblock">
              <p id="translation-task-heading" className="settings-subblock-title">
                {'번역 작업'}
              </p>
              <label className="settings-row">
                <span className="settings-row-copy">
                  <strong>{'번역 참고 범위'}</strong>
                </span>
                <span className="settings-row-control">
                  <select
                    aria-label={'번역 참고 범위'}
                    value={draft.translationPolicy.contextMode ?? 'full'}
                    onChange={(event) =>
                      change({
                        ...draft,
                        translationPolicy: {
                          ...draft.translationPolicy,
                          contextMode: event.target.value as 'full' | 'source-only',
                        },
                      })
                    }
                  >
                    <option value="full">{'관련 자료 포함'}</option>
                    <option value="source-only">{'본문과 번역 지침만'}</option>
                  </select>
                </span>
              </label>
              {(draft.translationPolicy.contextMode !== 'source-only' ||
                invalidPreviousSceneTokens) && (
                <div className="settings-row">
                  <div className="settings-row-copy">
                    <label htmlFor="translation-previous-scene-tokens">
                      {'이전 두 장면의 참고 토큰 한도'}
                    </label>
                  </div>
                  <div className="settings-row-control">
                    <input
                      id="translation-previous-scene-tokens"
                      aria-invalid={invalidPreviousSceneTokens}
                      type="number"
                      min={0}
                      max={MAX_TRANSLATION_PREVIOUS_SCENE_TOKENS}
                      step={1}
                      value={previousSceneTokens ?? ''}
                      placeholder={'제한 없음'}
                      onChange={(event) =>
                        change({
                          ...draft,
                          translationPolicy: {
                            ...draft.translationPolicy,
                            previousSceneTokens:
                              event.target.value === '' ? undefined : event.target.valueAsNumber,
                          },
                        })
                      }
                    />
                  </div>
                </div>
              )}
              <div className="settings-row">
                <div className="settings-row-copy">
                  <label htmlFor="translation-call-limit">{'번역 작업 호출 한도'}</label>
                  <small>{'2~64회'}</small>
                </div>
                <div className="settings-row-control">
                  <input
                    id="translation-call-limit"
                    aria-label={'번역 작업 호출 한도'}
                    aria-invalid={invalidMaxCalls || undefined}
                    type="number"
                    min={2}
                    max={64}
                    step={1}
                    value={
                      Number.isFinite(draft.translationPolicy.maxCalls)
                        ? draft.translationPolicy.maxCalls
                        : ''
                    }
                    onChange={(event) =>
                      change({
                        ...draft,
                        translationPolicy: {
                          ...draft.translationPolicy,
                          maxCalls: event.target.valueAsNumber,
                        },
                      })
                    }
                  />
                </div>
              </div>
            </section>
            <section aria-labelledby="refusal-settings-heading" className="settings-subblock">
              <p id="refusal-settings-heading" className="settings-subblock-title">
                {'거절 감지'}
              </p>
              <section aria-label={'본문 거절 감지'} className="refusal-role">
                <div className="settings-row settings-row-toggle">
                  <div className="settings-row-copy">
                    <strong>{'본문 거절 감지'}</strong>
                  </div>
                  <div className="settings-row-control">
                    <Switch
                      aria-label={'본문 거절 감지 사용'}
                      checked={draft.mainJudgmentEnabled === true}
                      onChange={(event) =>
                        change({ ...draft, mainJudgmentEnabled: event.target.checked })
                      }
                    />
                  </div>
                </div>
                {(draft.mainJudgmentEnabled === true || invalidMainThreshold) && (
                  <div className="settings-row">
                    <div className="settings-row-copy">
                      <label htmlFor="main-refusal-threshold">{'거절 확신 기준'}</label>
                      <small>{'0.51~1.00'}</small>
                    </div>
                    <div className="settings-row-control">
                      <input
                        id="main-refusal-threshold"
                        aria-label={'본문 거절 확신 기준'}
                        aria-invalid={invalidMainThreshold || undefined}
                        type="number"
                        min="0.51"
                        max="1"
                        step="0.01"
                        value={
                          Number.isFinite(draft.mainJudgmentThreshold)
                            ? draft.mainJudgmentThreshold
                            : ''
                        }
                        onChange={(event) =>
                          change({ ...draft, mainJudgmentThreshold: event.target.valueAsNumber })
                        }
                      />
                    </div>
                  </div>
                )}
              </section>
              <section aria-label={'번역 거절 감지'} className="refusal-role">
                <div className="settings-row settings-row-toggle">
                  <div className="settings-row-copy">
                    <strong>{'번역 거절 감지'}</strong>
                  </div>
                  <div className="settings-row-control">
                    <Switch
                      aria-label={'번역 거절 감지 사용'}
                      checked={translationJudgmentEnabled}
                      onChange={(event) =>
                        change({
                          ...draft,
                          translationPolicy: {
                            ...draft.translationPolicy,
                            retryProviderRefusal,
                            judgment: {
                              ...draft.translationPolicy.judgment,
                              enabled: event.target.checked,
                            },
                          },
                        })
                      }
                    />
                  </div>
                </div>
                {(translationJudgmentEnabled || invalidTranslationThreshold) && (
                  <div className="settings-row">
                    <div className="settings-row-copy">
                      <label htmlFor="translation-refusal-threshold">{'거절 확신 기준'}</label>
                      <small>{'0.51~1.00'}</small>
                    </div>
                    <div className="settings-row-control">
                      <input
                        id="translation-refusal-threshold"
                        aria-label={'번역 거절 확신 기준'}
                        aria-invalid={invalidTranslationThreshold || undefined}
                        type="number"
                        min="0.51"
                        max="1"
                        step="0.01"
                        value={
                          Number.isFinite(draft.translationPolicy.judgment.threshold)
                            ? draft.translationPolicy.judgment.threshold
                            : ''
                        }
                        onChange={(event) =>
                          change({
                            ...draft,
                            translationPolicy: {
                              ...draft.translationPolicy,
                              judgment: {
                                ...draft.translationPolicy.judgment,
                                threshold: event.target.valueAsNumber,
                              },
                            },
                          })
                        }
                      />
                    </div>
                  </div>
                )}
                <div className="settings-row settings-row-toggle">
                  <div className="settings-row-copy">
                    <label htmlFor="translation-provider-refusal-retry">
                      {'프로바이더가 거절하면 재시도'}
                    </label>
                  </div>
                  <div className="settings-row-control">
                    <Switch
                      id="translation-provider-refusal-retry"
                      checked={retryProviderRefusal}
                      onChange={(event) =>
                        change({
                          ...draft,
                          translationPolicy: {
                            ...draft.translationPolicy,
                            retryProviderRefusal: event.target.checked,
                          },
                        })
                      }
                    />
                  </div>
                </div>
                {(translationJudgmentEnabled || retryProviderRefusal || invalidRetries) && (
                  <div className="settings-row">
                    <div className="settings-row-copy">
                      <label htmlFor="translation-refusal-retries">{'자동 재시도 횟수'}</label>
                      <small>{'0~5회'}</small>
                    </div>
                    <div className="settings-row-control">
                      <input
                        id="translation-refusal-retries"
                        aria-label={'번역 자동 재요청 횟수'}
                        aria-invalid={invalidRetries || undefined}
                        type="number"
                        min={0}
                        max={5}
                        step={1}
                        value={
                          Number.isFinite(draft.translationPolicy.maxRetries)
                            ? draft.translationPolicy.maxRetries
                            : ''
                        }
                        onChange={(event) =>
                          change({
                            ...draft,
                            translationPolicy: {
                              ...draft.translationPolicy,
                              maxRetries: event.target.valueAsNumber,
                            },
                          })
                        }
                      />
                    </div>
                  </div>
                )}
              </section>
            </section>
          </div>
        </details>
        <details className="settings-disclosure-panel full model-secondary-settings">
          <summary>
            <ChevronRight size={16} className="settings-disclosure-chevron" aria-hidden="true" />
            <span>{'판단 프로바이더'}</span>
            <span className="settings-disclosure-summary-meta">
              <span>{judgmentProviderName}</span>
            </span>
          </summary>
          <div className="settings-group-body">
            <div className="settings-row">
              <div className="settings-row-copy">
                <label htmlFor={`${id}-judgment-provider`}>{'판단 프로바이더'}</label>
              </div>
              <div className="settings-row-control">
                <select
                  id={`${id}-judgment-provider`}
                  value={compatible ? 'compatible' : judgment.provider}
                  onChange={(event) => {
                    const provider = event.target.value;
                    if (provider === 'typesafe') changeJudgment(DEFAULT_JUDGMENT_SELECTION);
                    else if (provider === 'openai' || provider === 'gemini')
                      changeJudgment({
                        provider,
                        connectionId: '',
                        modelId: OFFICIAL_JUDGMENT_MODELS[provider],
                        images: false,
                      });
                    else
                      changeJudgment({
                        provider: 'openai-compatible',
                        connectionId: '',
                        modelId: '',
                        images: false,
                      });
                  }}
                >
                  <option value="typesafe">{judgmentProviderNames.typesafe}</option>
                  <option value="openai">{judgmentProviderNames.openai}</option>
                  <option value="gemini">{judgmentProviderNames.gemini}</option>
                  <option value="compatible">{'호환 API'}</option>
                </select>
              </div>
            </div>
            {judgment.provider !== 'typesafe' && (
              <>
                <div className="settings-row">
                  <div className="settings-row-copy">
                    <label htmlFor={`${id}-judgment-connection`}>{'연결'}</label>
                    {judgmentConnections.length === 0 && <small>{'사용 가능한 연결 없음'}</small>}
                  </div>
                  <div className="settings-row-control">
                    <select
                      id={`${id}-judgment-connection`}
                      value={judgment.connectionId}
                      onChange={(event) =>
                        changeJudgment({ ...judgment, connectionId: event.target.value })
                      }
                    >
                      <option value="">{'연결 선택'}</option>
                      {judgment.connectionId && !judgmentConnection && (
                        <option value={judgment.connectionId} disabled>
                          {'저장한 연결을 사용할 수 없음'}
                        </option>
                      )}
                      {judgmentConnections.map((connection) => (
                        <option key={connection.id} value={connection.id}>
                          {connection.title}
                        </option>
                      ))}
                    </select>
                    {judgmentConnections.length === 0 && (
                      <button type="button" className="secondary" onClick={onManage}>
                        <SettingsIcon size={18} aria-hidden="true" />
                        {'프로바이더와 모델'}
                      </button>
                    )}
                  </div>
                </div>
                {compatible && (
                  <div className="settings-row">
                    <div className="settings-row-copy">
                      <label htmlFor={`${id}-judgment-protocol`}>{'API 형식'}</label>
                    </div>
                    <div className="settings-row-control">
                      <select
                        id={`${id}-judgment-protocol`}
                        value={judgment.provider}
                        onChange={(event) =>
                          changeJudgment({
                            ...judgment,
                            provider:
                              event.target.value === 'typesafe-compatible'
                                ? 'typesafe-compatible'
                                : 'openai-compatible',
                          })
                        }
                      >
                        <option value="openai-compatible">OpenAI Decisions</option>
                        <option value="typesafe-compatible">TypeSafe System One</option>
                      </select>
                    </div>
                  </div>
                )}
                <div className="settings-row">
                  <div className="settings-row-copy">
                    <label htmlFor={`${id}-judgment-model`}>{'모델 ID'}</label>
                  </div>
                  <div className="settings-row-control">
                    <input
                      id={`${id}-judgment-model`}
                      value={judgment.modelId}
                      readOnly={!compatible}
                      maxLength={200}
                      onChange={(event) =>
                        changeJudgment({ ...judgment, modelId: event.target.value })
                      }
                    />
                  </div>
                </div>
                <div className="settings-row settings-row-toggle">
                  <div className="settings-row-copy">
                    <label htmlFor={`${id}-judgment-images`}>{'후보 이미지 전송'}</label>
                  </div>
                  <div className="settings-row-control">
                    <Switch
                      id={`${id}-judgment-images`}
                      checked={judgment.images}
                      onChange={(event) =>
                        changeJudgment({ ...judgment, images: event.target.checked })
                      }
                    />
                  </div>
                </div>
              </>
            )}
            <JudgmentPricingEditor
              target={priceTarget}
              value={draft.judgmentPriceDrafts[priceKey]?.draft ?? pricingDraft()}
              onChange={(price) =>
                change({
                  ...draft,
                  judgmentPriceDrafts: {
                    ...draft.judgmentPriceDrafts,
                    [priceKey]: { target: priceTarget, draft: price },
                  },
                })
              }
            />
          </div>
        </details>
        <div
          className={`form-actions settings-save-actions settings-sticky-bar full${!dirty && !conflict ? ' is-clean' : ''}`}
        >
          {dirty ? (
            <span className="settings-sticky-status">{'저장하지 않은 변경이 있어요.'}</span>
          ) : (
            choices.length > 0 && (
              <button type="button" className="secondary model-manage-link" onClick={onManage}>
                <SettingsIcon size={16} aria-hidden="true" />
                {'프로바이더와 모델'}
              </button>
            )
          )}
          {(dirty || conflict) && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                setReloadError(null);
                if (dirty) setConfirmReload(true);
                else void reload();
              }}
            >
              <RefreshIcon size={18} aria-hidden="true" />
              {'최신 설정 다시 불러오기'}
            </button>
          )}
          <SaveButton
            type="button"
            label={'역할별 모델 설정 저장'}
            aria-busy={operation === 'save'}
            disabled={!dirty || invalid}
            onClick={() => void save()}
          />
        </div>
      </fieldset>
      <Dialog
        open={confirmReload}
        title={'역할별 모델 설정 다시 불러오기'}
        variant="confirmation"
        role="alertdialog"
        onClose={() => {
          if (!busy) setConfirmReload(false);
        }}
      >
        <p>{'저장된 설정을 불러오면 현재 초안이 사라져요.'}</p>
        {reloadError && <NoticeBanner tone="error">{reloadError}</NoticeBanner>}
        <DraftDiscardActions
          open={confirmReload}
          disabled={busy}
          onContinue={() => setConfirmReload(false)}
          onDiscard={reload}
          discardLabel={'초안 버리고 불러오기'}
        />
      </Dialog>
      <SaveConflictDialog
        open={saveConflict}
        title={'역할별 모델 저장본 확인'}
        onClose={() => setSaveConflict(false)}
        readSaved={async () => {
          const value = (await callEndpoint(promptEndpoints.readModelWorkspace)) as ModelWorkspace;
          const modelName = (ref: ModelRef | null | undefined) =>
            library.models.find((model) => model.id === ref?.id)?.title ??
            (ref ? '확인 필요' : '기본값');
          const savedJudgment = value.judgment ?? DEFAULT_JUDGMENT_SELECTION;
          return () => [
            { label: '본문 모델', value: modelName(value.routes.main) },
            { label: '번역 모델', value: modelName(value.routes.translation) },
            {
              label: '판단 프로바이더',
              value:
                savedJudgment.provider === 'openai-compatible' ||
                savedJudgment.provider === 'typesafe-compatible'
                  ? '호환 API'
                  : judgmentProviderNames[savedJudgment.provider],
            },
            { label: '제목 모델', value: modelName(value.titleModel) },
            { label: '도우미 모델', value: modelName(value.helperModel) },
            { label: '요약 모델', value: modelName(value.contextModel) },
            { label: '스크립트 모델', value: modelName(value.scriptModel) },
            {
              label: '응답 재검토',
              value: value.mainJudgmentEnabled ? '켜짐' : '꺼짐',
            },
            { label: '번역 자동 재요청 횟수', value: String(value.translationPolicy.maxRetries) },
          ];
        }}
      />
      {conflict && dirty && (
        <NoticeBanner tone="error">{'역할별 모델 설정이 바뀌었어요.'}</NoticeBanner>
      )}
      {saveError && <NoticeBanner tone="error">{saveError}</NoticeBanner>}
      <TransientNotice content={message} />
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      {!confirmReload && reloadError && <NoticeBanner tone="error">{reloadError}</NoticeBanner>}
    </section>
  );
}
