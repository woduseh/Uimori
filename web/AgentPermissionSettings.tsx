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

export function AgentPermissionSettings() {
  useI18n();
  const [saved, setSaved] = useState<Permissions | null>(null);
  const [requested, setRequested] = useState<Partial<Permissions>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<UiMessage | null>(null);
  const writes = useRef(0);
  const saves = useRef(Promise.resolve());
  const read = useCallback(async () => {
    const before = writes.current;
    const next = await callEndpoint(promptEndpoints.readAgentPermissions);
    if (before === writes.current) setSaved(next);
  }, []);
  const retryRead = useRetryableEffect(() => {
    let active = true;
    void read()
      .then(() => {
        if (active) setError(null);
      })
      .catch((cause) => {
        if (active) setError(toUiMessage(cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [read]);
  useLiveRefresh({ enabled: true, match: agentPermissionsFrame, refresh: read });
  function retry() {
    setLoading(true);
    retryRead();
  }
  function change(name: Name, value: boolean) {
    setRequested((current) => ({ ...current, [name]: value }));
    setError(null);
    saves.current = saves.current.then(async () => {
      try {
        const next = await callEndpoint(promptEndpoints.updateAgentPermissions, { [name]: value });
        writes.current++;
        setSaved(next);
      } catch (cause) {
        setError(toUiMessage(cause));
      } finally {
        setRequested((current) => {
          if (current[name] !== value) return current;
          const { [name]: _settled, ...rest } = current;
          return rest;
        });
      }
    });
  }
  const shown = saved && { ...saved, ...requested };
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
