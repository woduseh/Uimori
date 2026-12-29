import { acpEndpoints, type AgentCliUpdateStatus, providerEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useId, useState } from 'react';
import type { AcpStatus } from '../../../core/acp.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { ExternalLinkIcon } from '../../ui/ui-icons.js';
import { AcpLoginCommand } from './AcpLoginCommand.js';

export function AcpAutoInstallAction({
  disabled = false,
  onInstalled,
}: {
  disabled?: boolean;
  onInstalled?: (status: AcpStatus) => void;
}) {
  const queryClient = useQueryClient();
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cliQuery = useQuery<AgentCliUpdateStatus>({
    queryKey: queryKeys.agentCliUpdates,
    queryFn: ({ signal }) => callEndpoint(providerEndpoints.readAgentCliUpdates, {}, signal),
    staleTime: 30_000,
  });

  const agyTool = cliQuery.data?.tools.agy;
  if (agyTool && !agyTool.canAutoUpdate) return null;

  async function handleInstall() {
    if (installing || disabled) return;
    setInstalling(true);
    setError(null);
    try {
      const cliNext = await callEndpoint(providerEndpoints.checkAgentCliUpdates, {
        apply: true,
        tool: 'agy',
      });
      queryClient.setQueryData(queryKeys.agentCliUpdates, cliNext);
      if (cliNext.tools.agy.state === 'error') {
        setError(cliNext.tools.agy.error || '도우미 실행기를 자동으로 설치하지 못했어요.');
        return;
      }
      const statusNext = await callEndpoint(acpEndpoints.reconnect, {});
      queryClient.setQueryData(queryKeys.acpStatus, statusNext);
      queryClient.setQueryData(queryKeys.acpStatusQuota, statusNext);
      onInstalled?.(statusNext);
    } catch (cause) {
      setError(toUiMessage(cause, '도우미 실행기를 자동으로 설치하지 못했어요.'));
    } finally {
      setInstalling(false);
    }
  }

  return (
    <div className="acp-quick-install">
      <button
        type="button"
        className="primary"
        disabled={disabled || installing || Boolean(cliQuery.data?.running)}
        onClick={() => void handleInstall()}
      >
        {installing ? '도우미 실행기 설치 중…' : '도우미 실행기 자동 설치'}
      </button>
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
    </div>
  );
}

export function AcpInteractiveLogin({
  loginCommand,
  disabled = false,
  onConnected,
}: {
  loginCommand: string;
  disabled?: boolean;
  onConnected?: (status: AcpStatus) => void;
}) {
  const queryClient = useQueryClient();
  const inputId = useId();
  const [starting, setStarting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);

  const busy = disabled || starting || submitting;

  async function handleStart() {
    if (busy) return;
    setStarting(true);
    setError(null);
    try {
      const result = await callEndpoint(acpEndpoints.startLogin, {});
      setAuthUrl(result.authUrl);
      setCode('');
      window.open(result.authUrl, '_blank', 'noopener,noreferrer');
    } catch (cause) {
      setError(toUiMessage(cause, 'Google 로그인 주소를 열지 못했어요.'));
    } finally {
      setStarting(false);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !code.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await callEndpoint(acpEndpoints.completeLogin, { code: code.trim() });
      queryClient.setQueryData(queryKeys.acpStatus, result.status);
      queryClient.setQueryData(queryKeys.acpStatusQuota, result.status);
      // A completed attempt consumes the login process even when the code was rejected.
      setAuthUrl(null);
      setCode('');
      if (!result.ok) {
        setError(
          result.error ||
            '인증을 완료하지 못했어요. 표시된 인증 코드나 완료 주소를 다시 확인해 주세요.'
        );
        return;
      }
      onConnected?.(result.status);
    } catch (cause) {
      setError(toUiMessage(cause, 'Google 로그인을 완료하지 못했어요.'));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCancel() {
    setAuthUrl(null);
    setCode('');
    setError(null);
    void callEndpoint(acpEndpoints.cancelLogin, {}).catch(() => {});
  }

  return (
    <div className="acp-interactive-login">
      {!authUrl ? (
        <div className="acp-oauth-start">
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => void handleStart()}
          >
            {starting ? 'Google 로그인 준비 중…' : 'Google 계정으로 로그인'}
          </button>
        </div>
      ) : (
        <form className="acp-oauth-form" onSubmit={(event) => void handleSubmit(event)}>
          <div className="acp-oauth-link-row">
            <a href={authUrl} target="_blank" rel="noopener noreferrer" className="acp-oauth-link">
              <ExternalLinkIcon size={14} aria-hidden="true" />
              {'Google 로그인 페이지 다시 열기'}
            </a>
          </div>
          <label htmlFor={inputId} className="acp-oauth-field">
            <span>{'인증 코드 또는 완료 페이지 주소'}</span>
            <input
              id={inputId}
              name="acp_oauth_code"
              type="text"
              required
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              disabled={busy}
              placeholder={'로그인 후 안내된 코드나 주소를 붙여넣어 주세요'}
              value={code}
              onChange={(event) => setCode(event.target.value)}
            />
          </label>
          <div className="acp-oauth-actions">
            <button type="submit" className="primary" disabled={busy || !code.trim()}>
              {submitting ? '로그인 확인 중…' : '로그인 완료'}
            </button>
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => void handleCancel()}
            >
              {'취소'}
            </button>
          </div>
        </form>
      )}
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      {loginCommand && (
        <details className="acp-terminal-fallback">
          <summary>{'터미널 명령으로 직접 로그인'}</summary>
          <AcpLoginCommand className="acp-login-command" command={loginCommand} />
        </details>
      )}
    </div>
  );
}
