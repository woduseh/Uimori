import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy } from 'lucide-react';
import { useRef, useState } from 'react';
import {
  ACP_CUSTOM_INSTRUCTIONS_MAX_CHARS,
  acpEndpoints,
  type EndpointOutput,
  promptEndpoints,
} from '#contracts';
import type { AcpConnectionState, AcpStatus } from '../../../core/acp.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { Switch } from '../../ui/BooleanControls.js';
import { IconButton } from '../../ui/IconButton.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { RefreshIcon } from '../../ui/ui-icons.js';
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
  const [reconnectError, setReconnectError] = useState<string | null>(null);
  const [copiedLogin, setCopiedLogin] = useState(false);
  const [instructionsDraft, setInstructionsDraft] = useState<string | null>(null);
  const [savingInstructions, setSavingInstructions] = useState(false);
  const [instructionsError, setInstructionsError] = useState<string | null>(null);
  const [instructionsSaved, setInstructionsSaved] = useState(false);
  const requests = useRef(0);
  const freshest = useRef<Partial<Record<Name, number>>>({});
  const failedAt = useRef(0);

  const acpQuery = useQuery({
    queryKey: queryKeys.acpStatus,
    queryFn: ({ signal }) =>
      callEndpoint(acpEndpoints.readStatus, {}, signal) as Promise<AcpStatus>,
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
    if (reconnecting) return;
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

  async function copyLoginCommand(command: string) {
    try {
      await navigator.clipboard.writeText(command);
      setCopiedLogin(true);
      setTimeout(() => setCopiedLogin(false), 1800);
    } catch {
      setReconnectError('로그인 명령을 복사하지 못했어요.');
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
            <button
              type="button"
              className="link-button acp-reconnect-btn"
              onClick={() => void handleReconnect()}
              disabled={reconnecting || acpQuery.isFetching}
            >
              <RefreshIcon size={14} aria-hidden="true" />
              {reconnecting ? '확인 중…' : '다시 연결'}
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
                <dd>
                  <code>{acpStatus.executable}</code>
                  {acpStatus.version ? ` (${acpStatus.version})` : ''}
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

            {acpStatus.error && <NoticeBanner tone="error">{acpStatus.error}</NoticeBanner>}

            {acpStatus.state === 'login_required' ? (
              <div className="acp-settings-login">
                <p>
                  {
                    '서버 터미널에서 아래 명령으로 Antigravity에 한 번 로그인한 뒤 다시 연결을 눌러 주세요.'
                  }
                </p>
                <div className="acp-settings-command">
                  <code>{acpStatus.loginCommand}</code>
                  <IconButton
                    icon={copiedLogin ? Check : Copy}
                    size={16}
                    label={copiedLogin ? '로그인 명령 복사됨' : '로그인 명령 복사'}
                    onClick={() => void copyLoginCommand(acpStatus.loginCommand)}
                  />
                </div>
              </div>
            ) : (
              <details className="acp-settings-relogin">
                <summary>{'재로그인 명령 보기'}</summary>
                <p>
                  {'계정을 바꾸거나 인증이 만료됐을 때 서버 터미널에서 아래 명령을 실행하세요.'}
                </p>
                <div className="acp-settings-command">
                  <code>{acpStatus.loginCommand}</code>
                  <IconButton
                    icon={copiedLogin ? Check : Copy}
                    size={16}
                    label={copiedLogin ? '로그인 명령 복사됨' : '로그인 명령 복사'}
                    onClick={() => void copyLoginCommand(acpStatus.loginCommand)}
                  />
                </div>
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
              '말투, 호칭, 창작 협업 원칙을 적어 두면 새로 시작하는 도우미 대화의 시스템 프롬프트에 자동으로 추가돼요.'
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

      <CodexAgentSettings active={active} onOpenModels={onOpenModels} />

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
