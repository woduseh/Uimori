import { SettingLabel, settingFields } from '../settings/setting-fields.js';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import {
  isAutoRefusalRetryCount,
  isPartialRefusalPolicy,
  MAX_AUTO_REFUSAL_RETRIES,
  MAX_MAIN_MODEL_CALLS,
  type ChatGenerationDefaults as Defaults,
} from '../../../core/chat-settings.js';
import type { Library } from '../../../core/product.js';
import { chatEndpoints, libraryEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { Switch } from '../../ui/BooleanControls.js';

import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { useModelSelection } from '../providers/model-selection.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { StoryUiStyleSelect } from '../reader/StoryUiStyleSelect.js';
import { AutoTranslationDefaults } from './AutoTranslationDefaults.js';
import { MainCallLimitField } from '../settings/MainCallLimitField.js';

type Values = Omit<Defaults, 'revision'>;

function GenerationGroup({
  title,
  target,
  children,
}: {
  title: string;
  target?: 'generationDisplay' | 'refusalHandling';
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
  const [defaults, setDefaults] = useState<Defaults | null>(null);
  const [maxCallsDraft, setMaxCallsDraft] = useState('');
  const [retriesDraft, setRetriesDraft] = useState('');
  const [writeError, setWriteError] = useState<string | null>(null);
  const confirmed = useRef<Defaults | null>(null);
  const requested = useRef<Defaults | null>(null);
  const saves = useRef(Promise.resolve());
  const inFlightSaves = useRef(0);

  const query = useQuery<Defaults>({
    queryKey: queryKeys.chatGenerationDefaults,
    queryFn: ({ signal }) => callEndpoint(chatEndpoints.readGenerationDefaults, {}, signal),
    refetchOnWindowFocus: false,
  });
  const libraryQuery = useQuery<Library>({
    queryKey: queryKeys.library,
    queryFn: ({ signal }) =>
      callEndpoint(libraryEndpoints.readLibrary, { view: 'summary' }, signal) as Promise<Library>,
    refetchOnWindowFocus: false,
  });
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
  const loading = query.isPending || (query.isFetching && !defaults);
  const error = writeError ?? (query.error ? toUiMessage(query.error) : null);

  useEffect(() => {
    const next = query.data;
    if (!next || inFlightSaves.current > 0) return;
    if (confirmed.current && confirmed.current.revision >= next.revision) return;
    confirmed.current = requested.current = next;
    setDefaults(next);
    setMaxCallsDraft(String(next.maxCalls));
    setRetriesDraft(String(next.autoRefusalMaxRetries));
  }, [query.data]);

  function change(patch: Partial<Values>) {
    if (!requested.current) return;
    const target = { ...requested.current, ...patch };
    requested.current = target;
    setDefaults(target);
    setWriteError(null);
    inFlightSaves.current++;
    saves.current = saves.current.then(() => persist(target));
  }
  async function persist(target: Defaults) {
    const base = confirmed.current;
    try {
      if (!base || requested.current !== target) return;
      const saved = await callEndpoint(chatEndpoints.updateGenerationDefaults, {
        expectedRevision: base.revision,
        maxCalls: target.maxCalls,
        storyUi: target.storyUi,
        storyUiStyle: target.storyUiStyle,
        titleLanguage: target.titleLanguage,
        autoRefusalRetryEnabled: target.autoRefusalRetryEnabled,
        autoRefusalMaxRetries: target.autoRefusalMaxRetries,
        partialRefusalPolicy: target.partialRefusalPolicy,
        refusalFallbackModel: target.refusalFallbackModel,
        botAssets: target.botAssets,
        promptCacheOptimizePrompt: target.promptCacheOptimizePrompt,
        promptCacheIsolateDynamicLore: target.promptCacheIsolateDynamicLore,
      });
      confirmed.current = saved;
      queryClient.setQueryData(queryKeys.chatGenerationDefaults, saved);
      if (requested.current === target) {
        requested.current = saved;
        setDefaults(saved);
      }
    } catch (cause) {
      if (base) {
        requested.current = confirmed.current;
        setDefaults(confirmed.current);
        setMaxCallsDraft(String(base.maxCalls));
        setRetriesDraft(String(base.autoRefusalMaxRetries));
      }
      setWriteError(toUiMessage(cause));
    } finally {
      inFlightSaves.current = Math.max(0, inFlightSaves.current - 1);
    }
  }
  function commitMaxCalls() {
    if (!requested.current) return;
    const maxCalls = Number(maxCallsDraft);
    if (maxCalls === requested.current.maxCalls) return;
    if (!Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > MAX_MAIN_MODEL_CALLS) {
      setMaxCallsDraft(String(requested.current.maxCalls));
      setWriteError('본문 모델 호출 한도는 1~128 사이의 정수로 입력해 주세요.');
      return;
    }
    change({ maxCalls });
  }
  function commitRetries() {
    if (!requested.current) return;
    const autoRefusalMaxRetries = Number(retriesDraft);
    if (autoRefusalMaxRetries === requested.current.autoRefusalMaxRetries) return;
    if (!retriesDraft.trim() || !isAutoRefusalRetryCount(autoRefusalMaxRetries)) {
      setRetriesDraft(String(requested.current.autoRefusalMaxRetries));
      setWriteError(
        `자동 재생성 횟수는 0~${MAX_AUTO_REFUSAL_RETRIES} 사이의 정수로 입력해 주세요.`
      );
      return;
    }
    change({ autoRefusalMaxRetries });
  }
  function retry() {
    setWriteError(null);
    void query.refetch().then((result) => {
      const next = result.data;
      if (next && inFlightSaves.current === 0) {
        confirmed.current = requested.current = next;
        setDefaults(next);
        setMaxCallsDraft(String(next.maxCalls));
        setRetriesDraft(String(next.autoRefusalMaxRetries));
      }
    });
  }
  return (
    <div className="settings-section settings-stack">
      <LoadingState
        presentation="placeholder"
        loading={loading}
        error={!defaults ? error : null}
        label={'생성 기본값을 불러오는 중이에요…'}
        errorLabel={'생성 기본값을 불러오지 못했어요.'}
        onRetry={retry}
      />
      {defaults && (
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
                <SettingLabel name="storyUi" />
              </span>
              <span className="settings-row-control">
                <Switch
                  aria-label={'이야기 UI'}
                  checked={defaults.storyUi}
                  onChange={(event) => change({ storyUi: event.target.checked })}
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
                  onChange={(storyUiStyle) => change({ storyUiStyle })}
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
                  onChange={(event) => change({ botAssets: event.target.checked })}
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
                  change({ titleLanguage: event.target.value === 'story' ? 'story' : 'ko' })
                }
              >
                <option value="ko">{'한국어'}</option>
                <option value="story">{'원고 주 언어 따라가기'}</option>
              </select>
            </label>
          </GenerationGroup>
        </>
      )}
      <GenerationGroup title="자동 번역">
        <AutoTranslationDefaults />
      </GenerationGroup>
      {defaults && (
        <>
          <GenerationGroup title="거절 처리" target="refusalHandling">
            <label className="settings-row settings-row-toggle">
              <span className="settings-row-copy">
                <SettingLabel name="retry" />
                <small>{'차단 시 재시도하며 시도마다 비용이 들어요.'}</small>
              </span>
              <span className="settings-row-control">
                <Switch
                  aria-label={'거절되면 자동으로 다시 생성'}
                  checked={defaults.autoRefusalRetryEnabled}
                  onChange={(event) => change({ autoRefusalRetryEnabled: event.target.checked })}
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
                      change({
                        refusalFallbackModel: event.target.value
                          ? { id: event.target.value }
                          : null,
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
                        {model.title}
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
                    change({ partialRefusalPolicy: event.target.value });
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
                  {
                    '프롬프트 앞부분과 도구 목록 순서를 일정하게 유지해 연속 턴에서 캐시 재사용률을 높이고 비용을 줄여요.'
                  }
                </small>
              </span>
              <span className="settings-row-control">
                <Switch
                  aria-label={settingFields.cache[0]}
                  checked={defaults.promptCacheOptimizePrompt}
                  onChange={(event) => change({ promptCacheOptimizePrompt: event.target.checked })}
                />
              </span>
            </label>
            <label className="settings-row settings-row-toggle">
              <span className="settings-row-copy">
                <SettingLabel name="isolateLore" />
                <small>
                  {
                    '위치가 바뀌거나 내용이 동적으로 달라지는 로어를 입력 직전으로 모아 앞쪽 캐시가 깨지지 않게 보호해요.'
                  }
                </small>
              </span>
              <span className="settings-row-control">
                <Switch
                  aria-label={settingFields.isolateLore[0]}
                  checked={defaults.promptCacheIsolateDynamicLore}
                  onChange={(event) =>
                    change({ promptCacheIsolateDynamicLore: event.target.checked })
                  }
                />
              </span>
            </label>
          </GenerationGroup>
        </>
      )}
      {defaults && error && (
        <NoticeBanner tone="error">
          {error}{' '}
          <button type="button" className="link-button" onClick={retry}>
            {'다시 불러오기'}
          </button>
        </NoticeBanner>
      )}
    </div>
  );
}
