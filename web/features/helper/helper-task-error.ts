import { requestFileError } from '../story/request-file-errors.js';
import { helperResponseRefused } from '../story/RetryFailure.js';

const compactionFailureMessages: Record<string, string> = {
  HELPER_COMPACTION_BUSY: '진행 중인 도우미 작업이나 대화 정리가 끝난 뒤 다시 시도해 주세요.',
  HELPER_COMPACTION_CODEX_NATIVE:
    '네이티브 에이전트는 컨텍스트를 스스로 관리해서 수동 정리를 지원하지 않아요.',
  HELPER_COMPACTION_FAILED:
    '도우미 대화를 정리하지 못했어요. 잠시 뒤 다시 시도하거나 요약 모델을 확인해 주세요.',
  HELPER_COMPACTION_EOF: '도우미 대화 정리 응답이 중간에 끊겼어요. 잠시 뒤 다시 시도해 주세요.',
  HELPER_COMPACTION_CANCELLED: '도우미 대화 정리를 취소했어요.',
  HELPER_COMPACTION_AUTH:
    '요약 모델의 프로바이더가 인증을 거부했어요. 설정 > 프로바이더와 모델에서 키와 연결 상태를 확인해 주세요.',
  HELPER_COMPACTION_OVERLOADED:
    '요약 모델의 프로바이더가 계속 바쁘거나 호출 한도에 걸렸어요. 몇 분 뒤 다시 정리해 주세요.',
  HELPER_COMPACTION_REFUSED:
    '요약 모델이 이 대화의 요약을 거절했어요. 다른 요약 모델을 선택해 다시 정리해 주세요.',
  HELPER_COMPACTION_EMPTY:
    '요약 응답이 비었거나 출력 한도에서 끊겼어요. 요약 모델의 사고 수준이나 추론 강도를 직접 지정한 뒤 다시 정리해 주세요.',
  HELPER_COMPACTION_TIMEOUT:
    '대화 정리가 제한 시간 안에 끝나지 않았어요. 제한 시간은 역할별 모델 설정에서 바꿀 수 있어요.',
  HELPER_COMPACTION_CALL_BUDGET:
    '대화가 길어 정해진 요약 호출 횟수 안에 정리를 마치지 못했어요. 입력 한도가 더 큰 요약 모델을 선택해 주세요.',
};

export function helperTaskError(error: string): string {
  if (Object.hasOwn(compactionFailureMessages, error)) return compactionFailureMessages[error]!;
  if (error === 'HELPER_TASK_TIMEOUT')
    return '도우미 작업 제한 시간이 지나 작업을 멈췄어요. 제한 시간은 역할별 모델 설정에서 바꿀 수 있어요.';
  if (helperResponseRefused(error))
    return '프로바이더가 응답을 거절했어요. 요청이나 다루는 자료가 프로바이더의 안전 정책에 걸렸을 수 있어요.';
  return requestFileError(error) ?? error;
}
