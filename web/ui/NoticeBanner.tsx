import { useEffect, useRef, type ReactNode } from 'react';
import { Info, TriangleAlert } from 'lucide-react';
import { useLiveAnnouncer, type LiveAnnouncementPoliteness } from './LiveAnnouncer.js';

import './notices.css';

export function NoticeBanner({
  children,
  actions,
  label,
  tone = 'info',
  compact = false,
  className = '',
  announcement,
  announce = true,
}: {
  children: ReactNode | string;
  actions?: ReactNode;
  label?: string;
  tone?: 'info' | 'error';
  compact?: boolean;
  className?: string;
  announcement?: string;
  announce?: boolean;
}) {
  const Icon = tone === 'error' ? TriangleAlert : Info;
  const messageRef = useRef<HTMLDivElement>(null);
  const liveAnnounce = useLiveAnnouncer();
  const lastAnnounced = useRef<{ text: string; politeness: LiveAnnouncementPoliteness } | null>(
    null
  );

  useEffect(() => {
    if (!announce) {
      lastAnnounced.current = null;
      return;
    }
    const raw = announcement ?? messageRef.current?.textContent ?? '';
    const text = raw.replace(/\s+/gu, ' ').trim();
    if (!text) return;
    const politeness: LiveAnnouncementPoliteness = tone === 'error' ? 'assertive' : 'polite';
    if (lastAnnounced.current?.text === text && lastAnnounced.current?.politeness === politeness) {
      return;
    }
    lastAnnounced.current = { text, politeness };
    liveAnnounce(text, politeness);
  });

  return (
    <aside
      className={`notice-banner notice-${tone} ${compact ? 'is-compact' : ''} ${className}`}
      aria-label={label ? label : undefined}
    >
      <Icon size={18} className="notice-banner-icon" aria-hidden="true" />
      <div ref={messageRef} className="notice-banner-message">
        {children}
      </div>
      {actions && <div className="notice-banner-actions">{actions}</div>}
    </aside>
  );
}
