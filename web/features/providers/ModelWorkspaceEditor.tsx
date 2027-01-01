import { SettingLabel, settingFields } from '../settings/setting-fields.js';
import { ChevronRight } from 'lucide-react';
import { LoadingState } from '../../ui/LoadingState.js';
import { Badge } from '../../ui/Badge.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import {
  useSettingsSaveHandler,
  type SettingsSaveRegistration,
} from '../settings/useSettingsSaveHandler.js';
import { useEffect, useId, useState } from 'react';
import type { Library, ModelRef, ModelWorkspace } from '../../../core/product.js';
import {
  DEFAULT_JUDGMENT_SELECTION,
  OFFICIAL_JUDGMENT_MODELS,
  TYPESAFE_JUDGMENT_MODEL,
  isJudgmentConnection,
  judgmentPriceFor,
  judgmentPriceKey,
  judgmentPriceTarget,
  modelToJudgmentPricing,
  type ExternalJudgmentProvider,
  type JudgmentPriceEntry,
  type JudgmentPriceTarget,
  type JudgmentSelection,
} from '../../../core/judgment-settings.js';
import {
  personalWorkspaceEndpoints,
  promptEndpoints,
  type InputSuggestionModelSource,
} from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { appQueryClient, queryKeys } from '../../lib/query-client.js';
import { usePromptWorkspace } from '../library/usePromptWorkspace.js';
import { useInputSuggestionSettings } from '../story/input-suggestion-settings.js';
import { useModelSelection } from './model-selection.js';
import { modelWorkspacePatch } from './model-workspace-update.js';
import { EditIcon, RefreshIcon, SettingsIcon } from '../../ui/ui-icons.js';
import { IconButton } from '../../ui/IconButton.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { Switch } from '../../ui/BooleanControls.js';
import { Dialog } from '../../ui/Dialog.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { JudgmentPricingEditor, judgmentPricingPayload } from './ModelPricingEditor.js';
import { modelOptionLabel } from '../../lib/model-labels.js';
import { pricingDraft, type ModelDraft } from './provider-model-draft.js';
import { useAction } from '../../lib/useAction.js';
import '../../ui/settings-actions.css';

type PriceDraft = { target: JudgmentPriceTarget; draft: ModelDraft['pricing'] };
type EditableWorkspace = ModelWorkspace & {
  base: ModelWorkspace;
  judgmentPriceDrafts: Record<string, PriceDraft>;
  pricesEdited: boolean;
};
const editable = (workspace: ModelWorkspace): EditableWorkspace => ({
  ...workspace,
  base: workspace,
  pricesEdited: false,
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

const FOLLOW_MAIN_SUGGESTION = '__follow_main__';

const judgmentProviderNames: Record<ExternalJudgmentProvider, string> = {
  'typesafe-compatible': 'TypeSafe AI (System One)',
  openai: 'OpenAI Decisions',
  gemini: 'Gemini Decisions',
  'openai-compatible': 'OpenAI Decisions (호환 API)',
};

export function ModelWorkspaceEditor({
  library,
  onDirtyChange,
  onSaveHandlerChange,
  onManage,
  onEditModel,
  onOpenGeneration,
}: {
  library: Library;
  onDirtyChange: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  onManage: () => void;
  onEditModel: (id: string) => void;
  onOpenGeneration?: () => void;
}) {
  const { workspace, error, refresh } = usePromptWorkspace();
  const suggestionQuery = useInputSuggestionSettings();
  const id = useId();
  const [draft, setDraft] = useState<EditableWorkspace | null>(null);
  const [suggestionModelDraft, setSuggestionModelDraft] = useState<{
    modelSource: InputSuggestionModelSource;
    model: ModelRef | null;
  } | null>(null);
  const [dirty, setDirty] = useState(false);
  const [judgmentEdited, setJudgmentEdited] = useState(false);
  const [operationKind, setOperationKind] = useState<'save' | 'reload'>('save');
  const workspaceAction = useAction();
  const busy = workspaceAction.busy;
  const operation = busy ? operationKind : null;
  const saveError = workspaceAction.error;
  const [message, setMessage] = useState<string | null>(null);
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
              auxiliaryModel: workspace.auxiliaryModel ?? null,
              selectionRevisionModel: workspace.selectionRevisionModel ?? null,
              illustrationPromptModel: workspace.illustrationPromptModel ?? null,
              routes: workspace.modelRoutes,
              mainJudgmentEnabled: workspace.mainJudgmentEnabled === true,
              mainJudgmentThreshold: workspace.mainJudgmentThreshold ?? 0.9,
              translationPolicy: workspace.translationPolicy,
            })
      );
  }, [workspace, dirty, busy]);
  const suggestionSettings = suggestionQuery.data;
  const suggestionDirty = Boolean(
    suggestionModelDraft &&
      suggestionSettings &&
      (suggestionModelDraft.modelSource !== suggestionSettings.modelSource ||
        (suggestionModelDraft.model?.id ?? null) !== (suggestionSettings.model?.id ?? null))
  );
  const hasChanges = dirty || suggestionDirty;
  useEffect(() => {
    onDirtyChange(hasChanges || busy);
  }, [hasChanges, busy, onDirtyChange]);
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
  const judgment = draft.judgment ?? DEFAULT_JUDGMENT_SELECTION;
  const displayJudgment: Exclude<JudgmentSelection, { provider: 'typesafe' }> =
    judgment.provider === 'typesafe'
      ? {
          provider: 'typesafe-compatible',
          connectionId: '',
          modelId: TYPESAFE_JUDGMENT_MODEL,
          images: false,
          longContext: false,
        }
      : judgment;
  const trimmedJudgmentModelId = displayJudgment.modelId.trim();
  const canEditJudgmentPricing = Boolean(displayJudgment.connectionId && trimmedJudgmentModelId);
  const priceTarget = canEditJudgmentPricing
    ? judgmentPriceTarget({ ...displayJudgment, modelId: trimmedJudgmentModelId })
    : null;
  const priceKey = priceTarget ? judgmentPriceKey(priceTarget) : '';
  const judgmentPrices = judgmentPricesPayload(draft, priceKey);
  const edited = {
    ...draft,
    judgment:
      judgment.provider === 'typesafe'
        ? judgment
        : { ...displayJudgment, modelId: trimmedJudgmentModelId },
    judgmentPricing: draft.pricesEdited ? (judgmentPrices ?? []) : draft.judgmentPricing,
  };
  const update = modelWorkspacePatch(draft.base, edited);
  const judgmentConnections = library.connections
    .filter((connection) => isJudgmentConnection(displayJudgment.provider, connection))
    .sort((a, b) => {
      if (displayJudgment.provider !== 'typesafe-compatible') return 0;
      const aNative = a.protocol === 'typesafe-systemone-v1' ? 0 : 1;
      const bNative = b.protocol === 'typesafe-systemone-v1' ? 0 : 1;
      return aNative - bNative;
    });
  const judgmentConnection = judgmentConnections.find(
    (connection) => connection.id === displayJudgment.connectionId
  );
  const judgmentConnectionModels = judgmentConnection
    ? library.models.filter((model) => model.connectionId === judgmentConnection.id)
    : [];
  const matchedJudgmentModel =
    judgmentConnectionModels.find(
      (model) => model.modelId === trimmedJudgmentModelId && model.enabled !== false
    ) ?? judgmentConnectionModels.find((model) => model.modelId === trimmedJudgmentModelId);
  const fallbackModelJudgmentPricing =
    judgmentConnection?.protocol === 'typesafe-systemone-v1'
      ? modelToJudgmentPricing(matchedJudgmentModel?.pricing)
      : undefined;
  const judgmentModelSuggestions =
    displayJudgment.provider === 'typesafe-compatible'
      ? [
          ...new Set([
            ...judgmentConnectionModels.map((model) => model.modelId),
            TYPESAFE_JUDGMENT_MODEL,
          ]),
        ]
      : displayJudgment.provider === 'openai' || displayJudgment.provider === 'gemini'
        ? [OFFICIAL_JUDGMENT_MODELS[displayJudgment.provider]]
        : [];
  const invalid =
    judgmentPrices === null || (judgmentEdited && (!judgmentConnection || !trimmedJudgmentModelId));
  async function save() {
    if (!draft || workspaceAction.isRunning() || invalid) return false;
    if (!hasChanges) return true;
    const workspaceChanged = Object.keys(update).length > 0;
    if (!workspaceChanged && !suggestionDirty) {
      setJudgmentEdited(false);
      setDirty(false);
      setSuggestionModelDraft(null);
      setMessage('역할별 모델 설정을 저장했어요.');
      return true;
    }
    setOperationKind('save');
    const ok = await workspaceAction.run(
      async () => {
        setMessage(null);
        if (workspaceChanged) {
          const accepted = await callEndpoint(promptEndpoints.updateModelWorkspace, update);
          setDraft(editable(accepted as ModelWorkspace));
          setJudgmentEdited(false);
          setDirty(false);
          void refresh();
        }
        if (suggestionDirty && suggestionSettings && suggestionModelDraft) {
          const { modelSource, model } = suggestionModelDraft;
          const mode = modelSource === 'custom' && !model ? 'off' : suggestionSettings.mode;
          const savedSuggestion = await callEndpoint(
            personalWorkspaceEndpoints.updateInputSuggestionSettings,
            {
              mode,
              modelSource,
              model,
              effort: suggestionSettings.effort,
              voiceScope: suggestionSettings.voiceScope,
              timeoutSeconds: suggestionSettings.timeoutSeconds,
              examples: suggestionSettings.examples,
              expectedRevision: suggestionSettings.revision,
            }
          );
          appQueryClient.setQueryData(queryKeys.inputSuggestionSettings, savedSuggestion);
          setSuggestionModelDraft(null);
        }
        setMessage('역할별 모델 설정을 저장했어요.');
        return true;
      },
      {
        onError: () => {},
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
        setSuggestionModelDraft(null);
        setMessage(null);
        setConfirmReload(false);
        void refresh();
        void suggestionQuery.refetch();
      } catch {
        setReloadError('설정을 불러오지 못했어요.');
      }
    });
  }
  const selector = (
    role: keyof typeof settingFields,
    selected: ModelRef | null,
    onChange: (ref: ModelRef | null) => void,
    hint?: string
  ) => {
    const model = library.models.find((item) => item.id === selected?.id);
    const label = settingFields[role][0];
    const fieldId = `${id}-model-${role}`;
    return (
      <div className="settings-row model-role-setting" data-setting={role}>
        <div className="settings-row-copy">
          <label htmlFor={fieldId}>{label}</label>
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
            {(() => {
              const visibleModels = library.models.filter(
                (item) => canSelect(item) || item.id === selected?.id
              );
              const includeAsync = role === 'main' || role === 'translation';
              return visibleModels.map((item) => (
                <option key={item.id} value={item.id} disabled={!canSelect(item)}>
                  {modelOptionLabel(item, library, {
                    includeAsync,
                    unavailable: !canSelect(item),
                    candidates: visibleModels,
                  })}
                </option>
              ));
            })()}
          </select>
          <IconButton
            icon={EditIcon}
            label={`${label}의 선택 모델 편집`}
            title={model ? `${label}의 선택 모델 편집` : '선택한 모델이 없어요'}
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
  const judgmentProviderName = judgmentProviderNames[displayJudgment.provider];
  return (
    <section aria-label={'역할별 모델 설정'} className="settings-section model-workspace-settings">
      <fieldset disabled={busy} className="control-grid model-workspace-controls">
        <fieldset className="settings-group full model-primary-settings">
          <legend>{'핵심 작업'}</legend>
          <div className="settings-group-body">
            {selector('main', draft.routes.main, (ref) =>
              change({ ...draft, routes: { ...draft.routes, main: ref } })
            )}
            {selector('translation', draft.routes.translation, (ref) =>
              change({ ...draft, routes: { ...draft.routes, translation: ref } })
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
              'illustrationPrompt',
              draft.illustrationPromptModel ?? null,
              (ref) => change({ ...draft, illustrationPromptModel: ref }),
              '삽화 장면 기획 및 프롬프트 작성용'
            )}
            {selector(
              'auxiliary',
              draft.auxiliaryModel ?? null,
              (ref) => change({ ...draft, auxiliaryModel: ref }),
              '채팅과 장면 제목, 도구 결과 정리, 작품 스크립트(askAux), 카드 Lua, 인물 외형 추출, 웹 검색 폴백용'
            )}
            {(draft.selectionRevisionModel || draft.base.selectionRevisionModel) &&
              (() => {
                const selected = draft.selectionRevisionModel ?? null;
                const model = library.models.find((item) => item.id === selected?.id);
                return (
                  <div className="settings-row model-role-setting">
                    <div className="settings-row-copy">
                      <span className="ui-meta-row">
                        <strong>{'선택 문장 수정 모델'}</strong>
                        <Badge tone="warning">{'v2.0 제거 예정'}</Badge>
                      </span>
                      <small>
                        {selected
                          ? model
                            ? `현재 지정: ${model.title} (선택 문장 AI 수정 기능은 종료되었어요. 해제 후 저장해 정리할 수 있어요.)`
                            : '삭제되었거나 확인할 수 없는 모델이 지정되어 있어요. 해제 후 저장해 정리할 수 있어요.'
                          : '저장하면 선택 문장 수정 모델 지정이 해제돼요.'}
                      </small>
                    </div>
                    <div className="settings-row-control">
                      {selected ? (
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => change({ ...draft, selectionRevisionModel: null })}
                        >
                          {'해제'}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="secondary"
                          onClick={() =>
                            change({
                              ...draft,
                              selectionRevisionModel: draft.base.selectionRevisionModel ?? null,
                            })
                          }
                        >
                          {'되돌리기'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })()}
            {(() => {
              const effective =
                suggestionModelDraft ??
                (suggestionSettings
                  ? {
                      modelSource: suggestionSettings.modelSource,
                      model: suggestionSettings.model,
                    }
                  : null);
              const followMain = effective?.modelSource === 'follow-main';
              const customRef = !followMain ? (effective?.model ?? null) : null;
              const customModel = customRef
                ? library.models.find((item) => item.id === customRef.id)
                : undefined;
              const unavailable = Boolean(customRef && (!customModel || !canSelect(customModel)));
              const label = settingFields.inputSuggestionModel[0];
              const fieldId = `${id}-model-inputSuggestionModel`;
              const visibleModels = library.models.filter(
                (item) => canSelect(item) || item.id === customRef?.id
              );
              return (
                <div
                  className="settings-row model-role-setting"
                  data-setting="inputSuggestionModel"
                >
                  <div className="settings-row-copy">
                    <label htmlFor={fieldId}>{label}</label>
                    {unavailable ? (
                      <small role="status">
                        {'이 모델은 사용할 수 없어요. 프리셋과 프로바이더 설정을 확인해 주세요.'}
                      </small>
                    ) : (
                      <small>{'입력창 다음 메시지 제안용'}</small>
                    )}
                  </div>
                  <div className="settings-row-control">
                    <select
                      id={fieldId}
                      aria-label={label}
                      disabled={!effective}
                      value={
                        !effective
                          ? ''
                          : followMain
                            ? FOLLOW_MAIN_SUGGESTION
                            : (customRef?.id ?? '')
                      }
                      onChange={(event) => {
                        const value = event.target.value;
                        setMessage(null);
                        if (value === FOLLOW_MAIN_SUGGESTION) {
                          setSuggestionModelDraft({ modelSource: 'follow-main', model: null });
                        } else if (!value) {
                          setSuggestionModelDraft({ modelSource: 'custom', model: null });
                        } else {
                          setSuggestionModelDraft({
                            modelSource: 'custom',
                            model: { id: value },
                          });
                        }
                      }}
                    >
                      {!effective ? (
                        <option value="">
                          {suggestionQuery.isError ? '불러오기 실패' : '불러오는 중…'}
                        </option>
                      ) : (
                        <>
                          <option value={FOLLOW_MAIN_SUGGESTION}>
                            {'현재 채팅 본문 모델 따르기'}
                          </option>
                          <option value="">{'모델 미지정'}</option>
                        </>
                      )}
                      {customRef && !customModel && (
                        <option value={customRef.id}>{'선택한 모델 (삭제됐거나 확인 필요)'}</option>
                      )}
                      {visibleModels.map((item) => (
                        <option key={item.id} value={item.id} disabled={!canSelect(item)}>
                          {modelOptionLabel(item, library, {
                            includeAsync: false,
                            unavailable: !canSelect(item),
                            candidates: visibleModels,
                          })}
                        </option>
                      ))}
                    </select>
                    <IconButton
                      icon={EditIcon}
                      label={`${label}의 선택 모델 편집`}
                      title={
                        customModel
                          ? `${label}의 선택 모델 편집`
                          : followMain
                            ? '현재 채팅 본문 모델을 따라가요'
                            : '선택한 모델이 없어요'
                      }
                      className="secondary model-role-edit"
                      disabled={!customModel}
                      onClick={() => {
                        if (customModel) onEditModel(customModel.id);
                      }}
                    />
                  </div>
                </div>
              );
            })()}
          </div>
        </fieldset>
        <details className="settings-disclosure-panel full model-secondary-settings">
          <summary>
            <ChevronRight size={16} className="settings-disclosure-chevron" aria-hidden="true" />
            <SettingLabel name="judge" as="span" />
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
                  value={displayJudgment.provider}
                  onChange={(event) => {
                    const provider = event.target.value as ExternalJudgmentProvider;
                    if (provider === 'typesafe-compatible') {
                      const preferred =
                        library.connections.find(
                          (connection) =>
                            connection.protocol === 'typesafe-systemone-v1' &&
                            isJudgmentConnection(provider, connection)
                        ) ??
                        library.connections.find((connection) =>
                          isJudgmentConnection(provider, connection)
                        );
                      const preferredModel = preferred
                        ? (library.models.find(
                            (model) => model.connectionId === preferred.id && model.enabled
                          ) ?? library.models.find((model) => model.connectionId === preferred.id))
                        : undefined;
                      changeJudgment({
                        provider,
                        connectionId: preferred?.id ?? '',
                        modelId: preferredModel?.modelId ?? TYPESAFE_JUDGMENT_MODEL,
                        images: displayJudgment.images,
                        longContext: preferredModel?.longContext === true,
                      });
                    } else if (provider === 'openai' || provider === 'gemini') {
                      const preferred = library.connections.find((connection) =>
                        isJudgmentConnection(provider, connection)
                      );
                      changeJudgment({
                        provider,
                        connectionId: preferred?.id ?? '',
                        modelId: OFFICIAL_JUDGMENT_MODELS[provider],
                        images: false,
                      });
                    } else {
                      changeJudgment({
                        provider: 'openai-compatible',
                        connectionId: '',
                        modelId: '',
                        images: false,
                      });
                    }
                  }}
                >
                  <option value="typesafe-compatible">
                    {judgmentProviderNames['typesafe-compatible']}
                  </option>
                  <option value="openai">{judgmentProviderNames.openai}</option>
                  <option value="gemini">{judgmentProviderNames.gemini}</option>
                  <option value="openai-compatible">
                    {judgmentProviderNames['openai-compatible']}
                  </option>
                </select>
              </div>
            </div>
            <div className="settings-row">
              <div className="settings-row-copy">
                <label htmlFor={`${id}-judgment-connection`}>{'연결'}</label>
                {judgmentConnections.length === 0 ? (
                  <small>
                    {displayJudgment.provider === 'typesafe-compatible'
                      ? '프로바이더와 모델에서 TypeSafe AI 연결을 먼저 등록해 주세요.'
                      : '사용 가능한 연결 없음'}
                  </small>
                ) : (
                  displayJudgment.provider === 'typesafe-compatible' &&
                  !displayJudgment.connectionId && (
                    <small>{'사용할 TypeSafe AI 또는 호환 연결을 선택해 주세요.'}</small>
                  )
                )}
              </div>
              <div className="settings-row-control">
                <select
                  id={`${id}-judgment-connection`}
                  value={displayJudgment.connectionId}
                  onChange={(event) => {
                    const nextConnectionId = event.target.value;
                    if (displayJudgment.provider === 'typesafe-compatible') {
                      const nextConnection = judgmentConnections.find(
                        (connection) => connection.id === nextConnectionId
                      );
                      const nextModels = nextConnection
                        ? library.models.filter((model) => model.connectionId === nextConnection.id)
                        : [];
                      const matched =
                        nextModels.find(
                          (model) =>
                            model.modelId === displayJudgment.modelId.trim() &&
                            model.enabled !== false
                        ) ??
                        nextModels.find(
                          (model) => model.modelId === displayJudgment.modelId.trim()
                        ) ??
                        nextModels.find((model) => model.enabled !== false) ??
                        nextModels[0];
                      changeJudgment({
                        ...displayJudgment,
                        connectionId: nextConnectionId,
                        modelId:
                          matched?.modelId ??
                          (displayJudgment.modelId.trim() || TYPESAFE_JUDGMENT_MODEL),
                        longContext:
                          matched !== undefined
                            ? matched.longContext === true
                            : displayJudgment.longContext === true,
                      });
                      return;
                    }
                    changeJudgment({ ...displayJudgment, connectionId: nextConnectionId });
                  }}
                >
                  <option value="">{'연결 선택'}</option>
                  {displayJudgment.connectionId && !judgmentConnection && (
                    <option value={displayJudgment.connectionId} disabled>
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
            <div className="settings-row">
              <div className="settings-row-copy">
                <label htmlFor={`${id}-judgment-model`}>{'모델 ID'}</label>
                {displayJudgment.provider === 'typesafe-compatible' ? (
                  <small>{'TypeSafe AI 기본 모델은 jev-latest이며 직접 입력할 수도 있어요.'}</small>
                ) : (
                  (displayJudgment.provider === 'openai' ||
                    displayJudgment.provider === 'gemini') && (
                    <small>{'기본 모델 외 새 디시전 모델 ID도 직접 입력할 수 있어요.'}</small>
                  )
                )}
              </div>
              <div className="settings-row-control">
                <input
                  id={`${id}-judgment-model`}
                  value={displayJudgment.modelId}
                  maxLength={200}
                  placeholder={
                    displayJudgment.provider === 'typesafe-compatible'
                      ? `예: ${TYPESAFE_JUDGMENT_MODEL}`
                      : displayJudgment.provider === 'openai' ||
                          displayJudgment.provider === 'gemini'
                        ? `예: ${OFFICIAL_JUDGMENT_MODELS[displayJudgment.provider]}`
                        : '판단 모델 ID'
                  }
                  list={
                    judgmentModelSuggestions.length > 0
                      ? `${id}-judgment-model-suggestions`
                      : undefined
                  }
                  onChange={(event) => {
                    const nextModelId = event.target.value;
                    if (displayJudgment.provider === 'typesafe-compatible') {
                      const matched = judgmentConnectionModels.find(
                        (model) => model.modelId === nextModelId.trim()
                      );
                      changeJudgment({
                        ...displayJudgment,
                        modelId: nextModelId,
                        ...(matched !== undefined
                          ? { longContext: matched.longContext === true }
                          : {}),
                      });
                      return;
                    }
                    changeJudgment({ ...displayJudgment, modelId: nextModelId });
                  }}
                />
                {judgmentModelSuggestions.length > 0 && (
                  <datalist id={`${id}-judgment-model-suggestions`}>
                    {judgmentModelSuggestions.map((modelId) => (
                      <option key={modelId} value={modelId} />
                    ))}
                  </datalist>
                )}
                {matchedJudgmentModel && (
                  <IconButton
                    icon={EditIcon}
                    label={'선택한 판단 모델 프리셋 편집'}
                    title={'선택한 판단 모델 프리셋 편집'}
                    className="secondary model-role-edit"
                    onClick={() => onEditModel(matchedJudgmentModel.id)}
                  />
                )}
              </div>
            </div>
            {displayJudgment.provider === 'typesafe-compatible' && (
              <div className="settings-row settings-row-toggle">
                <div className="settings-row-copy">
                  <label htmlFor={`${id}-judgment-long-context`}>{'긴 컨텍스트 (262K)'}</label>
                  <small>
                    {
                      '켜면 최대 262,000 토큰 입력으로 판단하고, 끄면 기본 32,000 토큰 한도를 사용해요.'
                    }
                  </small>
                </div>
                <div className="settings-row-control">
                  <Switch
                    id={`${id}-judgment-long-context`}
                    checked={displayJudgment.longContext === true}
                    onChange={(event) =>
                      changeJudgment({ ...displayJudgment, longContext: event.target.checked })
                    }
                  />
                </div>
              </div>
            )}
            <div className="settings-row settings-row-toggle">
              <div className="settings-row-copy">
                <label htmlFor={`${id}-judgment-images`}>{'후보 이미지 전송'}</label>
              </div>
              <div className="settings-row-control">
                <Switch
                  id={`${id}-judgment-images`}
                  checked={displayJudgment.images}
                  onChange={(event) =>
                    changeJudgment({ ...displayJudgment, images: event.target.checked })
                  }
                />
              </div>
            </div>
            {priceTarget ? (
              <JudgmentPricingEditor
                target={priceTarget}
                value={
                  draft.judgmentPriceDrafts[priceKey]?.draft ??
                  pricingDraft(fallbackModelJudgmentPricing)
                }
                onChange={(price) =>
                  change({
                    ...draft,
                    pricesEdited: true,
                    judgmentPriceDrafts: {
                      ...draft.judgmentPriceDrafts,
                      [priceKey]: { target: priceTarget, draft: price },
                    },
                  })
                }
              />
            ) : (
              <details className="model-pricing full" data-testid="judgment-pricing-editor">
                <summary>{'요금과 추정 비용'}</summary>
                <div className="model-pricing-body">
                  <small>
                    {'사용할 판단 연결과 모델 ID를 선택한 뒤 요금과 추정 비용을 설정할 수 있어요.'}
                  </small>
                </div>
              </details>
            )}
          </div>
        </details>
        {onOpenGeneration && (
          <p className="muted full model-policy-crosslink">
            {'번역 참고 범위, 호출 한도, 거절 감지와 재시도 기준은 '}
            <button type="button" className="link-button" onClick={onOpenGeneration}>
              {'생성 기본값'}
            </button>
            {'에서 함께 관리해요.'}
          </p>
        )}
        <div
          className={`form-actions settings-save-actions settings-sticky-bar full${!hasChanges ? ' is-clean' : ''}`}
        >
          {hasChanges ? (
            <span className="settings-sticky-status">{'저장하지 않은 변경이 있어요.'}</span>
          ) : (
            choices.length > 0 && (
              <button type="button" className="secondary model-manage-link" onClick={onManage}>
                <SettingsIcon size={16} aria-hidden="true" />
                {'프로바이더와 모델'}
              </button>
            )
          )}
          {hasChanges && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                setReloadError(null);
                setConfirmReload(true);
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
            disabled={!hasChanges || invalid}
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
      {saveError && <NoticeBanner tone="error">{saveError}</NoticeBanner>}
      <TransientNotice content={message} />
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      {!confirmReload && reloadError && <NoticeBanner tone="error">{reloadError}</NoticeBanner>}
    </section>
  );
}
