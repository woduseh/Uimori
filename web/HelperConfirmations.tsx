import { useState } from 'react';
import { Check, ShieldAlert, X } from 'lucide-react';
import { HELPER_DECLINED_CALLS_LIMIT, type HelperConfirmation } from '../core/helper.js';

import { readOptionalStorage } from './optional-storage.js';
import { localKeysStartingWith, storageKeys, writeRecentStorage } from './storage-keys.js';

export type HelperConfirmationTarget = HelperConfirmation['targets'][number];
export type HelperConfirmationGrant = { id: string; operation: string; text: string };

export const HELPER_CONFIRMATION_OPERATION_LABELS: Record<string, string> = {
  'resource_save:delete': '자료 삭제',
  'resource_save:organize': '폴더 삭제',
  'chat_manage:delete': '채팅 삭제',
  'chat_manage:bookmark': '책갈피 삭제',
  'outline_manage:write': '플롯 수정(항목 삭제 포함)',
  'context_notes:summary_compact': '컨텍스트 압축',
  'illustration_manage:cut_delete': '삽화 컷 삭제',
  'illustration_manage:generate': '삽화 생성',
  'illustration_manage:cut_redraw': '삽화 다시 그리기',
  'illustration_manage:cut_revise': '삽화 컷 고쳐서 다시 그리기',
  'settings_manage:model_delete': '모델 삭제',
  'settings_manage:combination_delete': '옵션 프리셋 삭제',
  'settings_manage:presentation_delete': '글꼴/팔레트 삭제',
  'task_control:scene_request': '다음 장면 요청',
  'task_control:scene_translate': '번역 요청',
  'task_control:retry': '작업 다시 시도',
  'context_notes:lore_remove': '채팅 전용 로어 삭제',
  'resource.delete': '자료 삭제',
  'resource.patchMany': '여러 자료 한꺼번에 수정',
  'scene.request': '다음 장면 요청',
  'scene.translate': '번역 요청',
  'illustration.cut.delete': '삽화 컷 삭제',
  'font.delete': '글꼴 삭제',
  'palette.delete': '팔레트 삭제',
  'model.delete': '모델 삭제',
  'chat.delete': '채팅 삭제',
  'prompt.combination.delete': '옵션 프리셋 삭제',
  'chat.lore': '채팅 전용 로어 삭제',
  'illustration.generate': '삽화 생성',
  'illustration.cut.redraw': '삽화 다시 그리기',
  'illustration.cut.revise': '삽화 컷 고쳐서 다시 그리기',
  'task.retry': '작업 다시 시도',
};
const reasons: Partial<Record<HelperConfirmation['reason'], string>> = {
  delete: '삭제하면 되돌릴 수 없어요.',
  paid: '모델 호출 비용이 들어요.',
};
const declinedKey = ({ taskId, id }: Pick<HelperConfirmation, 'taskId' | 'id'>) =>
  storageKeys.helperConfirmationDeclined(taskId, id);

export function declinedHelperConfirmations(taskId: string): string[] {
  const prefix = storageKeys.helperConfirmationDeclined(taskId, '');
  return localKeysStartingWith(prefix)
    .map((key) => key.slice(prefix.length))
    .filter(Boolean)
    .slice(0, HELPER_DECLINED_CALLS_LIMIT);
}

export const confirmationOperation = (confirmation: Pick<HelperConfirmation, 'operation'>) =>
  HELPER_CONFIRMATION_OPERATION_LABELS[confirmation.operation]
    ? HELPER_CONFIRMATION_OPERATION_LABELS[confirmation.operation]!
    : confirmation.operation;

export function HelperConfirmations({
  confirmations,
  nameTarget,
  pending,
  onConfirm,
}: {
  confirmations: readonly HelperConfirmation[];
  nameTarget: (target: HelperConfirmationTarget) => string;
  pending: readonly string[];
  onConfirm?: (grant: HelperConfirmationGrant) => void;
}) {
  const [declined, setDeclined] = useState<readonly string[]>([]);
  const shown = confirmations.filter(
    (confirmation) =>
      !declined.includes(declinedKey(confirmation)) &&
      !(confirmation.grantable && readOptionalStorage('local', declinedKey(confirmation)))
  );
  if (!shown.length) return null;
  return (
    <ul className="helper-confirmations" aria-label={'확인이 필요한 작업'}>
      {shown.map((confirmation) => {
        const operation = confirmationOperation(confirmation);
        const targets = [
          ...confirmation.targets.map((target) => target.title ?? nameTarget(target)),
          ...(confirmation.count === undefined ? [] : [`그림 ${confirmation.count}장`]),
        ];
        const waiting = pending.includes(confirmation.id);
        const open = confirmation.grantable && !confirmation.grantedBy && !waiting;
        const reason = reasons[confirmation.reason];
        const note = confirmation.grantedBy
          ? '확인해서 진행했어요.'
          : waiting
            ? '입력창에서 요청을 보내면 진행해요.'
            : confirmation.grantable
              ? reason && reason
              : '더 이상 확인할 수 없어요. 필요하면 다시 요청해 주세요.';
        return (
          <li
            key={confirmation.id}
            className="helper-confirmation"
            data-state={
              confirmation.grantedBy
                ? 'granted'
                : waiting
                  ? 'pending'
                  : confirmation.grantable
                    ? 'open'
                    : 'expired'
            }
          >
            <p className="helper-confirmation-title">
              <ShieldAlert size={16} aria-hidden="true" />
              <strong>{operation}</strong>
            </p>
            {targets.length > 0 && (
              <ul className="helper-confirmation-targets">
                {targets.map((name, index) => {
                  const target = confirmation.targets[index];
                  return (
                    <li key={target ? `${target.kind}:${target.id}` : `count:${index}`}>{name}</li>
                  );
                })}
              </ul>
            )}
            {note && <p className="helper-result-note">{note}</p>}
            {open && onConfirm && (
              <div className="helper-confirmation-actions">
                <button
                  type="button"
                  className="secondary"
                  aria-label={`${operation} 거절`}
                  onClick={() => {
                    writeRecentStorage(declinedKey(confirmation), '1');
                    setDeclined((old) => [...old, declinedKey(confirmation)]);
                  }}
                >
                  <X size={16} aria-hidden="true" />
                  {'거절'}
                </button>
                <button
                  type="button"
                  className="primary"
                  aria-label={`${operation} 확인`}
                  onClick={() =>
                    onConfirm({
                      id: confirmation.id,
                      operation,
                      text: `보류한 작업을 확인했어요. ${operation}: ${targets.join(', ') || operation}. 그대로 진행해 주세요.`,
                    })
                  }
                >
                  <Check size={16} aria-hidden="true" />
                  {'확인'}
                </button>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
