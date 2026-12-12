import { illustrationEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import type { IllustrationSettingsView } from '../../../core/illustration.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { RefreshIcon } from '../../ui/ui-icons.js';
import { illustrationErrorMessage } from './illustration-labels.js';
import {
  describeNovelAiAccount,
  fetchNovelAiSubscription,
  type NovelAISubscriptionResult,
} from './novelai-subscription.js';

export function NovelAISubscriptionCard({
  active,
  onOpenIllustrations,
}: {
  active: boolean;
  onOpenIllustrations?: () => void;
}) {
  const settingsQuery = useQuery<IllustrationSettingsView>({
    queryKey: queryKeys.illustrationSettings,
    queryFn: ({ signal }) =>
      callEndpoint(
        illustrationEndpoints.readSettings,
        undefined,
        signal
      ) as unknown as Promise<IllustrationSettingsView>,
    enabled: active,
  });
  const tokenConfigured = settingsQuery.data?.novelaiTokenConfigured === true;
  const subscriptionQuery = useQuery<NovelAISubscriptionResult>({
    queryKey: queryKeys.novelaiSubscription,
    queryFn: ({ signal }) => fetchNovelAiSubscription(signal),
    enabled: active && tokenConfigured,
    staleTime: 60_000,
    retry: false,
  });

  const settingsLoading = settingsQuery.isPending && !settingsQuery.data;
  const settingsError = settingsQuery.error ? toUiMessage(settingsQuery.error) : null;
  const result = subscriptionQuery.data ?? null;
  const loading =
    tokenConfigured && (subscriptionQuery.isPending || (subscriptionQuery.isFetching && !result));
  const account = result?.ok ? result : null;
  const summary = account ? describeNovelAiAccount(account) : null;
  const state = !settingsQuery.data
    ? null
    : !tokenConfigured
      ? { label: '토큰 미설정', toneClass: '' }
      : loading
        ? { label: '확인 중', toneClass: '' }
        : account
          ? account.active
            ? { label: '연결됨', toneClass: ' is-enabled' }
            : { label: '활성 구독 없음', toneClass: ' is-warning' }
          : result && !result.ok
            ? { label: '확인 실패', toneClass: ' is-warning' }
            : null;

  return (
    <section className="agent-card novelai-subscription-card" aria-label={'NovelAI 구독 및 잔여량'}>
      <header className="agent-card-header">
        <div className="agent-card-title-row">
          <h4>{'NovelAI'}</h4>
          {state && (
            <span role="status" className={`mcp-status-state${state.toneClass}`}>
              {state.label}
            </span>
          )}
        </div>
        <div className="agent-card-actions">
          {tokenConfigured && (
            <button
              type="button"
              className="link-button acp-reconnect-btn"
              disabled={subscriptionQuery.isFetching}
              onClick={() => void subscriptionQuery.refetch()}
            >
              <RefreshIcon size={14} aria-hidden="true" />
              {subscriptionQuery.isFetching ? '확인 중…' : '새로고침'}
            </button>
          )}
          {onOpenIllustrations && (
            <button type="button" className="link-button" onClick={onOpenIllustrations}>
              {'삽화 설정'}
            </button>
          )}
        </div>
      </header>

      <LoadingState
        presentation="placeholder"
        loading={settingsLoading || loading}
        error={settingsError}
        label={'NovelAI 구독 상태를 확인하는 중이에요…'}
        errorLabel={'삽화 설정을 불러오지 못했어요.'}
        onRetry={() => void settingsQuery.refetch()}
      />

      {!settingsLoading && !settingsError && !tokenConfigured && (
        <p className="agent-empty-note muted">
          {
            '삽화 설정에서 Persistent API 토큰을 등록하면 V5 사용량과 잔여 Anlas를 확인할 수 있어요.'
          }
        </p>
      )}

      {tokenConfigured && !loading && result && !result.ok && (
        <NoticeBanner tone="error">{illustrationErrorMessage(result.code)}</NoticeBanner>
      )}

      {account && summary && (
        <div className="agent-card-body">
          <div className="agent-meta-strip">
            <span className="agent-meta-tier">{summary.tierLabel}</span>
          </div>
          {account.usage !== null || account.anlas !== null ? (
            <div className="novelai-metrics-grid">
              {account.usage !== null && summary.usagePercent !== null && (
                <div className="novelai-metric-cell">
                  <div className="codex-limit-heading">
                    <strong>{'V5 사용량 게이지'}</strong>
                    <span>{`${summary.usagePercent}% 남음`}</span>
                  </div>
                  <div
                    className="codex-limit-meter"
                    role="meter"
                    aria-label={'V5 사용량 게이지'}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(summary.usageFill)}
                    aria-valuetext={`${summary.usagePercent}% 남음`}
                  >
                    <span
                      className={summary.usageTone}
                      style={{ width: `${summary.usageFill}%` }}
                    />
                  </div>
                  <div className="codex-limit-meta">
                    {summary.recoveryLabel && <small>{summary.recoveryLabel}</small>}
                    {account.active && account.tier === 'Opus' && (
                      <small>{'Opus V5 생성 한도'}</small>
                    )}
                  </div>
                </div>
              )}

              {account.anlas !== null && summary.totalAnlasLabel && (
                <div className="novelai-metric-cell">
                  <div className="codex-limit-heading">
                    <strong>{'잔여 Anlas'}</strong>
                    <span>{summary.totalAnlasLabel}</span>
                  </div>
                  {summary.totalAnlas !== null && summary.totalAnlas > 0 && (
                    <div className="novelai-anlas-track" aria-hidden="true">
                      {account.anlas.subscription > 0 && (
                        <span
                          className="novelai-anlas-segment is-subscription"
                          style={{ width: `${summary.subscriptionShare}%` }}
                        />
                      )}
                      {account.anlas.purchased > 0 && (
                        <span
                          className="novelai-anlas-segment is-purchased"
                          style={{ width: `${summary.purchasedShare}%` }}
                        />
                      )}
                    </div>
                  )}
                  <div className="novelai-anlas-breakdown">
                    <span className="novelai-anlas-item">
                      <span className="novelai-anlas-swatch is-subscription" aria-hidden="true" />
                      <small>{`구독 ${formatNumber(account.anlas.subscription)}`}</small>
                    </span>
                    <span className="novelai-anlas-item">
                      <span className="novelai-anlas-swatch is-purchased" aria-hidden="true" />
                      <small>{`구매 ${formatNumber(account.anlas.purchased)}`}</small>
                    </span>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <p className="codex-limit-unavailable muted">{'잔여량 정보가 제공되지 않아요.'}</p>
          )}
        </div>
      )}
    </section>
  );
}
