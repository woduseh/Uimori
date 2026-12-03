import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { createPortal } from 'react-dom';
import type { HelperConversation } from '../../../core/helper.js';
import { helperEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { Dialog } from '../../ui/Dialog.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { IconButton } from '../../ui/IconButton.js';
import { HelperNavigation } from './HelperNavigation.js';
import {
  AddIcon,
  CheckIcon,
  CloseIcon,
  DeleteIcon,
  EditIcon,
  FocusEnterIcon,
  SettingsIcon,
} from '../../ui/ui-icons.js';
import { forgetHelperSession, type HelperSession } from './useHelperSessions.js';
import { deleteHelperSessionRecovery } from './helper-recovery.js';
import { helperSessionTitle } from './helper-navigation-model.js';
import { groupRecentDates, recentDateGroupLabel } from '../../lib/recent-date-groups.js';
import '../../ui/deletion.css';
import './helper-session-navigation.css';

export type HelperNavigationActions = { create: () => void; activity: () => void };

type Props = {
  sessions: HelperSession[];
  expanded?: boolean;
  open?: boolean;
  onExpand?: () => void;
  onSettings: () => void;
  unread: string[];
  conversation: HelperConversation | null;
  currentId: string | null;
  creating: boolean;
  busy: boolean;
  onSelect: (session: HelperConversation) => void;
  onCreate: () => void;
  onAcknowledge?: (ids: string[]) => void;
  onUpdate: (session: HelperConversation) => void;
  onDelete: (id: string) => void;
  navigationHost?: HTMLElement | null;
  navigationActions?: MutableRefObject<HelperNavigationActions | null>;
  searchRequest?: number;
};

export function HelperSessionBar(props: Props) {
  const [search, setSearch] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const handledSearchRequest = useRef(0);
  useEffect(() => {
    if (!props.navigationActions) return;
    props.navigationActions.current = {
      create: () => {
        if (!props.creating) props.onCreate();
      },
      activity: () => {},
    };
    return () => {
      if (props.navigationActions) props.navigationActions.current = null;
    };
  }, [props.navigationActions, props.onCreate, props.creating]);
  useEffect(() => {
    if (
      !props.navigationHost ||
      !props.searchRequest ||
      handledSearchRequest.current === props.searchRequest
    )
      return;
    handledSearchRequest.current = props.searchRequest;
    const frame = requestAnimationFrame(() => searchInput.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [props.navigationHost, props.searchRequest]);

  const [rename, setRename] = useState<HelperConversation | null>(null);
  const [title, setTitle] = useState('');
  const [deleting, setDeleting] = useState<HelperConversation | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cleanupFailure, setCleanupFailure] = useState<string | null>(null);

  const startRename = (session: HelperConversation) => {
    setRename(session);
    setTitle(session.title ?? '');
    setError(null);
  };
  const startDelete = (session: HelperConversation) => {
    setDeleting(session);
    setError(null);
  };

  const sessionMenu = (session: HelperSession) => (
    <ActionMenu label={`${helperSessionTitle(session)} 대화 메뉴`} viewport>
      <div className="action-menu-group">
        <button type="button" onClick={() => startRename(session)}>
          <EditIcon size={18} aria-hidden="true" />
          {'대화 이름 변경'}
        </button>
      </div>
      <div className="action-menu-group">
        <button type="button" className="danger" onClick={() => startDelete(session)}>
          <DeleteIcon size={18} aria-hidden="true" />
          {'대화 삭제'}
        </button>
      </div>
    </ActionMenu>
  );

  const navigation = (
    <HelperNavigation
      sessions={props.sessions}
      currentId={props.currentId}
      unread={props.unread}
      search={search}
      onSearch={setSearch}
      searchInput={searchInput}
      onSelect={props.onSelect}
      onAcknowledge={props.onAcknowledge}
      sessionMenu={sessionMenu}
    />
  );

  return (
    <>
      <div className="helper-session-block">
        <div className="helper-work-selector">
          {props.expanded && (
            <strong className="helper-session-title">
              {helperSessionTitle(props.conversation)}
            </strong>
          )}
          <label className="helper-session-picker">
            <span className="sr-only">{'도우미 대화'}</span>
            {(() => {
              const currentSession = props.sessions.find((item) => item.id === props.currentId);
              const currentSessionLabel = currentSession
                ? `${props.unread.includes(currentSession.id) ? '● ' : ''}${helperSessionTitle(currentSession)}${
                    currentSession.activity?.running
                      ? ', 진행 중'
                      : currentSession.activity?.queued
                        ? `, 대기 ${formatNumber(currentSession.activity.queued)}`
                        : ''
                  }`
                : '대화를 불러오는 중…';
              return (
                <select
                  className="single-line-select"
                  aria-label={'도우미 대화 선택'}
                  value={props.currentId ?? ''}
                  onChange={(event) => {
                    const session = props.sessions.find((item) => item.id === event.target.value);
                    if (session) props.onSelect(session);
                  }}
                >
                  <button type="button">
                    <span>{currentSessionLabel}</span>
                  </button>
                  <option value="" disabled>
                    {'대화를 불러오는 중…'}
                  </option>
                  {groupRecentDates(
                    props.sessions.toSorted((a, b) =>
                      (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')
                    ),
                    (session) => session.updatedAt
                  ).map((group) => (
                    <optgroup key={group.key} label={recentDateGroupLabel(group)}>
                      {group.items.map((session) => (
                        <option key={session.id} value={session.id}>
                          {props.unread.includes(session.id) ? '● ' : ''}
                          {helperSessionTitle(session)}
                          {session.activity?.running
                            ? ', 진행 중'
                            : session.activity?.queued
                              ? `, 대기 ${formatNumber(session.activity.queued)}`
                              : ''}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              );
            })()}
          </label>
          {!(props.expanded && props.navigationHost) && (
            <IconButton
              label={'새 도우미 대화'}
              icon={AddIcon}
              disabled={props.creating}
              onClick={() => props.onCreate()}
            />
          )}
          <ActionMenu label={'도우미 대화 관리'} viewport>
            <div className="action-menu-group">
              {props.onExpand && (
                <button type="button" onClick={props.onExpand}>
                  <FocusEnterIcon size={18} aria-hidden="true" />
                  {'도우미 크게 보기'}
                </button>
              )}
              <button type="button" disabled={!props.conversation} onClick={props.onSettings}>
                <SettingsIcon size={18} aria-hidden="true" />
                {'도우미 말투 설정'}
              </button>
              <button
                type="button"
                disabled={!props.conversation || props.busy}
                onClick={() => {
                  if (props.conversation) startRename(props.conversation);
                }}
              >
                <EditIcon size={18} aria-hidden="true" />
                {'대화 이름 변경'}
              </button>
            </div>
            <div className="action-menu-group">
              <button
                type="button"
                className="danger"
                disabled={!props.conversation || props.busy}
                onClick={() => {
                  if (props.conversation) startDelete(props.conversation);
                }}
              >
                <DeleteIcon size={18} aria-hidden="true" />
                {'대화 삭제'}
              </button>
            </div>
          </ActionMenu>
        </div>
      </div>
      {props.expanded && props.navigationHost && createPortal(navigation, props.navigationHost)}
      {cleanupFailure && <NoticeBanner tone="error">{cleanupFailure}</NoticeBanner>}
      <Dialog
        open={!!rename}
        title={'도우미 대화 이름 변경'}
        onClose={() => {
          if (!working) setRename(null);
        }}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!rename || working || !title.trim()) return;
            setWorking(true);
            setError(null);
            void callEndpoint(helperEndpoints.updateConversation, {
              id: rename.id,
              title: title.trim(),
            })
              .then((value) => {
                props.onUpdate(value);
                setRename(null);
              })
              .catch((cause) => setError(toUiMessage(cause)))
              .finally(() => setWorking(false));
          }}
        >
          <label>
            {'대화 이름'}
            <input
              value={title}
              maxLength={200}
              disabled={working}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
          <div className="form-actions">
            <button
              type="button"
              className="secondary"
              disabled={working}
              onClick={() => setRename(null)}
            >
              <CloseIcon size={18} aria-hidden="true" />
              {'취소'}
            </button>
            <button className="primary" disabled={working || !title.trim()}>
              <CheckIcon size={18} aria-hidden="true" />
              {'이름 저장'}
            </button>
          </div>
        </form>
      </Dialog>
      <Dialog
        open={!!deleting}
        title={'도우미 대화 삭제'}
        variant="confirmation"
        role="alertdialog"
        className="delete-dialog"
        onClose={() => {
          if (!working) setDeleting(null);
        }}
      >
        <p>{`‘${helperSessionTitle(deleting)}’ 대화를 삭제해요. 이미 저장한 본편과 서재 자료는 그대로 남아요.`}</p>
        {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
        <div className="form-actions">
          <button
            type="button"
            className="secondary"
            disabled={working}
            onClick={() => setDeleting(null)}
          >
            <CloseIcon size={18} aria-hidden="true" />
            {'계속 사용'}
          </button>
          <button
            type="button"
            className="delete-button"
            disabled={working}
            onClick={() => {
              if (!deleting || working) return;
              setWorking(true);
              setError(null);
              void callEndpoint(helperEndpoints.deleteConversation, {
                id: deleting.id,
              })
                .then(async () => {
                  forgetHelperSession(deleting);
                  try {
                    await deleteHelperSessionRecovery(deleting.id);
                  } catch {
                    setCleanupFailure('대화는 삭제됐지만 이 기기의 복구 초안을 지우지 못했어요.');
                  }
                  setDeleting(null);
                  props.onDelete(deleting.id);
                })
                .catch((cause) => setError(toUiMessage(cause)))
                .finally(() => setWorking(false));
            }}
          >
            <DeleteIcon size={18} aria-hidden="true" />
            {'대화 영구 삭제'}
          </button>
        </div>
      </Dialog>
    </>
  );
}
