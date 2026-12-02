import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { libraryEndpoints, translationEndpoints } from '#contracts';
import type { AutoTranslationDefaults as Defaults } from '../../../core/chat-settings.js';
import type { Library } from '../../../core/product.js';
import {
  isWrittenLanguage,
  WRITTEN_LANGUAGES,
  type WrittenLanguage,
} from '../../../core/written-language.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { Switch } from '../../ui/BooleanControls.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { useModelSelection } from '../providers/model-selection.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';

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

  const defaults = query.data ?? null;
  const selectedFallbackId = defaults?.refusalFallbackModel?.id ?? '';
  const selectedFallbackUnavailable =
    !!selectedFallbackId && !selectableModels.some((item) => item.id === selectedFallbackId);
  const selectedFallbackLabel =
    library?.models.find((item) => item.id === selectedFallbackId)?.title ??
    '선택한 모델을 찾을 수 없어요';
  const loading = query.isPending || (query.isFetching && !defaults);
  const readError = query.error ? toUiMessage(query.error) : null;
  const error = writeError ?? readError;

  const retry = () => {
    setWriteError(null);
    void query.refetch();
  };

  async function change(
    next: Pick<Defaults, 'autoTranslate' | 'translationLanguage' | 'refusalFallbackModel'>
  ) {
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
                  refusalFallbackModel: defaults.refusalFallbackModel,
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
                refusalFallbackModel: defaults.refusalFallbackModel,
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
      {defaults && (
        <label className="settings-row">
          <span className="settings-row-copy">
            <strong>{'번역 거절 시 대체 모델'}</strong>
            <small>
              {
                '번역이 거절되어 재시도할 때만 이 모델로 바꿔 시도해요. 설정하지 않으면 원래 번역 모델로 다시 시도해요.'
              }
            </small>
          </span>
          <select
            aria-label={'번역 거절 시 대체 모델'}
            value={selectedFallbackId}
            disabled={saving || loading || !!error}
            onChange={(event) =>
              void change({
                autoTranslate: defaults.autoTranslate,
                translationLanguage: defaults.translationLanguage,
                refusalFallbackModel: event.target.value ? { id: event.target.value } : null,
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
