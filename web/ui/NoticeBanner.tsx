import type { ReactNode } from 'react';
import { Info, TriangleAlert } from 'lucide-react';

import './notices.css';

export function NoticeBanner({
  id,
  children,
  actions,
  label,
  tone = 'info',
  compact = false,
  className = '',
}: {
  id?: string;
  children: ReactNode | string;
  actions?: ReactNode;
  label?: string;
  tone?: 'info' | 'error';
  compact?: boolean;
  className?: string;
}) {
  const Icon = tone === 'error' ? TriangleAlert : Info;
  return (
    <aside
      id={id}
      className={`notice-banner notice-${tone} ${compact ? 'is-compact' : ''} ${className}`}
      role={tone === 'error' ? 'alert' : 'status'}
      aria-label={label ? label : undefined}
    >
      <Icon size={18} className="notice-banner-icon" aria-hidden="true" />
      <div className="notice-banner-message">{children}</div>
      {actions && <div className="notice-banner-actions">{actions}</div>}
    </aside>
  );
}
