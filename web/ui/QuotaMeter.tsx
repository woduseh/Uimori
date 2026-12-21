import type { ReactNode } from 'react';
import { type QuotaFillTone, quotaFillTone } from '../lib/agent-quota-format.js';
import './quota-meter.css';

export function QuotaMeter({
  label,
  valueText,
  value,
  ariaLabel,
  tone,
  meta,
  className,
}: {
  label: string;
  valueText: string;
  value: number;
  ariaLabel?: string;
  tone?: QuotaFillTone;
  meta?: ReactNode;
  className?: string;
}) {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
  const resolvedTone = tone ?? quotaFillTone(clamped);

  return (
    <div className={className}>
      <div className="quota-meter-heading">
        <strong>{label}</strong>
        <span>{valueText}</span>
      </div>
      <div
        className="quota-meter-track"
        role="meter"
        aria-label={ariaLabel ?? label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(clamped)}
        aria-valuetext={valueText}
      >
        <span className={resolvedTone || undefined} style={{ width: `${clamped}%` }} />
      </div>
      {meta != null && meta !== false && <div className="quota-meter-meta">{meta}</div>}
    </div>
  );
}
