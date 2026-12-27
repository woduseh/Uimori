import { useId, useState, type ReactNode } from 'react';
import {
  DoneIcon,
  DropdownIcon,
  IssueIcon,
  RunningIcon,
  StopIcon,
  UncertainIcon,
} from '../../ui/ui-icons.js';
import './turn-activity.css';
import '../../ui/activity-status.css';
import { readOptionalStorage, writeOptionalStorage } from '../../lib/optional-storage.js';

export type StatusTone = 'running' | 'done' | 'cancelled' | 'issue' | 'uncertain';
export const statusGlyph = {
  running: RunningIcon,
  done: DoneIcon,
  cancelled: StopIcon,
  issue: IssueIcon,
  uncertain: UncertainIcon,
} as const;

export function TurnStatusLabel({
  quiet,
  className,
  children,
}: {
  quiet: boolean;
  className: string;
  children: ReactNode;
}) {
  const labelClass = quiet ? 'sr-only' : className;
  // Chromium suppresses scroll anchoring when an existing node switches to
  // or from absolute positioning (.sr-only). Replace just the label so a
  // change in job status above the viewport can't move the manuscript.
  return (
    <span key={labelClass} className={labelClass}>
      {children}
    </span>
  );
}

type Props = {
  tone: StatusTone;
  text: string;
  elapsed?: ReactNode;
  leading?: ReactNode;
  badges?: ReactNode;
  renderHeader?: (lead: ReactNode) => ReactNode;
  quiet?: boolean;
  issue?: boolean;
  storageKey?: string;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
  dataProps?: Record<string, string>;
};

export function TurnStatus({
  tone,
  text,
  elapsed,
  leading,
  badges,
  renderHeader,
  quiet = false,
  issue = tone === 'issue',
  storageKey,
  onOpenChange,
  children,
  dataProps,
}: Props) {
  const bodyId = useId();
  const [open, setOpen] = useState(
    () => !!storageKey && readOptionalStorage('session', storageKey) === 'open'
  );
  const [visited, setVisited] = useState(open);
  const Glyph = statusGlyph[tone];
  const className = `turn-activity${issue ? ' turn-activity-issue' : ''}`;
  const persist = (next: boolean) => {
    setOpen(next);
    if (next) setVisited(true);
    onOpenChange?.(next);
    if (storageKey) writeOptionalStorage('session', storageKey, next ? 'open' : 'closed');
  };
  const head = (
    <>
      <button
        type="button"
        className="turn-activity-trigger"
        aria-expanded={open}
        aria-controls={visited ? bodyId : undefined}
        onClick={() => persist(!open)}
      >
        <span className="turn-activity-lead">
          {leading}
          <span className={`turn-status turn-status-${tone}`} aria-hidden="true">
            <Glyph size={16} className={tone === 'running' ? 'activity-spinner' : undefined} />
          </span>
          <TurnStatusLabel quiet={quiet} className="turn-activity-text">
            {quiet ? `작업 현황: ${text}` : text}
          </TurnStatusLabel>
          {elapsed && <small>{elapsed}</small>}
          <DropdownIcon size={14} aria-hidden="true" className="turn-activity-chevron" />
        </span>
      </button>
      {badges}
    </>
  );
  return (
    <div className={className} {...dataProps} data-open={open ? '' : undefined}>
      {renderHeader ? renderHeader(head) : <div className="turn-activity-head">{head}</div>}
      {visited && (
        <div id={bodyId} className="turn-activity-body" hidden={!open}>
          {children}
        </div>
      )}
    </div>
  );
}
