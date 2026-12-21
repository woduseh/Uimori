import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useLiveAnnouncer, type LiveAnnounce } from './LiveAnnouncer.js';
import { CheckIcon } from './ui-icons.js';

import './notices.css';

type Notice = { id: string; content: string; identity: string };
const NoticeContext = createContext<(id: string, content: string, announce?: LiveAnnounce) => void>(
  () => {}
);
const identityOf = (content: string) => JSON.stringify(content);

export function TransientNoticeProvider({ children }: { children: ReactNode }) {
  const [notices, setNotices] = useState<Notice[]>([]);
  const host = useRef<HTMLDivElement>(null);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const rootAnnounce = useLiveAnnouncer();
  const show = useCallback(
    (id: string, content: string, announce?: LiveAnnounce) => {
      const notice = { id, content, identity: identityOf(content) };
      clearTimeout(timers.current.get(notice.identity));
      setNotices((old) => {
        const kept = old.filter(
          (item) => item.id !== notice.id || item.identity === notice.identity
        );
        return kept.some((item) => item.identity === notice.identity)
          ? kept.map((item) => (item.identity === notice.identity ? notice : item))
          : [...kept, notice];
      });
      (announce ?? rootAnnounce)(content, 'polite');
      timers.current.set(
        notice.identity,
        setTimeout(() => {
          timers.current.delete(notice.identity);
          setNotices((old) => old.filter((item) => item.identity !== notice.identity));
        }, 4000)
      );
    },
    [rootAnnounce]
  );
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending.values()) clearTimeout(timer);
    };
  }, []);
  useEffect(() => {
    const node = host.current!;
    if (notices.length) {
      if (node.matches(':popover-open')) node.hidePopover();
      node.showPopover();
    } else if (node.matches(':popover-open')) node.hidePopover();
  }, [notices]);
  return (
    <NoticeContext value={show}>
      {children}
      <div ref={host} popover="manual" className="transient-notices">
        {notices.map((notice) => (
          <div className="transient-notice" key={notice.identity}>
            <CheckIcon size={18} aria-hidden="true" />
            <span>{notice.content}</span>
          </div>
        ))}
      </div>
    </NoticeContext>
  );
}

export function useTransientNotice() {
  const id = useId();
  const show = useContext(NoticeContext);
  const announce = useLiveAnnouncer();
  return useCallback((content: string) => show(id, content, announce), [announce, id, show]);
}

export function TransientNotice({ content }: { content: string | null | undefined }) {
  const id = useId();
  const show = useContext(NoticeContext);
  const liveAnnounce = useLiveAnnouncer();
  const identity = content ? identityOf(content) : '';
  const announce = useEffectEvent(() => {
    if (content) show(id, content, liveAnnounce);
  });
  useEffect(() => {
    if (identity) announce();
  }, [identity]);
  return null;
}
