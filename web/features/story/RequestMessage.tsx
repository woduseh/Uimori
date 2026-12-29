import type { SceneContext, SceneContextChange } from '#contracts';
import type { Source } from '../../../core/types.js';
import type { RequestImage } from '../../../core/request-images.js';
import { StoredRequestImages } from './RequestImages.js';
import {
  type ComponentProps,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { REQUEST_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import type { RequestConflictDialog as ConflictPanel } from '../reader/scene-conflict.js';
import { deferredPanel } from '../../ui/deferredPanel.js';
import { Dialog } from '../../ui/Dialog.js';
import {
  GitCompareArrows,
  ArrowUp,
  Check,
  Copy,
  Eye,
  EyeOff,
  MessageSquarePlus,
  Pencil,
  RefreshCw,
  Save,
  X,
} from 'lucide-react';
import { IconButton } from '../../ui/IconButton.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { ActionMenu, SHEET_MEDIA } from '../../ui/ActionMenu.js';
import { useShortcut } from '../../lib/shortcuts.js';
import './request-message.css';
import { ApiError } from '../../lib/api.js';
import { useDirtyGuard } from '../../lib/dirty-registry.js';
import { DraftStorageNotice } from '../../ui/DraftStorageNotice.js';
import { requestEditDraft, type RequestDraft } from './request-edit-draft.js';
import { useAction } from '../../lib/useAction.js';
import type { InputStyleExamples as StyleExamplesPanel } from './InputStyleExamples.js';

const InputStyleExamples = deferredPanel<ComponentProps<typeof StyleExamplesPanel>>(
  '내 말투 예시로 추가',
  async () => ({ default: (await import('./InputStyleExamples.js')).InputStyleExamples })
);

const RequestConflictDialog = deferredPanel<ComponentProps<typeof ConflictPanel>>(
  '요청 수정 충돌',
  async () => ({ default: (await import('../reader/scene-conflict.js')).RequestConflictDialog }),
  (content, props) => (
    <Dialog open title={'요청 수정 충돌'} role="alertdialog" onClose={props.onKeep}>
      {content}
    </Dialog>
  )
);

export function RequestMessage({
  runId,
  request,
  originalRequest,
  images,
  displayText,
  disabled,
  onSubmit,
  scene,
  onRewrite,
  rewriteDisabled = disabled,
  onConfirm,
  onEditingChange,
  editHint = '수정한 요청으로 새 채팅에서 생성해요.',
  compactActions = 'always',
}: {
  editHint?: string;
  compactActions?: 'always' | 'tap';
  runId: string;
  request: string;
  originalRequest?: string;
  images?: RequestImage[];
  displayText?: string;
  disabled?: boolean;
  onSubmit?: (text: string) => Promise<boolean>;
  scene?: {
    source: Source;
    save: (change: SceneContextChange, expectedRevision: number) => Promise<SceneContext>;
  };
  onRewrite?: () => void;
  rewriteDisabled?: boolean;
  onConfirm?: () => Promise<boolean>;
  onEditingChange?: (editing: boolean) => void;
}) {
  const storage = requestEditDraft(runId, scene?.source);
  const context = scene?.source.sceneContext;
  const requestEnabled = context?.requestEnabled !== false;
  const sceneEnabled = context?.sceneEnabled !== false;
  const shownRequest = displayText ?? request;
  const [revealed, setRevealed] = useState(false);
  const [styleRequest, setStyleRequest] = useState<string | null>(null);
  const [draft, setDraft] = useState<RequestDraft | null>(null);
  const editing = draft !== null;
  const conflict = !!scene && draft !== null && draft.expectedRevision !== (context?.revision ?? 0);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [draftNotKept, setDraftNotKept] = useState(false);
  const submitAction = useAction({
    onError: (_message, cause) => {
      if (editing && scene && cause instanceof ApiError && cause.code === 'REVISION_CONFLICT')
        setConflictOpen(true);
    },
  });
  const busy = submitAction.busy;
  useDirtyGuard('request-editor:' + runId, editing && draft.text !== request && !onConfirm);
  const [copyState, setCopyState] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle');
  const copyVersion = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A different stored request invalidates clipboard completion and its feedback.
  useLayoutEffect(() => {
    copyVersion.current++;
    setCopyState('idle');
    return () => {
      copyVersion.current++;
    };
  }, [runId, request]);
  useEffect(() => {
    if (copyState !== 'copied') return;
    const timer = setTimeout(() => setCopyState('idle'), 1800);
    return () => clearTimeout(timer);
  }, [copyState]);
  const copyRequest = async () => {
    const version = ++copyVersion.current;
    setCopyState('copying');
    try {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(request);
      if (copyVersion.current === version) setCopyState('copied');
    } catch {
      if (copyVersion.current === version) setCopyState('failed');
    }
  };
  const input = useRef<HTMLTextAreaElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLFormElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  useShortcut('editor.save', () => saveButton.current?.click(), {
    scope: editor,
    active: editing && !!scene && !conflictOpen && !discardOpen,
  });
  const notifyEditing = useEffectEvent((active: boolean) => {
    onEditingChange?.(active);
  });
  useLayoutEffect(() => {
    if (!editing) return;
    input.current?.focus({ preventScroll: true });
    input.current?.scrollIntoView({ block: 'nearest' });
    notifyEditing(true);
    return () => notifyEditing(false);
  }, [editing]);
  const close = (clear = true) => {
    if (!submitAction.isMounted()) return;
    if (clear) storage.clear();
    setDraft(null);
    setConflictOpen(false);
    setDraftNotKept(false);
    submitAction.reset();
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  };
  const requestClose = () => {
    if (submitAction.isRunning()) return;
    if (!onConfirm && draft?.text !== request) setDiscardOpen(true);
    else close(!onConfirm);
  };
  const openEditor = () => {
    submitAction.reset();
    setDraft(storage.read(request));
  };
  const saveInput = async (text: string, revision: number) => {
    if (!scene || disabled) return;
    setConflictOpen(false);
    await submitAction.run(async () => {
      const current = await scene.save({ requestText: text }, revision);
      if (current.requestText !== text) setConflictOpen(true);
      else close();
    });
  };
  const toggle = (change: SceneContextChange) =>
    void submitAction.run(() => scene?.save(change, context?.revision ?? 0));
  return (
    <div
      className={`request-message-wrap${compactActions === 'tap' ? ' request-actions-tap' : ''}${revealed ? ' request-actions-revealed' : ''}`}
    >
      {editing ? (
        <form
          ref={editor}
          className="request-message request-message-editor"
          onSubmit={(event) => {
            event.preventDefault();
            if (
              busy ||
              conflictOpen ||
              discardOpen ||
              (!onConfirm && (disabled || (!draft.text.trim() && !images?.length)))
            )
              return;
            if (scene) {
              if (conflict || draft.expectedRevision === null) setConflictOpen(true);
              else void saveInput(draft.text, draft.expectedRevision);
              return;
            }
            void submitAction.run(async () => {
              if (await (onConfirm ? onConfirm() : onSubmit?.(draft.text))) close();
            });
          }}
          onKeyDown={(event) => {
            if (event.target instanceof Element && event.target.closest('dialog')) return;
            if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault();
              event.stopPropagation();
              requestClose();
            }
          }}
        >
          <StoredRequestImages images={images} />
          <textarea
            ref={input}
            aria-label={'요청 수정 내용'}
            rows={5}
            maxLength={REQUEST_TEXT_MAX_CHARS}
            value={draft.text}
            disabled={busy || !!onConfirm}
            onChange={(event) => {
              const next = { ...draft, text: event.target.value };
              setDraft(next);
              setDraftNotKept(!storage.write(next));
            }}
          />
          {storage.key && <DraftStorageNotice draftKey={storage.key} />}
          {conflict && !busy && (
            <p className="error" role="alert">
              {draft.expectedRevision === null
                ? '예전 초안이에요. 저장하기 전에 현재 입력과 비교해 주세요.'
                : '편집 중 저장된 입력이나 문맥 설정이 바뀌었어요.'}
            </p>
          )}
          {draftNotKept && (
            <p className="error" role="alert">
              {'입력한 초안을 브라우저에 보관하지 못했어요. 이 화면을 닫지 말아 주세요.'}
            </p>
          )}
          <div className="request-edit-footer">
            <small>
              {onConfirm
                ? '이전 요청이 접수됐는지 확인해 주세요. 같은 요청으로 확인해요.'
                : scene
                  ? conflict
                    ? '저장본과 비교한 뒤 선택할 수 있어요.'
                    : '이후 생성 컨텍스트에 반영해요.'
                  : editHint}
            </small>
            <div className="request-edit-buttons">
              <IconButton
                icon={X}
                label={onConfirm ? '요청 편집 닫기' : '요청 편집 취소'}
                className="secondary"
                disabled={busy}
                onClick={requestClose}
              />
              <IconButton
                icon={onConfirm ? RefreshCw : conflict ? GitCompareArrows : scene ? Save : ArrowUp}
                text={conflict ? '비교' : undefined}
                label={
                  busy
                    ? '처리 중'
                    : onConfirm
                      ? '이전 요청 확인'
                      : scene
                        ? conflict
                          ? '저장 충돌 확인'
                          : '입력 저장'
                        : '수정한 요청 보내기'
                }
                ref={saveButton}
                type="submit"
                className="primary"
                disabled={
                  busy || (!onConfirm && (disabled || (!draft.text.trim() && !images?.length)))
                }
              />
            </div>
          </div>
          <ConfirmDialog
            open={discardOpen}
            title={'요청 편집 취소'}
            body={'저장하지 않은 편집 내용을 버릴까요?'}
            action={'초안 버리고 닫기'}
            onCancel={() => {
              setDiscardOpen(false);
              input.current?.focus({ preventScroll: true });
            }}
            onConfirm={() => {
              setDiscardOpen(false);
              close();
            }}
          />
          {scene && conflictOpen && (
            <RequestConflictDialog
              source={scene.source}
              original={originalRequest ?? ''}
              draft={draft.text}
              canOverwrite={!disabled && (!!draft.text.trim() || !!images?.length)}
              onKeep={() => setConflictOpen(false)}
              onAcceptSaved={() => close()}
              onOverwrite={(revision) => saveInput(draft.text, revision)}
            />
          )}
        </form>
      ) : (
        <>
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: Mobile touch-tap reveal only; keyboard focus reveals actions via :focus-within. */}
          <div
            className={`request-message${!requestEnabled ? ' request-context-disabled' : ''}`}
            data-testid="source-request"
            onClick={() => {
              if (compactActions === 'tap' && matchMedia(SHEET_MEDIA).matches)
                setRevealed((value) => !value);
            }}
          >
            <StoredRequestImages images={images} />
            {shownRequest.length > 280 ? (
              <details className="request-full-text">
                <summary>
                  <span className="request-preview">
                    {shownRequest.slice(0, 240)}… <span>{'전체 보기'}</span>
                  </span>
                  <span className="request-collapse">{'접기'}</span>
                </summary>
                <p>{shownRequest}</p>
              </details>
            ) : (
              <p>{shownRequest}</p>
            )}
          </div>
          {originalRequest !== undefined && originalRequest !== request && (
            <details className="request-transform-details">
              <summary>{'수정 전 입력 보기'}</summary>
              <dl>
                <div>
                  <dt>{'장면 생성 당시 입력'}</dt>
                  <dd>{originalRequest}</dd>
                </div>
              </dl>
            </details>
          )}
          {shownRequest !== request && (
            <details className="request-transform-details">
              <summary>{'표시 변환됨, 원래 요청 보기'}</summary>
              <dl>
                <div>
                  <dt>{'원래 요청 (편집 기준)'}</dt>
                  <dd>{request}</dd>
                </div>
              </dl>
            </details>
          )}
          <div className="request-message-actions">
            <IconButton
              icon={copyState === 'copied' ? Check : Copy}
              label={copyState === 'copied' ? '요청 복사됨' : '요청 복사'}
              className="secondary"
              disabled={copyState === 'copying'}
              onClick={() => void copyRequest()}
            />
            <span className="sr-only" role="status">
              {copyState === 'copied' ? '요청을 복사했어요.' : ''}
            </span>
            {onRewrite && (
              <IconButton
                icon={RefreshCw}
                label={'다시 쓰기'}
                size={18}
                className="secondary"
                disabled={rewriteDisabled}
                onClick={onRewrite}
              />
            )}
            {!scene && onSubmit && (
              <IconButton
                ref={trigger}
                icon={Pencil}
                label={'요청 편집'}
                className="secondary"
                disabled={disabled && !onConfirm}
                onClick={openEditor}
              />
            )}
            {scene && (
              <ActionMenu label={'요청 및 컨텍스트 메뉴'} placement="top">
                <div className="action-menu-group">
                  <button
                    type="button"
                    ref={trigger}
                    className="secondary"
                    disabled={disabled || busy}
                    onClick={(event) => {
                      const menu = event.currentTarget.closest('details');
                      if (menu) menu.open = false;
                      openEditor();
                    }}
                  >
                    <Pencil size={18} aria-hidden="true" />
                    {'요청 수정'}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={!request.trim()}
                    onClick={(event) => {
                      const menu = event.currentTarget.closest('details');
                      if (menu) menu.open = false;
                      setStyleRequest(request);
                    }}
                  >
                    <MessageSquarePlus size={18} aria-hidden="true" />내 말투 예시로 추가
                  </button>
                </div>
                <div className="action-menu-group">
                  <button
                    type="button"
                    className="secondary"
                    disabled={disabled || busy}
                    onClick={() => toggle({ requestEnabled: !requestEnabled })}
                  >
                    {requestEnabled ? (
                      <EyeOff size={18} aria-hidden="true" />
                    ) : (
                      <Eye size={18} aria-hidden="true" />
                    )}
                    {requestEnabled ? '입력을 컨텍스트에서 제외' : '입력을 컨텍스트에 포함'}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={disabled || busy}
                    onClick={() => toggle({ sceneEnabled: !sceneEnabled })}
                  >
                    {sceneEnabled ? (
                      <EyeOff size={18} aria-hidden="true" />
                    ) : (
                      <Eye size={18} aria-hidden="true" />
                    )}
                    {sceneEnabled ? '장면을 컨텍스트에서 제외' : '장면을 컨텍스트에 포함'}
                  </button>
                </div>
              </ActionMenu>
            )}
          </div>
          {copyState === 'failed' && (
            <p className="error request-copy-error" role="alert">
              {'요청을 복사하지 못했어요. 브라우저의 클립보드 권한을 확인해 주세요.'}
            </p>
          )}
        </>
      )}
      {styleRequest !== null && (
        <InputStyleExamples request={styleRequest} onClose={() => setStyleRequest(null)} />
      )}
      {submitAction.error && !conflictOpen && (
        <p className="error" role="alert">
          {submitAction.error}
        </p>
      )}
    </div>
  );
}
