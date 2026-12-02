import { useQuery } from '@tanstack/react-query';
import { ScrollStrip } from '../../ui/ScrollStrip.js';

import { toUiMessage } from '../../lib/api-errors.js';

import { LoadingState } from '../../ui/LoadingState.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import {
  useSettingsSaveHandler,
  type SettingsSaveRegistration,
} from '../settings/useSettingsSaveHandler.js';
import { SettingsIcon } from '../../ui/ui-icons.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ChatProfile, Library } from '../../../core/product.js';
import type { ExternalJudgmentProvider } from '../../../core/judgment-settings.js';
import { chatEndpoints, promptEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { usePromptWorkspace } from '../library/usePromptWorkspace.js';
import { isModelSelectable } from '../providers/model-selection.js';
import { modelLabel } from './storyLabels.js';
import { ContentAttachments } from './ContentAttachments.js';
import { LoreContextPolicyEditor } from './LoreContextPolicyEditor.js';
import type { LoreContextDefaults, LoreContextPolicy } from '../../../core/lore-context.js';
import { queryKeys } from '../../lib/query-client.js';
import '../library/library.css';
import '../settings/settings-actions.css';

export type ProfileSection = 'characters' | 'prompts' | 'models' | 'story' | 'images';
const judgmentProviderLabels: Record<ExternalJudgmentProvider, string> = {
  openai: 'OpenAI Decisions',
  gemini: 'Gemini Decisions',
  'openai-compatible': 'OpenAI Decisions',
  'typesafe-compatible': 'TypeSafe System One',
};
const sections: { id: ProfileSection; titleKey: string }[] = [
  {
    id: 'characters',
    titleKey: '대화 구성',
  },
  {
    id: 'prompts',
    titleKey: '생성 설정',
  },
  {
    id: 'story',
    titleKey: '기억과 메모',
  },
  {
    id: 'images',
    titleKey: '이미지',
  },
];

export function ProfileEditor({
  profile,
  library,
  onSaved,
  onError,
  onDirtyChange,
  onSaveHandlerChange,
  onDiscardHandlerChange,
  onGlobalSettings,
  initialTab = 'characters',
  activeTab,
  hideNavigation = false,
  hideSaveActions = false,
  onSaveRequest,
  disabled = false,
  nextRequest = '',
  loreContextReset = false,
  generationSettings,
}: {
  profile: ChatProfile;
  library: Library;
  onSaved: () => Promise<void>;
  onError: (error: string | null) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  onDiscardHandlerChange?: SettingsSaveRegistration;
  onGlobalSettings: (section: 'models' | 'prompts') => void;
  initialTab?: ProfileSection;
  activeTab?: ProfileSection;
  hideNavigation?: boolean;
  hideSaveActions?: boolean;
  onSaveRequest?: () => void;
  disabled?: boolean;
  nextRequest?: string;
  loreContextReset?: boolean;
  generationSettings?: ReactNode;
}) {
  const form = useRef<HTMLFormElement>(null);
  const [value, setValue] = useState(profile);
  const [dirty, setDirty] = useState(false);
  const { workspace } = usePromptWorkspace();
  const judgment = workspace?.judgment;
  const [attachmentPending, setAttachmentPending] = useState(false);
  const [lorePending, setLorePending] = useState(false),
    [loreResetVersion, setLoreResetVersion] = useState(0);
  const [saving, setSaving] = useState(false);
  const [localTab, setTab] = useState<ProfileSection>(initialTab);
  const selectedTab = activeTab ?? localTab;
  const tab = selectedTab === 'models' ? 'prompts' : selectedTab;
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const loreDefaultsQuery = useQuery<LoreContextDefaults, Error, LoreContextPolicy>({
    queryKey: queryKeys.loreContextDefaults,
    queryFn: ({ signal }) => callEndpoint(promptEndpoints.readLoreContextDefaults, {}, signal),
    select: ({ revision: _revision, ...policy }) => policy,
  });
  const loreDefaults = loreDefaultsQuery.data ?? null;
  const loreDefaultsError = loreDefaultsQuery.isError;
  const retryLoreDefaults = () => {
    void loreDefaultsQuery.refetch();
  };
  useEffect(() => {
    if (!dirty && !lorePending)
      setValue((current) =>
        profile.chatId !== current.chatId || profile.revision >= current.revision
          ? profile
          : current
      );
  }, [profile, dirty, lorePending]);
  useEffect(() => {
    onDirtyChange?.(dirty || lorePending || saving || attachmentPending);
  }, [dirty, lorePending, saving, attachmentPending, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  useSettingsSaveHandler(onSaveHandlerChange, async () => {
    if (saving || attachmentPending || lorePending) return false;
    if (!dirty) return true;
    if (!form.current?.reportValidity()) return false;
    return save(() => saveProfile(value));
  });
  useSettingsSaveHandler(onDiscardHandlerChange, async () => {
    if (saving) return false;
    discardChanges();
    return true;
  });
  const change = (next: ChatProfile) => {
    setValue(next);
    setDirty(true);
    setStatus(null);
  };
  function discardChanges() {
    setValue(profile);
    setDirty(false);
    setLorePending(false);
    setLoreResetVersion((version) => version + 1);
    setError(null);
    setStatus('최신 설정을 불러왔어요.');
    onError(null);
  }
  async function save(work: () => Promise<ChatProfile>) {
    if (lorePending) {
      setError('로어 설정에 입력한 숫자를 확인한 뒤 저장해 주세요.');
      return false;
    }
    setSaving(true);
    onError(null);
    setError(null);
    setStatus(null);
    try {
      const accepted = await work();
      setValue(accepted);
      setDirty(false);
      setStatus('채팅 설정을 저장했어요.');
      setSaving(false);
      void onSaved().catch((caught) => onError(toUiMessage(caught)));
      return true;
    } catch (caught) {
      const failure = toUiMessage(caught);
      setError(failure);
      onError(failure);
      return false;
    } finally {
      setSaving(false);
    }
  }
  const saveProfile = async (next: ChatProfile) =>
    (await callEndpoint(chatEndpoints.updateProfile, {
      chatId: profile.chatId,
      ...profileBody(next),
    })) as ChatProfile;
  const profileBody = (next: ChatProfile) => ({
    expectedRevision: next.revision,
    pinned: next.pinned ?? {},
    authorNote: next.authorNote ?? '',
    image: next.image,
    ...(next.packageAttachments ? { packageAttachments: next.packageAttachments } : {}),
    ...(next.loreContext ? { loreContext: next.loreContext } : {}),
  });
  const promptId = value.pinned?.mainPromptPresetId;
  const promptChoices = library.promptPresets?.filter((item) => item.role === 'main') ?? [];
  const pinnedPrompt = promptChoices.find((item) => item.id === promptId);
  const modelId = value.pinned?.mainModel?.id;
  const selectedModelId = modelId ?? workspace?.modelRoutes.main?.id;
  const selectedModel = library.models.find((item) => item.id === selectedModelId);
  const modelAvailable =
    !!selectedModel && isModelSelectable(selectedModel, library.models, library.connections);
  const modelChoices = library.models.filter((item) =>
    isModelSelectable(item, library.models, library.connections)
  );
  const globalModelSettingsAction = (
    <button type="button" className="secondary" onClick={() => onGlobalSettings('models')}>
      <SettingsIcon size={18} aria-hidden="true" />
      {'역할별 모델'}
    </button>
  );
  return (
    <section className="profile-editor" data-testid="profile-editor" aria-label={'채팅 설정'}>
      <ScrollStrip
        hidden={hideNavigation}
        className="profile-tabs"
        role="tablist"
        aria-label={'채팅 설정 분류'}
        onKeyDown={(event) => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const index = sections.findIndex((item) => item.id === tab);
          const next =
            event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? sections.length - 1
                : (index + (event.key === 'ArrowRight' ? 1 : -1) + sections.length) %
                  sections.length;
          setTab(sections[next].id);
          (event.currentTarget.querySelectorAll('button')[next] as HTMLButtonElement).focus();
        }}
      >
        {sections.map((item) => (
          <button
            type="button"
            role="tab"
            id={`profile-tab-${item.id}`}
            aria-selected={tab === item.id}
            aria-controls="profile-fields"
            tabIndex={tab === item.id ? 0 : -1}
            key={item.id}
            className="secondary"
            onClick={() => setTab(item.id)}
          >
            {item.titleKey}
          </button>
        ))}
      </ScrollStrip>
      <form
        ref={form}
        onSubmit={(event) => {
          event.preventDefault();
          if (onSaveRequest) return onSaveRequest();
          void save(() => saveProfile(value));
        }}
      >
        <div
          id={hideNavigation ? undefined : 'profile-fields'}
          role={hideNavigation ? undefined : 'tabpanel'}
          aria-labelledby={hideNavigation ? undefined : `profile-tab-${tab}`}
        >
          <fieldset className="profile-fields" disabled={saving || disabled}>
            <div hidden={tab !== 'characters'} className="settings-group">
              <h3 className={hideNavigation ? 'sr-only' : 'settings-group-heading'}>
                {'대화 자료'}
              </h3>
              <ContentAttachments
                profile={value}
                library={library}
                onChange={change}
                onError={onError}
                onPendingChange={setAttachmentPending}
              />
            </div>
            <div hidden={tab !== 'images'} className="chat-profile-image-options settings-group">
              <h3 className="settings-group-heading">{'배치에 쓸 수 있는 이미지'}</h3>
              <div className="settings-group-body">
                <div className="settings-row">
                  <span className="settings-row-copy">
                    <strong>{'이미지 배치 담당'}</strong>
                    <small>
                      {'본문 모델이 직접 배치하거나 별도 판단 모델이 장면 내 위치를 결정해요.'}
                    </small>
                  </span>
                  <span className="settings-row-control">
                    <SegmentedControl<'writer' | 'jev'>
                      label={'이미지 배치 담당'}
                      value={value.image ? 'jev' : 'writer'}
                      options={[
                        { value: 'writer', label: '본문 모델' },
                        { value: 'jev', label: '판단 모델' },
                      ]}
                      onChange={(next) => change({ ...value, image: next === 'jev' })}
                    />
                  </span>
                </div>
              </div>
            </div>
            <div hidden={tab !== 'story'}>
              {!loreDefaults &&
                (loreDefaultsError ? (
                  <div>
                    <p className="error" role="alert">
                      {
                        '로어 컨텍스트 기본값을 불러오지 못했어요. 현재 채팅 설정은 계속 편집할 수 있어요.'
                      }
                    </p>
                    <button type="button" className="secondary" onClick={retryLoreDefaults}>
                      {'기본값 다시 불러오기'}
                    </button>
                  </div>
                ) : (
                  <LoadingState
                    presentation="inline"
                    label={'로어 컨텍스트 기본값을 불러오는 중이에요…'}
                  />
                ))}
              <LoreContextPolicyEditor
                key={`${profile.chatId}:${loreResetVersion}`}
                value={value.loreContext}
                onChange={(loreContext) => change({ ...value, loreContext })}
                onPendingChange={setLorePending}
                chatId={profile.chatId}
                profileRevision={value.revision}
                request={nextRequest}
                reset={loreContextReset}
                defaults={loreDefaults}
              />
            </div>
            <div hidden={tab !== 'prompts'} className="chat-profile-model-options settings-group">
              <header className="settings-group-heading">
                <h3>{'모델과 프롬프트'}</h3>
              </header>
              <div className="settings-group-body">
                <label className="settings-row">
                  <span className="settings-row-copy">
                    <strong>{'본문 모델'}</strong>
                  </span>
                  <span className="settings-row-control">
                    <select
                      aria-label={'이 채팅의 본문 모델'}
                      value={modelId ?? ''}
                      onChange={(event) =>
                        change({
                          ...value,
                          pinned: {
                            ...value.pinned,
                            mainModel: event.target.value ? { id: event.target.value } : undefined,
                          },
                        })
                      }
                    >
                      <option value="">
                        {`기본값 따르기: ${
                          library.models.find((item) => item.id === workspace?.modelRoutes.main?.id)
                            ?.title ?? '미지정 또는 확인 필요'
                        }`}
                      </option>
                      {modelId && !modelChoices.some((item) => item.id === modelId) && (
                        <option value={modelId}>
                          {`사용 불가: ${selectedModel?.title ?? modelId}`}
                        </option>
                      )}
                      {modelChoices.map((item) => (
                        <option key={item.id} value={item.id}>
                          {modelLabel(item, library)}
                        </option>
                      ))}
                    </select>
                  </span>
                </label>
                <label className="settings-row">
                  <span className="settings-row-copy">
                    <strong>{'창작 프롬프트'}</strong>
                  </span>
                  <span className="settings-row-control">
                    <select
                      aria-label={'이 채팅의 창작 프롬프트'}
                      value={promptId ?? ''}
                      onChange={(event) =>
                        change({
                          ...value,
                          pinned: {
                            ...value.pinned,
                            mainPromptPresetId: event.target.value || undefined,
                          },
                        })
                      }
                    >
                      <option value="">
                        {`기본값 따르기: ${workspace?.main.title ?? '불러오는 중…'}`}
                      </option>
                      {promptId && !pinnedPrompt && (
                        <option value={promptId}>{`사용 불가: ${promptId}`}</option>
                      )}
                      {promptChoices.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.title}
                        </option>
                      ))}
                    </select>
                  </span>
                </label>
                {promptId && !pinnedPrompt && (
                  <p className="error" role="alert">
                    {
                      '이 채팅에 지정한 창작 프롬프트를 사용할 수 없어 새 원문을 생성할 수 없어요. 다른 프롬프트를 고르거나 ‘기본값 따르기’로 바꿔 저장해 주세요.'
                    }
                  </p>
                )}
                <label className="settings-row settings-row-stack">
                  <span className="settings-row-copy">
                    <strong>{'작가 노트'}</strong>
                    <small>{'이 채팅의 전개 방향, 문체, 강조할 지침을 상시 전달해요.'}</small>
                  </span>
                  <textarea
                    aria-label={'작가 노트'}
                    rows={5}
                    maxLength={32000}
                    value={value.authorNote ?? ''}
                    onChange={(event) => change({ ...value, authorNote: event.target.value })}
                  />
                </label>
              </div>
              {!modelAvailable && workspace ? (
                <NoticeBanner tone="error" actions={globalModelSettingsAction}>
                  {!selectedModelId
                    ? '본문 모델이 지정되지 않아 새 생성을 시작할 수 없어요.'
                    : '선택한 본문 모델을 사용할 수 없어 새 원문을 생성할 수 없어요. 사용 가능한 모델을 고르거나 설정 > 역할별 모델을 확인해 주세요.'}
                </NoticeBanner>
              ) : (
                <div className="form-actions">{globalModelSettingsAction}</div>
              )}
            </div>
          </fieldset>
        </div>
        {profile.revision > value.revision && dirty && (
          <p className="error" role="alert">
            {'채팅 설정이 바뀌었어요. 최신 설정을 확인한 뒤 다시 저장해 주세요.'}
          </p>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div
          className="profile-savebar form-actions settings-save-actions"
          hidden={hideSaveActions || (tab !== 'characters' && !dirty && !lorePending)}
        >
          {(dirty || lorePending) && (
            <button type="button" className="secondary" disabled={saving} onClick={discardChanges}>
              {'변경 취소'}
            </button>
          )}
          {(saving || dirty || lorePending) && (
            <span role="status">{saving ? '저장 중…' : '저장하지 않은 변경이 있어요.'}</span>
          )}
          <SaveButton
            label={'채팅 설정 저장'}
            disabled={saving || !dirty || lorePending}
            aria-busy={saving}
          />
        </div>
        <TransientNotice content={hideSaveActions ? null : status} />
      </form>
      {generationSettings}
      <div hidden={tab !== 'prompts'} className="settings-inherited settings-group">
        <h4 className="settings-group-heading">{'기본값에서 사용하는 모델'}</h4>
        <dl className="settings-group-body">
          <div>
            <dt>{'번역'}</dt>
            <dd>
              {library.models.find((item) => item.id === workspace?.modelRoutes.translation?.id)
                ?.title ??
                (workspace
                  ? workspace.modelRoutes.translation?.id
                    ? '사용 불가: 등록된 모델을 찾을 수 없어요'
                    : '사용할 모델 미지정'
                  : '불러오는 중…')}
            </dd>
          </div>
          <div>
            <dt>{'판단 모델'}</dt>
            <dd>
              {!workspace
                ? '불러오는 중…'
                : judgment && judgment.provider !== 'typesafe'
                  ? `${judgmentProviderLabels[judgment.provider]} (${judgment.modelId})`
                  : 'JEV'}
            </dd>
          </div>
        </dl>
      </div>
      <div hidden={tab !== 'prompts'} className="settings-inherited settings-group">
        <h4 className="settings-group-heading">{'기본값에서 사용하는 프롬프트'}</h4>
        <dl className="settings-group-body">
          <div>
            <dt>{'번역'}</dt>
            <dd>{workspace?.translation.title ?? '불러오는 중…'}</dd>
          </div>
        </dl>
        <div className="form-actions">
          <button type="button" className="secondary" onClick={() => onGlobalSettings('prompts')}>
            <SettingsIcon size={18} aria-hidden="true" />
            {'기본 프롬프트'}
          </button>
        </div>
      </div>
    </section>
  );
}
