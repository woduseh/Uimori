import { useQuery } from '@tanstack/react-query';
import { toUiMessage } from './api-errors.js';
import { TransientNotice } from './TransientNotice.js';
import { NoticeBanner } from './NoticeBanner.js';
import { Dialog } from './Dialog.js';
import { DraftDiscardActions } from './DraftDiscardActions.js';
import { useSettingsSaveHandler, type SettingsSaveRegistration } from './useSettingsSaveHandler.js';
import { UndoIcon } from './ui-icons.js';
import { SaveButton } from './SaveButton.js';
import { Switch } from './BooleanControls.js';
import './settings-actions.css';
import { useEffect, useRef, useState } from 'react';
import type { Chat, Settings } from '../core/types.js';
import {
  isAutoRefusalRetryCount,
  MAX_AUTO_REFUSAL_RETRIES,
  MAX_MAIN_MODEL_CALLS,
  type ChatGenerationDefaults,
} from '../core/chat-settings.js';
import { chatEndpoints, translationEndpoints } from '#contracts';
import { api, callEndpoint } from './api.js';
import { queryKeys } from './lib/query-client.js';
import { StoryUiStyleSelect } from './StoryUiStyleSelect.js';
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
      setLocalError('작업당 모델 호출 한도는 1~128 사이의 정수로 입력해 주세요.');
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
      const saved = await api<Chat>(
        `/chats/${chat.id}/settings`,
        { ...value, expectedSettingsRevision: revision },
        'PATCH'
      );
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
            <div className="settings-group-body">
              <label className="settings-row">
                <span className="settings-row-copy">
                  <strong>{'본문 생성 후 자동 번역'}</strong>
                </span>
                <select
                  aria-label={'본문 생성 후 자동 번역'}
                  value={
                    value.autoTranslate === undefined
                      ? 'inherit'
                      : value.autoTranslate
                        ? 'on'
                        : 'off'
                  }
                  onChange={(event) =>
                    update(
                      'autoTranslate',
                      event.target.value === 'inherit' ? undefined : event.target.value === 'on'
                    )
                  }
                >
                  <option value="inherit">
                    {globalAutoTranslate === null
                      ? '기본값 따르기'
                      : `기본값 따르기: ${globalAutoTranslate ? '켜짐' : '꺼짐'}`}
                  </option>
                  <option value="on">{'이 채팅에서 켜기'}</option>
                  <option value="off">{'이 채팅에서 끄기'}</option>
                </select>
              </label>
              <label className="settings-row settings-row-toggle">
                <span className="settings-row-copy">
                  <strong>{'이야기 UI'}</strong>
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
                    <strong>{'이야기 UI 스타일'}</strong>
                  </span>
                  <StoryUiStyleSelect
                    value={value.storyUiStyle ?? 'auto'}
                    onChange={(style) => update('storyUiStyle', style)}
                  />
                </label>
              )}
            </div>
          </div>
          <details className="settings-group full">
            <summary>{'고급 실행 설정'}</summary>
            <div className="settings-group-body">
              <label className="settings-row">
                <span className="settings-row-copy">
                  <strong>{'작업당 모델 호출 한도'}</strong>
                  <small>{'1~128회'}</small>
                </span>
                <input
                  type="number"
                  aria-label={'작업당 모델 호출 한도'}
                  min={1}
                  max={MAX_MAIN_MODEL_CALLS}
                  step={1}
                  required
                  value={Number.isFinite(value.maxCalls) ? value.maxCalls : ''}
                  onChange={(event) => update('maxCalls', event.target.valueAsNumber)}
                />
              </label>
              <label className="settings-row">
                <span className="settings-row-copy">
                  <strong>{'거절되면 자동으로 다시 생성'}</strong>
                </span>
                <select
                  aria-label={'거절되면 자동으로 다시 생성'}
                  value={
                    value.autoRefusalRetryEnabled === undefined
                      ? 'inherit'
                      : value.autoRefusalRetryEnabled
                        ? 'on'
                        : 'off'
                  }
                  onChange={(event) => {
                    const choice = event.target.value;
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
                >
                  <option value="inherit">
                    {generationDefaults === null
                      ? '기본값 따르기'
                      : `기본값 따르기: ${
                          generationDefaults.autoRefusalRetryEnabled
                            ? `켜짐, 최대 ${generationDefaults.autoRefusalMaxRetries}회`
                            : '꺼짐'
                        }`}
                  </option>
                  <option value="on">{'이 채팅에서 켜기'}</option>
                  <option value="off">{'이 채팅에서 끄기'}</option>
                </select>
              </label>
              {value.autoRefusalRetryEnabled === true && (
                <label className="settings-row">
                  <span className="settings-row-copy">
                    <strong>{'자동 재생성 최대 횟수'}</strong>
                    <small>{`0~${MAX_AUTO_REFUSAL_RETRIES}회`}</small>
                  </span>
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
                </label>
              )}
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
