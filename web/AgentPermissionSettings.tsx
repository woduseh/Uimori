import { useCallback, useRef, useState } from 'react';
import { type EndpointOutput, promptEndpoints } from '#contracts';
import { callEndpoint } from './api.js';
import { toUiMessage } from './api-errors.js';
import { Switch } from './BooleanControls.js';
import { t, useI18n } from './i18n.js';
import { agentPermissionsFrame } from './live-frames.js';
import { useLiveRefresh } from './live-stream.js';
import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';
import { formatUiMessage, type MessageKey, uiMessage, type UiMessage } from './ui-message.js';
import { useRetryableEffect } from './useRetryableEffect.js';

type Permissions = EndpointOutput<typeof promptEndpoints.readAgentPermissions>;
type Name = keyof Permissions;
type Pending = { value: boolean; request: number };

const switches: { name: Name; label: MessageKey; hint: MessageKey }[] = [
  {
    name: 'helperConfirmPaidGeneration',
    label: 'settings.helperConfirmPaidGeneration',
    hint: 'settings.helperConfirmPaidGenerationHint',
  },
  {
    name: 'mcpAllowDelete',
    label: 'settings.mcpAllowDelete',
    hint: 'settings.mcpAllowDeleteHint',
  },
];

export function AgentPermissionSettings({ active }: { active: boolean }) {
  useI18n();
  const [saved, setSaved] = useState<Permissions | null>(null);
  const [pending, setPending] = useState<Partial<Record<Name, Pending>>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<UiMessage | null>(null);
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
    <section
      className="settings-section settings-group"
      aria-label={t('settings.agentPermissions')}
    >
      <h3>{t('settings.agentPermissions')}</h3>
      <LoadingState
        presentation="placeholder"
        loading={loading}
        error={!saved ? error : null}
        label={uiMessage('settings.agentPermissionsLoading')}
        errorLabel={uiMessage('settings.agentPermissionsLoadFailed')}
        onRetry={retry}
      />
      {shown && (
        <div className="settings-group-body">
          {switches.map(({ name, label, hint }) => (
            <label className="settings-row settings-row-toggle" key={name}>
              <span className="settings-row-copy">
                <strong>{t(label)}</strong>
                <small>{t(hint)}</small>
              </span>
              <span className="settings-row-control">
                <Switch
                  aria-label={t(label)}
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
          {formatUiMessage(error)}{' '}
          <button type="button" className="link-button" onClick={retry}>
            {t('settings.m103')}
          </button>
        </NoticeBanner>
      )}
    </section>
  );
}
