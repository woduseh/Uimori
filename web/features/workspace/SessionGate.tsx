import { type MaintenanceStatus, personalWorkspaceEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { createContext, type ReactNode, useEffect, useState } from 'react';
import {
  ApiError,
  callEndpoint,
  rememberMaintenance,
  sessionRequiredEvent,
} from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { appQueryClient, queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { useAction } from '../../lib/useAction.js';

type Session = { required: boolean; authenticated: boolean; maintenance?: MaintenanceStatus };

export const SessionRequiredContext = createContext(false);

export function SessionGate({ children }: { children: ReactNode }) {
  const [token, setToken] = useState('');
  const [expiredNotice, setExpiredNotice] = useState(false);
  const signIn = useAction({
    formatError: (caught) =>
      caught instanceof ApiError && caught.status === 401
        ? '접속 토큰을 확인해 주세요.'
        : caught instanceof ApiError && caught.status === 429
          ? '접속 시도가 많아요. 잠시 후 다시 연결해 주세요.'
          : toUiMessage(caught, '서버 연결을 확인해 주세요.'),
    onError: (_message, caught) => {
      if (caught instanceof ApiError && caught.status === 401) setToken('');
    },
  });
  const { busy, isRunning, reset: resetSignIn } = signIn;
  const sessionQuery = useQuery<Session>(
    {
      queryKey: queryKeys.session,
      queryFn: async ({ signal }) => {
        const next = await callEndpoint(personalWorkspaceEndpoints.readSession, undefined, signal);
        rememberMaintenance(next.maintenance);
        return next;
      },
      retry: false,
      refetchOnWindowFocus: false,
    },
    appQueryClient
  );
  const session = sessionQuery.data ?? null;
  const readError = sessionQuery.isError
    ? '서버 연결을 확인해 주세요.'
    : expiredNotice && session?.required && !session.authenticated
      ? '접속이 만료됐어요. 다시 로그인해 주세요.'
      : null;
  const error = signIn.error ?? readError;
  const refetchSession = sessionQuery.refetch;

  useEffect(() => {
    const refresh = (expired = false) => {
      if (isRunning()) return;
      resetSignIn();
      setExpiredNotice(expired);
      void refetchSession();
    };
    const expired = () => refresh(true);
    const visible = () => {
      if (document.visibilityState === 'visible') refresh(false);
    };
    const online = () => refresh(false);
    window.addEventListener(sessionRequiredEvent, expired);
    window.addEventListener('online', online);
    document.addEventListener('visibilitychange', visible);
    return () => {
      window.removeEventListener(sessionRequiredEvent, expired);
      window.removeEventListener('online', online);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [isRunning, resetSignIn, refetchSession]);

  if (session && (!session.required || session.authenticated))
    return (
      <SessionRequiredContext.Provider value={session.required}>
        {children}
      </SessionRequiredContext.Provider>
    );
  return (
    <main className="login">
      <a className="wordmark" href="/">
        Uimori
      </a>
      {session?.required && <h1>{'개인 작업실에 연결'}</h1>}
      {!session && !error && (
        <LoadingState presentation="placeholder" label={'작업실 연결을 확인하고 있어요…'} />
      )}
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      {session?.required && (
        <form
          className="editor-grid"
          onSubmit={async (event) => {
            event.preventDefault();
            setExpiredNotice(false);
            await signIn.run(async () => {
              await callEndpoint(personalWorkspaceEndpoints.loginSession, { token });
              setToken('');
              const next = await callEndpoint(personalWorkspaceEndpoints.readSession);
              rememberMaintenance(next.maintenance);
              appQueryClient.setQueryData(queryKeys.session, next);
            });
          }}
        >
          <label className="full">
            {'접속 토큰'}
            <input
              aria-label={'접속 토큰'}
              type="password"
              autoComplete="off"
              autoFocus
              required
              value={token}
              onChange={(event) => setToken(event.target.value)}
            />
          </label>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? '처리 중…' : '작업실 연결'}
          </button>
        </form>
      )}
      {!session && !!error && (
        <button type="button" className="secondary" onClick={() => location.reload()}>
          {'다시 연결'}
        </button>
      )}
    </main>
  );
}
