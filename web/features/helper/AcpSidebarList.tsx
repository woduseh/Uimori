import { memo, useEffect, useMemo, useRef } from 'react';
import type { AcpSessionSummary } from '../../../core/acp.js';
import { navigationTimeLabel } from '../../lib/navigation-time.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { CloseIcon, DeleteIcon, EditIcon, FilterIcon, RunningIcon } from '../../ui/ui-icons.js';

export const AcpSidebarList = memo(function AcpSidebarList({
  sessions,
  currentId,
  searchOpen,
  searchQuery,
  searchFocusToken,
  onSearchQueryChange,
  onCloseSearch,
  onSelect,
  onRename,
  onDelete,
}: {
  sessions: AcpSessionSummary[];
  currentId: string | null;
  searchOpen: boolean;
  searchQuery: string;
  searchFocusToken: number;
  onSearchQueryChange: (value: string) => void;
  onCloseSearch: () => void;
  onSelect: (session: AcpSessionSummary) => void;
  onRename: (session: AcpSessionSummary) => void;
  onDelete: (session: AcpSessionSummary) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const handledFocus = useRef(searchFocusToken);

  useEffect(() => {
    if (!searchOpen) return;
    if (searchFocusToken && searchFocusToken !== handledFocus.current) {
      handledFocus.current = searchFocusToken;
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [searchOpen, searchFocusToken]);

  const filtered = useMemo(() => {
    const term = searchQuery.trim().toLowerCase();
    return sessions.filter((item) => {
      if (!term) return true;
      return (
        item.title.toLowerCase().includes(term) ||
        (item.chatTitle?.toLowerCase().includes(term) ?? false)
      );
    });
  }, [sessions, searchQuery]);

  const showSearch = searchOpen || Boolean(searchQuery);

  return (
    <div className="acp-sidebar-nav">
      {showSearch && (
        <div className="acp-sidebar-search">
          <FilterIcon size={14} aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            value={searchQuery}
            placeholder={'대화 검색'}
            aria-label={'도우미 대화 검색'}
            onChange={(event) => onSearchQueryChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return;
              event.preventDefault();
              event.stopPropagation();
              if (searchQuery) onSearchQueryChange('');
              else onCloseSearch();
            }}
          />
          {!searchQuery && (
            <button
              type="button"
              className="acp-sidebar-search-close"
              aria-label={'대화 검색 닫기'}
              onClick={onCloseSearch}
            >
              <CloseIcon size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      <div className="acp-sidebar-list" role="list" aria-label={'도우미 대화 목록'}>
        {filtered.length === 0 ? (
          <p className="acp-sidebar-empty">
            {searchQuery.trim() ? '일치하는 대화가 없어요.' : '아직 시작한 대화가 없어요.'}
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
                    {session.pendingPermissions > 0 ? (
                      <strong className="acp-sidebar-waiting">{'승인 대기'}</strong>
                    ) : (
                      session.running && (
                        <RunningIcon size={14} className="acp-spin" aria-hidden="true" />
                      )
                    )}
                    <span>{session.title}</span>
                  </span>
                  <span className="acp-sidebar-meta">
                    <span className="acp-sidebar-meta-lead">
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
});
