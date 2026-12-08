import { useState } from 'react';
import type { AcpPermissionRequest } from '../../../core/acp.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { IssueIcon, PermissionsIcon } from '../../ui/ui-icons.js';

export function AcpPermissionCard({
  permission,
  onRespond,
}: {
  permission: AcpPermissionRequest;
  onRespond: (requestId: string, decision: 'allow' | 'deny') => Promise<void>;
}) {
  const [busy, setBusy] = useState<'allow' | 'deny' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isDelete = permission.risk === 'delete';

  async function decide(decision: 'allow' | 'deny') {
    if (busy) return;
    setBusy(decision);
    setError(null);
    try {
      await onRespond(permission.requestId, decision);
    } catch (cause) {
      setError(toUiMessage(cause, '승인 응답을 보내지 못했어요.'));
      setBusy(null);
    }
  }

  return (
    <section
      className={`acp-permission-card ${isDelete ? 'is-delete' : 'is-paid'}`}
      aria-label={permission.title}
    >
      <div className="acp-permission-head">
        {isDelete ? (
          <IssueIcon size={16} aria-hidden="true" />
        ) : (
          <PermissionsIcon size={16} aria-hidden="true" />
        )}
        <strong>{permission.title}</strong>
      </div>
      <p className="acp-permission-summary">{permission.summary}</p>
      {error && (
        <p className="acp-permission-error" role="alert">
          {error}
        </p>
      )}
      <div className="acp-permission-actions">
        <button
          type="button"
          className="secondary"
          disabled={busy !== null}
          onClick={() => void decide('deny')}
        >
          {busy === 'deny' ? '거절하는 중…' : '거절'}
        </button>
        <button
          type="button"
          className={isDelete ? 'delete-button' : 'primary'}
          disabled={busy !== null}
          onClick={() => void decide('allow')}
        >
          {busy === 'allow' ? '허용하는 중…' : '허용'}
        </button>
      </div>
    </section>
  );
}
