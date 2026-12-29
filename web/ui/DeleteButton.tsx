import { useState } from 'react';
import { flushSync } from 'react-dom';
import { CloseIcon, DeleteIcon } from './ui-icons.js';
import type { Endpoint, EndpointInput } from '#contracts';
import { callEndpoint } from '../lib/api.js';
import { Dialog } from './Dialog.js';
import { NoticeBanner } from './NoticeBanner.js';
import { useAction } from '../lib/useAction.js';

import './deletion.css';

type Props<E extends Endpoint> = {
  endpoint: E;
  params: Omit<EndpointInput<E>, 'expectedRevision'>;
  revision?: number;
  title: string;
  label?: string;
  confirmLabel?: string;
  description?: string | null;
  disabled?: boolean;
  iconOnly?: boolean;
  onDeleted: () => Promise<void> | void;
  onError?: (error: string) => void;
};
const sendDelete = callEndpoint as (
  endpoint: Endpoint,
  input: Record<string, unknown>
) => Promise<unknown>;

export function DeleteButton<E extends Endpoint>({
  endpoint,
  params,
  revision,
  title,
  label = '삭제',
  confirmLabel,
  description = '목록에서 삭제해요. 과거 채팅과 실행에서 사용한 내용은 유지돼요.',
  disabled,
  iconOnly = false,
  onDeleted,
  onError,
}: Props<E>) {
  const [target, setTarget] = useState<{
    title: string;
    description: string | null;
    send: () => Promise<unknown>;
    onDeleted: () => Promise<void> | void;
  } | null>(null);
  const removeAction = useAction({ onError });
  const { busy, error } = removeAction;
  function open() {
    if (removeAction.isRunning()) return;
    removeAction.reset();
    const input =
      revision === undefined
        ? { ...(params as Record<string, unknown>) }
        : { ...(params as Record<string, unknown>), expectedRevision: revision };
    setTarget({ title, description, send: () => sendDelete(endpoint, input), onDeleted });
  }
  async function remove() {
    if (!target) return;
    await removeAction.run(async () => {
      await target.send();
      flushSync(() => setTarget(null));
      await target.onDeleted();
    });
  }
  return (
    <span className="delete-control">
      <button
        type="button"
        className={`secondary delete-button ${iconOnly ? 'icon-only' : ''}`}
        aria-label={`${title} ${label}`}
        aria-haspopup="dialog"
        title={iconOnly ? label : undefined}
        disabled={disabled || busy}
        onClick={open}
      >
        <DeleteIcon size={iconOnly ? 14 : 18} aria-hidden="true" />
        {!iconOnly && <span>{label}</span>}
      </button>
      {!target && error && (
        <span className="error" role="alert">
          {error}
        </span>
      )}
      <Dialog
        open={!!target}
        title={'삭제 확인'}
        variant="confirmation"
        role="alertdialog"
        className="delete-dialog"
        onClose={() => {
          if (!removeAction.isRunning()) setTarget(null);
        }}
      >
        <p>{`${target ? target.title : ''} 항목을 삭제할까요?`}</p>
        {target?.description && <p className="muted">{target.description}</p>}
        {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
        <div className="form-actions">
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => setTarget(null)}
          >
            <CloseIcon size={18} aria-hidden="true" />
            {'취소'}
          </button>
          <button
            type="button"
            className="delete-button"
            disabled={busy}
            onClick={() => void remove()}
          >
            {busy ? '삭제 중…' : (confirmLabel ?? label)}
          </button>
        </div>
      </Dialog>
    </span>
  );
}
