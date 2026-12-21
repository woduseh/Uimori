import { formatNumber } from '../../lib/format.js';
import { ChevronDown, ChevronUp } from 'lucide-react';
import type { ReactNode } from 'react';
import { statusGlyph, type StatusTone } from '../story/TurnStatus.js';
import '../../ui/activity-status.css';

type Props = {
  tone: StatusTone;
  issue: boolean;
  label: string;
  elapsed?: ReactNode;
  extra?: number;
  expanded: boolean;
  collapsed: boolean;
  toggleLabel: string;
  toggleTitle: string;
  onToggle: () => void;
  onDetails?: () => void;
  testId?: string;
};

export function ActivityBar({
  tone,
  issue,
  label,
  elapsed,
  extra = 0,
  expanded,
  collapsed,
  toggleLabel,
  toggleTitle,
  onToggle,
  onDetails,
  testId,
}: Props) {
  const Glyph = statusGlyph[tone];
  return (
    <div className={`activity-status ${issue ? 'activity-issue' : ''}`} data-testid={testId}>
      <span className="sr-only" role="status" aria-live="polite">
        {label}
      </span>
      <button
        type="button"
        className="activity-toggle"
        aria-expanded={expanded}
        title={toggleTitle}
        onClick={onToggle}
      >
        <Glyph
          size={16}
          aria-hidden="true"
          className={tone === 'running' ? 'activity-spinner' : ''}
        />
        <span className="activity-label">{label}</span>
        {toggleLabel && <span className="sr-only">{` ${toggleLabel}`}</span>}
        {elapsed && (
          <span className="activity-elapsed" aria-hidden="true">
            {elapsed}
          </span>
        )}
        {extra > 0 && <span className="activity-count">{`외 ${formatNumber(extra)}개`}</span>}
        {collapsed ? (
          <ChevronUp size={14} aria-hidden="true" />
        ) : (
          <ChevronDown size={14} aria-hidden="true" />
        )}
      </button>
      {onDetails && (
        <button
          type="button"
          className="activity-details"
          onClick={onDetails}
          aria-label={'작업 상세 보기'}
        >
          {'상세'}
        </button>
      )}
    </div>
  );
}
