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
import { CheckIcon } from './ui-icons.js';

import './notices.css';

type Notice = { id: string; content: string; identity: string };
type ShowNotice = (id: string, content: string, durationMs?: number) => () => void;
const NoticeContext = createContext<ShowNotice>(() => () => {});
const identityOf = (content: string) => JSON.stringify(content);

export function TransientNoticeProvider({ children }: { children: ReactNode }) {
  const [notices, setNotices] = useState<Notice[]>([]);
  const host = useRef<HTMLDivElement>(null);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const show = useCallback<ShowNotice>((id, content, durationMs = 4000) => {
    const notice = { id, content, identity: identityOf(content) };
    clearTimeout(timers.current.get(notice.identity));
    setNotices((old) => {
      const kept = old.filter((item) => item.id !== notice.id || item.identity === notice.identity);
      return kept.some((item) => item.identity === notice.identity)
        ? kept.map((item) => (item.identity === notice.identity ? notice : item))
        : [...kept, notice];
    });
    const dismiss = () => {
      if (timers.current.get(notice.identity) !== timer) return;
      clearTimeout(timer);
      timers.current.delete(notice.identity);
      setNotices((old) => old.filter((item) => item.identity !== notice.identity));
    };
    const timer = setTimeout(dismiss, durationMs);
    timers.current.set(notice.identity, timer);
    return dismiss;
  }, []);
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending.values()) clearTimeout(timer);
    };
  }, []);
  useEffect(() => {
    const node = host.current!;
    if (notices.length) {
      if (document.querySelector('dialog:modal')) {
        node.removeAttribute('data-anchor');
      } else if (
        document.querySelector('.app-shell.helper-open:is(.panel-overlay, .helper-expanded)')
      ) {
        node.dataset.anchor = 'helper';
      } else {
        node.dataset.anchor = 'composer';
      }
      if (node.matches(':popover-open')) node.hidePopover();
      node.showPopover();
    } else if (node.matches(':popover-open')) {
      node.hidePopover();
      node.removeAttribute('data-anchor');
    }
  }, [notices]);
  return (
    <NoticeContext value={show}>
      {children}
      <div ref={host} popover="manual" className="transient-notices" aria-live="polite">
        {notices.map((notice) => (
          <div className="transient-notice" role="status" key={notice.identity}>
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
  return useCallback(
    (content: string, durationMs?: number) => show(id, content, durationMs),
    [id, show]
  );
}

export function TransientNotice({ content }: { content: string | null | undefined }) {
  const id = useId();
  const show = useContext(NoticeContext);
  const identity = content ? identityOf(content) : '';
  const announce = useEffectEvent(() => {
    if (content) show(id, content);
  });
  useEffect(() => {
    if (identity) announce();
  }, [identity]);
  return null;
}
