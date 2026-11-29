import { toUiMessage } from './api-errors.js';
import { createContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';
import type { MaintenanceStatus } from '#contracts';
import { api, ApiError, rememberMaintenance, sessionRequiredEvent } from './api.js';
import { useAction } from './useAction.js';

type Session = { required: boolean; authenticated: boolean; maintenance?: MaintenanceStatus };

export const SessionRequiredContext = createContext(false);

export function SessionGate({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [token, setToken] = useState('');
  const [readError, setReadError] = useState<string | null>(null);
  const revision = useRef(0);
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
  const error = signIn.error ?? readError;
  useEffect(() => {
    let alive = true;
    const refresh = async (expired = false) => {
      if (isRunning()) return;
      const expected = ++revision.current;
      try {
        const next = await api<Session>('/session');
        rememberMaintenance(next.maintenance);
        if (alive && revision.current === expected) {
          resetSignIn();
          setSession(next);
          setReadError(
            expired && next.required && !next.authenticated
              ? '접속이 만료됐어요. 다시 로그인해 주세요.'
              : null
          );
        }
      } catch {
        if (alive && revision.current === expected) {
          resetSignIn();
          setReadError('서버 연결을 확인해 주세요.');
        }
      }
    };
    const expired = () => {
      void refresh(true);
    };
    const visible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    const online = () => {
      void refresh();
    };
    void refresh();
    window.addEventListener(sessionRequiredEvent, expired);
    window.addEventListener('online', online);
    document.addEventListener('visibilitychange', visible);
    return () => {
      alive = false;
      ++revision.current;
      window.removeEventListener(sessionRequiredEvent, expired);
      window.removeEventListener('online', online);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [isRunning, resetSignIn]);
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
            setReadError(null);
            await signIn.run(async () => {
              ++revision.current;
              await api('/session', { token });
              setToken('');
              const next = await api<Session>('/session');
              rememberMaintenance(next.maintenance);
              setSession(next);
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
          <button className="primary" disabled={busy}>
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
