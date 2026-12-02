import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { type EndpointOutput, promptEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { Switch } from '../../ui/BooleanControls.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';

type Permissions = EndpointOutput<typeof promptEndpoints.readAgentPermissions>;
type Name = keyof Permissions;
type Pending = { value: boolean; request: number };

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

  return (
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
  );
}
