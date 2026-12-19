import { SettingLabel, settingFields } from './setting-fields.js';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import {
  ACP_CUSTOM_INSTRUCTIONS_MAX_CHARS,
  acpEndpoints,
  type AgentCliToolUpdateStatus,
  type AgentCliUpdateStatus,
  type EndpointOutput,
  promptEndpoints,
  providerEndpoints,
} from '#contracts';
import type { AcpConnectionState, AcpQuotaBucket, AcpStatus } from '../../../core/acp.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatDate, formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { Switch } from '../../ui/BooleanControls.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { RefreshIcon } from '../../ui/ui-icons.js';
import { AcpLoginCommand } from '../helper/AcpLoginCommand.js';
import { harnessProblem } from '../helper/harness.js';
import { NovelAISubscriptionCard } from '../illustration/NovelAISubscriptionCard.js';
import { CodexAgentSettings } from '../providers/CodexAgentSettings.js';
import { type SettingsSaveRegistration, useSettingsSaveHandler } from './useSettingsSaveHandler.js';
import './agent-permissions.css';

type Permissions = EndpointOutput<typeof promptEndpoints.readAgentPermissions>;
type McpAuditRow = EndpointOutput<typeof promptEndpoints.readMcpStatus>['recentCalls'][number];
type Name = keyof Permissions;
type Pending = { value: boolean; request: number };

function formatAuditTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('ko-KR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('ko-KR', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function formatToolLabel(entry: McpAuditRow): string {
  return entry.action ? `${entry.tool} (${entry.action})` : entry.tool;
}

function acpStateLabel(state: AcpConnectionState): string {
  switch (state) {
    case 'running':
      return '실행 중';
    case 'idle':
      return '연결됨';
    case 'login_required':
      return '로그인 필요';
    case 'missing':
      return '미설치';
    case 'error':
      return '연결 오류';
  }
}

function acpStateClass(state: AcpConnectionState): string {
  if (state === 'running' || state === 'idle') return ' is-enabled';
  if (state === 'login_required') return ' is-caution';
  if (state === 'error') return ' is-warning';
  return '';
}

function quotaFillTone(remainingPercent: number): string {
  if (remainingPercent <= 0) return 'is-empty';
  if (remainingPercent <= 20) return 'is-low';
  return '';
}

function acpQuotaGroupLabel(name: string): string {
  if (/^gemini\b/iu.test(name)) return 'Gemini 모델';
  if (/claude.*gpt|gpt.*claude/iu.test(name)) return 'Claude와 GPT 모델';
  return name;
}

function acpQuotaBucketLabel(bucket: AcpQuotaBucket): string {
  const win = bucket.window.trim().toLowerCase();
  if (win === '5h') return '5시간 사용량';
  if (win === 'weekly' || win === '7d') return '주간 사용량';
  if (win === 'daily' || win === '24h' || win === '1d') return '일일 사용량';
  return bucket.name;
}

function formatQuotaReset(iso: string): { short: string; full: string } | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return {
    short: formatDate(date, {
      ...(sameYear ? {} : { year: 'numeric' }),
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }),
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

const switches: { name: Name; label: string; hint: string }[] = [
  {
    name: 'helperConfirmPaidGeneration',
    label: settingFields.helperConfirmPaidGeneration[0],
    hint: '장면 생성, 번역, 재시도, 요약, 삽화 같은 유료 작업 전에 승인 카드를 띄워요.',
  },
  {
    name: 'mcpAllowDelete',
    label: settingFields.mcpAllowDelete[0],
    hint: '바깥 에이전트가 지운 것은 되돌릴 수 없어요.',
  },
];

export function AgentPermissionSettings({
  active,
  onDirtyChange,
  onSaveHandlerChange,
  onOpenModels,
  onOpenIllustrations,
}: {
  active: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  onOpenModels?: () => void;
  onOpenIllustrations?: () => void;
}) {
  const queryClient = useQueryClient();
  const cliAutoUpdateId = useId();
  const [pending, setPending] = useState<Partial<Record<Name, Pending>>>({});
  const [writeError, setWriteError] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [refreshingQuota, setRefreshingQuota] = useState(false);
  const [reconnectError, setReconnectError] = useState<string | null>(null);
  const [instructionsDraft, setInstructionsDraft] = useState<string | null>(null);
  const [savingInstructions, setSavingInstructions] = useState(false);
  const [instructionsError, setInstructionsError] = useState<string | null>(null);
  const [instructionsSaved, setInstructionsSaved] = useState(false);
  const [cliBusy, setCliBusy] = useState(false);
  const [cliError, setCliError] = useState<string | null>(null);
  const requests = useRef(0);
  const freshest = useRef<Partial<Record<Name, number>>>({});
  const failedAt = useRef(0);
  const savedNoticeTimer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (savedNoticeTimer.current !== null) window.clearTimeout(savedNoticeTimer.current);
    },
    []
  );

  const acpQuery = useQuery({
    queryKey: queryKeys.acpStatus,
    queryFn: ({ signal }) =>
      callEndpoint(acpEndpoints.readStatus, {}, signal) as Promise<AcpStatus>,
    enabled: active,
  });
  const cliUpdateQuery = useQuery<AgentCliUpdateStatus>({
    queryKey: queryKeys.agentCliUpdates,
    queryFn: ({ signal }) => callEndpoint(providerEndpoints.readAgentCliUpdates, {}, signal),
    enabled: active,
  });
  const query = useQuery({
    queryKey: queryKeys.agentPermissions,
    queryFn: ({ signal }) => callEndpoint(promptEndpoints.readAgentPermissions, {}, signal),
    enabled: active,
  });
  const mcpStatusQuery = useQuery({
    queryKey: queryKeys.mcpStatus,
    queryFn: ({ signal }) => callEndpoint(promptEndpoints.readMcpStatus, {}, signal),
    enabled: active,
  });

  const acpStatus = acpQuery.data ?? null;
  const claude = acpStatus?.harnesses.find((item) => item.harness === 'claude');
  const acpError = reconnectError ?? (acpQuery.error ? toUiMessage(acpQuery.error) : null);
  const acpLoading = acpQuery.isPending || (acpQuery.isFetching && !acpStatus);

  const saved = query.data ?? null;
  const readError = query.error ? toUiMessage(query.error) : null;
  const error = writeError ?? readError;
  const loading = query.isPending || (query.isFetching && !saved);

  function retry() {
    setWriteError(null);
    void query.refetch();
  }

  async function handleReconnect() {
    if (reconnecting || refreshingQuota) return;
    setReconnecting(true);
    setReconnectError(null);
    try {
      const next = (await callEndpoint(acpEndpoints.reconnect, {})) as AcpStatus;
      queryClient.setQueryData(queryKeys.acpStatus, next);
    } catch (cause) {
      setReconnectError(toUiMessage(cause, 'Antigravity 연결을 다시 확인하지 못했어요.'));
    } finally {
      setReconnecting(false);
    }
  }

  async function handleRefreshQuota() {
    if (refreshingQuota || reconnecting) return;
    setRefreshingQuota(true);
    setReconnectError(null);
    try {
      const next = (await callEndpoint(acpEndpoints.refreshQuota, {})) as AcpStatus;
      queryClient.setQueryData(queryKeys.acpStatus, next);
    } catch (cause) {
      setReconnectError(toUiMessage(cause, 'Antigravity 할당량을 새로고침하지 못했어요.'));
    } finally {
      setRefreshingQuota(false);
    }
  }

  async function handleToggleCliAutoUpdate(nextEnabled: boolean) {
    if (cliBusy) return;
    setCliBusy(true);
    setCliError(null);
    try {
      const next = await callEndpoint(providerEndpoints.updateAgentCliUpdateSettings, {
        autoUpdateEnabled: nextEnabled,
      });
      queryClient.setQueryData(queryKeys.agentCliUpdates, next);
    } catch (cause) {
      setCliError(toUiMessage(cause, 'CLI 자동 업데이트 설정을 저장하지 못했어요.'));
    } finally {
      setCliBusy(false);
    }
  }

  async function handleCheckCliUpdates(input?: {
    apply?: boolean;
    tool?: keyof AgentCliUpdateStatus['tools'];
  }) {
    if (cliBusy) return;
    setCliBusy(true);
    setCliError(null);
    try {
      const next = await callEndpoint(providerEndpoints.checkAgentCliUpdates, input ?? {});
      queryClient.setQueryData(queryKeys.agentCliUpdates, next);
      void queryClient.invalidateQueries({ queryKey: queryKeys.acpStatus });
      void queryClient.invalidateQueries({ queryKey: queryKeys.codexRuntime });
    } catch (cause) {
      setCliError(toUiMessage(cause, 'CLI 업데이트를 확인하지 못했어요.'));
    } finally {
      setCliBusy(false);
    }
  }

  const savedInstructions = acpStatus?.customInstructions ?? '';
  const shownInstructions = instructionsDraft ?? savedInstructions;
  const instructionsNormalized = shownInstructions.replaceAll('\r\n', '\n').trim();
  const instructionsDirty =
    instructionsDraft !== null && instructionsNormalized !== savedInstructions;

  useEffect(() => {
    onDirtyChange?.(instructionsDirty);
    return () => onDirtyChange?.(false);
  }, [instructionsDirty, onDirtyChange]);

  async function handleSaveInstructions(): Promise<boolean> {
    if (savingInstructions || !instructionsDirty) return !instructionsDirty;
    setSavingInstructions(true);
    setInstructionsError(null);
    setInstructionsSaved(false);
    if (savedNoticeTimer.current !== null) {
      window.clearTimeout(savedNoticeTimer.current);
      savedNoticeTimer.current = null;
    }
    try {
      const savedResult = (await callEndpoint(acpEndpoints.updateInstructions, {
        instructions: shownInstructions,
      })) as { instructions: string };
      queryClient.setQueryData<AcpStatus>(queryKeys.acpStatus, (current) =>
        current ? { ...current, customInstructions: savedResult.instructions } : current
      );
      setInstructionsDraft(null);
      setInstructionsSaved(true);
      savedNoticeTimer.current = window.setTimeout(() => {
        setInstructionsSaved(false);
        savedNoticeTimer.current = null;
      }, 2000);
      return true;
    } catch (cause) {
      setInstructionsError(toUiMessage(cause, '도우미 사용자 지침을 저장하지 못했어요.'));
      return false;
    } finally {
      setSavingInstructions(false);
    }
  }

  useSettingsSaveHandler(onSaveHandlerChange, handleSaveInstructions);

  function change(name: Name, value: boolean) {
    const request = ++requests.current;
    setPending((current) => ({ ...current, [name]: { value, request } }));
    void callEndpoint(promptEndpoints.updateAgentPermissions, { [name]: value })
      .then((answer) => {
        if (request <= (freshest.current[name] ?? 0)) return;
        freshest.current[name] = request;
        queryClient.setQueryData<Permissions>(queryKeys.agentPermissions, (current) => ({
          ...(current ?? answer),
          [name]: answer[name],
        }));
        if (request > failedAt.current) setWriteError(null);
      })
      .catch((cause) => {
        if (request > (freshest.current[name] ?? 0)) {
          failedAt.current = Math.max(failedAt.current, request);
          setWriteError(toUiMessage(cause));
        }
      })
      .finally(() =>
        setPending((current) => {
          if (current[name]?.request !== request) return current;
          const { [name]: _settled, ...waiting } = current;
          return waiting;
        })
      );
  }

  const shown =
    saved &&
    (Object.fromEntries(
      switches.map(({ name }) => [name, pending[name]?.value ?? saved[name]])
    ) as Permissions);

  const cliStatus = cliUpdateQuery.data ?? null;
  const claudeCli = cliStatus?.tools.claude;
  const agyCli = cliStatus?.tools.agy;
  const codexCli = cliStatus?.tools.codex;
  const cliBusyOrRunning = cliBusy || Boolean(cliStatus?.running);
  const cliReadError = cliUpdateQuery.error ? toUiMessage(cliUpdateQuery.error) : null;
  const cliToolErrors = [
    agyCli?.state === 'error' && agyCli.error ? `Antigravity: ${agyCli.error}` : null,
    codexCli?.state === 'error' && codexCli.error ? `Codex: ${codexCli.error}` : null,
    claudeCli?.state === 'error' && claudeCli.error ? `Claude Code: ${claudeCli.error}` : null,
  ].filter((item): item is string => Boolean(item));
  const acpConnected = acpStatus?.state === 'idle' || acpStatus?.state === 'running';
  const acpQuota = acpStatus?.quota ?? null;
  const acpExecutableDisplay =
    acpStatus && agyCli?.source === 'managed' ? 'agy' : (acpStatus?.executable ?? 'agy');
  const acpDisplayVersion = acpStatus?.version ?? agyCli?.currentVersion ?? null;
  const agyNote = cliStateNote(agyCli);
  const claudeNote = cliStateNote(claudeCli);
  const claudeDisplayVersion = claude?.version ?? claudeCli?.currentVersion ?? null;
  const claudeProblem = claude ? harnessProblem(claude) : null;

  const mcpStatus = mcpStatusQuery.data ?? null;
  const mcpStatusError = mcpStatusQuery.error ? toUiMessage(mcpStatusQuery.error) : null;
  const mcpStatusLoading = mcpStatusQuery.isPending || (mcpStatusQuery.isFetching && !mcpStatus);

  return (
    <>
      <section
        className="settings-section settings-group agent-hub-section"
        aria-label={'에이전트'}
      >
        <header className="settings-group-heading">
          <h3>{'에이전트'}</h3>
        </header>

        <div className="agent-primary-grid">
          <section className="agent-card" aria-label={'Antigravity 도우미 연결'}>
            <header className="agent-card-header">
              <div className="agent-card-title-row">
                <h4>{'Antigravity'}</h4>
                {acpStatus && (
                  <span
                    role="status"
                    className={`mcp-status-state${acpStateClass(acpStatus.state)}`}
                  >
                    {acpStateLabel(acpStatus.state)}
                  </span>
                )}
              </div>
              <div className="agent-card-actions">
                {acpConnected && (
                  <button
                    type="button"
                    className="link-button acp-reconnect-btn"
                    onClick={() => void handleRefreshQuota()}
                    disabled={refreshingQuota || reconnecting || acpQuery.isFetching}
                  >
                    <RefreshIcon size={14} aria-hidden="true" />
                    {refreshingQuota ? '갱신 중…' : '새로고침'}
                  </button>
                )}
                <button
                  type="button"
                  className="link-button acp-reconnect-btn"
                  onClick={() => void handleReconnect()}
                  disabled={reconnecting || refreshingQuota || acpQuery.isFetching}
                >
                  {reconnecting ? '연결 중…' : '다시 연결'}
                </button>
              </div>
            </header>

            <LoadingState
              presentation="placeholder"
              loading={acpLoading}
              error={!acpStatus ? acpError : null}
              label={'Antigravity 연결 상태를 확인하는 중이에요…'}
              errorLabel={'Antigravity 연결 상태를 불러오지 못했어요.'}
              onRetry={() => void acpQuery.refetch()}
            />

            {acpStatus && (
              <div className="agent-card-body">
                <div className="agent-meta-strip">
                  {acpStatus.accountTier && (
                    <span className="agent-meta-tier">{acpStatus.accountTier}</span>
                  )}
                  <span className="agent-meta-version">
                    <code title={acpStatus.executable}>
                      {acpDisplayVersion ?? acpExecutableDisplay}
                    </code>
                    {agyNote && <span className="acp-fact-note">{agyNote}</span>}
                    {agyCli?.state === 'update-available' &&
                      agyCli.latestVersion &&
                      agyCli.canAutoUpdate && (
                        <button
                          type="button"
                          className="link-button acp-cli-inline-action"
                          disabled={cliBusyOrRunning}
                          onClick={() => void handleCheckCliUpdates({ apply: true, tool: 'agy' })}
                        >
                          {`${agyCli.latestVersion} 업데이트`}
                        </button>
                      )}
                  </span>
                  {acpStatus.activeSessions > 0 && (
                    <span className="acp-fact-note">{`활성 대화 ${acpStatus.activeSessions}개`}</span>
                  )}
                </div>

                {acpConnected && (
                  <div className="acp-quota-block" aria-label={'Antigravity 구독 사용량'}>
                    {acpQuota && acpQuota.groups.length > 0 ? (
                      <div className="acp-quota-groups">
                        {acpQuota.groups.map((group) => (
                          <div className="acp-quota-group" key={group.name}>
                            <div
                              className="acp-quota-group-header"
                              title={group.description ?? undefined}
                            >
                              <span>{acpQuotaGroupLabel(group.name)}</span>
                            </div>
                            <div className="codex-limit-list">
                              {group.buckets.map((bucket) => {
                                const remainingPercent = Math.max(
                                  0,
                                  Math.min(100, Math.round(bucket.remainingFraction * 100))
                                );
                                const reset = bucket.resetTime
                                  ? formatQuotaReset(bucket.resetTime)
                                  : null;
                                const bucketLabel = acpQuotaBucketLabel(bucket);
                                return (
                                  <div className="codex-limit-row" key={bucket.id}>
                                    <div className="codex-limit-heading">
                                      <strong>{bucketLabel}</strong>
                                      <span>{`${remainingPercent}% 남음`}</span>
                                    </div>
                                    <div
                                      className="codex-limit-meter"
                                      role="meter"
                                      aria-label={`${acpQuotaGroupLabel(group.name)} ${bucketLabel}`}
                                      aria-valuemin={0}
                                      aria-valuemax={100}
                                      aria-valuenow={remainingPercent}
                                      aria-valuetext={`${remainingPercent}% 남음`}
                                    >
                                      <span
                                        className={quotaFillTone(remainingPercent)}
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
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="codex-limit-unavailable muted">
                        {'할당량 정보가 제공되지 않아요.'}
                      </p>
                    )}

                    {acpQuota?.credits && (
                      <div className="codex-limit-row codex-credit-row">
                        <div className="codex-limit-heading">
                          <strong>{'남은 AI 크레딧'}</strong>
                          <span>{`${formatNumber(Math.round(acpQuota.credits.remaining))} 크레딧`}</span>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {acpStatus.error && <NoticeBanner tone="error">{acpStatus.error}</NoticeBanner>}

                {acpStatus.state === 'login_required' ? (
                  <div className="acp-settings-login">
                    <p>{'서버 터미널에서 로그인한 뒤 다시 연결해 주세요.'}</p>
                    <AcpLoginCommand command={acpStatus.loginCommand} />
                  </div>
                ) : (
                  <footer className="agent-card-footer">
                    <details className="acp-settings-relogin">
                      <summary>{'재로그인 명령'}</summary>
                      <AcpLoginCommand command={acpStatus.loginCommand} />
                    </details>
                  </footer>
                )}
              </div>
            )}

            {acpStatus && acpError && acpError !== acpStatus.error && (
              <NoticeBanner tone="error">{acpError}</NoticeBanner>
            )}
          </section>

          <CodexAgentSettings
            active={active}
            onOpenModels={onOpenModels}
            cliUpdate={codexCli}
            updatingCli={cliBusyOrRunning}
            onUpdateCli={() => void handleCheckCliUpdates({ apply: true, tool: 'codex' })}
          />
        </div>

        {claude && (
          <section className="agent-card agent-card-slim" aria-label={'Claude Code 도우미 연결'}>
            <header className="agent-card-header">
              <div className="agent-card-title-row">
                <h4>{'Claude Code'}</h4>
                <span role="status" className={`mcp-status-state${acpStateClass(claude.state)}`}>
                  {acpStateLabel(claude.state)}
                </span>
              </div>
              <div className="agent-card-actions">
                <button
                  type="button"
                  className="link-button acp-reconnect-btn"
                  aria-label={'Claude Code 상태 다시 확인'}
                  disabled={acpQuery.isFetching}
                  onClick={() => void acpQuery.refetch()}
                >
                  <RefreshIcon size={14} aria-hidden="true" />
                  {acpQuery.isFetching ? '확인 중…' : '다시 확인'}
                </button>
              </div>
            </header>

            {(claude.accountTier ||
              claudeDisplayVersion ||
              claudeProblem ||
              (claude.loginCommand &&
                (claude.state === 'login_required' ||
                  claude.state === 'idle' ||
                  claude.state === 'running'))) && (
              <div className="agent-card-body">
                {(claude.accountTier || claudeDisplayVersion) && (
                  <div className="agent-meta-strip">
                    {claude.accountTier && (
                      <span className="agent-meta-tier">{claude.accountTier}</span>
                    )}
                    {claudeDisplayVersion && (
                      <span className="agent-meta-version">
                        <code>{claudeDisplayVersion}</code>
                        {claudeNote && <span className="acp-fact-note">{claudeNote}</span>}
                        {claudeCli?.state === 'update-available' &&
                          claudeCli.latestVersion &&
                          claudeCli.canAutoUpdate && (
                            <button
                              type="button"
                              className="link-button acp-cli-inline-action"
                              disabled={cliBusyOrRunning}
                              onClick={() =>
                                void handleCheckCliUpdates({ apply: true, tool: 'claude' })
                              }
                            >
                              {`${claudeCli.latestVersion} 업데이트`}
                            </button>
                          )}
                      </span>
                    )}
                  </div>
                )}
                {claudeProblem && (
                  <div className="acp-settings-login">
                    <p>{claudeProblem.body}</p>
                    {claude.loginCommand && claude.state === 'login_required' && (
                      <AcpLoginCommand command={claude.loginCommand} />
                    )}
                  </div>
                )}
                {!claudeProblem &&
                  claude.loginCommand &&
                  (claude.state === 'idle' || claude.state === 'running') && (
                    <footer className="agent-card-footer">
                      <details className="acp-settings-relogin">
                        <summary>{'재로그인 명령'}</summary>
                        <AcpLoginCommand command={claude.loginCommand} />
                      </details>
                    </footer>
                  )}
              </div>
            )}
          </section>
        )}

        <section className="agent-cli-bar" aria-label={'CLI 자동 업데이트'}>
          <div className="agent-cli-bar-main">
            <label className="agent-cli-bar-copy" htmlFor={cliAutoUpdateId}>
              <SettingLabel name="cli" />
              <small>
                {cliStatus?.envDisabled
                  ? '서버 환경 변수(UIMORI_CLI_AUTO_UPDATE=0)로 꺼져 있어요.'
                  : cliStatus
                    ? `${cliStatus.checkIntervalHours}시간마다 유휴 시 자동 반영해요.`
                    : '업데이트 상태를 확인하는 중이에요…'}
              </small>
            </label>
            <div className="agent-cli-bar-controls">
              {cliStatus?.lastCheckedAt && (
                <span className="agent-cli-checked-at">
                  {`${formatShortTime(cliStatus.lastCheckedAt)} 확인`}
                </span>
              )}
              <button
                type="button"
                className="link-button acp-reconnect-btn"
                disabled={!cliStatus || cliBusyOrRunning}
                onClick={() => void handleCheckCliUpdates()}
              >
                <RefreshIcon size={14} aria-hidden="true" />
                {cliBusyOrRunning ? '확인 중…' : '지금 확인'}
              </button>
              <Switch
                id={cliAutoUpdateId}
                aria-label={'Antigravity, Codex, Claude Code 자동 업데이트'}
                checked={cliStatus?.autoUpdateEnabled ?? false}
                disabled={!cliStatus || cliStatus.envDisabled || cliBusyOrRunning}
                onChange={(event) => void handleToggleCliAutoUpdate(event.target.checked)}
              />
            </div>
          </div>
          {!cliStatus && cliReadError && (
            <NoticeBanner tone="error">
              {cliReadError}{' '}
              <button
                type="button"
                className="link-button"
                onClick={() => void cliUpdateQuery.refetch()}
              >
                {'다시 불러오기'}
              </button>
            </NoticeBanner>
          )}
          {(cliError || cliToolErrors.length > 0) && (
            <NoticeBanner tone="error">{cliError ?? cliToolErrors.join(' / ')}</NoticeBanner>
          )}
        </section>
      </section>

      <section className="settings-section settings-group" aria-label={'삽화 구독'}>
        <header className="settings-group-heading">
          <SettingLabel name="subscription" as="h3" />
        </header>
        <NovelAISubscriptionCard active={active} onOpenIllustrations={onOpenIllustrations} />
      </section>

      <section className="settings-section settings-group" aria-label={'도우미 사용자 지침'}>
        <header className="settings-group-heading">
          <SettingLabel name="instructions" as="h3" />
          <span className="acp-instructions-count">
            {`${shownInstructions.length.toLocaleString('ko-KR')} / ${ACP_CUSTOM_INSTRUCTIONS_MAX_CHARS.toLocaleString('ko-KR')}`}
          </span>
        </header>
        <div className="settings-group-body acp-instructions-body">
          <p className="acp-instructions-hint">
            {'말투, 호칭, 협업 원칙을 적어 두면 모든 도우미의 새 대화에 적용돼요.'}
          </p>
          <textarea
            className="acp-instructions-input"
            aria-label={'도우미 사용자 지침'}
            rows={5}
            maxLength={ACP_CUSTOM_INSTRUCTIONS_MAX_CHARS}
            value={shownInstructions}
            disabled={!acpStatus || savingInstructions}
            placeholder={
              '예: 한국어 해요체로 간결하게 답하고, 선택지가 여러 개일 때는 한 가지를 먼저 추천해 주세요.'
            }
            onChange={(event) => {
              setInstructionsDraft(event.target.value);
              setInstructionsSaved(false);
              setInstructionsError(null);
            }}
          />
          {instructionsError && <NoticeBanner tone="error">{instructionsError}</NoticeBanner>}
          <div className="acp-instructions-footer">
            {instructionsSaved && (
              <span className="acp-instructions-meta" role="status">
                {'저장했어요. 새 대화부터 적용돼요.'}
              </span>
            )}
            <div className="acp-instructions-actions">
              {instructionsDirty && (
                <button
                  type="button"
                  className="secondary"
                  disabled={savingInstructions}
                  onClick={() => {
                    setInstructionsDraft(null);
                    setInstructionsError(null);
                  }}
                >
                  {'되돌리기'}
                </button>
              )}
              <button
                type="button"
                className="primary"
                disabled={!acpStatus || !instructionsDirty || savingInstructions}
                onClick={() => void handleSaveInstructions()}
              >
                {savingInstructions ? '저장 중…' : '저장'}
              </button>
            </div>
          </div>
        </div>
      </section>

      <section className="settings-section settings-group" aria-label={'확인과 권한'}>
        <h3>{'확인과 권한'}</h3>
        <LoadingState
          presentation="placeholder"
          loading={loading}
          error={!saved ? error : null}
          label={'확인과 권한 설정을 불러오는 중이에요…'}
          errorLabel={'확인과 권한 설정을 불러오지 못했어요.'}
          onRetry={retry}
        />
        {shown && (
          <div className="settings-group-body">
            {switches.map(({ name, label, hint }) => (
              <label className="settings-row settings-row-toggle" data-setting={name} key={name}>
                <span className="settings-row-copy">
                  <strong>{label}</strong>
                  <small
                    className={name === 'mcpAllowDelete' ? 'settings-row-danger-hint' : undefined}
                  >
                    {hint}
                  </small>
                </span>
                <span className="settings-row-control">
                  <Switch
                    aria-label={label}
                    checked={shown[name]}
                    onChange={(event) => change(name, event.target.checked)}
                  />
                </span>
              </label>
            ))}
          </div>
        )}
        {saved && error && (
          <NoticeBanner tone="error">
            {error}{' '}
            <button type="button" className="link-button" onClick={retry}>
              {'다시 불러오기'}
            </button>
          </NoticeBanner>
        )}
      </section>

      <section className="settings-section settings-group" aria-label={'MCP 최근 기록'}>
        <header className="settings-group-heading">
          <SettingLabel name="mcpHistory" as="h3" />
          <div className="mcp-status-meta">
            {mcpStatus && (
              <span className={`mcp-status-state${mcpStatus.enabled ? ' is-enabled' : ''}`}>
                {mcpStatus.enabled ? '활성화됨' : '비활성화됨'}
              </span>
            )}
            <button
              type="button"
              className="link-button"
              onClick={() => void mcpStatusQuery.refetch()}
              disabled={mcpStatusQuery.isFetching}
            >
              {'새로고침'}
            </button>
          </div>
        </header>
        <LoadingState
          presentation="placeholder"
          loading={mcpStatusLoading}
          error={!mcpStatus ? mcpStatusError : null}
          label={'MCP 상태를 불러오는 중이에요…'}
          errorLabel={'MCP 상태를 불러오지 못했어요.'}
          onRetry={() => void mcpStatusQuery.refetch()}
        />
        {mcpStatus && (
          <div className="settings-group-body">
            {!mcpStatus.enabled ? (
              <p className="mcp-audit-empty">
                {'서버 환경 변수 '}
                <code>{'UIMORI_MCP_TOKEN'}</code>
                {'을 설정하면 '}
                <code>{mcpStatus.endpoint}</code>
                {' 경로가 열려요.'}
              </p>
            ) : mcpStatus.recentCalls.length === 0 ? (
              <p className="mcp-audit-empty">{'아직 기록된 MCP 호출이 없어요.'}</p>
            ) : (
              <ul className="mcp-audit-list">
                {mcpStatus.recentCalls.slice(0, 20).map((entry) => (
                  <li className="mcp-audit-item" key={entry.id}>
                    <div className="mcp-audit-main">
                      <span className="mcp-audit-tool">{formatToolLabel(entry)}</span>
                      {entry.targetId && (
                        <span className="mcp-audit-target" title={entry.targetId}>
                          {entry.targetId}
                        </span>
                      )}
                      {!entry.ok && entry.errorCode && (
                        <span className="mcp-audit-error">{entry.errorCode}</span>
                      )}
                    </div>
                    <div className="mcp-audit-side">
                      {!entry.ok ? (
                        <span className="mcp-audit-fail">{'실패'}</span>
                      ) : !entry.readOnly ? (
                        <span className="mcp-audit-write">{'쓰기'}</span>
                      ) : null}
                      <span>{`${entry.elapsedMs}ms`}</span>
                      <span>{formatAuditTime(entry.at)}</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>
    </>
  );
}
