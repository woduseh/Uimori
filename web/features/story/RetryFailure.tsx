import { useMemo } from 'react';
import { isJudgeRefusalRun, sanitizePartialStoryText } from '../../../core/partial-run-recovery.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { HistoryIcon, IssueIcon } from '../../ui/ui-icons.js';
import './retry-failure.css';
import { mainJudgmentError } from './main-judgment-error.js';
import { providerFailureKey } from '../providers/provider-failure.js';

export const helperResponseRefused = (error?: string | null) =>
  /^(HELPER_RESPONSE_REFUSED(:|$)|SAFETY$|PROHIBITED_CONTENT$|BLOCKLIST$|SPII$|RECITATION$|ANTHROPIC_REFUSAL$)/u.test(
    error ?? ''
  );

export function RetryFailure({
  status,
  error,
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
  partialText?: string | null;
  disabled?: boolean;
  onAcceptPartial?: () => void;
  onResume?: () => void;
  onRetry?: () => void;
  onRejudge?: () => void;
  onSettings?: () => void;
  onDetails?: () => void;
  onHistory?: () => void;
}) {
  const previewText = useMemo(
    () => (partialText ? sanitizePartialStoryText(partialText) : ''),
    [partialText]
  );
  const canAccept = !!onAcceptPartial && previewText.length > 0;
  const judgeRefusal = isJudgeRefusalRun({ status: status as 'refused', error: error ?? null });
  const settings =
    /PROMPT_|UNSUPPORTED_OPTIONS|HTTP_40[0134]|JEV_|JUDGMENT_|MAIN_RESPONSE_REFUSED|MAIN_JUDGMENT_CALL_BUDGET|IMAGE_INPUT_UNSUPPORTED|HELPER_TASK_TIMEOUT/u.test(
      error ?? ''
    );
  const storyUiError =
    error === 'STORY_UI_STALE_SOURCE'
      ? '이야기 화면이 있는 장면이 바뀌었어요. 최신 장면을 확인해 주세요.'
      : undefined;
  const postprocessEmptyError =
    error === 'POSTPROCESS_EMPTY_OUTPUT'
      ? '모델 응답이 카드 출력 처리 또는 이야기 UI 정리 뒤 비어 있어 반영하지 못했어요. 작업 기록에서 원본 응답을 확인할 수 있어요.'
      : undefined;
  const partialSalvageMessage = canAccept
    ? judgeRefusal
      ? '모델이 요청을 거절한 것으로 판단했어요. 오탐이라면 아래 응답을 확인한 뒤 본문으로 반영할 수 있어요.'
      : status === 'refused'
        ? '모델이 응답 도중 거절했지만 여기까지 받아온 본문이 있어요. 본문으로 살리거나 다시 시도할 수 있어요.'
        : '응답이 끝까지 생성되지 않았지만 여기까지 받아온 본문이 있어요. 본문으로 살리거나 다시 시도할 수 있어요.'
    : undefined;
  const message =
    status === 'cancelled'
      ? '응답 생성을 취소했어요.'
      : status === 'interrupted'
        ? '응답 생성이 중단됐어요.'
        : status === 'refused'
          ? '모델이 요청에 답하지 못했어요.'
          : status === 'partial'
            ? '응답이 일부만 생성됐어요.'
            : error?.includes('PROMPT_UNKNOWN_SLOT')
              ? '프롬프트에 사용할 수 없는 항목이 있어요.'
              : error?.includes('UNSUPPORTED_OPTIONS')
                ? '모델이 요청 옵션을 지원하지 않아요.'
                : helperResponseRefused(error)
                  ? '프로바이더가 응답을 거절했어요. 요청이나 다루는 자료가 프로바이더의 안전 정책에 걸렸을 수 있어요.'
                  : error === 'HELPER_TASK_TIMEOUT'
                    ? '도우미 작업 제한 시간이 지나 작업을 멈췄어요. 제한 시간은 역할별 모델 설정에서 바꿀 수 있어요.'
                    : providerFailureKey(error);
  const acceptButton = canAccept ? (
    <button
      type="button"
      className={judgeRefusal ? 'secondary' : 'primary'}
      disabled={disabled}
      title={
        judgeRefusal
          ? '거절 판정 오탐인 경우 이 응답을 정식 장면으로 반영해요.'
          : '여기까지 받아온 본문의 불완전한 꼬리를 정리해 정식 장면으로 반영해요.'
      }
      onClick={onAcceptPartial}
    >
      {judgeRefusal ? '그대로 본문에 반영' : '본문으로 살리기'}
    </button>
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
          ? '본문은 생성됐지만 거절 판정을 마치지 못했어요. 생성된 본문으로 판정만 다시 시도할 수 있어요.'
          : (partialSalvageMessage ??
            postprocessEmptyError ??
            storyUiError ??
            mainJudgmentError(error) ??
            message)}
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
        {settings && onSettings && (
          <button type="button" className="secondary" onClick={onSettings}>
            {'설정 확인'}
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
