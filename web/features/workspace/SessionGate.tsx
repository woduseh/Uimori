import { type MaintenanceStatus, personalWorkspaceEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { createContext, type ReactNode, type Ref, useEffect, useRef, useState } from 'react';
import {
  ApiError,
  callEndpoint,
  rememberMaintenance,
  sessionRequiredEvent,
} from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { liveStream } from '../../lib/live-stream.js';
import { appQueryClient, queryKeys } from '../../lib/query-client.js';
import { useAction } from '../../lib/useAction.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { useFocusReturn } from '../../ui/useFocusReturn.js';
import './session-gate.css';

type Session = { required: boolean; authenticated: boolean; maintenance?: MaintenanceStatus };

export const SessionRequiredContext = createContext(false);

type AccessTokenFormProps = {
  token: string;
  busy: boolean;
  submitLabel: string;
  inputRef?: Ref<HTMLInputElement>;
  onTokenChange: (value: string) => void;
  onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
};

export function AccessTokenForm({
  token,
  busy,
  submitLabel,
  inputRef,
  onTokenChange,
  onSubmit,
}: AccessTokenFormProps) {
  return (
    <form className="editor-grid" onSubmit={onSubmit}>
      <label className="full">
        {'접속 토큰'}
        <input
          ref={inputRef}
          aria-label={'접속 토큰'}
          name="password"
          type="password"
          autoComplete="current-password"
          autoFocus
          required
          value={token}
          onChange={(event) => onTokenChange(event.target.value)}
        />
      </label>
      <button type="submit" className="primary" disabled={busy}>
        {busy ? '처리 중…' : submitLabel}
      </button>
    </form>
  );
}

export function SessionGate({ children }: { children: ReactNode }) {
  const [token, setToken] = useState('');
  const [expiredNotice, setExpiredNotice] = useState(false);
  const everAuthenticated = useRef(false);
  const lastBackdropFocus = useRef<HTMLElement | null>(null);
  const reauthOverlayRef = useRef<HTMLDivElement>(null);
  const reauthInputRef = useRef<HTMLInputElement>(null);
  const focusReturn = useFocusReturn();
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
  const authenticated = Boolean(session && (!session.required || session.authenticated));
  if (authenticated) everAuthenticated.current = true;
  const reauthRequired = Boolean(
    everAuthenticated.current && session?.required && !session.authenticated
  );

  const readError = sessionQuery.isError
    ? '서버 연결을 확인해 주세요.'
    : expiredNotice && session?.required && !session.authenticated
      ? '접속이 만료됐어요. 다시 로그인해 주세요.'
      : null;
  const error = signIn.error ?? readError;
  const refetchSession = sessionQuery.refetch;

  useEffect(() => {
    if (reauthRequired) liveStream().pause();
  }, [reauthRequired]);

  useEffect(() => {
    if (!reauthRequired) return;
    const overlay = reauthOverlayRef.current;
    focusReturn.capture({ opener: lastBackdropFocus.current, container: overlay });
    reauthInputRef.current?.focus({ preventScroll: true });
    return () => {
      focusReturn.restore({ container: overlay });
    };
  }, [reauthRequired, focusReturn]);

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

  const submitLogin = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const wasReauth = reauthRequired;
    setExpiredNotice(false);
    await signIn.run(async () => {
      await callEndpoint(personalWorkspaceEndpoints.loginSession, { token });
      setToken('');
      const next = await callEndpoint(personalWorkspaceEndpoints.readSession);
      rememberMaintenance(next.maintenance);
      appQueryClient.setQueryData(queryKeys.session, next);
      if (wasReauth) {
        liveStream().reopenNow();
        void appQueryClient.invalidateQueries({ refetchType: 'active' });
      }
    });
  };

  if (authenticated || everAuthenticated.current) {
    return (
      <SessionRequiredContext.Provider value={session?.required ?? false}>
        <div
          className="session-gate-backdrop"
          inert={reauthRequired}
          onFocusCapture={(event) => {
            if (!reauthRequired && event.target instanceof HTMLElement) {
              lastBackdropFocus.current = event.target;
            }
          }}
        >
          {children}
        </div>
        {reauthRequired && (
          <div
            ref={reauthOverlayRef}
            className="session-reauth-overlay"
            role="dialog"
            aria-modal="true"
            aria-label={'세션 다시 연결'}
          >
            <div className="session-reauth-card">
              <h1>{'세션 다시 연결'}</h1>
              <p className="session-reauth-hint">
                {'접속이 만료됐어요. 작성 중인 초안과 열린 화면은 그대로 보관되어 있어요.'}
              </p>
              {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
              <AccessTokenForm
                token={token}
                busy={busy}
                submitLabel={'작업실 다시 연결'}
                inputRef={reauthInputRef}
                onTokenChange={setToken}
                onSubmit={(event) => void submitLogin(event)}
              />
            </div>
          </div>
        )}
      </SessionRequiredContext.Provider>
    );
  }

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
        <AccessTokenForm
          token={token}
          busy={busy}
          submitLabel={'작업실 연결'}
          onTokenChange={setToken}
          onSubmit={(event) => void submitLogin(event)}
        />
      )}
      {!session && !!error && (
        <button type="button" className="secondary" onClick={() => location.reload()}>
          {'다시 연결'}
        </button>
      )}
    </main>
  );
}
