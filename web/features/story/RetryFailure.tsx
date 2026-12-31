import { useMemo } from 'react';
import { isJudgeRefusalRun, sanitizePartialStoryText } from '../../../core/partial-run-recovery.js';
import type { ProviderRejection } from '../../../core/provider-rejection.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { AcceptPartialRunButton } from './AcceptPartialRunButton.js';
import { HistoryIcon, IssueIcon } from '../../ui/ui-icons.js';
import './retry-failure.css';
import { type ActivitySettingsTarget, resolveMainRunDiagnostic } from './main-run-diagnostics.js';

export function RetryFailure({
  status,
  error,
  rejection,
  partialText,
  disabled,
  onAcceptPartial,
  onResume,
  onRetry,
  onRejudge,
  onSettings,
  onDetails,
  onHistory,
}: {
  status: string;
  error?: string | null;
  rejection?: ProviderRejection;
  partialText?: string | null;
  disabled?: boolean;
  onAcceptPartial?: () => void;
  onResume?: () => void;
  onRetry?: () => void;
  onRejudge?: () => void;
  onSettings?: (target: ActivitySettingsTarget) => void;
  onDetails?: () => void;
  onHistory?: () => void;
}) {
  const judgmentPending = !!onRejudge;
  const previewText = useMemo(
    () =>
      judgmentPending
        ? (partialText ?? '')
        : partialText
          ? sanitizePartialStoryText(partialText)
          : '',
    [partialText, judgmentPending]
  );
  const canAccept = !!onAcceptPartial && previewText.length > 0;
  const judgeRefusal = isJudgeRefusalRun({ status: status as 'refused', error: error ?? null });
  const diagnostic = useMemo(
    () => resolveMainRunDiagnostic({ status, error, rejection }),
    [status, error, rejection]
  );
  const settingsTarget = diagnostic?.settingsTarget ?? null;
  const partialSalvageMessage = canAccept
    ? judgeRefusal
      ? '모델이 요청을 거절한 것으로 판단했어요. 오탐이라면 아래 응답을 확인한 뒤 본문으로 반영할 수 있어요.'
      : status === 'refused'
        ? '모델이 응답 도중 거절했지만 여기까지 받아온 본문이 있어요. 본문으로 살리거나 다시 시도할 수 있어요.'
        : '응답이 끝까지 생성되지 않았지만 여기까지 받아온 본문이 있어요. 본문으로 살리거나 다시 시도할 수 있어요.'
    : undefined;
  const statusMessage =
    status === 'cancelled'
      ? '응답 생성을 취소했어요.'
      : status === 'interrupted'
        ? '응답 생성이 중단됐어요.'
        : status === 'refused' && !error
          ? '모델이 요청에 답하지 못했어요.'
          : status === 'partial' && !error
            ? '응답이 일부만 생성됐어요.'
            : undefined;
  const message = statusMessage ?? diagnostic?.summary ?? '응답을 만들지 못했어요.';
  const acceptButton = canAccept ? (
    <AcceptPartialRunButton
      judgeRefusal={judgeRefusal}
      judgmentPending={judgmentPending}
      disabled={disabled}
      onClick={onAcceptPartial}
    />
  ) : null;
  const retryButton = onRetry ? (
    <button
      type="button"
      className={canAccept && judgeRefusal ? 'primary' : 'secondary'}
      disabled={disabled}
      title={'같은 요청을 현재 설정으로 다시 실행해요.'}
      onClick={onRetry}
    >
      {'다시 시도'}
    </button>
  ) : null;
  return (
    <div className="turn-failure chat-retry-failure" role="group" aria-label={'실패한 요청'}>
      <p>
        {onRejudge
          ? canAccept
            ? '거절 판정을 마치지 못했어요. 생성된 본문을 확인한 뒤 그대로 반영하거나 판정만 다시 시도할 수 있어요.'
            : '본문은 생성됐지만 거절 판정을 마치지 못했어요. 생성된 본문으로 판정만 다시 시도할 수 있어요.'
          : (partialSalvageMessage ?? message)}
      </p>
      {canAccept && (
        <details className="partial-response retry-partial-preview">
          <summary>
            <span>{judgeRefusal ? '판정된 응답 확인' : '받아온 본문 확인'}</span>
            <span className="retry-partial-count">
              {`${previewText.length.toLocaleString('ko-KR')}자`}
            </span>
          </summary>
          <div className="retry-partial-text">{previewText}</div>
        </details>
      )}
      <div className="turn-failure-actions">
        {judgeRefusal ? (
          <>
            {retryButton}
            {acceptButton}
          </>
        ) : (
          <>
            {acceptButton}
            {onRejudge && (
              <button
                type="button"
                className="secondary"
                disabled={disabled}
                title={'생성된 본문을 다시 판정해요. 본문을 새로 생성하지는 않아요.'}
                onClick={onRejudge}
              >
                {'판정만 다시 시도'}
              </button>
            )}
            {onResume && (
              <button
                type="button"
                className="secondary"
                disabled={disabled}
                title={'멈춘 자리에서 이어 가요. 읽은 자료와 저장한 변경을 그대로 넘겨받아요.'}
                onClick={onResume}
              >
                {'이어서 하기'}
              </button>
            )}
            {retryButton}
          </>
        )}
        {judgeRefusal && onRejudge && (
          <button
            type="button"
            className="secondary"
            disabled={disabled}
            title={'생성된 본문을 다시 판정해요. 본문을 새로 생성하지는 않아요.'}
            onClick={onRejudge}
          >
            {'판정만 다시 시도'}
          </button>
        )}
        {judgeRefusal && onResume && (
          <button
            type="button"
            className="secondary"
            disabled={disabled}
            title={'멈춘 자리에서 이어 가요. 읽은 자료와 저장한 변경을 그대로 넘겨받아요.'}
            onClick={onResume}
          >
            {'이어서 하기'}
          </button>
        )}
        {settingsTarget && onSettings && (
          <button type="button" className="secondary" onClick={() => onSettings(settingsTarget)}>
            {settingsTarget.label}
          </button>
        )}
        {(onDetails || onHistory) && (
          <ActionMenu label={'실패한 요청 더보기'}>
            {onDetails && (
              <button type="button" onClick={onDetails}>
                <IssueIcon size={18} aria-hidden="true" />
                {'오류 상세'}
              </button>
            )}
            {onHistory && (
              <button type="button" onClick={onHistory}>
                <HistoryIcon size={18} aria-hidden="true" />
                {'작업 기록'}
              </button>
            )}
          </ActionMenu>
        )}
      </div>
    </div>
  );
}
