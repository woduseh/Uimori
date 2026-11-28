import { formatNumber } from './format.js';

import { toUiMessage } from './api-errors.js';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Plus, Settings2, Copy, FolderInput } from 'lucide-react';
import type {
  HelperConversation,
  HelperConversationDeletion,
  HelperProject,
} from '../core/helper.js';
import { helperEndpoints } from '#contracts';
import { api, ApiError, callEndpoint } from './api.js';
import { helperListChange, helperListFrame } from './live-frames.js';
import { announceLocalChange, watchLive } from './live-stream.js';
import { ActionMenu } from './ActionMenu.js';
import { Dialog } from './Dialog.js';
import { NoticeBanner } from './NoticeBanner.js';
import { LoadingState } from './LoadingState.js';
import { IconButton } from './IconButton.js';
import { HelperNavigation } from './HelperNavigation.js';
import { SaveButton } from './SaveButton.js';
import { CheckIcon, CloseIcon, DeleteIcon, EditIcon, StopIcon } from './ui-icons.js';
import { forgetHelperSession, type HelperSession } from './useHelperSessions.js';
import type { HelperTaskView } from './useHelperConversation.js';
import { deleteHelperSessionRecovery } from './helper-recovery.js';
import { helperSessionTitle } from './helper-navigation-model.js';
import { groupRecentDates, recentDateGroupLabel } from './recent-date-groups.js';
import './deletion.css';
import './helper-session-navigation.css';

export type HelperNavigationActions = { create: () => void; activity: () => void };
type Props = {
  sessions: HelperSession[];
  expanded?: boolean;
  open?: boolean;
  onSettings: () => void;
  unread: string[];
  conversation: HelperConversation | null;
  currentId: string | null;
  creating: boolean;
  busy: boolean;
  onSelect: (session: HelperConversation) => void;
  onCreate: (projectId?: string | null) => void;
  onAcknowledge?: (ids: string[]) => void;
  onUpdate: (session: HelperConversation) => void;
  onDelete: (id: string) => void;
  onCloneStart: () => number;
  onClone: (session: HelperConversation, epoch: number) => void;
  navigationHost?: HTMLElement | null;
  navigationActions?: MutableRefObject<HelperNavigationActions | null>;
  searchRequest?: number;
  onProjectsChanged?: () => void;
};
export function HelperSessionBar(props: Props) {
  const [search, setSearch] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const handledSearchRequest = useRef(0);
  const [focusProject, setFocusProject] = useState<string | null>(null);
  const [activityRequest, setActivityRequest] = useState(0);
  useEffect(() => {
    if (!props.navigationActions) return;
    props.navigationActions.current = {
      create: () => {
        if (!props.creating) props.onCreate();
      },
      activity: () => setActivityRequest((request) => request + 1),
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
  const [copying, setCopying] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [projects, setProjects] = useState<HelperProject[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const projectReadVersion = useRef(0);
  const [projectEditor, setProjectEditor] = useState<HelperProject | 'new' | null>(null);
  const focusedProject = useCallback(() => setFocusProject(null), []);
  const [projectTitle, setProjectTitle] = useState('');
  const [projectDeleting, setProjectDeleting] = useState<HelperProject | null>(null);
  const [moving, setMoving] = useState<HelperSession | null>(null);
  const [moveProject, setMoveProject] = useState('');
  const [projectError, setProjectError] = useState<string | null>(null);
  const [projectWorking, setProjectWorking] = useState(false);
  const [rename, setRename] = useState<HelperConversation | null>(null);
  const [title, setTitle] = useState('');
  const [deleting, setDeleting] = useState<HelperConversation | null>(null);
  const [impact, setImpact] = useState<HelperConversationDeletion | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [cleanupFailure, setCleanupFailure] = useState<string | null>(null);
  const projectReadError = useRef<string | null>(null);
  const reloadProjects = useCallback(async () => {
    const version = ++projectReadVersion.current;
    try {
      const values = await callEndpoint(helperEndpoints.listProjects);
      if (version !== projectReadVersion.current) return;
      setProjects(values);
      setProjectsLoaded(true);
      const stale = projectReadError.current;
      projectReadError.current = null;
      if (stale) setProjectError((current) => (current === stale ? null : current));
    } catch (cause) {
      if (version !== projectReadVersion.current) return;
      setProjectsLoaded(false);
      projectReadError.current = toUiMessage(cause, '프로젝트를 불러오지 못했어요.');
      setProjectError(projectReadError.current);
    }
  }, []);
  const projectChanged = () => announceLocalChange(helperListChange, { echoed: true });
  useEffect(() => {
    if (props.open === false) return;
    const live = watchLive({ match: helperListFrame, refresh: reloadProjects });
    live.request();
    return () => {
      live.dispose();
      projectReadVersion.current++;
    };
  }, [props.open, reloadProjects]);
  useEffect(() => {
    if (!deleting) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const value = await callEndpoint(helperEndpoints.readConversationDeletion, {
          id: deleting.id,
        });
        if (!disposed) {
          setImpact(value);
          setReadError(null);
        }
      } catch (cause) {
        if (!disposed) setReadError(toUiMessage(cause, '삭제 범위를 확인하지 못했어요.'));
      } finally {
        if (!disposed) timer = setTimeout(() => void load(), 1200);
      }
    };
    void load();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [deleting]);
  const startRename = (session: HelperConversation) => {
    setRename(session);
    setTitle(session.title ?? '');
    setError(null);
  };
  const startDelete = (session: HelperConversation) => {
    setDeleting(session);
    setImpact(null);
    setError(null);
    setReadError(null);
  };
  const copySession = async (session: HelperSession) => {
    if (copying) return;
    const selectionEpoch = props.onCloneStart();
    setCopying(session.id);
    setCopyError(null);
    try {
      const value = await callEndpoint(helperEndpoints.copyConversation, {
        id: session.id,
        expectedRevision: session.revision,
        expectedEventSequence: session.latestEventSeq ?? 0,
        requestKey: crypto.randomUUID(),
      });
      props.onClone(value, selectionEpoch);
    } catch (cause) {
      setCopyError(toUiMessage(cause, '대화를 복사하지 못했어요.'));
    } finally {
      setCopying(null);
    }
  };
  const sessionMenu = (session: HelperSession, orderActions?: ReactNode) => (
    <ActionMenu label={`${helperSessionTitle(session)} 대화 메뉴`} viewport>
      <div className="action-menu-group">
        <button type="button" onClick={() => startRename(session)}>
          <EditIcon size={18} aria-hidden="true" />
          {'대화 이름 변경'}
        </button>
        <button type="button" disabled={!!copying} onClick={() => void copySession(session)}>
          <Copy size={18} aria-hidden="true" />
          {'대화 복사'}
        </button>
        <button
          type="button"
          onClick={() => {
            setMoving(session);
            setMoveProject(session.projectId ?? '');
            setProjectError(null);
          }}
        >
          <FolderInput size={18} aria-hidden="true" />
          {'프로젝트로 이동'}
        </button>
      </div>
      {orderActions}
      <div className="action-menu-group">
        <button type="button" className="danger" onClick={() => startDelete(session)}>
          <DeleteIcon size={18} aria-hidden="true" />
          {'대화 삭제'}
        </button>
      </div>
    </ActionMenu>
  );
  const moveSession = async (session: HelperSession, projectId: string | null) => {
    if (projectWorking) return false;
    setProjectWorking(true);
    setProjectError(null);
    try {
      const value = await callEndpoint(helperEndpoints.moveConversation, {
        id: session.id,
        projectId,
        expectedRevision: session.revision,
      });
      props.onUpdate({ ...value, projectId } as HelperSession);
      props.onProjectsChanged?.();
      return true;
    } catch (cause) {
      setProjectError(toUiMessage(cause, '프로젝트를 변경하지 못했어요.'));
      return false;
    } finally {
      setProjectWorking(false);
    }
  };
  const navigation = (
    <HelperNavigation
      sessions={props.sessions}
      projects={projects}
      currentId={props.currentId}
      unread={props.unread}
      search={search}
      onSearch={setSearch}
      searchInput={searchInput}
      creating={props.creating}
      working={projectWorking}
      focusProject={projectEditor ? null : focusProject}
      onFocusedProject={focusedProject}
      activityRequest={activityRequest}
      onSelect={props.onSelect}
      onAcknowledge={props.onAcknowledge}
      onCreate={props.onCreate}
      onMove={moveSession}
      sessionMenu={sessionMenu}
      onNewProject={() => {
        setProjectEditor('new');
        setProjectTitle('');
        setProjectError(null);
      }}
      onRenameProject={(project) => {
        setProjectEditor(project);
        setProjectTitle(project.title);
        setProjectError(null);
      }}
      onDeleteProject={(project) => {
        setProjectDeleting(project);
        setProjectError(null);
      }}
    >
      {projectError && !projectEditor && !projectDeleting && !moving && (
        <NoticeBanner tone="error">
          {projectError}{' '}
          <button type="button" onClick={() => void reloadProjects()}>
            {'다시 시도'}
          </button>
        </NoticeBanner>
      )}
      {copyError && <NoticeBanner tone="error">{copyError}</NoticeBanner>}
    </HelperNavigation>
  );
  async function stop() {
    if (!deleting || working) return;
    setWorking(true);
    setError(null);
    try {
      let before: string | undefined;
      for (;;) {
        const tasks = await api<HelperTaskView[]>(
          `/helper/conversations/${encodeURIComponent(deleting.id)}/tasks${before ? `?before=${encodeURIComponent(before)}` : ''}`
        );
        for (const task of tasks.filter((item) => ['queued', 'running'].includes(item.status)))
          await api(`/helper/tasks/${encodeURIComponent(task.id)}/cancel`, {});
        if (tasks.length < 50) break;
        before = tasks.at(-1)!.id;
      }
      const value = await callEndpoint(helperEndpoints.readConversationDeletion, {
        id: deleting.id,
      }).catch((cause) => {
        setReadError(toUiMessage(cause, '삭제 범위를 확인하지 못했어요.'));
        return null;
      });
      if (value) {
        setImpact(value);
        setReadError(null);
      }
    } catch (cause) {
      setError(toUiMessage(cause, '작업을 중지하지 못했어요.'));
    } finally {
      setWorking(false);
    }
  }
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
            <select
              aria-label={'도우미 대화 선택'}
              value={props.currentId ?? ''}
              onChange={(event) => {
                const session = props.sessions.find((item) => item.id === event.target.value);
                if (session) props.onSelect(session);
              }}
            >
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
          </label>
          {!(props.expanded && props.navigationHost) && (
            <IconButton
              label={'새 도우미 대화'}
              icon={Plus}
              disabled={props.creating}
              onClick={() => props.onCreate()}
            />
          )}
          <ActionMenu label={'도우미 대화 관리'} viewport>
            <div className="action-menu-group">
              <button type="button" disabled={!props.conversation} onClick={props.onSettings}>
                <Settings2 size={18} aria-hidden="true" />
                {'도우미 말투 설정'}
              </button>
              <button
                type="button"
                disabled={!props.conversation || props.busy}
                onClick={() => {
                  setRename(props.conversation);
                  setTitle(props.conversation?.title ?? '');
                  setError(null);
                }}
              >
                <EditIcon size={18} aria-hidden="true" />
                {'대화 이름 변경'}
              </button>
              <button
                type="button"
                disabled={!props.conversation || !!copying}
                onClick={() => {
                  const session = props.sessions.find((item) => item.id === props.conversation?.id);
                  if (session) void copySession(session);
                }}
              >
                <Copy size={18} aria-hidden="true" />
                {'대화 복사'}
              </button>
              <button
                type="button"
                disabled={!props.conversation}
                onClick={() => {
                  const session = props.sessions.find((item) => item.id === props.conversation?.id);
                  if (session) {
                    setMoving(session);
                    setMoveProject(session.projectId ?? '');
                    setProjectError(null);
                  }
                }}
              >
                <FolderInput size={18} aria-hidden="true" />
                {'프로젝트로 이동'}
              </button>
            </div>
            <div className="action-menu-group">
              <button
                type="button"
                className="danger"
                disabled={!props.conversation || props.busy}
                onClick={() => {
                  setDeleting(props.conversation);
                  setImpact(null);
                  setError(null);
                  setReadError(null);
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
      {copyError && !props.navigationHost && <NoticeBanner tone="error">{copyError}</NoticeBanner>}
      <Dialog
        open={!!projectEditor}
        title={projectEditor === 'new' ? '프로젝트 만들기' : '프로젝트 이름 변경'}
        onClose={() => {
          if (!projectWorking) setProjectEditor(null);
        }}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!projectEditor || !projectTitle.trim() || projectWorking) return;
            setProjectWorking(true);
            setProjectError(null);
            const title = projectTitle.trim();
            void (async () => {
              if (projectEditor === 'new') {
                const created = await callEndpoint(helperEndpoints.createProject, {
                  title,
                  requestKey: crypto.randomUUID(),
                });
                setProjects((old) => [
                  ...old.filter((project) => project.id !== created.id),
                  created,
                ]);
                setSearch('');
                setFocusProject(created.id);
              } else {
                await callEndpoint(helperEndpoints.renameProject, {
                  id: projectEditor.id,
                  title,
                  expectedRevision: projectEditor.revision,
                });
              }
              setProjectEditor(null);
              projectChanged();
            })()
              .catch((cause) =>
                setProjectError(toUiMessage(cause, '프로젝트를 변경하지 못했어요.'))
              )
              .finally(() => setProjectWorking(false));
          }}
        >
          <label>
            {'프로젝트 이름'}
            <input
              value={projectTitle}
              maxLength={200}
              disabled={projectWorking}
              onChange={(event) => setProjectTitle(event.target.value)}
            />
          </label>
          {projectError && <NoticeBanner tone="error">{projectError}</NoticeBanner>}
          <div className="form-actions">
            <button
              type="button"
              className="secondary"
              disabled={projectWorking}
              onClick={() => setProjectEditor(null)}
            >
              {'취소'}
            </button>
            <SaveButton
              label={'프로젝트 이름 저장'}
              disabled={!projectTitle.trim()}
              aria-busy={projectWorking}
            />
          </div>
        </form>
      </Dialog>
      <Dialog
        open={!!projectDeleting}
        title={'프로젝트 삭제'}
        variant="confirmation"
        role="alertdialog"
        onClose={() => {
          if (!projectWorking) setProjectDeleting(null);
        }}
      >
        <p>{`${projectDeleting?.title ?? ''}의 대화는 그대로 남아요.`}</p>
        {projectError && <NoticeBanner tone="error">{projectError}</NoticeBanner>}
        <div className="form-actions">
          <button
            type="button"
            className="secondary"
            disabled={projectWorking}
            onClick={() => setProjectDeleting(null)}
          >
            {'취소'}
          </button>
          <button
            type="button"
            className="delete-button"
            disabled={projectWorking}
            onClick={() => {
              if (!projectDeleting || projectWorking) return;
              setProjectWorking(true);
              setProjectError(null);
              void callEndpoint(helperEndpoints.deleteProject, {
                id: projectDeleting.id,
                expectedRevision: projectDeleting.revision,
              })
                .then(async () => {
                  setProjectDeleting(null);
                  props.onProjectsChanged?.();
                  projectChanged();
                })
                .catch((cause) =>
                  setProjectError(toUiMessage(cause, '프로젝트를 변경하지 못했어요.'))
                )
                .finally(() => setProjectWorking(false));
            }}
          >
            {'프로젝트 삭제'}
          </button>
        </div>
      </Dialog>
      <Dialog
        open={!!moving}
        title={'프로젝트로 이동'}
        onClose={() => {
          if (!projectWorking) setMoving(null);
        }}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!moving || projectWorking) return;
            setProjectWorking(true);
            setProjectError(null);
            void callEndpoint(helperEndpoints.moveConversation, {
              id: moving.id,
              projectId: moveProject || null,
              expectedRevision: moving.revision,
            })
              .then((value) => {
                props.onUpdate({ ...value, projectId: moveProject || null } as HelperSession);
                setMoving(null);
                props.onProjectsChanged?.();
              })
              .catch((cause) =>
                setProjectError(toUiMessage(cause, '프로젝트를 변경하지 못했어요.'))
              )
              .finally(() => setProjectWorking(false));
          }}
        >
          <label>
            {'프로젝트'}
            <select
              value={moveProject}
              onChange={(event) => setMoveProject(event.target.value)}
              disabled={projectWorking}
            >
              <option value="">{'프로젝트 없음'}</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.title}
                </option>
              ))}
            </select>
          </label>
          {!projectsLoaded && (
            <button type="button" onClick={() => void reloadProjects()}>
              {'다시 시도'}
            </button>
          )}
          {projectError && <NoticeBanner tone="error">{projectError}</NoticeBanner>}
          <div className="form-actions">
            <button
              type="button"
              className="secondary"
              disabled={projectWorking}
              onClick={() => setMoving(null)}
            >
              {'취소'}
            </button>
            <button className="primary" disabled={projectWorking || !projectsLoaded}>
              {'프로젝트로 이동'}
            </button>
          </div>
        </form>
      </Dialog>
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
              expectedRevision: rename.revision,
              title: title.trim(),
            })
              .then((value) => {
                props.onUpdate(value);
                setRename(null);
              })
              .catch(async (cause) => {
                setError(toUiMessage(cause));
                if (cause instanceof ApiError && cause.status === 409) {
                  try {
                    setRename(
                      await callEndpoint(helperEndpoints.readConversation, { id: rename.id })
                    );
                  } catch {}
                }
              })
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
        <p>{`‘${helperSessionTitle(deleting)}’ 대화를 삭제해요.`}</p>
        {!impact && !readError && (
          <LoadingState
            presentation="inline"
            label={'삭제할 자료와 진행 중인 작업을 확인하고 있어요…'}
          />
        )}
        {impact && !impact.canDelete && (
          <p role="status">
            {`진행 중이거나 대기 중인 요청 ${formatNumber(impact.activeTasks)}개, 종료를 기다리는 외부 요청 ${formatNumber(impact.unsettledAttempts)}개${String(impact.workerActive) === 'true' ? ', 작업 정리 중' : ''}`}
          </p>
        )}
        {readError && <NoticeBanner tone="error">{readError}</NoticeBanner>}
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
          {impact && !impact.canDelete && (
            <button
              type="button"
              className="secondary"
              disabled={working || impact.activeTasks === 0}
              onClick={() => void stop()}
            >
              <StopIcon size={18} aria-hidden="true" />
              {'진행 중인 작업과 대기 작업 중지'}
            </button>
          )}
          <button
            type="button"
            className="delete-button"
            disabled={working || !impact?.canDelete}
            onClick={() => {
              if (!deleting || !impact || working) return;
              setWorking(true);
              setError(null);
              void callEndpoint(helperEndpoints.deleteConversation, {
                id: deleting.id,
                ...impact.request,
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
