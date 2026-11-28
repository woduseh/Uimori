import { useRef, useState } from 'react';
import {
  isAutoRefusalRetryCount,
  MAX_AUTO_REFUSAL_RETRIES,
  MAX_MAIN_MODEL_CALLS,
  type ChatGenerationDefaults as Defaults,
} from '../core/chat-settings.js';
import { chatEndpoints } from '#contracts';
import { callEndpoint } from './api.js';
import { Switch } from './BooleanControls.js';

import { toUiMessage } from './api-errors.js';
import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';
import { StoryUiStyleSelect } from './StoryUiStyleSelect.js';
import { useRetryableEffect } from './useRetryableEffect.js';

type Values = Omit<Defaults, 'revision'>;

export function ChatGenerationDefaults() {
  const [defaults, setDefaults] = useState<Defaults | null>(null);
  const [maxCallsDraft, setMaxCallsDraft] = useState('');
  const [retriesDraft, setRetriesDraft] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const confirmed = useRef<Defaults | null>(null);
  const requested = useRef<Defaults | null>(null);
  const saves = useRef(Promise.resolve());
  const retryRead = useRetryableEffect(() => {
    let active = true;
    void callEndpoint(chatEndpoints.readGenerationDefaults)
      .then((next) => {
        if (!active) return;
        confirmed.current = requested.current = next;
        setDefaults(next);
        setMaxCallsDraft(String(next.maxCalls));
        setRetriesDraft(String(next.autoRefusalMaxRetries));
        setError(null);
      })
      .catch((cause) => {
        if (active) setError(toUiMessage(cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);
  function change(patch: Partial<Values>) {
    if (!requested.current) return;
    const target = { ...requested.current, ...patch };
    requested.current = target;
    setDefaults(target);
    setError(null);
    saves.current = saves.current.then(() => persist(target));
  }
  async function persist(target: Defaults) {
    const base = confirmed.current;
    if (!base || requested.current !== target) return;
    try {
      const saved = await callEndpoint(chatEndpoints.updateGenerationDefaults, {
        expectedRevision: base.revision,
        maxCalls: target.maxCalls,
        storyUi: target.storyUi,
        storyUiStyle: target.storyUiStyle,
        autoRefusalRetryEnabled: target.autoRefusalRetryEnabled,
        autoRefusalMaxRetries: target.autoRefusalMaxRetries,
      });
      confirmed.current = saved;
      if (requested.current === target) {
        requested.current = saved;
        setDefaults(saved);
      }
    } catch (cause) {
      requested.current = confirmed.current;
      setDefaults(confirmed.current);
      setMaxCallsDraft(String(base.maxCalls));
      setRetriesDraft(String(base.autoRefusalMaxRetries));
      setError(toUiMessage(cause));
    }
  }
  function commitMaxCalls() {
    if (!requested.current) return;
    const maxCalls = Number(maxCallsDraft);
    if (maxCalls === requested.current.maxCalls) return;
    if (!Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > MAX_MAIN_MODEL_CALLS) {
      setMaxCallsDraft(String(requested.current.maxCalls));
      setError('작업당 모델 호출 한도는 1~128 사이의 정수로 입력해 주세요.');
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
      setError(`자동 재생성 횟수는 0~${MAX_AUTO_REFUSAL_RETRIES} 사이의 정수로 입력해 주세요.`);
      return;
    }
    change({ autoRefusalMaxRetries });
  }
  function retry() {
    setLoading(true);
    retryRead();
  }
  return (
    <section className="settings-group" aria-label={'새 채팅 기본값'}>
      <h4>{'새 채팅 기본값'}</h4>
      <LoadingState
        presentation="placeholder"
        loading={loading}
        error={!defaults ? error : null}
        label={'새 채팅 기본값을 불러오는 중이에요…'}
        errorLabel={'새 채팅 기본값을 불러오지 못했어요.'}
        onRetry={retry}
      />
      {defaults && (
        <fieldset disabled={loading}>
          <div className="settings-group-body">
            <label className="settings-row">
              <span className="settings-row-copy">
                <strong>{'작업당 모델 호출 한도'}</strong>
                <small>{'1~128회'}</small>
              </span>
              <input
                aria-label={'작업당 모델 호출 한도'}
                type="number"
                min={1}
                max={MAX_MAIN_MODEL_CALLS}
                step={1}
                required
                value={maxCallsDraft}
                onChange={(event) => setMaxCallsDraft(event.target.value)}
                onBlur={commitMaxCalls}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') commitMaxCalls();
                }}
              />
            </label>
            <label className="settings-row settings-row-toggle">
              <span className="settings-row-copy">
                <strong>{'이야기 UI'}</strong>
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
                  <strong>{'이야기 UI 스타일'}</strong>
                </span>
                <StoryUiStyleSelect
                  aria-label={'이야기 UI 스타일'}
                  value={defaults.storyUiStyle}
                  onChange={(storyUiStyle) => change({ storyUiStyle })}
                />
              </label>
            )}
            <label className="settings-row settings-row-toggle">
              <span className="settings-row-copy">
                <strong>{'거절되면 자동으로 다시 생성'}</strong>
                <small>
                  {
                    '거절 판정이나 프로바이더 안전 차단으로 끝나면 같은 요청을 다시 보내요. 시도마다 비용이 들어요. 채팅에서 따로 정하지 않은 기존 채팅과 도우미의 모델 호출에도 적용돼요.'
                  }
                </small>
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
              <label className="settings-row">
                <span className="settings-row-copy">
                  <strong>{'자동 재생성 최대 횟수'}</strong>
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
            )}
          </div>
        </fieldset>
      )}
      {defaults && error && (
        <NoticeBanner tone="error">
          {error}{' '}
          <button type="button" className="link-button" onClick={retry}>
            {'다시 불러오기'}
          </button>
        </NoticeBanner>
      )}
    </section>
  );
}
