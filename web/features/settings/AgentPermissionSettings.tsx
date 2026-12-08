import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { type EndpointOutput, promptEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { Switch } from '../../ui/BooleanControls.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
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

const switches: { name: Name; label: string; hint: string }[] = [
  {
    name: 'helperConfirmPaidGeneration',
    label: '유료 생성 전에 확인',
    hint: '도우미가 다음 장면이나 번역을 요청하기 전에 확인을 받아요.',
  },
  {
    name: 'mcpAllowDelete',
    label: 'MCP에서 삭제도 확인 없이 허용',
    hint: '바깥 에이전트가 지운 것은 되돌릴 수 없어요.',
  },
];

export function AgentPermissionSettings({ active }: { active: boolean }) {
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<Partial<Record<Name, Pending>>>({});
  const [writeError, setWriteError] = useState<string | null>(null);
  const requests = useRef(0);
  const freshest = useRef<Partial<Record<Name, number>>>({});
  const failedAt = useRef(0);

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

  const saved = query.data ?? null;
  const readError = query.error ? toUiMessage(query.error) : null;
  const error = writeError ?? readError;
  const loading = query.isPending || (query.isFetching && !saved);

  function retry() {
    setWriteError(null);
    void query.refetch();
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

  return (
    <>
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
