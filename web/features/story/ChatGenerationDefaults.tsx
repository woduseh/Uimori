import {
  chatEndpoints,
  type GenerationPolicy,
  libraryEndpoints,
  type UpdateGenerationPolicy,
} from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useState } from 'react';
import {
  isAutoRefusalRetryCount,
  isPartialRefusalPolicy,
  MAX_AUTO_REFUSAL_RETRIES,
  MAX_MAIN_MODEL_CALLS,
} from '../../../core/chat-settings.js';
import type { Library } from '../../../core/product.js';
import {
  MAX_TRANSLATION_PREVIOUS_SCENE_TOKENS,
  type TranslationPolicy,
} from '../../../core/translation-settings.js';
import {
  isWrittenLanguage,
  WRITTEN_LANGUAGES,
  type WrittenLanguage,
} from '../../../core/written-language.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { Switch } from '../../ui/BooleanControls.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { useModelSelection } from '../providers/model-selection.js';
import { StoryUiStyleSelect } from '../reader/StoryUiStyleSelect.js';
import { InputSuggestionSettingsPanel } from './InputSuggestionSettingsPanel.js';
import { modelOptionLabel } from './storyLabels.js';
import { MainCallLimitField } from '../settings/MainCallLimitField.js';
import { SettingLabel, settingFields } from '../settings/setting-fields.js';
import type { SettingTarget } from '../settings/settings-categories.js';

const LANGUAGE_NAMES: Record<WrittenLanguage, string> = {
  ko: '한국어',
  en: 'English',
  ja: '日本語',
  zh: '中文',
};

function GenerationGroup({
  title,
  target,
  children,
}: {
  title: string;
  target?: SettingTarget;
  children: ReactNode;
}) {
  return (
    <section className="settings-group" aria-label={title}>
      <h3 data-setting={target}>{title}</h3>
      <div className="settings-group-body">{children}</div>
    </section>
  );
}

export function ChatGenerationDefaults() {
  const queryClient = useQueryClient();
  const [maxCallsDraft, setMaxCallsDraft] = useState('');
  const [retriesDraft, setRetriesDraft] = useState('');
  const [prevTokensDraft, setPrevTokensDraft] = useState('');
  const [translationCallsDraft, setTranslationCallsDraft] = useState('');
  const [translationRetriesDraft, setTranslationRetriesDraft] = useState('');
  const [mainThresholdDraft, setMainThresholdDraft] = useState('');
  const [translationThresholdDraft, setTranslationThresholdDraft] = useState('');
  const [writeError, setWriteError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const query = useQuery<GenerationPolicy>({
    queryKey: queryKeys.generationPolicy,
    queryFn: ({ signal }) => callEndpoint(chatEndpoints.readGenerationPolicy, {}, signal),
    refetchOnWindowFocus: false,
  });
  const libraryQuery = useQuery<Library>({
    queryKey: queryKeys.library,
    queryFn: ({ signal }) =>
      callEndpoint(libraryEndpoints.readLibrary, { view: 'summary' }, signal) as Promise<Library>,
    refetchOnWindowFocus: false,
  });

  const policy = query.data ?? null;
  const defaults = policy?.chat ?? null;
  const translationDefaults = policy?.translation ?? null;
  const translationPolicy = (policy?.translationPolicy as TranslationPolicy | undefined) ?? null;

  const library = libraryQuery.data;
  const { choices: selectableModels } = useModelSelection(
    library?.models ?? [],
    library?.connections ?? []
  );

  const selectedFallbackId = defaults?.refusalFallbackModel?.id ?? '';
  const selectedFallbackUnavailable =
    !!selectedFallbackId && !selectableModels.some((item) => item.id === selectedFallbackId);
  const selectedFallbackLabel =
    library?.models.find((item) => item.id === selectedFallbackId)?.title ??
    '선택한 모델을 찾을 수 없어요';

  const selectedTransFallbackId = translationDefaults?.refusalFallbackModel?.id ?? '';
  const selectedTransFallbackUnavailable =
    !!selectedTransFallbackId &&
    !selectableModels.some((item) => item.id === selectedTransFallbackId);
  const selectedTransFallbackLabel =
    library?.models.find((item) => item.id === selectedTransFallbackId)?.title ??
    '선택한 모델을 찾을 수 없어요';

  const loading = query.isPending || (query.isFetching && !policy);
  const error = writeError ?? (query.error ? toUiMessage(query.error) : null);

  useEffect(() => {
    if (!policy || saving) return;
    const tp = policy.translationPolicy as TranslationPolicy;
    setMaxCallsDraft(String(policy.chat.maxCalls));
    setRetriesDraft(String(policy.chat.autoRefusalMaxRetries));
    setPrevTokensDraft(tp.previousSceneTokens !== undefined ? String(tp.previousSceneTokens) : '');
    setTranslationCallsDraft(String(tp.maxCalls));
    setTranslationRetriesDraft(String(tp.maxRetries));
    setMainThresholdDraft(String(policy.mainJudgmentThreshold));
    setTranslationThresholdDraft(String(tp.judgment.threshold));
  }, [policy, saving]);

  async function savePatch(patch: UpdateGenerationPolicy) {
    if (!policy) return;
    setSaving(true);
    setWriteError(null);
    const optimistic: GenerationPolicy = {
      ...policy,
      chat: patch.chat ? { ...policy.chat, ...patch.chat } : policy.chat,
      translation: patch.translation
        ? { ...policy.translation, ...patch.translation }
        : policy.translation,
      translationPolicy:
        patch.translationPolicy !== undefined ? patch.translationPolicy : policy.translationPolicy,
      mainJudgmentEnabled:
        patch.mainJudgmentEnabled !== undefined
          ? patch.mainJudgmentEnabled
          : policy.mainJudgmentEnabled,
      mainJudgmentThreshold:
        typeof patch.mainJudgmentThreshold === 'number'
          ? patch.mainJudgmentThreshold
          : policy.mainJudgmentThreshold,
    };
    queryClient.setQueryData(queryKeys.generationPolicy, optimistic);
    try {
      const saved = await callEndpoint(chatEndpoints.updateGenerationPolicy, patch);
      queryClient.setQueryData(queryKeys.generationPolicy, saved);
      queryClient.setQueryData(queryKeys.chatGenerationDefaults, saved.chat);
      queryClient.setQueryData(queryKeys.autoTranslationDefaults, saved.translation);
      if (
        patch.translationPolicy !== undefined ||
        patch.mainJudgmentEnabled !== undefined ||
        patch.mainJudgmentThreshold !== undefined
      ) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.promptWorkspace });
      }
    } catch (cause) {
      queryClient.setQueryData(queryKeys.generationPolicy, policy);
      setWriteError(toUiMessage(cause));
    } finally {
      setSaving(false);
    }
  }

  function updateTranslationPolicy(patch: Partial<TranslationPolicy>) {
    if (!translationPolicy) return;
    void savePatch({ translationPolicy: { ...translationPolicy, ...patch } });
  }

  function commitMaxCalls() {
    if (!defaults) return;
    const maxCalls = Number(maxCallsDraft);
    if (maxCalls === defaults.maxCalls) return;
    if (!Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > MAX_MAIN_MODEL_CALLS) {
      setMaxCallsDraft(String(defaults.maxCalls));
      setWriteError('본문 모델 호출 한도는 1~128 사이의 정수로 입력해 주세요.');
      return;
    }
    void savePatch({ chat: { maxCalls } });
  }

  function commitRetries() {
    if (!defaults) return;
    const autoRefusalMaxRetries = Number(retriesDraft);
    if (autoRefusalMaxRetries === defaults.autoRefusalMaxRetries) return;
    if (!retriesDraft.trim() || !isAutoRefusalRetryCount(autoRefusalMaxRetries)) {
      setRetriesDraft(String(defaults.autoRefusalMaxRetries));
      setWriteError(
        `자동 재생성 횟수는 0~${MAX_AUTO_REFUSAL_RETRIES} 사이의 정수로 입력해 주세요.`
      );
      return;
    }
    void savePatch({ chat: { autoRefusalMaxRetries } });
  }

  function commitPrevTokens() {
    if (!translationPolicy) return;
    const trimmed = prevTokensDraft.trim();
    const next = trimmed === '' ? undefined : Number(trimmed);
    if (next === translationPolicy.previousSceneTokens) return;
    if (
      next !== undefined &&
      (!Number.isInteger(next) || next < 0 || next > MAX_TRANSLATION_PREVIOUS_SCENE_TOKENS)
    ) {
      setPrevTokensDraft(
        translationPolicy.previousSceneTokens !== undefined
          ? String(translationPolicy.previousSceneTokens)
          : ''
      );
      setWriteError(
        `이전 두 장면 참고 토큰 한도는 0~${MAX_TRANSLATION_PREVIOUS_SCENE_TOKENS} 사이의 정수로 입력해 주세요.`
      );
      return;
    }
    updateTranslationPolicy({ previousSceneTokens: next });
  }

  function commitTranslationCalls() {
    if (!translationPolicy) return;
    const maxCalls = Number(translationCallsDraft);
    if (maxCalls === translationPolicy.maxCalls) return;
    if (!Number.isInteger(maxCalls) || maxCalls < 2 || maxCalls > 64) {
      setTranslationCallsDraft(String(translationPolicy.maxCalls));
      setWriteError('번역 작업 호출 한도는 2~64 사이의 정수로 입력해 주세요.');
      return;
    }
    updateTranslationPolicy({ maxCalls });
  }

  function commitTranslationRetries() {
    if (!translationPolicy) return;
    const maxRetries = Number(translationRetriesDraft);
    if (maxRetries === translationPolicy.maxRetries) return;
    if (
      !translationRetriesDraft.trim() ||
      !Number.isInteger(maxRetries) ||
      maxRetries < 0 ||
      maxRetries > 5
    ) {
      setTranslationRetriesDraft(String(translationPolicy.maxRetries));
      setWriteError('번역 자동 재시도 횟수는 0~5 사이의 정수로 입력해 주세요.');
      return;
    }
    updateTranslationPolicy({ maxRetries });
  }

  function commitMainThreshold() {
    if (!policy) return;
    const threshold = Number(mainThresholdDraft);
    if (threshold === policy.mainJudgmentThreshold) return;
    if (!Number.isFinite(threshold) || threshold <= 0.5 || threshold > 1) {
      setMainThresholdDraft(String(policy.mainJudgmentThreshold));
      setWriteError('본문 거절 확신 기준은 0.51~1.00 사이로 입력해 주세요.');
      return;
    }
    void savePatch({ mainJudgmentThreshold: threshold });
  }

  function commitTranslationThreshold() {
    if (!translationPolicy) return;
    const threshold = Number(translationThresholdDraft);
    if (threshold === translationPolicy.judgment.threshold) return;
    if (!Number.isFinite(threshold) || threshold <= 0.5 || threshold > 1) {
      setTranslationThresholdDraft(String(translationPolicy.judgment.threshold));
      setWriteError('번역 거절 확신 기준은 0.51~1.00 사이로 입력해 주세요.');
      return;
    }
    updateTranslationPolicy({
      judgment: { ...translationPolicy.judgment, threshold },
    });
  }

  const translationJudgmentEnabled = translationPolicy?.judgment.enabled !== false;
  const retryProviderRefusal =
    translationPolicy?.retryProviderRefusal ?? translationJudgmentEnabled;

  return (
    <div className="settings-section settings-stack">
      <LoadingState
        presentation="placeholder"
        loading={loading}
        error={!policy ? error : null}
        label={'생성 기본값을 불러오는 중이에요…'}
        errorLabel={'생성 기본값을 불러오지 못했어요.'}
        onRetry={() => {
          setWriteError(null);
          void query.refetch();
        }}
      />
      {policy && defaults && translationDefaults && translationPolicy && (
        <>
          <GenerationGroup title="새 채팅">
            <MainCallLimitField
              value={maxCallsDraft}
              onChange={(event) => setMaxCallsDraft(event.target.value)}
              onBlur={commitMaxCalls}
              onKeyDown={(event) => {
                if (event.key === 'Enter') commitMaxCalls();
              }}
            />
            <label className="settings-row settings-row-toggle">
              <span className="settings-row-copy">
                <SettingLabel name="webSearch" />
                <small>{'고증이 필요할 때 본문 모델이 웹을 검색해요.'}</small>
              </span>
              <span className="settings-row-control">
                <Switch
                  aria-label={'웹 검색'}
                  checked={defaults.webSearch}
                  onChange={(event) =>
                    void savePatch({ chat: { webSearch: event.target.checked } })
                  }
                />
              </span>
            </label>
            <label className="settings-row settings-row-toggle">
              <span className="settings-row-copy">
                <SettingLabel name="storyUi" />
              </span>
              <span className="settings-row-control">
                <Switch
                  aria-label={'이야기 UI'}
                  checked={defaults.storyUi}
                  onChange={(event) => void savePatch({ chat: { storyUi: event.target.checked } })}
                />
              </span>
            </label>
            {defaults.storyUi && (
              <label className="settings-row">
                <span className="settings-row-copy">
                  <SettingLabel name="storyStyle" />
                </span>
                <StoryUiStyleSelect
                  aria-label={'이야기 UI 스타일'}
                  value={defaults.storyUiStyle}
                  onChange={(storyUiStyle) => void savePatch({ chat: { storyUiStyle } })}
                />
              </label>
            )}
          </GenerationGroup>

          <GenerationGroup title="생성과 표시" target="generationDisplay">
            <label className="settings-row settings-row-toggle">
              <span className="settings-row-copy">
                <SettingLabel name="assets" />
                <small>{'끄면 기본값으로 봇 내장 에셋을 숨기고 에셋 목록 토큰을 줄여요.'}</small>
              </span>
              <span className="settings-row-control">
                <Switch
                  aria-label={'봇 에셋 사용'}
                  checked={defaults.botAssets}
                  onChange={(event) =>
                    void savePatch({ chat: { botAssets: event.target.checked } })
                  }
                />
              </span>
            </label>
            <label className="settings-row">
              <span className="settings-row-copy">
                <SettingLabel name="titleLanguage" />
              </span>
              <select
                aria-label={'자동 제목 언어'}
                value={defaults.titleLanguage}
                onChange={(event) =>
                  void savePatch({
                    chat: { titleLanguage: event.target.value === 'story' ? 'story' : 'ko' },
                  })
                }
              >
                <option value="ko">{'한국어'}</option>
                <option value="story">{'원고 주 언어 따라가기'}</option>
              </select>
            </label>
          </GenerationGroup>

          <GenerationGroup title="다음 입력 제안" target="inputSuggestion">
            <InputSuggestionSettingsPanel
              library={library}
              models={library ? selectableModels : undefined}
              modelsFailed={libraryQuery.isError}
            />
            {!library && libraryQuery.error && (
              <LoadingState
                presentation="inline"
                errorLabel="제안 모델을 불러오지 못했어요."
                error={toUiMessage(libraryQuery.error)}
                onRetry={() => void libraryQuery.refetch()}
              />
            )}
          </GenerationGroup>

          <GenerationGroup title="번역 정책" target="translationPolicy">
            <label className="settings-row settings-row-toggle">
              <span className="settings-row-copy">
                <SettingLabel name="autoTranslate" />
              </span>
              <span className="settings-row-control">
                <Switch
                  aria-label={'자동 번역 기본값'}
                  checked={translationDefaults.autoTranslate}
                  onChange={(event) =>
                    void savePatch({ translation: { autoTranslate: event.target.checked } })
                  }
                />
              </span>
            </label>
            <label className="settings-row">
              <span className="settings-row-copy">
                <SettingLabel name="translationLanguage" />
                <small>{'원문이 같은 언어면 자동 번역 생략'}</small>
              </span>
              <select
                aria-label={'번역 결과 언어'}
                value={translationDefaults.translationLanguage ?? ''}
                onChange={(event) =>
                  void savePatch({
                    translation: {
                      translationLanguage: isWrittenLanguage(event.target.value)
                        ? event.target.value
                        : null,
                    },
                  })
                }
              >
                {WRITTEN_LANGUAGES.map((language) => (
                  <option key={language} value={language} lang={language}>
                    {LANGUAGE_NAMES[language]}
                  </option>
                ))}
                <option value="">{'항상 번역'}</option>
              </select>
            </label>
            <label className="settings-row">
              <span className="settings-row-copy">
                <SettingLabel name="translationContext" />
              </span>
              <select
                aria-label={'번역 참고 범위'}
                value={translationPolicy.contextMode ?? 'full'}
                onChange={(event) =>
                  updateTranslationPolicy({
                    contextMode: event.target.value as 'full' | 'source-only',
                  })
                }
              >
                <option value="full">{'관련 자료 포함'}</option>
                <option value="source-only">{'본문과 번역 지침만'}</option>
              </select>
            </label>
            {translationPolicy.contextMode !== 'source-only' && (
              <div className="settings-row">
                <div className="settings-row-copy">
                  <label htmlFor="gen-translation-prev-tokens" data-setting="previousTokens">
                    {settingFields.previousTokens[0]}
                  </label>
                </div>
                <div className="settings-row-control">
                  <input
                    id="gen-translation-prev-tokens"
                    type="number"
                    min={0}
                    max={MAX_TRANSLATION_PREVIOUS_SCENE_TOKENS}
                    step={1}
                    value={prevTokensDraft}
                    placeholder={'제한 없음'}
                    onChange={(event) => setPrevTokensDraft(event.target.value)}
                    onBlur={commitPrevTokens}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') commitPrevTokens();
                    }}
                  />
                </div>
              </div>
            )}
            <div className="settings-row">
              <div className="settings-row-copy">
                <label htmlFor="gen-translation-call-limit" data-setting="translationLimit">
                  {settingFields.translationLimit[0]}
                </label>
                <small>{'2~64회'}</small>
              </div>
              <div className="settings-row-control">
                <input
                  id="gen-translation-call-limit"
                  aria-label={'번역 작업 호출 한도'}
                  type="number"
                  min={2}
                  max={64}
                  step={1}
                  value={translationCallsDraft}
                  onChange={(event) => setTranslationCallsDraft(event.target.value)}
                  onBlur={commitTranslationCalls}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') commitTranslationCalls();
                  }}
                />
              </div>
            </div>
            <div className="settings-row settings-row-toggle">
              <div className="settings-row-copy">
                <SettingLabel name="translationRefusal" />
              </div>
              <div className="settings-row-control">
                <Switch
                  aria-label={'번역 거절 감지 사용'}
                  checked={translationJudgmentEnabled}
                  onChange={(event) =>
                    updateTranslationPolicy({
                      retryProviderRefusal,
                      judgment: {
                        ...translationPolicy.judgment,
                        enabled: event.target.checked,
                      },
                    })
                  }
                />
              </div>
            </div>
            {translationJudgmentEnabled && (
              <div className="settings-row">
                <div className="settings-row-copy">
                  <label htmlFor="gen-translation-refusal-threshold">{'번역 거절 확신 기준'}</label>
                  <small>{'0.51~1.00'}</small>
                </div>
                <div className="settings-row-control">
                  <input
                    id="gen-translation-refusal-threshold"
                    aria-label={'번역 거절 확신 기준'}
                    type="number"
                    min="0.51"
                    max="1"
                    step="0.01"
                    value={translationThresholdDraft}
                    onChange={(event) => setTranslationThresholdDraft(event.target.value)}
                    onBlur={commitTranslationThreshold}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') commitTranslationThreshold();
                    }}
                  />
                </div>
              </div>
            )}
            <div className="settings-row settings-row-toggle">
              <div className="settings-row-copy">
                <label htmlFor="gen-translation-provider-retry" data-setting="providerRetry">
                  {settingFields.providerRetry[0]}
                </label>
              </div>
              <div className="settings-row-control">
                <Switch
                  id="gen-translation-provider-retry"
                  checked={retryProviderRefusal}
                  onChange={(event) =>
                    updateTranslationPolicy({ retryProviderRefusal: event.target.checked })
                  }
                />
              </div>
            </div>
            {(translationJudgmentEnabled || retryProviderRefusal) && (
              <div className="settings-row">
                <div className="settings-row-copy">
                  <label htmlFor="gen-translation-retries" data-setting="translationRetries">
                    {settingFields.translationRetries[0]}
                  </label>
                  <small>{'0~5회'}</small>
                </div>
                <div className="settings-row-control">
                  <input
                    id="gen-translation-retries"
                    aria-label={'번역 자동 재요청 횟수'}
                    type="number"
                    min={0}
                    max={5}
                    step={1}
                    value={translationRetriesDraft}
                    onChange={(event) => setTranslationRetriesDraft(event.target.value)}
                    onBlur={commitTranslationRetries}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') commitTranslationRetries();
                    }}
                  />
                </div>
              </div>
            )}
            <label className="settings-row">
              <span className="settings-row-copy">
                <SettingLabel name="translationFallback" />
              </span>
              <select
                aria-label={'번역 거절 시 대체 모델'}
                value={selectedTransFallbackId}
                onChange={(event) =>
                  void savePatch({
                    translation: {
                      refusalFallbackModel: event.target.value ? { id: event.target.value } : null,
                    },
                  })
                }
              >
                <option value="">{'사용 안 함 (같은 모델로 재시도)'}</option>
                {selectedTransFallbackUnavailable && (
                  <option value={selectedTransFallbackId} disabled>
                    {`${selectedTransFallbackLabel} (사용 불가)`}
                  </option>
                )}
                {selectableModels.map((model) => (
                  <option key={model.id} value={model.id}>
                    {modelOptionLabel(model, library, {
                      includeAsync: true,
                      candidates: selectableModels,
                    })}
                  </option>
                ))}
              </select>
            </label>
          </GenerationGroup>

          <GenerationGroup title="거절 처리" target="refusalHandling">
            <div className="settings-row settings-row-toggle">
              <div className="settings-row-copy">
                <SettingLabel name="mainRefusal" />
              </div>
              <div className="settings-row-control">
                <Switch
                  aria-label={'본문 거절 감지 사용'}
                  checked={policy.mainJudgmentEnabled}
                  onChange={(event) =>
                    void savePatch({ mainJudgmentEnabled: event.target.checked })
                  }
                />
              </div>
            </div>
            {policy.mainJudgmentEnabled && (
              <div className="settings-row">
                <div className="settings-row-copy">
                  <label htmlFor="gen-main-refusal-threshold">{'본문 거절 확신 기준'}</label>
                  <small>{'0.51~1.00'}</small>
                </div>
                <div className="settings-row-control">
                  <input
                    id="gen-main-refusal-threshold"
                    aria-label={'본문 거절 확신 기준'}
                    type="number"
                    min="0.51"
                    max="1"
                    step="0.01"
                    value={mainThresholdDraft}
                    onChange={(event) => setMainThresholdDraft(event.target.value)}
                    onBlur={commitMainThreshold}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') commitMainThreshold();
                    }}
                  />
                </div>
              </div>
            )}
            <label className="settings-row settings-row-toggle">
              <span className="settings-row-copy">
                <SettingLabel name="retry" />
                <small>{'차단 시 재시도하며 시도마다 비용이 들어요.'}</small>
              </span>
              <span className="settings-row-control">
                <Switch
                  aria-label={'거절되면 자동으로 다시 생성'}
                  checked={defaults.autoRefusalRetryEnabled}
                  onChange={(event) =>
                    void savePatch({ chat: { autoRefusalRetryEnabled: event.target.checked } })
                  }
                />
              </span>
            </label>
            {defaults.autoRefusalRetryEnabled && (
              <>
                <label className="settings-row">
                  <span className="settings-row-copy">
                    <SettingLabel name="retries" />
                    <small>{`0~${MAX_AUTO_REFUSAL_RETRIES}회`}</small>
                  </span>
                  <input
                    aria-label={'자동 재생성 최대 횟수'}
                    type="number"
                    min={0}
                    max={MAX_AUTO_REFUSAL_RETRIES}
                    step={1}
                    required
                    value={retriesDraft}
                    onChange={(event) => setRetriesDraft(event.target.value)}
                    onBlur={commitRetries}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') commitRetries();
                    }}
                  />
                </label>
                <label className="settings-row">
                  <span className="settings-row-copy">
                    <SettingLabel name="fallback" />
                  </span>
                  <select
                    aria-label={'거절 시 대체 모델'}
                    value={selectedFallbackId}
                    onChange={(event) =>
                      void savePatch({
                        chat: {
                          refusalFallbackModel: event.target.value
                            ? { id: event.target.value }
                            : null,
                        },
                      })
                    }
                  >
                    <option value="">{'사용 안 함 (같은 모델로 재시도)'}</option>
                    {selectedFallbackUnavailable && (
                      <option value={selectedFallbackId} disabled>
                        {`${selectedFallbackLabel} (사용 불가)`}
                      </option>
                    )}
                    {selectableModels.map((model) => (
                      <option key={model.id} value={model.id}>
                        {modelOptionLabel(model, library, {
                          includeAsync: true,
                          candidates: selectableModels,
                        })}
                      </option>
                    ))}
                  </select>
                </label>
              </>
            )}
            <label className="settings-row">
              <span className="settings-row-copy">
                <SettingLabel name="partial" />
                <small>
                  {
                    '받아온 본문이 있는 프로바이더 중간 거절에만 적용돼요. 빈 거절은 기존처럼 처리해요.'
                  }
                </small>
              </span>
              <select
                aria-label={'중간 거절 시 받은 본문'}
                value={defaults.partialRefusalPolicy}
                onChange={(event) => {
                  if (isPartialRefusalPolicy(event.target.value)) {
                    void savePatch({ chat: { partialRefusalPolicy: event.target.value } });
                  }
                }}
              >
                <option value="retry">{'자동 재시도 유지'}</option>
                <option value="hold">{'멈춰서 선택'}</option>
                <option value="accept">{'즉시 본문으로 반영'}</option>
              </select>
            </label>
          </GenerationGroup>

          <GenerationGroup title="프롬프트 캐시">
            <label className="settings-row settings-row-toggle">
              <span className="settings-row-copy">
                <SettingLabel name="cache" />
                <small>
                  {'대화 형식을 통일하고 자료와 도구 순서를 고정해 캐시 재사용을 도와요.'}
                </small>
              </span>
              <span className="settings-row-control">
                <Switch
                  aria-label={'프롬프트 프리픽스 캐시 안정화'}
                  checked={defaults.promptCacheOptimizePrompt}
                  onChange={(event) =>
                    void savePatch({ chat: { promptCacheOptimizePrompt: event.target.checked } })
                  }
                />
              </span>
            </label>
            <label className="settings-row settings-row-toggle">
              <span className="settings-row-copy">
                <SettingLabel name="isolateLore" />
                <small>
                  {'depth 로어와 CBS 동적 로어를 대화 끝에 모아 앞부분의 변경을 줄여요.'}
                </small>
              </span>
              <span className="settings-row-control">
                <Switch
                  aria-label={'동적 위치 로어 꼬리 격리'}
                  checked={defaults.promptCacheIsolateDynamicLore}
                  onChange={(event) =>
                    void savePatch({
                      chat: { promptCacheIsolateDynamicLore: event.target.checked },
                    })
                  }
                />
              </span>
            </label>
          </GenerationGroup>
          {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
        </>
      )}
    </div>
  );
}
