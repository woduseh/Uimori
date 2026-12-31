import { acpEndpoints } from '#contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useState, type ComponentProps } from 'react';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { forgetAcpSessionById } from './acp-session-storage.js';
import type { AcpSession } from '../../../core/acp.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { Dialog } from '../../ui/Dialog.js';
import type { HelperHandoff } from '../workspace/workspace-nav-reducer.js';
import { AcpModelPicker } from './AcpModelPicker.js';

export function useSessionDialogs({
  setActionError,
  onDeleted,
}: {
  setActionError: (message: string) => void;
  onDeleted: (id: string) => void;
}) {
  const queryClient = useQueryClient();
  const [renamingSession, setRenamingSession] = useState<AcpSession | null>(null);
  const [renameTitle, setRenameTitle] = useState('');
  const [deletingSession, setDeletingSession] = useState<AcpSession | null>(null);
  const [mutatingSession, setMutatingSession] = useState(false);
  const renameSession = useCallback((target: AcpSession) => {
    setRenamingSession(target);
    setRenameTitle(target.title);
  }, []);
  const handleRenameSubmit = useCallback(async () => {
    if (!renamingSession || mutatingSession) return;
    const title = renameTitle.trim();
    if (!title) return;
    setMutatingSession(true);
    try {
      await callEndpoint(acpEndpoints.updateSession, { id: renamingSession.id, title });
      setRenamingSession(null);
      await queryClient.invalidateQueries({ queryKey: queryKeys.acpSessionsPrefix });
    } catch (cause) {
      setActionError(toUiMessage(cause, '대화 이름을 바꾸지 못했어요.'));
    } finally {
      setMutatingSession(false);
    }
  }, [renamingSession, renameTitle, mutatingSession, queryClient, setActionError]);

  const handleDeleteConfirm = useCallback(async () => {
    if (!deletingSession || mutatingSession) return;
    setMutatingSession(true);
    try {
      const targetId = deletingSession.id;
      await callEndpoint(acpEndpoints.deleteSession, { id: targetId });
      forgetAcpSessionById(targetId);
      setDeletingSession(null);

      onDeleted(targetId);
      await queryClient.invalidateQueries({ queryKey: queryKeys.acpSessionsPrefix });
    } catch (cause) {
      setActionError(toUiMessage(cause, '대화를 삭제하지 못했어요.'));
    } finally {
      setMutatingSession(false);
    }
  }, [deletingSession, mutatingSession, onDeleted, queryClient, setActionError]);

  return {
    renameSession,
    renamingSession,
    setRenamingSession,
    renameTitle,
    setRenameTitle,
    deletingSession,
    setDeletingSession,
    mutatingSession,
    handleRenameSubmit,
    handleDeleteConfirm,
  };
}

type HelperSessionDialogsProps = {
  modelPicker: ComponentProps<typeof AcpModelPicker> | null;
  dialogs: ReturnType<typeof useSessionDialogs>;
  open: boolean;
  pendingDraft: Extract<HelperHandoff, { kind: 'draft' }> | null;
  sending: boolean;
  onCancelDraft: () => void;
  applyHandoff: (handoff: HelperHandoff) => void;
};

export function HelperSessionDialogs({
  modelPicker,
  dialogs,
  open,
  pendingDraft,
  sending,
  onCancelDraft,
  applyHandoff,
}: HelperSessionDialogsProps) {
  const {
    renamingSession,
    setRenamingSession,
    renameTitle,
    setRenameTitle,
    handleRenameSubmit,
    mutatingSession,
    deletingSession,
    setDeletingSession,
    handleDeleteConfirm,
  } = dialogs;
  return (
    <>
      {modelPicker && <AcpModelPicker {...modelPicker} />}

      <Dialog
        open={renamingSession !== null}
        title={'도우미 대화 이름 바꾸기'}
        onClose={() => {
          if (!mutatingSession) setRenamingSession(null);
        }}
      >
        <form
          className="acp-rename-form"
          onSubmit={(event) => {
            event.preventDefault();
            void handleRenameSubmit();
          }}
        >
          <input
            type="text"
            value={renameTitle}
            maxLength={200}
            autoFocus
            aria-label={'새 대화 이름'}
            onChange={(event) => setRenameTitle(event.target.value)}
          />
          <div className="form-actions">
            <button
              type="button"
              className="secondary"
              disabled={mutatingSession}
              onClick={() => setRenamingSession(null)}
            >
              {'취소'}
            </button>
            <button
              type="submit"
              className="primary"
              disabled={mutatingSession || !renameTitle.trim()}
            >
              {'저장'}
            </button>
          </div>
        </form>
      </Dialog>

      <ConfirmDialog
        open={open && pendingDraft !== null}
        title={'도우미 요청을 바꿀까요?'}
        body={'작성 중인 요청과 첨부를 지우고 새 요청을 입력해요. 바로 보내지는 않아요.'}
        action={'요청 바꾸기'}
        disabled={sending}
        onCancel={onCancelDraft}
        onConfirm={() => pendingDraft && applyHandoff(pendingDraft)}
      />

      <ConfirmDialog
        open={deletingSession !== null}
        title={'도우미 대화 삭제'}
        body={
          deletingSession
            ? `‘${deletingSession.title}’ 대화를 삭제할까요? 삭제한 대화는 되돌릴 수 없어요.`
            : ''
        }
        action={'삭제'}
        busy={mutatingSession}
        onCancel={() => setDeletingSession(null)}
        onConfirm={() => void handleDeleteConfirm()}
      />
    </>
  );
}
