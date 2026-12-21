import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import {
  type AgentCliToolUpdateStatus,
  type CodexRuntimeStatus,
  providerEndpoints,
} from '#contracts';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatDate, formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { useAction } from '../../lib/useAction.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { IconButton } from '../../ui/IconButton.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { CheckIcon, CopyIcon, RefreshIcon } from '../../ui/ui-icons.js';
import './codex-agent-settings.css';

const runtimeErrors: Record<string, string> = {
  get CODEX_DISABLED() {
    return '서버에서 Codex 연결 기능을 활성화해 주세요.';
  },
  get CODEX_NOT_INSTALLED() {
    return '서버에 공식 Codex 실행기를 설치하고 실행 위치를 설정해 주세요.';
  },
  get CODEX_EXECUTABLE_INVALID() {
    return '서버의 Codex 실행기 경로를 확인해 주세요.';
  },
  get CODEX_VERSION_UNSUPPORTED() {
    return '서버의 공식 Codex 실행기를 지원하는 버전으로 업데이트해 주세요.';
  },
  get CODEX_LOGIN_FAILED() {
    return 'Codex 로그인을 완료하지 못했어요. ChatGPT 로그인을 다시 시작해 주세요.';
  },
  get CODEX_SUBSCRIPTION_REQUIRED() {
    return 'API 키 연결을 해제한 뒤 ChatGPT 구독으로 로그인해 주세요.';
  },
  get CODEX_LOGIN_REQUIRED() {
    return 'ChatGPT 구독으로 Codex에 로그인해 주세요.';
  },
};

type CodexLimit = CodexRuntimeStatus['limits'][number];

const planNames: Record<string, string> = {
  free: 'Free',
  go: 'Go',
  plus: 'Plus',
  pro: 'Pro',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  edu: 'Edu',
};

function codexPlanLabel(plan: string | null): string {
  if (!plan) return 'ChatGPT 구독';
  const normalized = plan.trim();
  return `ChatGPT ${planNames[normalized.toLowerCase()] ?? normalized}`;
}

function codexLimitLabel(limit: CodexLimit): string {
  const minutes = limit.windowDurationMins;
  if (minutes === 10_080) return '주간 사용량';
  if (minutes === 1_440) return '일일 사용량';
  if (minutes && minutes % 1_440 === 0) return `${minutes / 1_440}일 사용량`;
  if (minutes && minutes % 60 === 0) return `${minutes / 60}시간 사용량`;
  if (minutes) return `${minutes}분 사용량`;
  const name = limit.name.replace(/\s*\u00b7\s*(?:primary|secondary)$/iu, '').trim();
  return name && name.toLowerCase() !== 'codex' ? `${name} 사용량` : 'Codex 사용량';
}

function codexResetLabel(resetsAt: number): { short: string; full: string } {
  const date = new Date(resetsAt * 1000);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  const short = formatDate(date, {
    ...(sameYear ? {} : { year: 'numeric' }),
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return {
    short,
    full: formatDate(date, {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    }),
  };
}

function codexStatusSummary(status: CodexRuntimeStatus): {
  label: string;
  toneClass: string;
} {
  if (status.authenticated && status.authMode === 'chatgpt') {
    return { label: '연결됨', toneClass: ' is-enabled' };
  }
  if (!status.available) {
    return { label: '서버 설정 필요', toneClass: '' };
  }
  if (status.authMode === 'apikey') {
    return { label: '구독 로그인 필요', toneClass: ' is-caution' };
  }
  if (status.login) {
    return { label: '로그인 대기 중', toneClass: '' };
  }
  return { label: '로그인 필요', toneClass: ' is-caution' };
}

function cliStateNote(tool?: AgentCliToolUpdateStatus): string | null {
  if (!tool) return null;
  if (tool.state === 'updating')
    return tool.latestVersion ? `${tool.latestVersion} 설치 중…` : '업데이트 중…';
  if (tool.state === 'updated') return '업데이트 완료';
  if (tool.state === 'pending-restart') return '작업 종료 후 전환';
  if (tool.reason === 'custom-executable') return '수동 경로';
  if (tool.reason === 'unsupported-platform') return '자동 설치 미지원';
  if (tool.source === 'managed') return '자동 관리';
  return null;
}

function limitFillTone(remainingPercent: number): string {
  if (remainingPercent <= 0) return 'is-empty';
  if (remainingPercent <= 20) return 'is-low';
  return '';
}

export function CodexAgentSettings({
  active = true,
  onOpenModels,
  cliUpdate,
  onUpdateCli,
  updatingCli = false,
}: {
  active?: boolean;
  onOpenModels?: () => void;
  cliUpdate?: AgentCliToolUpdateStatus;
  onUpdateCli?: () => void;
  updatingCli?: boolean;
}) {
  const queryClient = useQueryClient();
  const [pollTimedOut, setPollTimedOut] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const authAction = useAction({
    formatError: (caught) =>
      caught instanceof ApiError &&
      (caught.code === 'CODEX_AUTH_BUSY' || caught.code === 'CODEX_RUNTIME_BUSY')
        ? toUiMessage(caught, 'Codex 인증 작업을 완료하지 못했어요. 상태를 다시 확인해 주세요.')
        : 'Codex 인증 작업을 완료하지 못했어요. 상태를 다시 확인해 주세요.',
  });
  const { busy, error: actionError } = authAction;
  const loginDeadline = useRef(Date.now() + 10 * 60 * 1000);
  const trackedLoginId = useRef<string | null>(null);

  useEffect(() => {
    if (!active) return;
    loginDeadline.current = Date.now() + 10 * 60 * 1000;
    setPollTimedOut(false);
  }, [active]);

  const statusQuery = useQuery<CodexRuntimeStatus>({
    queryKey: queryKeys.codexRuntime,
    queryFn: ({ signal }) => callEndpoint(providerEndpoints.readCodexRuntime, {}, signal),
    enabled: active,
    staleTime: 0,
    refetchInterval: (query) => {
      if (!query.state.data?.login) return false;
      if (Date.now() >= loginDeadline.current) return false;
      return 3000;
    },
  });
  const status = statusQuery.data;
  const checking = statusQuery.isFetching;

  useEffect(() => {
    const loginId = status?.login?.id ?? null;
    if (loginId && loginId !== trackedLoginId.current) {
      trackedLoginId.current = loginId;
      loginDeadline.current = Date.now() + 10 * 60 * 1000;
      setPollTimedOut(false);
      return;
    }
    if (!loginId) trackedLoginId.current = null;
    if (
      status?.login &&
      statusQuery.dataUpdatedAt > 0 &&
      statusQuery.dataUpdatedAt >= loginDeadline.current
    ) {
      setPollTimedOut(true);
    } else if (!status?.login) {
      setPollTimedOut(false);
    }
  }, [status, statusQuery.dataUpdatedAt]);

  const error =
    actionError ??
    (pollTimedOut
      ? '자동 확인을 멈췄어요. 로그인 상태를 다시 확인해 주세요.'
      : statusQuery.error
        ? 'Codex 상태를 확인하지 못했어요. 잠시 후 다시 확인해 주세요.'
        : null);

  async function action(
    endpoint:
      | typeof providerEndpoints.startCodexLogin
      | typeof providerEndpoints.cancelCodexLogin
      | typeof providerEndpoints.signOutCodex
  ) {
    await authAction.run(async () => {
      setPollTimedOut(false);
      loginDeadline.current = Date.now() + 10 * 60 * 1000;
      const next = await callEndpoint(endpoint);
      queryClient.setQueryData(queryKeys.codexRuntime, next);
      void statusQuery.refetch();
    });
  }

  const recheck = () => {
    authAction.reset();
    setPollTimedOut(false);
    loginDeadline.current = Date.now() + 10 * 60 * 1000;
    void statusQuery.refetch();
  };

  async function copyLoginCode(code: string) {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      setCopyError('로그인 코드를 복사하지 못했어요. 직접 선택해 복사해 주세요.');
    }
  }

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);

  const stateBadge = status ? codexStatusSummary(status) : null;
  const connected = Boolean(status?.authenticated && status.authMode === 'chatgpt');
  const displayVersion = status?.version ?? cliUpdate?.currentVersion ?? null;
  const versionNote = cliStateNote(cliUpdate);
  const previousConnection = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    if (!status) return;
    if (previousConnection.current !== undefined && previousConnection.current !== connected)
      void queryClient.invalidateQueries({ queryKey: queryKeys.acpStatus });
    previousConnection.current = connected;
  }, [status, connected, queryClient]);

  const hasActions = Boolean(
    status &&
      ((status.available && connected && onOpenModels) ||
        (status.available &&
          !status.authenticated &&
          !status.login &&
          status.authMode !== 'apikey') ||
        status.login ||
        status.authenticated ||
        status.authMode === 'apikey')
  );

  return (
    <section className="agent-card codex-agent-settings" aria-label={'Codex 에이전트 연결'}>
      <header className="agent-card-header">
        <div className="agent-card-title-row">
          <h4>{'Codex'}</h4>
          {stateBadge && (
            <span role="status" className={`mcp-status-state${stateBadge.toneClass}`}>
              {stateBadge.label}
            </span>
          )}
        </div>
        <div className="agent-card-actions">
          <button
            type="button"
            className="link-button acp-reconnect-btn"
            disabled={busy || checking}
            onClick={recheck}
          >
            <RefreshIcon size={14} aria-hidden="true" />
            <span className="sr-only">{'Codex 상태 '}</span>
            {checking ? '확인 중…' : '다시 확인'}
          </button>
        </div>
      </header>

      <LoadingState
        presentation="placeholder"
        loading={!status && !error}
        error={!status ? error : null}
        label={'연결 상태를 확인하고 있어요…'}
        errorLabel={'Codex 상태를 확인하지 못했어요.'}
        onRetry={recheck}
      />

      {status && (
        <div className="agent-card-body">
          {!connected && displayVersion && (
            <div className="agent-meta-strip">
              <span className="agent-meta-version">
                <code>{displayVersion}</code>
                {versionNote && <span className="acp-fact-note">{versionNote}</span>}
                {cliUpdate?.state === 'update-available' &&
                  cliUpdate.latestVersion &&
                  cliUpdate.canAutoUpdate &&
                  onUpdateCli && (
                    <button
                      type="button"
                      className="link-button acp-cli-inline-action"
                      disabled={updatingCli}
                      onClick={onUpdateCli}
                    >
                      {`${cliUpdate.latestVersion} 업데이트`}
                    </button>
                  )}
              </span>
            </div>
          )}

          {!connected && (
            <div className="codex-state-copy">
              {!status.available ? (
                <p className="muted">
                  {(status.error && runtimeErrors[status.error]) ||
                    '서버의 Codex 실행 설정을 확인해 주세요.'}
                </p>
              ) : status.authMode === 'apikey' ? (
                <p className="muted">{'API 키 연결을 해제하고 ChatGPT로 로그인해 주세요.'}</p>
              ) : status.error && status.error !== 'CODEX_LOGIN_REQUIRED' ? (
                <p className="error" role="alert">
                  {runtimeErrors[status.error] ?? 'Codex 실행 환경을 확인해 주세요.'}
                </p>
              ) : !status.login ? (
                <p className="muted">
                  {
                    'ChatGPT 구독으로 로그인하면 집필과 번역, 삽화 생성에 Codex를 쓸 수 있어요. 도우미 대화는 Antigravity를 사용해요.'
                  }
                </p>
              ) : null}
            </div>
          )}

          {status.login && (
            <div className="codex-login-panel" role="region" aria-label={'Codex 로그인 코드'}>
              <p className="muted">{'아래 코드를 로그인 페이지에 입력하면 자동으로 연결돼요.'}</p>
              <div className="acp-settings-command">
                <code>{status.login.userCode}</code>
                <IconButton
                  icon={copied ? CheckIcon : CopyIcon}
                  label={'로그인 코드 복사'}
                  size={16}
                  onClick={() => void copyLoginCode(status.login!.userCode)}
                />
              </div>
              {copyError && (
                <p className="error" role="alert">
                  {copyError}
                </p>
              )}
              <div className="codex-login-link-row">
                <a href={status.login.verificationUrl} target="_blank" rel="noopener noreferrer">
                  {'로그인 페이지 열기'}
                </a>
              </div>
            </div>
          )}

          {connected && (
            <section className="codex-account-summary-block" aria-label={'Codex 구독 상태'}>
              <div className="agent-meta-strip">
                <span className="agent-meta-tier">{codexPlanLabel(status.planType)}</span>
                {displayVersion && (
                  <span className="agent-meta-version">
                    <code>{displayVersion}</code>
                    {versionNote && <span className="acp-fact-note">{versionNote}</span>}
                    {cliUpdate?.state === 'update-available' &&
                      cliUpdate.latestVersion &&
                      cliUpdate.canAutoUpdate &&
                      onUpdateCli && (
                        <button
                          type="button"
                          className="link-button acp-cli-inline-action"
                          disabled={updatingCli}
                          onClick={onUpdateCli}
                        >
                          {`${cliUpdate.latestVersion} 업데이트`}
                        </button>
                      )}
                  </span>
                )}
              </div>
              {status.limits.length > 0 ? (
                <div className="codex-limit-list" aria-label={'Codex 구독 사용량'}>
                  {status.limits.map((limit, index) => {
                    const usedPercent = Math.round(limit.usedPercent);
                    const remainingPercent = Math.max(0, Math.min(100, 100 - usedPercent));
                    const reset = limit.resetsAt === null ? null : codexResetLabel(limit.resetsAt);
                    const label = codexLimitLabel(limit);
                    return (
                      <div className="codex-limit-row" key={`${limit.name}-${index}`}>
                        <div className="codex-limit-heading">
                          <strong>{label}</strong>
                          <span>{`${remainingPercent}% 남음`}</span>
                        </div>
                        <div
                          className="codex-limit-meter"
                          role="meter"
                          aria-label={label}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={remainingPercent}
                          aria-valuetext={`${remainingPercent}% 남음`}
                        >
                          <span
                            className={limitFillTone(remainingPercent)}
                            style={{ width: `${remainingPercent}%` }}
                          />
                        </div>
                        <div className="codex-limit-meta">
                          {reset ? (
                            <small title={reset.full}>{`${reset.short} 초기화`}</small>
                          ) : (
                            <small>{'초기화 시각 미확인'}</small>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="codex-limit-unavailable muted">{'할당량 정보가 제공되지 않아요.'}</p>
              )}

              {status.credits && (
                <div className="codex-limit-row codex-credit-row">
                  <div className="codex-limit-heading">
                    <strong>{'사용 가능한 크레딧'}</strong>
                    <span>
                      {status.credits.unlimited
                        ? '무제한'
                        : status.credits.balance !== null
                          ? `${formatNumber(Number(Math.round(status.credits.balance)))} 크레딧`
                          : status.credits.hasCredits
                            ? '사용 가능'
                            : '없음'}
                    </span>
                  </div>
                </div>
              )}
            </section>
          )}

          {hasActions && (
            <footer className="agent-card-footer codex-actions">
              {status.available && connected && onOpenModels && (
                <button type="button" className="link-button" onClick={onOpenModels}>
                  {'프로바이더와 모델'}
                </button>
              )}
              {status.available &&
                !status.authenticated &&
                !status.login &&
                status.authMode !== 'apikey' && (
                  <button
                    type="button"
                    className="primary"
                    disabled={busy}
                    onClick={() => {
                      void action(providerEndpoints.startCodexLogin);
                    }}
                  >
                    {'ChatGPT로 로그인'}
                  </button>
                )}
              {status.login && (
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => {
                    void action(providerEndpoints.cancelCodexLogin);
                  }}
                >
                  {'로그인 취소'}
                </button>
              )}
              {(status.authenticated || status.authMode === 'apikey') && (
                <button
                  type="button"
                  className="link-button"
                  disabled={busy}
                  onClick={() => setDisconnecting(true)}
                >
                  {'연결 해제'}
                </button>
              )}
            </footer>
          )}

          <ConfirmDialog
            open={disconnecting}
            title={'Codex 연결을 해제할까요?'}
            body={'저장된 Codex 인증이 지워지며, 다시 쓰려면 로그인해야 해요.'}
            action={'연결 해제'}
            busy={busy}
            onCancel={() => setDisconnecting(false)}
            onConfirm={() => {
              setDisconnecting(false);
              void action(providerEndpoints.signOutCodex);
            }}
          />
        </div>
      )}

      {status && error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      <TransientNotice content={copied ? '로그인 코드를 복사했어요.' : null} />
    </section>
  );
}
