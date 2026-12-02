import { type RefObject } from 'react';
import { Check } from 'lucide-react';
import { DoneIcon, IssueIcon, RunningIcon, SearchIcon, StopIcon } from '../../ui/ui-icons.js';
import type { HelperSession } from './useHelperSessions.js';
import { formatDate, formatNumber } from '../../lib/format.js';
import { IconButton } from '../../ui/IconButton.js';
import { ActivitySection } from '../workspace/ActivitySection.js';
import { navigationTimeLabel } from '../../lib/navigation-time.js';
import { groupRecentDates, recentDateGroupLabel } from '../../lib/recent-date-groups.js';
import {
  filterHelperSessions,
  helperSessionActivityAt,
  helperSessionTitle,
} from './helper-navigation-model.js';
import '../workspace/bot-navigation.css';
import './helper-session-navigation.css';
import '../library/content-picker.css';
import '../workspace/activity-status.css';
import { storageKeys } from '../../lib/storage-keys.js';

type Props = {
  sessions: HelperSession[];
  currentId: string | null;
  unread: string[];
  search: string;
  onSearch: (value: string) => void;
  searchInput: RefObject<HTMLInputElement | null>;
  onSelect: (session: HelperSession) => void;
  onAcknowledge?: (ids: string[]) => void;
  sessionMenu: (session: HelperSession) => React.ReactNode;
  children?: React.ReactNode;
};

const resultLabels: Record<string, string> = {
  completed: '완료',
  failed: '실패',
  cancelled: '취소됨',
  interrupted: '중단됨',
};

export function HelperNavigation(props: Props) {
  const recent = filterHelperSessions(props.sessions, props.search);
  const runningLabel = (session: HelperSession) => {
    const count = (session.activity?.running ?? 0) + (session.activity?.queued ?? 0);
    if (!count) return undefined;
    return session.activity?.running ? '진행 중' : `대기 ${formatNumber(count)}`;
  };
  const endedLabel = (session: HelperSession) => {
    const label =
      session.lastTaskStatus !== 'completed' && resultLabels[session.lastTaskStatus ?? ''];
    return label && !runningLabel(session) ? label : undefined;
  };
  const endedIcon = (session: HelperSession) =>
    session.lastTaskStatus === 'cancelled' ? StopIcon : IssueIcon;

  const activityRow = (session: HelperSession, section: 'unread' | 'running' | 'recent') => {
    const at = helperSessionActivityAt(session);
    const selected = session.id === props.currentId;
    const ended = section === 'recent' ? endedLabel(session) : undefined;
    const Icon =
      section === 'unread'
        ? session.lastTaskStatus === 'completed'
          ? DoneIcon
          : session.lastTaskStatus === 'cancelled' || session.lastTaskStatus === 'interrupted'
            ? StopIcon
            : IssueIcon
        : section === 'running'
          ? RunningIcon
          : ended
            ? endedIcon(session)
            : null;
    const tone =
      section === 'running'
        ? 'activity-spinner'
        : section === 'unread'
          ? session.lastTaskStatus === 'failed' || session.lastTaskStatus === 'interrupted'
            ? 'activity-nav-warning'
            : session.lastTaskStatus === 'completed'
              ? 'activity-nav-success'
              : undefined
          : ended && session.lastTaskStatus !== 'cancelled'
            ? 'activity-nav-warning'
            : undefined;
    const detail =
      section === 'unread' && session.lastTaskStatus
        ? (resultLabels[session.lastTaskStatus] ?? '확인할 활동')
        : section === 'running'
          ? runningLabel(session)
          : ended;
    const context = session.chatTitle;
    const link = (
      <button
        type="button"
        className={`activity-nav-link${selected ? ' selected' : ''}`}
        aria-current={selected ? 'page' : undefined}
        onClick={() => props.onSelect(session)}
      >
        {Icon && section !== 'recent' && <Icon size={16} aria-hidden="true" className={tone} />}
        <span className="activity-nav-copy">
          <strong>{helperSessionTitle(session)}</strong>
          <small className="activity-nav-detail">
            {(context || detail) && (
              <span className="ui-meta-row">
                {context && <span>{context}</span>}
                {detail && (
                  <span className={section === 'recent' ? 'activity-nav-state' : undefined}>
                    {Icon && section === 'recent' && (
                      <Icon size={14} aria-hidden="true" className={tone} />
                    )}
                    {detail}
                  </span>
                )}
              </span>
            )}
            <time dateTime={at} title={formatDate(at)}>
              {navigationTimeLabel(at)}
            </time>
          </small>
        </span>
      </button>
    );
    if (section === 'recent')
      return (
        <div key={session.id} data-conversation-id={session.id} className="activity-nav-chat-row">
          {link}
          {props.sessionMenu(session)}
        </div>
      );
    return (
      <div key={session.id} data-conversation-id={session.id} className="activity-nav-entry">
        {link}
        {section === 'unread' && props.onAcknowledge && (
          <IconButton
            className="activity-nav-confirm"
            label={`${helperSessionTitle(session)} 활동 확인`}
            title={'확인'}
            icon={Check}
            size={16}
            onClick={() => props.onAcknowledge?.([session.id])}
          />
        )}
      </div>
    );
  };

  const unread = recent.filter((session) => props.unread.includes(session.id));
  const running = recent.filter((session) => session.activity?.running || session.activity?.queued);
  const sectionStorage = storageKeys.helperActivitySections;

  return (
    <nav className="helper-navigation" aria-label={'도우미 대화'}>
      <span className="content-picker-search-field helper-navigation-search">
        <SearchIcon size={16} aria-hidden="true" />
        <input
          ref={props.searchInput}
          type="search"
          aria-label={'대화 검색'}
          placeholder={'대화 검색'}
          value={props.search}
          onChange={(event) => props.onSearch(event.target.value)}
        />
      </span>
      {props.children}
      <div className="helper-navigation-scroll">
        {props.search.trim() && !recent.length ? (
          <p className="activity-nav-empty" role="status">
            {'검색 결과가 없어요.'}
          </p>
        ) : (
          <div className="activity-navigation helper-activity-navigation">
            <ActivitySection
              id="unread"
              storageKey={sectionStorage}
              label={'확인할 활동'}
              total={unread.length}
              action={
                props.onAcknowledge &&
                unread.length > 0 && (
                  <button
                    type="button"
                    className="activity-nav-acknowledge-all"
                    onClick={() => props.onAcknowledge?.(unread.map((session) => session.id))}
                  >
                    {'모두 확인'}
                  </button>
                )
              }
            >
              {(limit) => unread.slice(0, limit).map((session) => activityRow(session, 'unread'))}
            </ActivitySection>
            <ActivitySection
              id="running"
              storageKey={sectionStorage}
              label={'진행 중'}
              total={running.length}
            >
              {(limit) => running.slice(0, limit).map((session) => activityRow(session, 'running'))}
            </ActivitySection>
            <ActivitySection
              id="recent"
              storageKey={sectionStorage}
              label={'최근 대화'}
              total={recent.length}
              empty={'최근 대화가 없어요.'}
            >
              {(limit) =>
                groupRecentDates(recent.slice(0, limit), helperSessionActivityAt).map(
                  (group, index) => (
                    <div className="activity-nav-date-group" key={`${group.key}:${index}`}>
                      <h3>{recentDateGroupLabel(group)}</h3>
                      {group.items.map((session) => activityRow(session, 'recent'))}
                    </div>
                  )
                )
              }
            </ActivitySection>
          </div>
        )}
      </div>
    </nav>
  );
}
