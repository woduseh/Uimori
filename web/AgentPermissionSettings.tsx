import { useCallback, useRef, useState } from 'react';
import { type EndpointOutput, promptEndpoints } from '#contracts';
import { callEndpoint } from './api.js';
import { toUiMessage } from './api-errors.js';
import { Switch } from './BooleanControls.js';

import { agentPermissionsFrame } from './live-frames.js';
import { useLiveRefresh } from './live-stream.js';
import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';

import { useRetryableEffect } from './useRetryableEffect.js';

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
  const [saved, setSaved] = useState<Permissions | null>(null);
  const [pending, setPending] = useState<Partial<Record<Name, Pending>>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requests = useRef(0);
  const freshest = useRef<Partial<Record<Name, number>>>({});
  const failedAt = useRef(0);
  const fail = useCallback((request: number, cause: unknown) => {
    failedAt.current = Math.max(failedAt.current, request);
    setError(toUiMessage(cause));
  }, []);
  const accept = useCallback((request: number, answer: Permissions, names: Name[]) => {
    const newer = names.filter((name) => request > (freshest.current[name] ?? 0));
    for (const name of newer) freshest.current[name] = request;
    setSaved((current) => ({
      ...(current ?? answer),
      ...Object.fromEntries(newer.map((name) => [name, answer[name]])),
    }));
    if (request > failedAt.current) setError(null);
  }, []);
  const read = useCallback(async () => {
    const request = ++requests.current;
    try {
      accept(
        request,
        await callEndpoint(promptEndpoints.readAgentPermissions),
        switches.map(({ name }) => name)
      );
    } catch (cause) {
      fail(request, cause);
      throw cause;
    } finally {
      setLoading(false);
    }
  }, [accept, fail]);
  const retryRead = useRetryableEffect(() => {
    if (active) void read().catch(() => {});
  }, [active, read]);
  useLiveRefresh({ enabled: active, match: agentPermissionsFrame, refresh: read });
  function retry() {
    setLoading(true);
    retryRead();
  }
  function change(name: Name, value: boolean) {
    const request = ++requests.current;
    setPending((current) => ({ ...current, [name]: { value, request } }));
    void callEndpoint(promptEndpoints.updateAgentPermissions, { [name]: value })
      .then((answer) => accept(request, answer, [name]))
      .catch((cause) => {
        if (request > (freshest.current[name] ?? 0)) fail(request, cause);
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
                <small>{hint}</small>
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
