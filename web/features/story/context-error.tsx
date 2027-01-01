import {
  asContextFailureCode,
  type ContextFailureCode,
  MODEL_REQUIRED_PATTERN,
  type ModelRequiredCode,
} from '../../../core/context-plan.js';
import { appErrorMessages } from '../../lib/api-errors.js';

const promptUnsupported =
  '선택한 모델이 이 프롬프트의 구성(중간 시스템 메시지, 응답 시작 문구, 캐시 지점)을 받지 못해요. 프롬프트를 확인하거나 다른 모델을 선택해 주세요.';
const contextFailures = {
  CANCELLED: '요청한 작업을 끝나기 전에 취소했어요.',
  CONTEXT_CANCELLED: '요청한 작업을 끝나기 전에 취소했어요.',
  CONNECTION_NOT_AUTHORIZED:
    '모델 연결을 쓸 수 없어요. 설정 → 프로바이더와 모델에서 연결을 확인해 주세요.',
  CONTEXT_TOOL_COMPACTION_CALL_LIMIT:
    '도구 결과 정리를 끝내기 전에 모델 호출 한도에 닿았어요. 호출 한도를 늘리거나 다시 요청해 주세요.',
  CONTEXT_FIXED_INPUT_TOO_LARGE:
    '고정된 입력만으로 모델의 컨텍스트 한도를 넘었어요. 프롬프트와 첨부 자료를 줄이거나 입력 한도가 더 큰 모델을 선택해 주세요.',
  CONTEXT_TOOL_COMPACTION_FIXED_INPUT_TOO_LARGE:
    '도구 결과 정리 모델의 입력 한도가 너무 작아 정리할 수 없어요. 입력 한도가 더 큰 도구 결과 정리 모델을 선택해 주세요.',
  CONTEXT_DEPENDENCIES_CHANGED:
    '컨텍스트를 준비하는 동안 장면이나 설정이 바뀌었어요. 다시 요청해 주세요.',
  CONTEXT_SOURCE_HASH_MISMATCH:
    '컨텍스트를 준비하는 동안 장면이나 설정이 바뀌었어요. 다시 요청해 주세요.',
  CONTEXT_TOOL_RESULTS_TOO_LARGE:
    '도구 결과를 압축해도 모델의 입력 한도에 들어가지 않아요. 입력 한도가 더 큰 모델을 선택하거나 다시 요청해 주세요.',
  CONTEXT_TOOL_COMPACTION_NO_PROGRESS:
    '도구 결과를 압축해도 모델의 입력 한도에 들어가지 않아요. 입력 한도가 더 큰 모델을 선택하거나 다시 요청해 주세요.',
  CONTEXT_WINDOW_EXCEEDED:
    '모델의 컨텍스트 창이 가득 차서 응답이 중간에 멈췄어요. 입력을 줄이거나 컨텍스트 창이 더 큰 모델을 선택해 주세요.',
  CONTEXT_ATTEMPT_MISSING: '컨텍스트를 정리하지 못했어요. 다시 요청해 주세요.',
  CONTEXT_BUDGET_MISMATCH: '컨텍스트를 정리하지 못했어요. 다시 요청해 주세요.',
  CONTEXT_COMPACTION_FAILED: '컨텍스트를 정리하지 못했어요. 다시 요청해 주세요.',
  CONTEXT_PLAN_REQUIRED: '컨텍스트를 정리하지 못했어요. 다시 요청해 주세요.',
  CONTEXT_TOOL_COMPACTION_EOF: '도구 결과를 정리하지 못했어요. 다시 요청해 주세요.',
  CONTEXT_TOOL_COMPACTION_FAILED: '도구 결과를 정리하지 못했어요. 다시 요청해 주세요.',
  PROMPT_PREFILL_UNSUPPORTED: promptUnsupported,
  PROMPT_COMPLETED_ASSISTANT_AT_END_UNSUPPORTED: promptUnsupported,
  PROMPT_MID_SYSTEM_UNSUPPORTED: promptUnsupported,
  PROMPT_MID_SYSTEM_PLACEMENT_UNSUPPORTED: promptUnsupported,
  PROMPT_CACHE_UNSUPPORTED: promptUnsupported,
  PROMPT_CACHE_LIMIT: promptUnsupported,
  IMAGE_INPUT_UNSUPPORTED_MODEL:
    '선택한 모델은 이미지 입력을 지원하지 않아요. 본문 모델을 바꿔 주세요.',
  IMAGE_INPUT_UNSUPPORTED_PROTOCOL:
    '선택한 프로바이더로는 이미지를 전달할 수 없어요. 본문 모델의 프로바이더를 바꿔 주세요.',
  IMAGE_INPUT_UNAVAILABLE:
    '참고 이미지를 불러오지 못했어요. 저장된 이미지와 연결 상태를 확인해 주세요.',
  IMAGE_REQUEST_TOO_LARGE:
    '이미지를 포함한 요청 용량이 너무 커요. 첨부 수나 이미지 크기를 줄여 주세요.',
  RISU_NATIVE_REQUEST_IMAGE_IDENTITY:
    'Risu 스크립트가 이미지와 원래 요청의 연결을 바꿨어요. 이미지가 있는 사용자 메시지의 id와 역할을 유지하도록 스크립트를 확인해 주세요.',
} as const satisfies Record<Exclude<ContextFailureCode, ModelRequiredCode>, string>;

const legacyContextFailures: Readonly<Record<string, ContextFailureCode>> = {
  'Server stopped; explicit retry required': 'CONTEXT_CANCELLED',
};

export function knownContextError(stored: string): string | undefined {
  const code = Object.hasOwn(legacyContextFailures, stored)
    ? legacyContextFailures[stored]
    : asContextFailureCode(stored);
  if (!code) return undefined;
  const role = MODEL_REQUIRED_PATTERN.exec(code)?.[1];
  return role
    ? appErrorMessages.MODEL_REQUIRED({ role })
    : contextFailures[code as Exclude<ContextFailureCode, ModelRequiredCode>];
}
