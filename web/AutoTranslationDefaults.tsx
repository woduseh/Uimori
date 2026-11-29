import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { translationEndpoints } from '#contracts';
import type { AutoTranslationDefaults as Defaults } from '../core/chat-settings.js';
import {
  isWrittenLanguage,
  WRITTEN_LANGUAGES,
  type WrittenLanguage,
} from '../core/written-language.js';
import { callEndpoint } from './api.js';
import { toUiMessage } from './api-errors.js';
import { Switch } from './BooleanControls.js';
import { queryKeys } from './lib/query-client.js';
import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';

const LANGUAGE_NAMES: Record<WrittenLanguage, string> = {
  ko: '한국어',
  en: 'English',
  ja: '日本語',
  zh: '中文',
};

export function AutoTranslationDefaults() {
  const queryClient = useQueryClient();
  const [writeError, setWriteError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const query = useQuery<Defaults>({
    queryKey: queryKeys.autoTranslationDefaults,
    queryFn: ({ signal }) =>
      callEndpoint(translationEndpoints.readAutoTranslationDefaults, {}, signal),
  });

  const defaults = query.data ?? null;
  const loading = query.isPending || (query.isFetching && !defaults);
  const readError = query.error ? toUiMessage(query.error) : null;
  const error = writeError ?? readError;

  const retry = () => {
    setWriteError(null);
    void query.refetch();
  };

  async function change(next: Pick<Defaults, 'autoTranslate' | 'translationLanguage'>) {
    if (!defaults || saving) return;
    const previous = defaults;
    setSaving(true);
    setWriteError(null);
    queryClient.setQueryData<Defaults>(queryKeys.autoTranslationDefaults, { ...previous, ...next });
    try {
      const saved = await callEndpoint(translationEndpoints.saveAutoTranslationDefaults, {
        expectedRevision: previous.revision,
        ...next,
      });
      queryClient.setQueryData<Defaults>(queryKeys.autoTranslationDefaults, saved);
    } catch (cause) {
      queryClient.setQueryData<Defaults>(queryKeys.autoTranslationDefaults, previous);
      setWriteError(toUiMessage(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="settings-group-body">
      <LoadingState
        presentation="placeholder"
        loading={loading}
        error={!defaults ? error : null}
        label={'자동 번역 기본값을 불러오는 중이에요…'}
        errorLabel={'자동 번역 기본값을 불러오지 못했어요.'}
        onRetry={retry}
      />
      {defaults && (
        <label className="settings-row settings-row-toggle">
          <span className="settings-row-copy">
            <strong>{'본문 생성 후 자동 번역'}</strong>
          </span>
          <span className="settings-row-control">
            <Switch
              aria-label={'자동 번역 기본값'}
              checked={defaults.autoTranslate}
              disabled={saving || loading || !!error}
              onChange={(event) =>
                void change({
                  autoTranslate: event.target.checked,
                  translationLanguage: defaults.translationLanguage,
                })
              }
            />
          </span>
        </label>
      )}
      {defaults && (
        <label className="settings-row">
          <span className="settings-row-copy">
            <strong>{'번역 결과 언어'}</strong>
            <small>
              {
                '본문이 이미 이 언어로 쓰였으면 자동 번역을 건너뛰어요. 직접 요청한 번역은 그대로 실행돼요.'
              }
            </small>
          </span>
          <select
            aria-label={'번역 결과 언어'}
            value={defaults.translationLanguage ?? ''}
            disabled={saving || loading || !!error}
            onChange={(event) =>
              void change({
                autoTranslate: defaults.autoTranslate,
                translationLanguage: isWrittenLanguage(event.target.value)
                  ? event.target.value
                  : null,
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
      )}
      {defaults && error && (
        <NoticeBanner tone="error">
          {error}{' '}
          <button type="button" className="link-button" disabled={saving} onClick={retry}>
            {'다시 불러오기'}
          </button>
        </NoticeBanner>
      )}
    </div>
  );
}
