import { useEffect, useMemo, useRef, useState } from 'react';
import type { AcpHarness, AcpSessionSummary } from '../../../core/acp.js';
import { navigationTimeLabel } from '../../lib/navigation-time.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { SegmentedControl, type SegmentedOption } from '../../ui/SegmentedControl.js';
import { DeleteIcon, EditIcon, RunningIcon, SearchIcon } from '../../ui/ui-icons.js';
import { harnessLabels, harnessShortLabels } from './harness.js';

type FilterValue = 'all' | AcpHarness;

export function AcpSidebarList({
  sessions,
  currentId,
  searchRequest,
  onSelect,
  onRename,
  onDelete,
}: {
  sessions: AcpSessionSummary[];
  currentId: string | null;
  searchRequest: number;
  onSelect: (session: AcpSessionSummary) => void;
  onRename: (session: AcpSessionSummary) => void;
  onDelete: (session: AcpSessionSummary) => void;
}) {
  const [query, setQuery] = useState('');
  const [harnessFilter, setHarnessFilter] = useState<FilterValue>('all');
  const inputRef = useRef<HTMLInputElement>(null);
  const handledRequest = useRef(0);

  useEffect(() => {
    if (!searchRequest || searchRequest === handledRequest.current) return;
    handledRequest.current = searchRequest;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [searchRequest]);

  const presentHarnesses = useMemo(() => {
    const order: AcpHarness[] = ['agy', 'codex', 'claude'];
    return order.filter((harness) => sessions.some((item) => item.harness === harness));
  }, [sessions]);

  useEffect(() => {
    if (harnessFilter !== 'all' && !presentHarnesses.includes(harnessFilter)) {
      setHarnessFilter('all');
    }
  }, [harnessFilter, presentHarnesses]);

  const filterOptions = useMemo<SegmentedOption<FilterValue>[]>(
    () => [
      { value: 'all', label: '전체' },
      ...presentHarnesses.map((harness) => ({
        value: harness,
        label: harnessShortLabels[harness],
      })),
    ],
    [presentHarnesses]
  );

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    return sessions.filter((item) => {
      if (harnessFilter !== 'all' && item.harness !== harnessFilter) return false;
      if (!term) return true;
      return (
        item.title.toLowerCase().includes(term) ||
        harnessLabels[item.harness].toLowerCase().includes(term) ||
        harnessShortLabels[item.harness].toLowerCase().includes(term) ||
        (item.chatTitle?.toLowerCase().includes(term) ?? false)
      );
    });
  }, [sessions, query, harnessFilter]);

  return (
    <div className="acp-sidebar-nav">
      <div className="acp-sidebar-search">
        <SearchIcon size={14} aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          value={query}
          placeholder={'대화 검색'}
          aria-label={'도우미 대화 검색'}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      {presentHarnesses.length > 1 && (
        <SegmentedControl<FilterValue>
          className="acp-sidebar-filter"
          label={'구독별 대화 필터'}
          value={harnessFilter}
          onChange={setHarnessFilter}
          size="compact"
          fullWidth
          options={filterOptions}
        />
      )}
      <div className="acp-sidebar-list" role="list" aria-label={'도우미 대화 목록'}>
        {filtered.length === 0 ? (
          <p className="acp-sidebar-empty">
            {query.trim() || harnessFilter !== 'all'
              ? '일치하는 대화가 없어요.'
              : '아직 시작한 대화가 없어요.'}
          </p>
        ) : (
          filtered.map((session) => {
            const selected = session.id === currentId;
            return (
              <div
                key={session.id}
                role="listitem"
                className={`acp-sidebar-row${selected ? ' selected' : ''}`}
              >
                <button
                  type="button"
                  className="acp-sidebar-link"
                  aria-current={selected ? 'page' : undefined}
                  onClick={() => onSelect(session)}
                >
                  <span className="acp-sidebar-title">
                    {session.running && (
                      <RunningIcon size={14} className="acp-spin" aria-hidden="true" />
                    )}
                    <span>{session.title}</span>
                  </span>
                  <span className="acp-sidebar-meta">
                    <span className="acp-sidebar-meta-lead">
                      <span
                        className={`helper-harness-badge is-harness-${session.harness} is-subtle`}
                      >
                        {harnessShortLabels[session.harness]}
                      </span>
                      <span className="acp-sidebar-scope">
                        {session.chatTitle ?? (session.chatId ? '채팅' : '서재')}
                      </span>
                    </span>
                    <time dateTime={session.updatedAt}>
                      {navigationTimeLabel(session.updatedAt)}
                    </time>
                  </span>
                </button>
                <div className="acp-sidebar-actions">
                  <ActionMenu label={`${session.title} 메뉴`}>
                    <button type="button" onClick={() => onRename(session)}>
                      <EditIcon size={16} aria-hidden="true" />
                      {'이름 바꾸기'}
                    </button>
                    <button type="button" className="danger" onClick={() => onDelete(session)}>
                      <DeleteIcon size={16} aria-hidden="true" />
                      {'대화 삭제'}
                    </button>
                  </ActionMenu>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
