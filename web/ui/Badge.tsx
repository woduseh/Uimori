import type { ComponentPropsWithoutRef } from 'react';
import './badge.css';

export type BadgeTone = 'neutral' | 'outline' | 'accent' | 'info' | 'success' | 'warning' | 'error';

export function Badge({
  tone = 'neutral',
  className = '',
  ...props
}: ComponentPropsWithoutRef<'span'> & { tone?: BadgeTone }) {
  return <span {...props} className={`ui-badge ${className}`.trimEnd()} data-tone={tone} />;
}
