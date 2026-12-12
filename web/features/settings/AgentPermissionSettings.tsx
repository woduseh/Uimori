import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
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
import { CodexAgentSettings } from '../providers/CodexAgentSettings.js';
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

function formatToolLabel(entry: McpAuditRow): string {
  return entry.action ? `${entry.tool} (${entry.action})` : entry.tool;
}

function acpStateLabel(state: AcpConnectionState): string {
  switch (state) {
    case 'running':
      return '실행 중';
    case 'idle':
      return '대기 중';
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
  if (state === 'login_required' || state === 'error' || state === 'missing') return ' is-warning';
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

function formatCliToolSummary(tool: AgentCliToolUpdateStatus): string {
  if (!tool.enabled) return '비활성화됨';
  const version = tool.currentVersion;
  const sourceNote = tool.source === 'managed' ? '자동 관리' : null;
  const prefix = version ? (sourceNote ? `${version} (${sourceNote})` : version) : null;
  if (tool.state === 'checking') return prefix ? `${prefix}, 확인 중…` : '확인 중…';
  if (tool.state === 'updating')
    return tool.latestVersion ? `${tool.latestVersion} 설치 중…` : '업데이트 중…';
  if (tool.state === 'updated') return prefix ? `${prefix}, 업데이트 완료` : '업데이트 완료';
  if (tool.state === 'pending-restart')
    return prefix ? `${prefix}, 진행 중인 작업 종료 후 전환` : '진행 중인 작업 종료 후 전환';
  if (tool.state === 'update-available' && tool.latestVersion) {
    return version ? `${version} → ${tool.latestVersion}` : `${tool.latestVersion} 설치 가능`;
  }
  if (tool.state === 'up-to-date') return prefix ? `${prefix}, 최신` : '최신';
  if (tool.state === 'error') return prefix ? `${prefix}, 확인 실패` : '확인 실패';
  if (tool.reason === 'custom-executable')
    return prefix ? `${prefix}, 수동 경로 고정` : '수동 경로 고정';
  if (tool.reason === 'unsupported-platform')
    return prefix ? `${prefix}, 자동 설치 미지원 환경` : '자동 설치 미지원 환경';
  if (tool.source === 'missing') return '미설치';
  return prefix ?? '대기 중';
}

const switches: { name: Name; label: string; hint: string }[] = [
  {
    name: 'helperConfirmPaidGeneration',
    label: '유료 생성 전에 확인',
    hint: '도우미가 새 장면 생성, 번역, 재시도, 요약 압축, 삽화 생성 같은 유료 작업을 실행하기 전에 승인 카드를 띄워요.',
  },
  {
    name: 'mcpAllowDelete',
    label: 'MCP에서 삭제도 확인 없이 허용',
    hint: '바깥 에이전트가 지운 것은 되돌릴 수 없어요.',
  },
];

export function AgentPermissionSettings({
  active,
  onOpenModels,
}: {
  active: boolean;
  onOpenModels?: () => void;
}) {
  const queryClient = useQueryClient();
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

  async function handleSaveInstructions() {
    if (savingInstructions || !instructionsDirty) return;
    setSavingInstructions(true);
    setInstructionsError(null);
    setInstructionsSaved(false);
    try {
      const savedResult = (await callEndpoint(acpEndpoints.updateInstructions, {
        instructions: shownInstructions,
      })) as { instructions: string };
      queryClient.setQueryData<AcpStatus>(queryKeys.acpStatus, (current) =>
        current ? { ...current, customInstructions: savedResult.instructions } : current
      );
      setInstructionsDraft(null);
      setInstructionsSaved(true);
      setTimeout(() => setInstructionsSaved(false), 2000);
    } catch (cause) {
      setInstructionsError(toUiMessage(cause, '도우미 사용자 지침을 저장하지 못했어요.'));
    } finally {
      setSavingInstructions(false);
    }
  }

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
    claudeCli?.state === 'error' && claudeCli.error
      ? `Claude Code 업데이트 오류 — ${claudeCli.error}`
      : null,
  ].filter((item): item is string => Boolean(item));
  const acpConnected = acpStatus?.state === 'idle' || acpStatus?.state === 'running';
  const acpQuota = acpStatus?.quota ?? null;
  const acpExecutableDisplay =
    acpStatus && agyCli?.source === 'managed' ? 'agy' : (acpStatus?.executable ?? 'agy');
  const acpDisplayVersion = acpStatus?.version ?? agyCli?.currentVersion ?? null;

  const mcpStatus = mcpStatusQuery.data ?? null;
  const mcpStatusError = mcpStatusQuery.error ? toUiMessage(mcpStatusQuery.error) : null;
  const mcpStatusLoading = mcpStatusQuery.isPending || (mcpStatusQuery.isFetching && !mcpStatus);
  const idleMinutes = acpStatus ? Math.max(1, Math.round(acpStatus.idleShutdownMs / 60_000)) : 15;

  return (
    <>
      <section className="settings-section settings-group" aria-label={'Antigravity 도우미 연결'}>
        <header className="settings-group-heading">
          <h3>{'Antigravity 도우미 연결'}</h3>
          <div className="mcp-status-meta">
            {acpStatus && (
              <span className={`mcp-status-state${acpStateClass(acpStatus.state)}`}>
                {acpStateLabel(acpStatus.state)}
              </span>
            )}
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
          <div className="settings-group-body acp-settings-body">
            <dl className="acp-settings-facts">
              <div>
                <dt>{'실행 파일'}</dt>
                <dd className="acp-version-fact">
                  <code title={acpStatus.executable}>{acpExecutableDisplay}</code>
                  {acpDisplayVersion && <span>{`(${acpDisplayVersion})`}</span>}
                  {agyCli?.source === 'managed' && (
                    <span className="acp-fact-note">{'자동 관리'}</span>
                  )}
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
                </dd>
              </div>
              {acpStatus.accountTier && (
                <div>
                  <dt>{'계정 등급'}</dt>
                  <dd>{acpStatus.accountTier}</dd>
                </div>
              )}
              <div>
                <dt>{'유휴 정리'}</dt>
                <dd>{`사용하지 않으면 ${idleMinutes}분 뒤 자동 종료돼요. 활성 대화 ${acpStatus.activeSessions}개`}</dd>
              </div>
            </dl>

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
                            const remainingPercent = Math.round(bucket.remainingFraction * 100);
                            const reset = bucket.resetTime
                              ? formatQuotaReset(bucket.resetTime)
                              : null;
                            return (
                              <div className="codex-limit-row" key={bucket.id}>
                                <div className="codex-limit-heading">
                                  <strong>{acpQuotaBucketLabel(bucket)}</strong>
                                  <span>{`${remainingPercent}% 남음`}</span>
                                </div>
                                <div className="codex-limit-meter" aria-hidden="true">
                                  <span style={{ width: `${remainingPercent}%` }} />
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
                    {'연결은 정상이에요. 현재 할당량 정보는 제공되지 않아요.'}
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
                <p>
                  {
                    '서버 터미널에서 아래 명령으로 Antigravity에 한 번 로그인한 뒤 다시 연결을 눌러 주세요.'
                  }
                </p>
                <AcpLoginCommand command={acpStatus.loginCommand} />
              </div>
            ) : (
              <details className="acp-settings-relogin">
                <summary>{'재로그인 명령 보기'}</summary>
                <p>
                  {'계정을 바꾸거나 인증이 만료됐을 때 서버 터미널에서 아래 명령을 실행하세요.'}
                </p>
                <AcpLoginCommand command={acpStatus.loginCommand} />
              </details>
            )}
          </div>
        )}

        {acpStatus && acpError && !acpStatus.error && (
          <NoticeBanner tone="error">{acpError}</NoticeBanner>
        )}
      </section>

      <section className="settings-section settings-group" aria-label={'도우미 사용자 지침'}>
        <header className="settings-group-heading">
          <h3>{'도우미 사용자 지침'}</h3>
          <span className="acp-instructions-count">
            {`${shownInstructions.length.toLocaleString('ko-KR')} / ${ACP_CUSTOM_INSTRUCTIONS_MAX_CHARS.toLocaleString('ko-KR')}`}
          </span>
        </header>
        <div className="settings-group-body acp-instructions-body">
          <p className="acp-instructions-hint">
            {
              '도우미 입력창에서 Antigravity, Codex, Claude Code를 선택할 수 있어요. 말투, 호칭, 창작 협업 원칙은 모든 실행기의 새 대화에 함께 적용돼요.'
            }
          </p>
          <textarea
            className="acp-instructions-input"
            aria-label={'도우미 사용자 지침'}
            rows={6}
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
            <span className="acp-instructions-meta">
              {instructionsSaved
                ? '저장했어요. 새 도우미 대화부터 적용돼요.'
                : '작업실 DB 백업에 함께 보관돼요.'}
            </span>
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

      <CodexAgentSettings
        active={active}
        onOpenModels={onOpenModels}
        cliUpdate={codexCli}
        updatingCli={cliBusyOrRunning}
        onUpdateCli={() => void handleCheckCliUpdates({ apply: true, tool: 'codex' })}
      />

      {claude && (
        <section className="settings-section settings-group" aria-label={'Claude Code 도우미 연결'}>
          <header className="settings-group-heading">
            <h3>{'Claude Code 도우미 연결'}</h3>
            <div className="mcp-status-meta">
              <span className={`mcp-status-state${acpStateClass(claude.state)}`}>
                {acpStateLabel(claude.state)}
              </span>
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
          <div className="settings-group-body acp-settings-body">
            {claude.version && (
              <dl className="acp-settings-facts">
                <div>
                  <dt>{'버전'}</dt>
                  <dd className="acp-version-fact">
                    <code>{claude.version}</code>
                    {claudeCli?.source === 'managed' && (
                      <span className="acp-fact-note">{'자동 관리'}</span>
                    )}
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
                          {`버전 ${claudeCli.latestVersion}으로 업데이트`}
                        </button>
                      )}
                  </dd>
                </div>
              </dl>
            )}
            <div className="acp-settings-login">
              <p>
                {harnessProblem(claude)?.body ??
                  '도우미 요청은 서버에서 직접 로그인한 Claude Code 계정의 사용량으로 집계돼요.'}
              </p>
              {claude.loginCommand && claude.state === 'login_required' && (
                <AcpLoginCommand command={claude.loginCommand} />
              )}
              {claude.loginCommand && (claude.state === 'idle' || claude.state === 'running') && (
                <details className="acp-settings-relogin">
                  <summary>{'재로그인 명령 보기'}</summary>
                  <AcpLoginCommand command={claude.loginCommand} />
                </details>
              )}
            </div>
          </div>
        </section>
      )}

      <section className="settings-section settings-group" aria-label={'CLI 자동 업데이트'}>
        <header className="settings-group-heading">
          <h3>{'CLI 자동 업데이트'}</h3>
          <div className="mcp-status-meta">
            {cliStatus?.lastCheckedAt && (
              <span>{`${formatAuditTime(cliStatus.lastCheckedAt)} 확인`}</span>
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
          </div>
        </header>
        <LoadingState
          presentation="placeholder"
          loading={cliUpdateQuery.isPending && !cliStatus}
          error={!cliStatus ? cliReadError : null}
          label={'CLI 업데이트 상태를 불러오는 중이에요…'}
          errorLabel={'CLI 업데이트 상태를 불러오지 못했어요.'}
          onRetry={() => void cliUpdateQuery.refetch()}
        />
        {cliStatus && (
          <div className="settings-group-body acp-cli-update-body">
            <label className="settings-row settings-row-toggle">
              <span className="settings-row-copy">
                <strong>{'Antigravity, Codex, Claude Code 자동 업데이트'}</strong>
                <small>
                  {cliStatus.envDisabled
                    ? '서버 환경 변수(UIMORI_CLI_AUTO_UPDATE=0)로 자동 업데이트가 꺼져 있어요.'
                    : `${cliStatus.checkIntervalHours}시간마다 최신 안정 버전을 확인해 유휴 상태일 때 자동으로 반영해요.`}
                </small>
              </span>
              <span className="settings-row-control">
                <Switch
                  aria-label={'Antigravity, Codex, Claude Code 자동 업데이트'}
                  checked={cliStatus.autoUpdateEnabled}
                  disabled={cliStatus.envDisabled || cliBusyOrRunning}
                  onChange={(event) => void handleToggleCliAutoUpdate(event.target.checked)}
                />
              </span>
            </label>
            <dl className="acp-settings-facts acp-cli-update-facts">
              {(
                [
                  ['agy', 'Antigravity (agy)'],
                  ['codex', 'Codex'],
                  ['claude', 'Claude Code'],
                ] as const
              ).map(([tool, label]) => {
                const status = cliStatus.tools[tool];
                return (
                  <div key={tool}>
                    <dt>{label}</dt>
                    <dd className="acp-version-fact">
                      <span>{formatCliToolSummary(status)}</span>
                      {status.state === 'update-available' &&
                        status.latestVersion &&
                        status.canAutoUpdate && (
                          <button
                            type="button"
                            className="link-button acp-cli-inline-action"
                            disabled={cliBusyOrRunning}
                            onClick={() => void handleCheckCliUpdates({ apply: true, tool })}
                          >
                            {'업데이트'}
                          </button>
                        )}
                    </dd>
                  </div>
                );
              })}
            </dl>
            {(cliError || cliToolErrors.length > 0) && (
              <NoticeBanner tone="error">{cliError ?? cliToolErrors.join(' / ')}</NoticeBanner>
            )}
          </div>
        )}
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
              <label className="settings-row settings-row-toggle" key={name}>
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
          <h3>{'MCP 최근 기록'}</h3>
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
                {'외부 MCP 연결이 꺼져 있어요. 서버 환경 변수 '}
                <code>{'UIMORI_MCP_TOKEN'}</code>
                {'을 설정하면 '}
                <code>{mcpStatus.endpoint}</code>
                {' 경로가 열리고 최근 호출 기록이 여기에 표시돼요.'}
              </p>
            ) : mcpStatus.recentCalls.length === 0 ? (
              <p className="mcp-audit-empty">
                {'서버 시작 후 기록된 MCP 호출이 아직 없어요. 최근 30건까지 메모리에 보관돼요.'}
              </p>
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
