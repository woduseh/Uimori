type AuxiliaryErrorDiagnostic = {
  code: string | null;
  summary: string;
  action: string;
};

const diagnostics = new Map<string, { summary: string; action: string; details: string }>();
const define = (codes: string[], summary: string, action: string, details: string) => {
  for (const code of codes) diagnostics.set(code, { summary, action, details });
};

define(
  ['PROMPT_UNKNOWN_SLOT'],
  '번역 프롬프트에 필요한 입력 슬롯을 찾지 못했어요.',
  '프롬프트를 확인해 주세요.',
  '번역 프롬프트에 필요한 입력 슬롯을 찾지 못했어요. 프롬프트를 확인해 주세요.'
);
define(
  [
    'JEV_CREDENTIAL_REQUIRED',
    'JEV_HTTP_401',
    'JEV_HTTP_403',
    'JUDGMENT_CREDENTIAL_REQUIRED',
    'JUDGMENT_HTTP_401',
    'JUDGMENT_HTTP_403',
  ],
  '판단 연결을 사용할 수 없어요.',
  'API 키와 연결 설정을 확인해 주세요.',
  '판단 연결을 사용할 수 없어요. API 키와 연결 설정을 확인해 주세요.'
);
define(
  ['JUDGMENT_CONNECTION_UNAVAILABLE', 'JUDGMENT_CONNECTION_INVALID'],
  '저장한 판단 연결을 사용할 수 없어요.',
  '역할별 모델에서 다른 연결을 선택해 주세요.',
  '저장한 판단 연결을 사용할 수 없어요. 역할별 모델에서 다른 연결을 선택해 주세요.'
);
define(
  ['JEV_INPUT_BUDGET', 'JUDGMENT_INPUT_BUDGET'],
  '판단 입력이 허용된 토큰 한도를 초과했어요.',
  '출력 길이 설정을 확인해 주세요.',
  '판단 입력이 허용된 토큰 한도를 초과했어요. 출력 길이 설정을 확인해 주세요.'
);
define(
  ['JEV_RESPONSE_INVALID', 'JUDGMENT_RESPONSE_INVALID', 'JUDGMENT_RESPONSE_LIMIT'],
  '판단 결과 형식이 예상과 달랐어요.',
  '다시 요청해 주세요.',
  '판단 결과 형식이 예상과 달랐어요. 다시 요청해 주세요.'
);
define(
  ['JEV_EXECUTION_FAILED', 'JEV_TIMEOUT', 'JEV_HTTP_429', 'JUDGMENT_EXECUTION_FAILED'],
  '판단을 완료하지 못했어요.',
  '작업 상세와 연결을 확인해 주세요.',
  '판단을 완료하지 못했어요. 작업 상세와 연결을 확인해 주세요.'
);
define(
  [
    'AUXILIARY_PROVIDER_HTTP_401',
    'AUXILIARY_PROVIDER_HTTP_403',
    'AUXILIARY_PROVIDER_CREDENTIAL_UNAVAILABLE',
    'CONNECTION_NOT_AUTHORIZED',
  ],
  '모델 연결의 인증 또는 사용 권한을 확인하지 못했어요.',
  '모델 설정에서 연결 활성화, 인증 정보와 모델 접근 권한을 확인해 주세요.',
  '모델 연결의 인증 또는 사용 권한을 확인하지 못했어요. 모델 설정에서 연결 활성화, 인증 정보와 모델 접근 권한을 확인해 주세요.'
);
define(
  [
    'AUXILIARY_PROVIDER_HTTP_400',
    'AUXILIARY_PROVIDER_HTTP_404',
    'AUXILIARY_PROVIDER_HTTP_422',
    'JUDGMENT_HTTP_400',
    'JUDGMENT_HTTP_404',
    'JUDGMENT_HTTP_422',
  ],
  '프로바이더가 모델 요청을 받아들이지 않았어요.',
  '연결 주소, 모델 ID와 해당 모델이 지원하는 요청 설정을 확인해 주세요.',
  '프로바이더가 모델 요청을 받아들이지 않았어요. 연결 주소, 모델 ID와 해당 모델이 지원하는 요청 설정을 확인해 주세요.'
);
define(
  ['AUXILIARY_PROVIDER_HTTP_429', 'JUDGMENT_HTTP_429'],
  '프로바이더의 요청 제한 또는 할당량 제한에 걸렸어요.',
  '프로바이더의 사용량과 할당량을 확인하고 잠시 후 다시 시도해 주세요.',
  '프로바이더의 요청 제한 또는 할당량 제한에 걸렸어요. 프로바이더의 사용량과 할당량을 확인하고 잠시 후 다시 시도해 주세요.'
);
define(
  [
    'AUXILIARY_PROVIDER_HTTP_500',
    'AUXILIARY_PROVIDER_HTTP_502',
    'AUXILIARY_PROVIDER_HTTP_503',
    'AUXILIARY_PROVIDER_HTTP_504',
    'JUDGMENT_HTTP_500',
    'JUDGMENT_HTTP_502',
    'JUDGMENT_HTTP_503',
    'JUDGMENT_HTTP_504',
  ],
  '프로바이더 서버에서 요청을 처리하지 못했어요.',
  '프로바이더 상태를 확인해 주세요. 요청이 이미 실행됐을 수 있으니 확인한 뒤 다시 시도해 주세요.',
  '프로바이더 서버에서 요청을 처리하지 못했어요. 프로바이더 상태를 확인해 주세요. 요청이 이미 실행됐을 수 있으니 확인한 뒤 다시 시도해 주세요.'
);
define(
  [
    'AUXILIARY_PROVIDER_TIMEOUT',
    'AUXILIARY_PROVIDER_UND_ERR_HEADERS_TIMEOUT',
    'AUXILIARY_PROVIDER_UND_ERR_BODY_TIMEOUT',
    'AUXILIARY_PROVIDER_UND_ERR_CONNECT_TIMEOUT',
    'JUDGMENT_TIMEOUT',
  ],
  '제한 시간 안에 모델 응답을 완료하지 못했어요.',
  '연결 상태와 작업 제한 시간을 확인해 주세요. 요청이 이미 실행됐을 수 있으니 확인한 뒤 다시 시도해 주세요.',
  '제한 시간 안에 모델 응답을 완료하지 못했어요. 연결 상태와 작업 제한 시간을 확인해 주세요. 요청이 이미 실행됐을 수 있으니 확인한 뒤 다시 시도해 주세요.'
);
define(
  ['AUXILIARY_PROVIDER_INPUT_CONTEXT_LIMIT_EXCEEDED', 'AUXILIARY_PROVIDER_CONTEXT_WINDOW_EXCEEDED'],
  '요청이 모델의 입력 한도를 초과했어요.',
  '입력 한도가 더 큰 모델을 선택하거나 요청에 포함할 참고 자료를 줄여 주세요.',
  '요청이 모델의 입력 한도를 초과했어요. 입력 한도가 더 큰 모델을 선택하거나 요청에 포함할 참고 자료를 줄여 주세요.'
);
define(
  ['AUXILIARY_PROVIDER_PARTIAL'],
  '모델 응답을 끝까지 받지 못했어요.',
  '중단된 지점까지 보관된 내용이 있으면 ‘이어서 번역’으로 마무리하거나, 작업 상세에서 중단 원인을 확인한 뒤 처음부터 다시 시도할 수 있어요.',
  '모델 응답을 끝까지 받지 못했어요. 중단된 지점까지 보관된 내용이 있으면 ‘이어서 번역’으로 마무리하거나, 작업 상세에서 중단 원인을 확인한 뒤 처음부터 다시 시도할 수 있어요.'
);
define(
  [
    'AUXILIARY_PROVIDER_TRANSPORT_ERROR',
    'AUXILIARY_PROVIDER_UND_ERR_SOCKET',
    'AUXILIARY_PROVIDER_UNEXPECTED_EOF',
  ],
  '모델 응답이 중간에 끝났거나 연결이 끊겼어요.',
  '연결 상태와 출력 토큰 한도를 확인해 주세요. 요청이 이미 실행됐을 수 있으니 확인한 뒤 다시 시도해 주세요.',
  '모델 응답이 중간에 끝났거나 연결이 끊겼어요. 연결 상태와 출력 토큰 한도를 확인해 주세요. 요청이 이미 실행됐을 수 있으니 확인한 뒤 다시 시도해 주세요.'
);
define(
  ['TRANSLATION_REFUSAL_CHECK_FAILED'],
  '번역 거절 여부를 판단하지 못했어요.',
  '연결을 확인해 주세요.',
  '번역 거절 여부를 판단하지 못했어요. 연결을 확인해 주세요.'
);
define(
  ['TRANSLATION_REFUSAL_UNCERTAIN'],
  '번역 거절 여부를 판단하지 못했어요.',
  '응답을 확인해 주세요.',
  '번역 거절 여부를 판단하지 못했어요. 응답을 확인해 주세요.'
);
define(
  ['TRANSLATION_REFUSAL_RETRIES_EXHAUSTED'],
  '번역이 거절된 것으로 판단했어요.',
  '모델과 프롬프트를 확인해 주세요.',
  '번역이 거절된 것으로 판단했어요. 모델과 프롬프트를 확인해 주세요.'
);
define(
  ['AUXILIARY_PROVIDER_REFUSED'],
  '모델이 요청을 거절했어요.',
  '모델이나 프롬프트를 변경한 뒤 수동으로 다시 요청할 수 있어요.',
  '모델이 요청을 거절했어요. 모델이나 프롬프트를 변경한 뒤 수동으로 다시 요청할 수 있어요.'
);
define(
  [
    'AUXILIARY_PROVIDER_EMPTY_COMPLETION',
    'AUXILIARY_PROVIDER_EMPTY_RESPONSE',
    'AUXILIARY_PROVIDER_EMPTY',
  ],
  '모델이 사용할 수 있는 내용을 반환하지 않았어요.',
  '해당 작업의 프롬프트와 모델 설정을 확인해 주세요.',
  '모델이 사용할 수 있는 내용을 반환하지 않았어요. 해당 작업의 프롬프트와 모델 설정을 확인해 주세요.'
);
define(
  ['OUTPUT_SCHEMA_INVALID'],
  '모델 응답이 해당 작업의 출력 형식을 충족하지 못했어요.',
  '프롬프트와 모델 설정을 확인해 주세요.',
  '모델 응답이 해당 작업의 출력 형식을 충족하지 못했어요. 해당 작업의 프롬프트와 모델 설정을 확인한 뒤 다시 시도해 주세요.'
);
define(
  ['OUTPUT_STORY_UI_INVALID'],
  '번역 결과에서 이야기 화면을 복원하지 못했어요.',
  '번역을 다시 시도하거나 원문을 확인해 주세요.',
  '번역 결과에서 이야기 화면을 복원하지 못했어요. 번역을 다시 시도하거나 원문을 확인해 주세요.'
);
define(
  ['SOURCE_DEPENDENCY_MISMATCH'],
  '작업 결과가 가리키는 원문과 현재 작업의 원문이 일치하지 않아요.',
  '최신 원문을 확인한 뒤 새 작업을 요청해 주세요.',
  '작업 결과가 가리키는 원문과 현재 작업의 원문이 일치하지 않아요. 최신 원문을 확인한 뒤 새 작업을 요청해 주세요.'
);
define(
  ['AUXILIARY_CALL_BUDGET_EXHAUSTED'],
  '작업의 모델 호출 한도에 도달했어요.',
  '호출 한도를 확인해 주세요.',
  '작업의 모델 호출 한도에 도달했어요. 호출 한도를 확인해 주세요.'
);
define(
  ['TOOL_CONTEXT_BUDGET_EXHAUSTED'],
  '도구에서 읽은 참고 자료가 작업의 컨텍스트 한도에 도달했어요.',
  '필요한 참고 자료만 조회하도록 프롬프트의 도구 사용 지침을 확인해 주세요.',
  '도구에서 읽은 참고 자료가 작업의 컨텍스트 한도에 도달했어요. 필요한 참고 자료만 조회하도록 프롬프트의 도구 사용 지침을 확인해 주세요.'
);
define(
  ['TOOL_CORRECTION_EXHAUSTED'],
  '도구 조회 오류가 반복되어 작업을 중단했어요.',
  '참고 자료와 도구 사용 지침을 확인한 뒤 필요한 경우 새 작업을 요청해 주세요.',
  '도구 조회 오류가 반복되어 작업을 중단했어요. 참고 자료와 도구 사용 지침을 확인한 뒤 필요한 경우 새 작업을 요청해 주세요.'
);
define(
  ['AUTO_TRANSLATION_PREPARE_FAILED'],
  '자동 번역을 준비하지 못했어요.',
  '번역 모델 설정을 확인하고 직접 다시 요청해 주세요.',
  '자동 번역을 준비하지 못했어요. 번역 모델 설정을 확인하고 직접 다시 요청해 주세요.'
);
define(
  ['GEMINI_BATCH_INLINE_TOO_LARGE', 'AUXILIARY_PROVIDER_GEMINI_BATCH_INLINE_TOO_LARGE'],
  '요청 크기가 Gemini Batch 인라인 한도(20MB)를 넘었어요.',
  '참고 이미지나 컨텍스트 크기를 줄이거나 실시간 실행 모델로 전환해 주세요.',
  '요청 크기가 Gemini Batch 인라인 한도(20MB)를 넘었어요. 참고 이미지나 컨텍스트 크기를 줄이거나 실시간 실행 모델로 전환해 주세요.'
);
define(
  ['VERTEX_DEFERRED_TOO_LARGE', 'AUXILIARY_PROVIDER_VERTEX_DEFERRED_TOO_LARGE'],
  '요청 크기가 Vertex Deferred 비압축 한도(9.75MiB)를 넘었어요.',
  '참고 이미지나 컨텍스트 크기를 줄이거나 실시간 실행 모델로 전환해 주세요.',
  '요청 크기가 Vertex Deferred 비압축 한도(9.75MiB)를 넘었어요. 참고 이미지나 컨텍스트 크기를 줄이거나 실시간 실행 모델로 전환해 주세요.'
);
define(
  [
    'VERTEX_DEFERRED_GLOBAL_LOCATION_REQUIRED',
    'AUXILIARY_PROVIDER_VERTEX_DEFERRED_GLOBAL_LOCATION_REQUIRED',
  ],
  'Vertex Deferred 실행은 위치가 global인 연결에서만 사용할 수 있어요.',
  '프로바이더 설정에서 Vertex 연결 위치를 global로 바꾸거나 실시간 실행 모델로 전환해 주세요.',
  'Vertex Deferred 실행은 위치가 global인 연결에서만 사용할 수 있어요. 프로바이더 설정에서 Vertex 연결 위치를 global로 바꾸거나 실시간 실행 모델로 전환해 주세요.'
);
define(
  [
    'VERTEX_INTERACTIONS_LOCATION_UNSUPPORTED',
    'AUXILIARY_PROVIDER_VERTEX_INTERACTIONS_LOCATION_UNSUPPORTED',
  ],
  '현재 Vertex 연결 위치는 Interactions API를 지원하지 않아요.',
  '프로바이더 설정에서 Vertex 연결 위치를 global, us, eu 중 하나로 변경해 주세요.',
  '현재 Vertex 연결 위치는 Interactions API를 지원하지 않아요. 프로바이더 설정에서 Vertex 연결 위치를 global, us, eu 중 하나로 변경해 주세요.'
);
define(
  [
    'GEMINI_BATCH_EXPIRED',
    'ANTHROPIC_BATCH_EXPIRED',
    'VERTEX_DEFERRED_EXPIRED',
    'AUXILIARY_PROVIDER_GEMINI_BATCH_EXPIRED',
    'AUXILIARY_PROVIDER_ANTHROPIC_BATCH_EXPIRED',
    'AUXILIARY_PROVIDER_VERTEX_DEFERRED_EXPIRED',
  ],
  '프로바이더 비동기 처리 기한(24시간)이 지나 작업이 만료됐어요.',
  '다시 시도하거나 실시간 실행 모델로 전환해 주세요.',
  '프로바이더 비동기 처리 기한(24시간)이 지나 작업이 만료됐어요. 다시 시도하거나 실시간 실행 모델로 전환해 주세요.'
);
define(
  [
    'GEMINI_BATCH_ERRORED',
    'ANTHROPIC_BATCH_ERRORED',
    'VERTEX_DEFERRED_ERRORED',
    'VERTEX_DEFERRED_FAILED',
    'AUXILIARY_PROVIDER_GEMINI_BATCH_ERRORED',
    'AUXILIARY_PROVIDER_ANTHROPIC_BATCH_ERRORED',
    'AUXILIARY_PROVIDER_VERTEX_DEFERRED_ERRORED',
    'AUXILIARY_PROVIDER_VERTEX_DEFERRED_FAILED',
  ],
  '프로바이더 비동기 처리 중 오류가 발생했어요.',
  '오류 상세와 모델 설정, 프로바이더 할당량을 확인한 뒤 다시 시도해 주세요.',
  '프로바이더 비동기 처리 중 오류가 발생했어요. 오류 상세와 모델 설정, 프로바이더 할당량을 확인한 뒤 다시 시도해 주세요.'
);
define(
  [
    'GEMINI_BATCH_CREATE_UNCERTAIN',
    'ANTHROPIC_BATCH_CREATE_UNCERTAIN',
    'VERTEX_DEFERRED_CREATE_UNCERTAIN',
    'AUXILIARY_PROVIDER_GEMINI_BATCH_CREATE_UNCERTAIN',
    'AUXILIARY_PROVIDER_ANTHROPIC_BATCH_CREATE_UNCERTAIN',
    'AUXILIARY_PROVIDER_VERTEX_DEFERRED_CREATE_UNCERTAIN',
  ],
  '비동기 요청 접수 중 연결이 끊겨 중복 과금을 막기 위해 자동으로 다시 보내지 않았어요.',
  '프로바이더 콘솔과 호출 기록을 확인한 뒤 필요하면 직접 다시 시도해 주세요.',
  '비동기 요청 접수 중 연결이 끊겨 중복 과금을 막기 위해 자동으로 다시 보내지 않았어요. 프로바이더 콘솔과 호출 기록을 확인한 뒤 필요하면 직접 다시 시도해 주세요.'
);
define(
  [
    'GEMINI_BATCH_RECOVERY_MISMATCH',
    'ANTHROPIC_BATCH_RECOVERY_MISMATCH',
    'VERTEX_DEFERRED_RECOVERY_MISMATCH',
    'BATCH_RECOVERY_TOOL_MISMATCH',
    'AUXILIARY_PROVIDER_GEMINI_BATCH_RECOVERY_MISMATCH',
    'AUXILIARY_PROVIDER_ANTHROPIC_BATCH_RECOVERY_MISMATCH',
    'AUXILIARY_PROVIDER_VERTEX_DEFERRED_RECOVERY_MISMATCH',
  ],
  '재시작 전후 요청 내용이 달라 기존 비동기 작업을 이어받지 못했어요.',
  '중복 호출을 막기 위해 멈췄어요. 필요하면 새 작업으로 다시 시도해 주세요.',
  '재시작 전후 요청 내용이 달라 기존 비동기 작업을 이어받지 못했어요. 중복 호출을 막기 위해 멈췄어요. 필요하면 새 작업으로 다시 시도해 주세요.'
);
define(
  [
    'GEMINI_BATCH_INVALID_RESPONSE',
    'ANTHROPIC_BATCH_INVALID_RESPONSE',
    'VERTEX_DEFERRED_INVALID_RESPONSE',
    'GEMINI_BATCH_INVALID_RESULT',
    'ANTHROPIC_BATCH_INVALID_RESULT',
    'VERTEX_DEFERRED_INVALID_RESULT',
    'GEMINI_BATCH_RESULT_MISMATCH',
    'ANTHROPIC_BATCH_RESULT_MISMATCH',
    'VERTEX_DEFERRED_RESULT_MISMATCH',
    'AUXILIARY_PROVIDER_GEMINI_BATCH_INVALID_RESPONSE',
    'AUXILIARY_PROVIDER_ANTHROPIC_BATCH_INVALID_RESPONSE',
    'AUXILIARY_PROVIDER_VERTEX_DEFERRED_INVALID_RESPONSE',
    'AUXILIARY_PROVIDER_GEMINI_BATCH_INVALID_RESULT',
    'AUXILIARY_PROVIDER_ANTHROPIC_BATCH_INVALID_RESULT',
    'AUXILIARY_PROVIDER_VERTEX_DEFERRED_INVALID_RESULT',
    'AUXILIARY_PROVIDER_GEMINI_BATCH_RESULT_MISMATCH',
    'AUXILIARY_PROVIDER_ANTHROPIC_BATCH_RESULT_MISMATCH',
    'AUXILIARY_PROVIDER_VERTEX_DEFERRED_RESULT_MISMATCH',
  ],
  '프로바이더 비동기 응답 형식이 예상과 달랐어요.',
  '작업 상세와 호출 기록을 확인한 뒤 다시 시도해 주세요.',
  '프로바이더 비동기 응답 형식이 예상과 달랐어요. 작업 상세와 호출 기록을 확인한 뒤 다시 시도해 주세요.'
);
define(
  [
    'BATCH_EXECUTION_UNSUPPORTED_PROTOCOL',
    'BATCH_EXECUTION_UNAVAILABLE',
    'VERTEX_DEFERRED_PROTOCOL_REQUIRED',
    'AUXILIARY_PROVIDER_BATCH_EXECUTION_UNSUPPORTED_PROTOCOL',
    'AUXILIARY_PROVIDER_BATCH_EXECUTION_UNAVAILABLE',
    'AUXILIARY_PROVIDER_VERTEX_DEFERRED_PROTOCOL_REQUIRED',
  ],
  '현재 연결이나 실행 경로에서는 비동기 Batch 또는 Deferred 실행을 사용할 수 없어요.',
  '모델 설정에서 프로바이더와 실행 방식을 확인해 주세요.',
  '현재 연결이나 실행 경로에서는 비동기 Batch 또는 Deferred 실행을 사용할 수 없어요. 모델 설정에서 프로바이더와 실행 방식을 확인해 주세요.'
);
define(
  ['AUXILIARY_CANCELLED', 'JUDGMENT_CANCELLED'],
  '보조 작업이 취소됐어요.',
  '작업을 다시 시작할 수 있어요.',
  '보조 작업이 취소됐어요. 다시 실행하려면 다시 시도를 선택해 주세요.'
);
define(
  ['AUXILIARY_INCOMPLETE', 'AUXILIARY_EXECUTION_FAILED'],
  '보조 작업을 완료하지 못했어요.',
  '작업 상세와 연결을 확인해 주세요.',
  '보조 작업을 완료하지 못했어요. 작업 상세와 연결을 확인해 주세요.'
);

export function auxiliaryErrorDiagnostic(error: unknown): AuxiliaryErrorDiagnostic {
  const role =
    typeof error === 'string' ? /^MODEL_REQUIRED:(main|translation)$/.exec(error)?.[1] : undefined;
  if (role)
    return {
      code: error as string,
      summary: `${role === 'main' ? '본문' : '번역'} 모델이 지정되지 않았어요.`,
      action: `설정 > 역할별 모델에서 ${role === 'main' ? '본문' : '번역'} 모델을 선택하고 저장한 뒤 새 작업을 요청해 주세요.`,
    };
  const diagnostic = typeof error === 'string' ? diagnostics.get(error) : undefined;
  if (diagnostic)
    return { code: error as string, summary: diagnostic.summary, action: diagnostic.action };
  return {
    code: null,
    summary: '보조 작업을 완료하지 못했어요.',
    action: '작업 상세와 연결을 확인해 주세요.',
  };
}

export function auxiliaryErrorMessage(error: unknown): string {
  const role =
    typeof error === 'string' ? /^MODEL_REQUIRED:(main|translation)$/.exec(error)?.[1] : undefined;
  if (role)
    return `${role === 'main' ? '본문' : '번역'} 모델이 지정되지 않았어요. 설정 > 역할별 모델을 확인해 주세요.`;
  const diagnostic = typeof error === 'string' ? diagnostics.get(error) : undefined;
  return diagnostic?.details ?? '보조 작업을 완료하지 못했어요. 작업 상세와 연결을 확인해 주세요.';
}
