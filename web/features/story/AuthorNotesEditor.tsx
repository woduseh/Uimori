import { formatNumber } from '../../lib/format.js';
import { UiError } from '../../lib/ui-error.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import {
  useSettingsSaveHandler,
  type SettingsSaveRegistration,
} from '../settings/useSettingsSaveHandler.js';
import { ChevronRight } from 'lucide-react';
import { AddIcon, BackIcon, CloseIcon, EditIcon, PowerIcon } from '../../ui/ui-icons.js';
import { useEffect, useRef, useState } from 'react';
import type { AuthorNote, ImportedMemoryOrigin } from '../../../core/notes.js';
import { ApiError } from '../../lib/api.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { SaveConflictDialog } from '../../ui/SaveConflictDialog.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { useFocusFallback } from '../../ui/useFocusFallback.js';
import { isFocusableTarget, shouldRestoreFocus } from '../../ui/useFocusReturn.js';
import { useAction } from '../../lib/useAction.js';
import './context.css';

type AuthorNoteCommand = {
  expectedHeadRevision: string | null;
  expectedRevision: number;
  idempotencyKey: string;
  author: string;
  text: string;
  replacesId?: string;
  retired?: true;
  kind?: AuthorNote['kind'];
  origin?: ImportedMemoryOrigin;
};
type NoteDraft = {
  originalId: string | null;
  revision: number;
  headRevision: string | null;
  initialText: string;
  text: string;
  author: string;
  kind: AuthorNote['kind'];
  origin?: ImportedMemoryOrigin;
};

export function AuthorNotesEditor({
  headRevision,
  notes,
  revision,
  onSave,
  onRefresh,
  onError,
  onDirtyChange,
  onSaveHandlerChange,
  disabled = false,
}: {
  headRevision: string | null;
  notes: AuthorNote[];
  revision: number;
  onSave: (command: AuthorNoteCommand) => Promise<void>;
  onRefresh: () => Promise<void>;
  onError: (error: string | null) => void;
  onDirtyChange: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
  disabled?: boolean;
}) {
  const [draft, setDraft] = useState<NoteDraft | null>(null);
  const [retiring, setRetiring] = useState<NoteDraft | null>(null);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const summaryRef = useRef<HTMLElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const draftTextareaRef = useRef<HTMLTextAreaElement>(null);
  const retireConfirmRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const reviewed = useRef<{
    revision: number;
    headRevision: string | null;
    originalExists: boolean;
  } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const saveAction = useAction({
    fallbackError: '메모를 저장하지 못했어요.',
    onError: (text) => onError(text),
  });
  const { busy, error } = saveAction;
  const commandKey = useRef({ fingerprint: '', key: crypto.randomUUID() });
  const editing = draft ?? retiring;
  const editingMode: 'idle' | 'draft' | 'retiring' = draft
    ? 'draft'
    : retiring
      ? 'retiring'
      : 'idle';
  const prevEditingModeRef = useRef<'idle' | 'draft' | 'retiring'>('idle');
  const notesKey = notes.map((note) => note.id).join(',');
  const rememberFocus = useFocusFallback(
    () => [triggerRef.current, addButtonRef.current, summaryRef.current],
    `${busy}:${disabled}:${editingMode}:${notesKey}`
  );
  const originalExists =
    !editing?.originalId || notes.some((note) => note.id === editing.originalId);
  const conflict = Boolean(
    editing &&
      (editing.revision !== revision || editing.headRevision !== headRevision || !originalExists)
  );
  useEffect(() => {
    onDirtyChange(draft !== null || retiring !== null || busy);
  }, [draft, retiring, busy, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  useEffect(() => {
    const prevMode = prevEditingModeRef.current;
    prevEditingModeRef.current = editingMode;
    if (editingMode === 'draft' && prevMode !== 'draft') {
      draftTextareaRef.current?.focus({ preventScroll: true });
      return;
    }
    if (editingMode === 'retiring' && prevMode !== 'retiring') {
      retireConfirmRef.current?.focus({ preventScroll: true });
      return;
    }
    if (editingMode === 'idle' && prevMode !== 'idle') {
      const trigger = triggerRef.current;
      triggerRef.current = null;
      if (shouldRestoreFocus(detailsRef.current)) {
        [trigger, addButtonRef.current, summaryRef.current]
          .find((node) => isFocusableTarget(node))
          ?.focus({ preventScroll: true });
      }
    }
  }, [editingMode]);
  const fromNote = (note?: AuthorNote): NoteDraft => ({
    originalId: note?.id ?? null,
    revision,
    headRevision,
    initialText: note?.text ?? '',
    text: note?.text ?? '',
    author: note?.declaration.author ?? '사용자',
    kind: note?.kind ?? 'author-note',
    ...(note?.origin ? { origin: note.origin } : {}),
  });
  function begin(note?: AuthorNote, trigger?: HTMLElement | null) {
    triggerRef.current =
      trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setDraft(fromNote(note));
    setRetiring(null);
    saveAction.reset();
    setMessage(null);
  }
  async function refresh() {
    try {
      await onRefresh();
    } catch {
      if (!saveAction.isMounted()) return;
      const text = '메모 목록을 새로 불러오지 못했어요. 입력한 내용과 저장 결과는 유지했어요.';
      saveAction.fail(text);
      onError(text);
    }
  }
  async function save(value: NoteDraft, retired = false) {
    if (saveAction.isRunning() || disabled) return false;
    if (conflict) {
      setConflictOpen(true);
      return false;
    }
    if (!retired && (!value.text.trim() || value.text.length > 32000)) return false;
    const command = {
      expectedRevision: value.revision,
      expectedHeadRevision: value.headRevision,
      text: retired ? '' : value.text,
      author: value.author,
      ...(value.kind === 'imported-memory' ? { kind: value.kind, origin: value.origin } : {}),
      ...(value.originalId ? { replacesId: value.originalId } : {}),
      ...(retired ? { retired: true as const } : {}),
    };
    const fingerprint = JSON.stringify(command);
    if (commandKey.current.fingerprint !== fingerprint)
      commandKey.current = { fingerprint, key: crypto.randomUUID() };
    const ok = await saveAction.run(async () => {
      setMessage(null);
      try {
        await onSave({ ...command, idempotencyKey: commandKey.current.key });
      } catch (caught) {
        if (saveAction.isMounted() && caught instanceof ApiError && caught.status === 409) {
          setConflictOpen(true);
          await refresh();
        }
        throw caught;
      }
      if (!saveAction.isMounted()) return false;
      setDraft(null);
      setRetiring(null);
      commandKey.current = { fingerprint: '', key: crypto.randomUUID() };
      setMessage(
        retired
          ? '이 채팅의 이후 요청에서 이 메모를 사용하지 않아요.'
          : '메모를 저장했어요. 이후 요청부터 반영해요.'
      );
      await refresh();
      return true;
    });
    return ok === true;
  }
  useSettingsSaveHandler(onSaveHandlerChange, async () => {
    if (retiring) throw new UiError('메모 사용 중단은 계속 편집에서 확인해 주세요.');
    if (saveAction.isRunning() || busy) return false;
    return draft ? save(draft) : true;
  });
  return (
    <details
      ref={detailsRef}
      className="settings-disclosure-panel context-notes"
      data-testid="context-notes"
      onFocus={rememberFocus}
    >
      <summary ref={summaryRef}>
        <ChevronRight size={16} className="settings-disclosure-chevron" aria-hidden="true" />
        <span>
          {`사용자 메모와 정정${notes.some((note) => note.kind === 'imported-memory') ? ', 가져온 기억' : ''}`}
        </span>
        <span className="settings-disclosure-summary-meta">
          <span>{`${formatNumber(Number(notes.length))}개`}</span>
        </span>
      </summary>
      <div className="settings-disclosure-body context-notes-body">
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <TransientNotice content={message} />
        {notes.length > 0 && (
          <ul className="story-records">
            {notes.map((note) => (
              <li key={note.id}>
                <p>{note.text}</p>
                {(note.kind === 'imported-memory' || !note.atRevision) && (
                  <small>
                    {`${String(note.kind === 'imported-memory' ? 'yes' : 'no') === 'yes' ? `가져온 기억: ${note.origin?.title ?? ''}${String(note.atRevision ? 'yes' : 'no') === 'yes' ? '' : ', 첫 장면 전 메모'}` : '첫 장면 전 메모'}`}
                  </small>
                )}
                <div className="form-actions">
                  <button
                    type="button"
                    className="secondary"
                    aria-label={`메모 수정: ${note.text.slice(0, 60)}`}
                    disabled={busy || disabled || editing !== null}
                    onClick={(event) => begin(note, event.currentTarget)}
                  >
                    <EditIcon size={18} aria-hidden="true" />
                    {'수정'}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    aria-label={`메모 사용 중단: ${note.text.slice(0, 60)}`}
                    disabled={busy || disabled || editing !== null}
                    onClick={(event) => {
                      triggerRef.current = event.currentTarget;
                      setRetiring(fromNote(note));
                      saveAction.reset();
                      setMessage(null);
                    }}
                  >
                    <PowerIcon size={18} aria-hidden="true" />
                    {'사용 중단'}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {!editing && (
          <button
            ref={addButtonRef}
            type="button"
            className="secondary"
            disabled={disabled}
            onClick={(event) => begin(undefined, event.currentTarget)}
          >
            <AddIcon size={18} aria-hidden="true" />
            {'메모 추가'}
          </button>
        )}
        {conflict && (
          <div className="context-conflict" role="alert">
            <p>{'저장된 메모나 대상 장면이 바뀌었어요. 위의 최신 메모를 확인해 주세요.'}</p>
            <button
              type="button"
              className="secondary"
              disabled={busy || disabled}
              onClick={() => setConflictOpen(true)}
            >
              {'저장 충돌 확인'}
            </button>
          </div>
        )}
        {draft && (
          <form
            className="editor-grid"
            onSubmit={(event) => {
              event.preventDefault();
              void save(draft);
            }}
          >
            <label className="full">
              {'메모와 정정 내용'}
              <textarea
                ref={draftTextareaRef}
                required
                maxLength={32000}
                value={draft.text}
                disabled={busy}
                rows={5}
                onChange={(event) => setDraft({ ...draft, text: event.target.value })}
              />
            </label>
            <div className="form-actions full">
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => {
                  if (draft.text === draft.initialText) {
                    setDraft(null);
                    saveAction.reset();
                  } else {
                    setDiscardOpen(true);
                  }
                }}
              >
                <CloseIcon size={18} aria-hidden="true" />
                {'편집 취소'}
              </button>
              <SaveButton
                className="primary"
                label={draft.originalId ? '메모 수정 저장' : '새 메모 저장'}
                aria-busy={busy}
                disabled={busy || disabled || !draft.text.trim()}
              />
            </div>
          </form>
        )}
        <ConfirmDialog
          open={discardOpen}
          title={'편집 취소'}
          body={'저장하지 않은 메모 내용을 버릴까요?'}
          action={'초안 버리고 닫기'}
          onCancel={() => setDiscardOpen(false)}
          onConfirm={() => {
            setDiscardOpen(false);
            setDraft(null);
            saveAction.reset();
          }}
        />
        <SaveConflictDialog
          open={conflictOpen}
          title={'메모 저장 충돌'}
          onClose={() => {
            setConflictOpen(false);
            reviewed.current = null;
          }}
          readSaved={async () => {
            reviewed.current = { revision, headRevision, originalExists };
            return () => ({
              content: (
                <>
                  {notes.length ? (
                    notes.map((note) => <blockquote key={note.id}>{note.text}</blockquote>)
                  ) : (
                    <p>{'저장된 메모가 없어요.'}</p>
                  )}
                </>
              ),
            });
          }}
          onAcceptSaved={
            draft || originalExists
              ? () => {
                  const saved = reviewed.current;
                  if (!saved) return;
                  const update = (current: NoteDraft | null) =>
                    current
                      ? {
                          ...current,
                          revision: saved.revision,
                          headRevision: saved.headRevision,
                          ...(!saved.originalExists ? { originalId: null } : {}),
                        }
                      : null;
                  setDraft(update);
                  if (saved.originalExists) setRetiring(update);
                  saveAction.reset();
                }
              : undefined
          }
        />
        {retiring && (
          <div role="group" aria-label={'메모 사용 중단 확인'}>
            <p>{'이 채팅의 이후 요청에서 이 메모를 제외해요.'}</p>
            <blockquote>{retiring.text}</blockquote>
            <div className="form-actions">
              <button
                ref={retireConfirmRef}
                type="button"
                className="secondary"
                disabled={busy || disabled}
                onClick={() => void save(retiring, true)}
              >
                {'사용 중지'}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => {
                  setRetiring(null);
                  saveAction.reset();
                }}
              >
                <BackIcon size={18} aria-hidden="true" />
                {'돌아가기'}
              </button>
            </div>
          </div>
        )}
      </div>
    </details>
  );
}
