import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';

export type LiveAnnouncementPoliteness = 'polite' | 'assertive';
export type LiveAnnounce = (message: string, politeness?: LiveAnnouncementPoliteness) => void;

const DEDUPE_WINDOW_MS = 100;
const ANNOUNCE_DELAY_MS = 20;

const LiveAnnouncerContext = createContext<LiveAnnounce>(() => {});

function normalizeAnnouncement(message: string): string {
  return message.replace(/\s+/gu, ' ').trim();
}

export function LiveAnnouncerProvider({ children }: { children: ReactNode }) {
  const [politeMessage, setPoliteMessage] = useState('');
  const [assertiveMessage, setAssertiveMessage] = useState('');
  const timers = useRef<Record<LiveAnnouncementPoliteness, ReturnType<typeof setTimeout> | null>>({
    polite: null,
    assertive: null,
  });
  const lastAnnounced = useRef<
    Record<LiveAnnouncementPoliteness, { text: string; time: number } | null>
  >({
    polite: null,
    assertive: null,
  });

  const announce = useCallback<LiveAnnounce>((rawMessage, politeness = 'polite') => {
    const message = normalizeAnnouncement(rawMessage);
    if (!message) return;

    const now = Date.now();
    const previous = lastAnnounced.current[politeness];
    if (previous && previous.text === message && now - previous.time < DEDUPE_WINDOW_MS) {
      return;
    }
    lastAnnounced.current[politeness] = { text: message, time: now };

    const pending = timers.current[politeness];
    if (pending !== null) {
      clearTimeout(pending);
      timers.current[politeness] = null;
    }

    const setMessage = politeness === 'assertive' ? setAssertiveMessage : setPoliteMessage;
    setMessage('');
    timers.current[politeness] = setTimeout(() => {
      timers.current[politeness] = null;
      setMessage(message);
    }, ANNOUNCE_DELAY_MS);
  }, []);

  useEffect(() => {
    const pending = timers.current;
    return () => {
      if (pending.polite !== null) {
        clearTimeout(pending.polite);
        pending.polite = null;
      }
      if (pending.assertive !== null) {
        clearTimeout(pending.assertive);
        pending.assertive = null;
      }
    };
  }, []);

  return (
    <LiveAnnouncerContext value={announce}>
      {children}
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {politeMessage}
      </div>
      <div className="sr-only" role="alert" aria-live="assertive" aria-atomic="true">
        {assertiveMessage}
      </div>
    </LiveAnnouncerContext>
  );
}

export function useLiveAnnouncer(): LiveAnnounce {
  return useContext(LiveAnnouncerContext);
}
