import { SettingLabel } from './setting-fields.js';
import { useQuery } from '@tanstack/react-query';
import { toUiMessage } from '../../lib/api-errors.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { Dialog } from '../../ui/Dialog.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { useSettingsSaveHandler, type SettingsSaveRegistration } from './useSettingsSaveHandler.js';
import { ChevronRight } from 'lucide-react';
import { UndoIcon } from '../../ui/ui-icons.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { SelectionCheckbox, Switch } from '../../ui/BooleanControls.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import '../../ui/settings-actions.css';
import { useEffect, useRef, useState } from 'react';
import { formatNumber } from '../../lib/format.js';
import type { Chat, Settings } from '../../../core/types.js';
import type { BotAssetGuidanceTarget } from '../../../core/bot-assets.js';
import {
  isAutoRefusalRetryCount,
  isPartialRefusalPolicy,
  MAX_AUTO_REFUSAL_RETRIES,
  MAX_MAIN_MODEL_CALLS,
  type ChatGenerationDefaults,
  type PartialRefusalPolicy,
} from '../../../core/chat-settings.js';
import { chatEndpoints, translationEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import { StoryUiStyleSelect } from '../reader/StoryUiStyleSelect.js';
import { MainCallLimitField } from './MainCallLimitField.js';
const PARTIAL_REFUSAL_POLICY_LABELS: Record<PartialRefusalPolicy, string> = {
  retry: '자동 재시도 유지',
  hold: '멈춰서 선택',
  accept: '즉시 본문으로 반영',
};

export function SettingsEditor({
  chat,
  onSaved,
  onError,
  onDirtyChange,
  onSaveHandlerChange,
  onDiscardHandlerChange,
  hideHeading = false,
  hideSaveActions = false,
  onSaveRequest,
  disabled = false,
}: {
  chat: Chat;
  onSaved: () => Promise<void>;
  onError: (error: string | null) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  onDiscardHandlerChange?: SettingsSaveRegistration;
  hideHeading?: boolean;
  hideSaveActions?: boolean;
  onSaveRequest?: () => void;
  disabled?: boolean;
}) {
  const form = useRef<HTMLFormElement>(null);
  const [value, setValue] = useState<Settings>(chat.settings);
  const [revision, setRevision] = useState(chat.settingsRevision);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [confirmReload, setConfirmReload] = useState(false);
  const autoTranslationQuery = useQuery({
    queryKey: queryKeys.autoTranslationDefaults,
    queryFn: ({ signal }) =>
      callEndpoint(translationEndpoints.readAutoTranslationDefaults, {}, signal),
  });
  const generationDefaultsQuery = useQuery<ChatGenerationDefaults>({
    queryKey: queryKeys.chatGenerationDefaults,
    queryFn: ({ signal }) => callEndpoint(chatEndpoints.readGenerationDefaults, {}, signal),
  });
  const globalAutoTranslate = autoTranslationQuery.data?.autoTranslate ?? null;
  const generationDefaults = generationDefaultsQuery.data ?? null;
  const botAssetsOff =
    value.botAssets === false ||
    (value.botAssets === undefined && generationDefaults?.botAssets === false);
  const assetGuidanceQuery = useQuery<{ targets: BotAssetGuidanceTarget[] }>({
    queryKey: queryKeys.assetGuidanceTargets(chat.id),
    queryFn: ({ signal }) =>
      callEndpoint(chatEndpoints.listAssetGuidanceTargets, { chatId: chat.id }, signal),
    enabled: botAssetsOff,
  });
  const guidanceTargets = assetGuidanceQuery.data?.targets ?? [];
  const excludedGuidanceSet = new Set(value.excludedAssetGuidanceIds ?? []);
  const selectedGuidanceTargets = guidanceTargets.filter((target) =>
    excludedGuidanceSet.has(target.id)
  );
  const totalGuidanceTokens = guidanceTargets.reduce(
    (sum, target) => sum + target.estimatedTokens,
    0
  );
  const savedGuidanceTokens = selectedGuidanceTargets.reduce(
    (sum, target) => sum + target.estimatedTokens,
    0
  );
  function toggleExcludedGuidance(id: string, checked: boolean) {
    const next = new Set(value.excludedAssetGuidanceIds ?? []);
    if (checked) next.add(id);
    else next.delete(id);
    const list = [...next];
    update('excludedAssetGuidanceIds', list.length ? list : undefined);
  }
  function setAllExcludedGuidance(selectAll: boolean) {
    const list = selectAll ? guidanceTargets.map((target) => target.id) : [];
    update('excludedAssetGuidanceIds', list.length ? list : undefined);
  }
  useEffect(() => {
    onDirtyChange?.(dirty || saving);
  }, [dirty, saving, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  useSettingsSaveHandler(onSaveHandlerChange, save);
  useSettingsSaveHandler(onDiscardHandlerChange, async () => {
    discard();
    return true;
  });
  useEffect(() => {
    if (!dirty && chat.settingsRevision >= revision) {
      setValue(chat.settings);
      setRevision(chat.settingsRevision);
    }
  }, [chat.settings, chat.settingsRevision, dirty, revision]);
  function update<K extends keyof Settings>(key: K, next: Settings[K]) {
    setDirty(true);
    setNotice(null);
    setValue((old) => ({ ...old, [key]: next }));
  }
  function discard() {
    setValue(chat.settings);
    setRevision(chat.settingsRevision);
    setDirty(false);
    setLocalError(null);
    setNotice(null);
    onError(null);
  }
  async function save() {
    if (saving) return false;
    if (!dirty) return true;
    if (!form.current?.reportValidity()) return false;
    if (
      !Number.isInteger(value.maxCalls) ||
      value.maxCalls < 1 ||
      value.maxCalls > MAX_MAIN_MODEL_CALLS
    ) {
      setLocalError('본문 모델 호출 한도는 1~128 사이의 정수로 입력해 주세요.');
      return false;
    }
    if (
      value.autoRefusalMaxRetries !== undefined &&
      !isAutoRefusalRetryCount(value.autoRefusalMaxRetries)
    ) {
      setLocalError(
        `자동 재생성 횟수는 0~${MAX_AUTO_REFUSAL_RETRIES} 사이의 정수로 입력해 주세요.`
      );
      return false;
    }
    setSaving(true);
    setLocalError(null);
    try {
      const saved = (await callEndpoint(chatEndpoints.updateSettings, {
        chatId: chat.id,
        ...value,
        expectedSettingsRevision: revision,
      })) as Chat;
      setValue(saved.settings);
      setRevision(saved.settingsRevision);
      setDirty(false);
      setNotice('실행 설정을 저장했어요.');
      onError(null);
      setSaving(false);
      void onSaved().catch((error) => {
        setLocalError(
          `실행 설정은 저장했어요. 화면을 다시 불러오지 못했어요. ${toUiMessage(error)}`
        );
      });
      return true;
    } catch (error) {
      setLocalError(toUiMessage(error));
      return false;
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="settings" aria-label={'생성 설정'}>
      {!hideHeading && <h3>{'자동 번역과 호출 한도'}</h3>}
      <form
        ref={form}
        onSubmit={(event) => {
          event.preventDefault();
          if (onSaveRequest) onSaveRequest();
          else void save();
        }}
      >
        <fieldset className="editor-fields full chat-runtime-fields" disabled={saving || disabled}>
          <div className="settings-group full">
            <header className="settings-group-heading">
              <h3>{'표시와 자동 번역'}</h3>
            </header>
            <div className="settings-group-body">
              <div className="settings-row">
                <span className="settings-row-copy">
                  <SettingLabel name="autoTranslate" />
                  {globalAutoTranslate !== null && (
                    <small>{`전체 기본값: ${globalAutoTranslate ? '켜짐' : '꺼짐'}`}</small>
                  )}
                </span>
                <span className="settings-row-control">
                  <SegmentedControl<'inherit' | 'on' | 'off'>
                    label={'본문 생성 후 자동 번역'}
                    value={
                      value.autoTranslate === undefined
                        ? 'inherit'
                        : value.autoTranslate
                          ? 'on'
                          : 'off'
                    }
                    options={[
                      { value: 'inherit', label: '기본값' },
                      { value: 'on', label: '켜기' },
                      { value: 'off', label: '끄기' },
                    ]}
                    onChange={(choice) =>
                      update('autoTranslate', choice === 'inherit' ? undefined : choice === 'on')
                    }
                  />
                </span>
              </div>
              <div className="settings-row">
                <span className="settings-row-copy">
                  <SettingLabel name="webSearch" />
                  <small>
                    {generationDefaults !== null
                      ? `전체 기본값: ${generationDefaults.webSearch ? '켜짐' : '꺼짐'} (장면에 도움이 될 때 모델이 사실 확인, 현실 고증, 원작 정보를 자유롭게 검색)`
                      : '장면에 도움이 될 때 모델이 사실 확인, 현실 고증, 원작 정보를 자유롭게 검색해요.'}
                  </small>
                </span>
                <span className="settings-row-control">
                  <SegmentedControl<'inherit' | 'on' | 'off'>
                    label={'웹 검색'}
                    value={
                      value.webSearch === undefined ? 'inherit' : value.webSearch ? 'on' : 'off'
                    }
                    options={[
                      { value: 'inherit', label: '기본값' },
                      { value: 'on', label: '켜기' },
                      { value: 'off', label: '끄기' },
                    ]}
                    onChange={(choice) =>
                      update('webSearch', choice === 'inherit' ? undefined : choice === 'on')
                    }
                  />
                </span>
              </div>
              <label className="settings-row settings-row-toggle">
                <span className="settings-row-copy">
                  <SettingLabel name="storyUi" />
                </span>
                <span className="settings-row-control">
                  <Switch
                    aria-label={'이야기 UI'}
                    checked={value.storyUi === true}
                    onChange={(event) => update('storyUi', event.target.checked)}
                  />
                </span>
              </label>
              {value.storyUi === true && (
                <label className="settings-row">
                  <span className="settings-row-copy">
                    <SettingLabel name="storyStyle" />
                  </span>
                  <span className="settings-row-control">
                    <StoryUiStyleSelect
                      value={value.storyUiStyle ?? 'auto'}
                      botId={chat.botId}
                      onChange={(style) => update('storyUiStyle', style)}
                    />
                  </span>
                </label>
              )}
              <div className="settings-row">
                <span className="settings-row-copy">
                  <SettingLabel name="assets" />
                  <small>
                    {generationDefaults !== null
                      ? `전체 기본값: ${generationDefaults.botAssets ? '켜짐' : '꺼짐'} (끄면 봇 내장 에셋을 숨기고 에셋 목록 토큰을 줄여요)`
                      : '끄면 봇 내장 에셋을 숨기고 에셋 목록 토큰을 줄여요.'}
                  </small>
                </span>
                <span className="settings-row-control">
                  <SegmentedControl<'inherit' | 'on' | 'off'>
                    label={'봇 에셋 사용'}
                    value={
                      value.botAssets === undefined ? 'inherit' : value.botAssets ? 'on' : 'off'
                    }
                    options={[
                      { value: 'inherit', label: '기본값' },
                      { value: 'on', label: '켜기' },
                      { value: 'off', label: '끄기' },
                    ]}
                    onChange={(choice) =>
                      update('botAssets', choice === 'inherit' ? undefined : choice === 'on')
                    }
                  />
                </span>
              </div>
              <div className="settings-row">
                <span className="settings-row-copy">
                  <SettingLabel name="aux" />
                  <small>
                    {
                      '네이티브 작품 스크립트의 ctx.askAux 호출을 이 채팅에서 허용할지 정해요. 기본값은 작품 설정을 따라가요.'
                    }
                  </small>
                </span>
                <span className="settings-row-control">
                  <SegmentedControl<'inherit' | 'on' | 'off'>
                    label={'작품 스크립트 보조 모델 호출'}
                    value={
                      value.workScriptAuxEnabled === undefined
                        ? 'inherit'
                        : value.workScriptAuxEnabled
                          ? 'on'
                          : 'off'
                    }
                    options={[
                      { value: 'inherit', label: '기본값' },
                      { value: 'on', label: '허용' },
                      { value: 'off', label: '차단' },
                    ]}
                    onChange={(choice) =>
                      update(
                        'workScriptAuxEnabled',
                        choice === 'inherit' ? undefined : choice === 'on'
                      )
                    }
                  />
                </span>
              </div>
              {botAssetsOff && (
                <div className="settings-row settings-row-stack asset-guidance-panel">
                  <div className="asset-guidance-header">
                    <span className="settings-row-copy">
                      <SettingLabel name="guidance" />
                      <small>
                        {assetGuidanceQuery.isPending
                          ? '연결된 봇과 모듈의 에셋 출력 지침을 확인하고 있어요…'
                          : assetGuidanceQuery.isError
                            ? '에셋 출력 지침 목록을 불러오지 못했어요.'
                            : guidanceTargets.length === 0
                              ? '감지된 에셋 출력 지침 로어나 후위 지침이 없어요.'
                              : selectedGuidanceTargets.length > 0
                                ? `선택한 ${formatNumber(selectedGuidanceTargets.length)}개 항목을 제외해 약 ${formatNumber(savedGuidanceTokens)}토큰을 줄여요. 원본은 유지되며 봇 에셋을 다시 켜면 자동 복원돼요.`
                                : `이미지 출력 규칙을 담은 로어와 후위 지침 ${formatNumber(guidanceTargets.length)}개가 감지됐어요 (최대 약 ${formatNumber(totalGuidanceTokens)}토큰 절감). 원본 봇과 로어는 수정되지 않아요.`}
                      </small>
                    </span>
                    {guidanceTargets.length > 0 && (
                      <div className="asset-guidance-actions">
                        <button
                          type="button"
                          className="secondary"
                          disabled={selectedGuidanceTargets.length === guidanceTargets.length}
                          onClick={() => setAllExcludedGuidance(true)}
                        >
                          {'전체 제외'}
                        </button>
                        <button
                          type="button"
                          className="secondary"
                          disabled={selectedGuidanceTargets.length === 0}
                          onClick={() => setAllExcludedGuidance(false)}
                        >
                          {'선택 해제'}
                        </button>
                      </div>
                    )}
                  </div>
                  {guidanceTargets.length > 0 && (
                    <div
                      className="asset-guidance-list"
                      role="group"
                      aria-label={'제외할 에셋 지침 항목'}
                    >
                      {guidanceTargets.map((target) => {
                        const checked = excludedGuidanceSet.has(target.id);
                        const kindLabel =
                          target.kind === 'phi'
                            ? '후위 지침'
                            : target.loading === 'pinned'
                              ? '고정 로어'
                              : '선택 로어';
                        return (
                          <label key={target.id} className="asset-guidance-item">
                            <SelectionCheckbox
                              checked={checked}
                              onChange={(event) =>
                                toggleExcludedGuidance(target.id, event.target.checked)
                              }
                            />
                            <span className="asset-guidance-item-body">
                              <span className="asset-guidance-item-head">
                                <span className="asset-guidance-title">{target.title}</span>
                                <span className="asset-guidance-meta">
                                  <span>{kindLabel}</span>
                                  <span>{target.packageTitle}</span>
                                  <span>{`약 ${formatNumber(target.estimatedTokens)}토큰`}</span>
                                </span>
                              </span>
                              <span className="asset-guidance-preview">{target.preview}</span>
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
          <details className="settings-disclosure-panel full">
            <summary>
              <ChevronRight size={16} className="settings-disclosure-chevron" aria-hidden="true" />
              <SettingLabel name="advanced" as="span" />
              <span className="settings-disclosure-summary-meta">
                <span>{`본문 최대 ${Number.isFinite(value.maxCalls) ? value.maxCalls : '-'}회`}</span>
                <span>
                  {value.autoRefusalRetryEnabled === undefined
                    ? '거절 재생성 기본값'
                    : value.autoRefusalRetryEnabled
                      ? `거절 재생성 최대 ${value.autoRefusalMaxRetries ?? 0}회`
                      : '거절 재생성 꺼짐'}
                </span>
                {value.partialRefusalPolicy !== undefined && (
                  <span>{`중간 거절: ${PARTIAL_REFUSAL_POLICY_LABELS[value.partialRefusalPolicy]}`}</span>
                )}
              </span>
            </summary>
            <div className="settings-group-body">
              <MainCallLimitField
                value={Number.isFinite(value.maxCalls) ? value.maxCalls : ''}
                onChange={(event) => update('maxCalls', event.target.valueAsNumber)}
              />
              <div className="settings-row">
                <span className="settings-row-copy">
                  <SettingLabel name="retry" />
                  {generationDefaults !== null && (
                    <small>
                      {`전체 기본값: ${
                        generationDefaults.autoRefusalRetryEnabled
                          ? `켜짐 (최대 ${generationDefaults.autoRefusalMaxRetries}회)`
                          : '꺼짐'
                      }`}
                    </small>
                  )}
                </span>
                <span className="settings-row-control">
                  <SegmentedControl<'inherit' | 'on' | 'off'>
                    label={'거절되면 자동으로 다시 생성'}
                    value={
                      value.autoRefusalRetryEnabled === undefined
                        ? 'inherit'
                        : value.autoRefusalRetryEnabled
                          ? 'on'
                          : 'off'
                    }
                    options={[
                      { value: 'inherit', label: '기본값' },
                      { value: 'on', label: '켜기' },
                      { value: 'off', label: '끄기' },
                    ]}
                    onChange={(choice) => {
                      setDirty(true);
                      setNotice(null);
                      setValue(
                        ({
                          autoRefusalRetryEnabled: _enabled,
                          autoRefusalMaxRetries: _max,
                          ...rest
                        }) =>
                          choice === 'inherit'
                            ? rest
                            : choice === 'on'
                              ? {
                                  ...rest,
                                  autoRefusalRetryEnabled: true,
                                  autoRefusalMaxRetries:
                                    generationDefaults?.autoRefusalMaxRetries ?? 2,
                                }
                              : { ...rest, autoRefusalRetryEnabled: false }
                      );
                    }}
                  />
                </span>
              </div>
              {value.autoRefusalRetryEnabled === true && (
                <label className="settings-row">
                  <span className="settings-row-copy">
                    <SettingLabel name="retries" />
                    <small>{`0~${MAX_AUTO_REFUSAL_RETRIES}회`}</small>
                  </span>
                  <span className="settings-row-control">
                    <input
                      type="number"
                      aria-label={'자동 재생성 최대 횟수'}
                      min={0}
                      max={MAX_AUTO_REFUSAL_RETRIES}
                      step={1}
                      required
                      value={
                        Number.isFinite(value.autoRefusalMaxRetries)
                          ? value.autoRefusalMaxRetries
                          : ''
                      }
                      onChange={(event) =>
                        update('autoRefusalMaxRetries', event.target.valueAsNumber)
                      }
                    />
                  </span>
                </label>
              )}
              <label className="settings-row">
                <span className="settings-row-copy">
                  <SettingLabel name="partial" />
                  <small>
                    {generationDefaults !== null
                      ? `전체 기본값: ${PARTIAL_REFUSAL_POLICY_LABELS[generationDefaults.partialRefusalPolicy]} (받아온 본문이 있는 중간 거절에만 적용돼요)`
                      : '받아온 본문이 있는 프로바이더 중간 거절에만 적용돼요.'}
                  </small>
                </span>
                <span className="settings-row-control">
                  <select
                    aria-label={'중간 거절 시 받은 본문'}
                    value={value.partialRefusalPolicy ?? ''}
                    onChange={(event) => {
                      const next = event.target.value;
                      update(
                        'partialRefusalPolicy',
                        next === '' ? undefined : isPartialRefusalPolicy(next) ? next : undefined
                      );
                    }}
                  >
                    <option value="">
                      {generationDefaults !== null
                        ? `기본값 (${PARTIAL_REFUSAL_POLICY_LABELS[generationDefaults.partialRefusalPolicy]})`
                        : '기본값'}
                    </option>
                    <option value="retry">{'자동 재시도 유지'}</option>
                    <option value="hold">{'멈춰서 선택'}</option>
                    <option value="accept">{'즉시 본문으로 반영'}</option>
                  </select>
                </span>
              </label>
              <div className="settings-row">
                <span className="settings-row-copy">
                  <SettingLabel name="cache" />
                  <small>
                    {generationDefaults !== null
                      ? `전체 기본값: ${generationDefaults.promptCacheOptimizePrompt ? '켜짐' : '꺼짐'} (대화 구간 정규화와 카탈로그 순서 고정)`
                      : '대화 구간 정규화와 카탈로그 순서 고정'}
                  </small>
                </span>
                <span className="settings-row-control">
                  <SegmentedControl<'inherit' | 'on' | 'off'>
                    label={'프롬프트 프리픽스 캐시 안정화'}
                    value={
                      value.promptCacheOptimizePrompt === undefined
                        ? 'inherit'
                        : value.promptCacheOptimizePrompt
                          ? 'on'
                          : 'off'
                    }
                    options={[
                      { value: 'inherit', label: '기본값' },
                      { value: 'on', label: '켜기' },
                      { value: 'off', label: '끄기' },
                    ]}
                    onChange={(choice) =>
                      update(
                        'promptCacheOptimizePrompt',
                        choice === 'inherit' ? undefined : choice === 'on'
                      )
                    }
                  />
                </span>
              </div>
              <div className="settings-row">
                <span className="settings-row-copy">
                  <SettingLabel name="isolateLore" />
                  <small>
                    {generationDefaults !== null
                      ? `전체 기본값: ${generationDefaults.promptCacheIsolateDynamicLore ? '켜짐' : '꺼짐'} (Risu 위치 및 동적 CBS 로어 꼬리 배치)`
                      : 'Risu 위치 및 동적 CBS 로어 꼬리 배치'}
                  </small>
                </span>
                <span className="settings-row-control">
                  <SegmentedControl<'inherit' | 'on' | 'off'>
                    label={'동적 위치 로어 꼬리 격리'}
                    value={
                      value.promptCacheIsolateDynamicLore === undefined
                        ? 'inherit'
                        : value.promptCacheIsolateDynamicLore
                          ? 'on'
                          : 'off'
                    }
                    options={[
                      { value: 'inherit', label: '기본값' },
                      { value: 'on', label: '켜기' },
                      { value: 'off', label: '끄기' },
                    ]}
                    onChange={(choice) =>
                      update(
                        'promptCacheIsolateDynamicLore',
                        choice === 'inherit' ? undefined : choice === 'on'
                      )
                    }
                  />
                </span>
              </div>
            </div>
          </details>
          {!hideSaveActions && (
            <div className="form-actions full settings-save-actions">
              {dirty && (
                <button type="button" className="secondary" onClick={() => setConfirmReload(true)}>
                  <UndoIcon size={18} aria-hidden="true" />
                  {'변경 취소'}
                </button>
              )}
              <SaveButton label={'설정 저장'} disabled={!dirty || saving} aria-busy={saving} />
            </div>
          )}
        </fieldset>
        <TransientNotice content={hideSaveActions ? null : notice} />
        {localError && (
          <NoticeBanner tone="error" className="full">
            {localError}
          </NoticeBanner>
        )}
      </form>
      <Dialog
        open={confirmReload}
        title={'생성 설정 변경 취소'}
        variant="confirmation"
        role="alertdialog"
        onClose={() => {
          if (!saving) setConfirmReload(false);
        }}
      >
        <p>{'저장하지 않은 변경 내용을 버릴까요?'}</p>
        <DraftDiscardActions
          open={confirmReload}
          disabled={saving}
          onContinue={() => setConfirmReload(false)}
          onDiscard={() => {
            discard();
            setConfirmReload(false);
          }}
          discardLabel={'변경 버리기'}
        />
      </Dialog>
    </section>
  );
}
