import { readerEndpoints, type SceneDeletionResult } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { Dialog } from '../../ui/Dialog.js';
import { queryKeys } from '../../lib/query-client.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { useAction } from '../../lib/useAction.js';

export function SceneDeleteDialog({
  chatId,
  sourceId,
  visible,
  onClose,
  onError,
  onDeleted,
}: {
  chatId: string;
  sourceId: string;
  visible: boolean;
  onClose: () => void;
  onError: (error: string | null) => void;
  onDeleted: (result: SceneDeletionResult) => Promise<void>;
}) {
  const [scope, setScope] = useState<'only' | 'following'>('only');
  const idempotencyKeyRef = useRef<string | null>(null);
  const deleteAction = useAction({
    fallbackError: '장면을 삭제하지 못했어요. 다시 시도해 주세요.',
  });
  const { busy, error } = deleteAction;
  const callbacks = useRef({ onClose, onError });
  callbacks.current = { onClose, onError };

  const impactQuery = useQuery({
    queryKey: queryKeys.sceneDeletionImpact(chatId, sourceId),
    queryFn: ({ signal }) =>
      callEndpoint(readerEndpoints.readSceneDeletionImpact, { chatId, sourceId }, signal),
    staleTime: 0,
    refetchOnWindowFocus: false,
    retry: 0,
  });
  const impact = impactQuery.data ?? null;

  useEffect(() => {
    if (!impactQuery.error) return;
    callbacks.current.onError(toUiMessage(impactQuery.error));
    callbacks.current.onClose();
  }, [impactQuery.error]);

  async function remove() {
    if (!impact) return;
    const key = (idempotencyKeyRef.current ??= crypto.randomUUID());
    const accepted = await deleteAction.run(() =>
      callEndpoint(readerEndpoints.deleteScenes, {
        chatId,
        sourceId,
        ...impact.request,
        scope,
        idempotencyKey: key,
      })
    );
    if (!accepted) return;
    idempotencyKeyRef.current = null;
    if (deleteAction.isMounted()) callbacks.current.onClose();
    await onDeleted(accepted);
  }

  const count = scope === 'only' ? 1 : (impact?.followingCount ?? 0);
  return (
    <Dialog
      open={visible && !!impact}
      title={'장면 삭제 범위'}
      role="alertdialog"
      variant="confirmation"
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <p>{'선택한 장면을 영구 삭제해요.'}</p>
      {!(impact && impact.followingCount <= 1) && (
        <fieldset disabled={busy} className="scene-delete-scopes">
          <label>
            <input
              type="radio"
              name={`delete-${sourceId}`}
              checked={scope === 'only'}
              onChange={() => {
                idempotencyKeyRef.current = null;
                setScope('only');
              }}
            />
            {'이 장면만'}
          </label>
          <label>
            <input
              type="radio"
              name={`delete-${sourceId}`}
              checked={scope === 'following'}
              onChange={() => {
                idempotencyKeyRef.current = null;
                setScope('following');
              }}
            />
            {`이 장면부터 이후까지 (${impact?.followingCount ?? 0}개)`}
          </label>
        </fieldset>
      )}
      <p className="muted">{'연결된 작가 메모는 앞 장면(없으면 이야기 시작)으로 옮겨요.'}</p>
      {scope === 'only' && (impact?.followingCount ?? 0) > 1 && (
        <p className="muted">
          {'중간 장면 하나만 삭제하면 이후 장면과 현재 채팅 변수는 유지돼요.'}
        </p>
      )}
      {impact?.affectedLedgerEventCount &&
        ((scope === 'only' && impact.affectedLedgerEventCount.only > 0) ||
          (scope === 'following' && impact.affectedLedgerEventCount.following > 0)) && (
          <p className="muted" data-testid="scene-delete-ledger-notice">
            {scope === 'only'
              ? impact.affectedLedgerEventCount.reanchoredChildCount > 0
                ? `이 장면의 서사 상태 기록 ${formatNumber(impact.affectedLedgerEventCount.only)}건은 이어지는 하위 장면으로 이관돼요.`
                : `이 장면에 연결된 서사 상태 기록 ${formatNumber(impact.affectedLedgerEventCount.only)}건도 함께 삭제돼요.`
              : `선택한 범위의 서사 상태 기록 ${formatNumber(impact.affectedLedgerEventCount.following)}건도 함께 삭제돼요.`}
          </p>
        )}
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      <div className="form-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>
          {'취소'}
        </button>
        <button
          type="button"
          className="delete-button"
          disabled={busy}
          onClick={() => void remove()}
        >
          {busy ? '삭제 중…' : `선택한 장면 ${count}개 삭제`}
        </button>
      </div>
    </Dialog>
  );
}
