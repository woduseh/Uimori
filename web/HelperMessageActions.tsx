import { useRef, useState, type ReactNode } from 'react';
import { Pencil, Save, Trash2, X } from 'lucide-react';
import { ActionMenu } from './ActionMenu.js';
import { Dialog } from './Dialog.js';
import { IconButton } from './IconButton.js';
import { HelperMessageProse } from './HelperMessageProse.js';

import { REQUEST_TEXT_MAX_CHARS } from '../core/content-limits.js';
import {
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from './optional-storage.js';
import { storageKeys } from './storage-keys.js';

export type HelperDeleteScope = 'pair' | 'following';

export function HelperDeleteActions({
  disabled,
  revision,
  onDelete,
}: {
  disabled: boolean;
  revision: number;
  onDelete: (scope: HelperDeleteScope, revision: number) => Promise<boolean>;
}) {
  const [target, setTarget] = useState<{ scope: HelperDeleteScope; revision: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const lock = useRef(false);
  const label = (scope: HelperDeleteScope) =>
    scope === 'pair' ? '요청과 응답 삭제' : '여기부터 삭제';
  return (
    <div className="action-menu-group">
      {(['pair', 'following'] as const).map((scope) => (
        <button
          key={scope}
          type="button"
          className="danger"
          disabled={disabled || busy}
          aria-haspopup="dialog"
          onClick={() => {
            setError(false);
            setTarget({ scope, revision });
          }}
        >
          <Trash2 size={18} aria-hidden="true" />
          {label(scope)}
        </button>
      ))}
      <Dialog
        open={!!target}
        title={target ? label(target.scope) : ''}
        variant="confirmation"
        role="alertdialog"
        onClose={() => {
          if (!lock.current) setTarget(null);
        }}
      >
        <p>{'이미 적용된 도구 변경은 되돌리지 않아요.'}</p>
        {error && (
          <p className="error" role="alert">
            {'메시지를 삭제하지 못했어요.'}
          </p>
        )}
        <div className="form-actions">
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => setTarget(null)}
          >
            {'취소'}
          </button>
          <button
            type="button"
            className="delete-button"
            disabled={busy || disabled}
            onClick={async () => {
              if (!target || lock.current) return;
              lock.current = true;
              setBusy(true);
              try {
                if (await onDelete(target.scope, target.revision)) setTarget(null);
                else setError(true);
              } finally {
                lock.current = false;
                setBusy(false);
              }
            }}
          >
            {busy ? '삭제 중…' : target ? label(target.scope) : ''}
          </button>
        </div>
      </Dialog>
    </div>
  );
}

export function HelperResponseEditor({
  id,
  text,
  disabled,
  onSave,
  onEditingChange,
  onDelete,
  revision,
  copy,
}: {
  id: string;
  text: string;
  disabled: boolean;
  onSave: (text: string) => Promise<boolean>;
  onEditingChange: (editing: boolean) => void;
  onDelete: (scope: HelperDeleteScope, revision: number) => Promise<boolean>;
  revision: number;
  copy: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(text);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const close = () => {
    const article = form.current?.closest('article');
    setEditing(false);
    onEditingChange(false);
    requestAnimationFrame(() =>
      article?.querySelector<HTMLElement>('.action-menu > summary')?.focus({ preventScroll: true })
    );
  };
  const key = storageKeys.helperResponseEdit(id);
  const [draftNotKept, setDraftNotKept] = useState(false);
  const persist = (value?: string) => {
    if (value === undefined) removeOptionalStorage('session', key);
    setDraftNotKept(value !== undefined && !writeOptionalStorage('session', key, value));
  };
  const open = () => {
    setDraft(readOptionalStorage('session', key) ?? text);
    onEditingChange(true);
    setEditing(true);
  };
  if (editing)
    return (
      <form
        ref={form}
        className="request-message-editor helper-response-editor"
        onSubmit={async (event) => {
          event.preventDefault();
          if (lock.current || disabled || !draft.trim()) return;
          lock.current = true;
          setBusy(true);
          try {
            if (await onSave(draft)) {
              persist();
              close();
            }
          } finally {
            lock.current = false;
            setBusy(false);
          }
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing && !lock.current) {
            event.preventDefault();
            event.stopPropagation();
            persist();
            close();
          }
        }}
      >
        <textarea
          autoFocus
          aria-label={'응답 수정'}
          rows={5}
          maxLength={REQUEST_TEXT_MAX_CHARS}
          value={draft}
          disabled={busy}
          onChange={(event) => {
            setDraft(event.target.value);
            persist(event.target.value);
          }}
        />
        {draftNotKept && (
          <p className="error" role="alert">
            {'입력한 초안을 브라우저에 보관하지 못했어요. 이 화면을 닫지 말아 주세요.'}
          </p>
        )}
        <div className="request-edit-footer">
          <span />
          <div className="request-edit-buttons">
            <IconButton
              icon={X}
              label={'취소'}
              className="secondary"
              disabled={busy}
              onClick={() => {
                persist();
                close();
              }}
            />
            <IconButton
              icon={Save}
              label={busy ? '처리 중' : '응답 저장'}
              type="submit"
              disabled={busy || disabled || !draft.trim()}
            />
          </div>
        </div>
      </form>
    );
  return (
    <>
      <HelperMessageProse text={text} />
      <div className="helper-response-actions">
        {copy}
        <ActionMenu label={'메시지 메뉴'} placement="top" viewport>
          <div className="action-menu-group">
            <button type="button" disabled={disabled} onClick={open}>
              <Pencil size={18} aria-hidden="true" />
              {'응답 수정'}
            </button>
          </div>
          <HelperDeleteActions disabled={disabled} revision={revision} onDelete={onDelete} />
        </ActionMenu>
      </div>
    </>
  );
}
