import type { ProviderRejection } from '../../../core/provider-rejection.js';
import { providerFailureKey } from '../providers/provider-failure.js';
import { rejectionMessage } from '../providers/provider-rejection.js';
import { auxiliaryErrorDiagnostic } from './auxiliary-error.js';
import { knownContextError } from './context-error.js';
import { mainJudgmentError } from './main-judgment-error.js';

export type ActivitySettingsTarget =
  | { scope: 'app'; tab: 'illustrations' | 'models' | 'connections'; label: string }
  | { scope: 'chat'; section: 'prompts' | 'images' | 'story'; label: string };

export type MainRunDiagnostic = {
  summary: string;
  action: string | null;
  code: string | null;
  providerDetail: string | null;
  settingsTarget: ActivitySettingsTarget | null;
};

const SAFETY_REFUSAL_PATTERN =
  /^(HELPER_RESPONSE_REFUSED(:|$)|SAFETY$|PROHIBITED_CONTENT$|BLOCKLIST$|SPII$|RECITATION$|ANTHROPIC_REFUSAL$)/u;

const MAIN_HTTP_DIAGNOSTICS: Record<
  string,
  { summary: string; action: string; settingsTarget?: ActivitySettingsTarget }
> = {
  HTTP_400: {
    summary: '프로바이더가 요청 형식을 받아들이지 않았어요.',
    action: '모델 ID와 생성 옵션, 프로바이더 연결 설정을 확인해 주세요.',
    settingsTarget: { scope: 'app', tab: 'models', label: '역할별 모델' },
  },
  HTTP_401: {
    summary: '프로바이더 인증에 실패했어요.',
    action: 'API 키와 인증 설정을 확인해 주세요.',
    settingsTarget: { scope: 'app', tab: 'connections', label: '프로바이더 설정' },
  },
  HTTP_403: {
    summary: '이 모델이나 연결에 대한 접근 권한이 없어요.',
    action: '프로바이더 권한과 모델 접근 설정을 확인해 주세요.',
    settingsTarget: { scope: 'app', tab: 'connections', label: '프로바이더 설정' },
  },
  HTTP_404: {
    summary: '프로바이더에서 요청한 모델이나 경로를 찾지 못했어요.',
    action: '연결 주소와 모델 ID를 확인해 주세요.',
    settingsTarget: { scope: 'app', tab: 'models', label: '역할별 모델' },
  },
  HTTP_422: {
    summary: '프로바이더가 요청 매개변수를 거부했어요.',
    action: '모델 프리셋의 생성 옵션을 기본값으로 돌리거나 조정해 주세요.',
    settingsTarget: { scope: 'app', tab: 'models', label: '역할별 모델' },
  },
  HTTP_429: {
    summary: '프로바이더 요청 제한 또는 할당량 한도에 걸렸어요.',
    action: '프로바이더 사용량과 할당량을 확인한 뒤 잠시 후 다시 시도해 주세요.',
    settingsTarget: { scope: 'app', tab: 'connections', label: '프로바이더 설정' },
  },
  HTTP_500: {
    summary: '프로바이더 서버에서 일시적인 오류가 발생했어요.',
    action: '잠시 후 다시 시도해 주세요.',
  },
  HTTP_502: {
    summary: '프로바이더 게이트웨이 응답 오류가 발생했어요.',
    action: '잠시 후 다시 시도해 주세요.',
  },
  HTTP_503: {
    summary: '프로바이더 서버가 일시적으로 요청을 처리할 수 없어요.',
    action: '프로바이더 상태를 확인한 뒤 잠시 후 다시 시도해 주세요.',
  },
  HTTP_504: {
    summary: '프로바이더 서버 응답이 지연돼 시간 초과됐어요.',
    action: '요청이 이미 실행됐을 수 있으니 결과를 확인한 뒤 다시 시도해 주세요.',
  },
  TIMEOUT: {
    summary: '제한 시간 안에 응답을 완료하지 못했어요.',
    action: '연결 상태와 작업 제한 시간을 확인해 주세요.',
  },
  PROVIDER_UNCERTAIN: {
    summary: '모델 응답이 중간에 끊겼어요.',
    action: '요청이 이미 실행됐을 수 있으니 원고와 호출 기록을 확인해 주세요.',
  },
};

export function isErrorCodeLike(value: string): boolean {
  return /^[A-Z][A-Z0-9_-]{2,}(?::[A-Za-z0-9_-]+)*$/u.test(value);
}

export function auxiliarySettingsTarget(code: string | null): ActivitySettingsTarget | null {
  if (!code) return null;
  if (
    code.startsWith('MODEL_REQUIRED:') ||
    code === 'JUDGMENT_CONNECTION_UNAVAILABLE' ||
    code === 'JUDGMENT_CONNECTION_INVALID' ||
    code === 'JUDGMENT_HTTP_400' ||
    code === 'JUDGMENT_HTTP_404' ||
    code === 'JUDGMENT_HTTP_422' ||
    code.includes('BATCH_INLINE_TOO_LARGE') ||
    code.includes('OPENAI_BATCH_INPUT_TOO_LARGE') ||
    code.includes('VERTEX_DEFERRED_TOO_LARGE') ||
    code.includes('BATCH_EXECUTION_UNSUPPORTED_PROTOCOL') ||
    code.includes('BATCH_EXECUTION_UNAVAILABLE') ||
    code.includes('VERTEX_DEFERRED_PROTOCOL_REQUIRED')
  ) {
    return { scope: 'app', tab: 'models', label: '역할별 모델' };
  }
  if (
    code === 'CONNECTION_NOT_AUTHORIZED' ||
    code.includes('VERTEX_DEFERRED_GLOBAL_LOCATION_REQUIRED') ||
    code.includes('VERTEX_INTERACTIONS_LOCATION_UNSUPPORTED') ||
    code.includes('HTTP_401') ||
    code.includes('HTTP_403') ||
    code.includes('CREDENTIAL') ||
    code.includes('HTTP_429')
  ) {
    return { scope: 'app', tab: 'connections', label: '프로바이더 설정' };
  }
  if (code === 'PROMPT_UNKNOWN_SLOT' || code === 'AUTO_TRANSLATION_PREPARE_FAILED') {
    return { scope: 'chat', section: 'prompts', label: '생성 설정' };
  }
  return null;
}

export function resolveMainRunDiagnostic({
  status,
  error,
  executionUncertain = false,
  rejection,
}: {
  status: string;
  error?: string | null;
  executionUncertain?: boolean;
  rejection?: ProviderRejection;
}): MainRunDiagnostic | null {
  const rawError = typeof error === 'string' && error.trim() ? error.trim() : null;

  if (status === 'cancelled' && (!rawError || rawError === 'Run cancelled')) {
    return {
      summary: '본문 생성이 취소됐어요.',
      action: null,
      code: null,
      providerDetail: null,
      settingsTarget: null,
    };
  }
  if (status === 'refused' && !rawError) {
    return {
      summary: '모델이 이 요청의 본문 생성을 거절했어요.',
      action: '요청 문구, 프롬프트 또는 본문 모델을 바꾼 뒤 다시 시도해 주세요.',
      code: null,
      providerDetail: null,
      settingsTarget: { scope: 'app', tab: 'models', label: '역할별 모델' },
    };
  }
  if (!rawError) {
    if (status === 'interrupted' || executionUncertain) {
      return {
        summary: '연결이 끊겨 작업이 중단됐어요.',
        action: '실행 기록에서 부분 응답과 호출 내역을 확인한 뒤 필요하면 다시 요청해 주세요.',
        code: null,
        providerDetail: null,
        settingsTarget: null,
      };
    }
    if (status === 'partial') {
      return {
        summary: '본문 응답이 끝까지 생성되지 않고 중간에 멈췄어요.',
        action: '실행 기록에서 보관된 부분 응답을 확인하거나 다시 요청할 수 있어요.',
        code: null,
        providerDetail: null,
        settingsTarget: null,
      };
    }
    if (status === 'failed') {
      return {
        summary: '본문 생성을 완료하지 못했어요.',
        action: '실행 기록과 프로바이더 연결 상태를 확인해 주세요.',
        code: null,
        providerDetail: null,
        settingsTarget: null,
      };
    }
    return null;
  }

  if (rawError === 'EMPTY_COMPLETION') {
    return {
      summary: '모델이 비어 있는 응답을 반환했어요.',
      action: '프롬프트나 모델 설정을 확인한 뒤 다시 시도해 주세요.',
      code: rawError,
      providerDetail: rejection?.message ?? null,
      settingsTarget: { scope: 'app', tab: 'models', label: '역할별 모델' },
    };
  }

  if (rawError === 'POSTPROCESS_EMPTY_OUTPUT') {
    return {
      summary: '모델 응답이 카드 출력 처리 또는 이야기 UI 정리 뒤 비어 있어 반영하지 못했어요.',
      action: '작업 기록에서 원본 응답을 확인할 수 있어요.',
      code: rawError,
      providerDetail: rejection?.message ?? null,
      settingsTarget: null,
    };
  }

  if (rawError === 'STORY_UI_STALE_SOURCE') {
    return {
      summary: '이야기 화면이 있는 장면이 바뀌었어요.',
      action: '최신 장면을 확인한 뒤 다시 시도해 주세요.',
      code: rawError,
      providerDetail: rejection?.message ?? null,
      settingsTarget: null,
    };
  }

  if (rawError === 'UNSUPPORTED_OPTIONS' || rawError.includes('UNSUPPORTED_OPTIONS')) {
    return {
      summary: rejection ? rejectionMessage(rejection) : '모델이 요청 옵션을 지원하지 않아요.',
      action: '역할별 모델에서 생성 옵션을 기본값으로 돌리거나 다른 모델을 선택해 주세요.',
      code: isErrorCodeLike(rawError) ? rawError : 'UNSUPPORTED_OPTIONS',
      providerDetail: rejection?.message ?? null,
      settingsTarget: { scope: 'app', tab: 'models', label: '역할별 모델' },
    };
  }

  if (rawError === 'INTERNAL_FAULT' || rawError.includes('INTERNAL_FAULT')) {
    return {
      summary: '앱 내부 오류로 응답을 만들지 못했어요.',
      action: '다시 시도해도 같으면 서버 로그를 확인해 주세요.',
      code: isErrorCodeLike(rawError) ? rawError : 'INTERNAL_FAULT',
      providerDetail: rejection?.message ?? null,
      settingsTarget: null,
    };
  }

  if (rawError === 'PROMPT_UNKNOWN_SLOT' || rawError.includes('PROMPT_UNKNOWN_SLOT')) {
    return {
      summary: '프롬프트에 사용할 수 없는 항목이 있어요.',
      action: '채팅 설정의 생성 설정에서 프롬프트 슬롯 구성을 확인해 주세요.',
      code: isErrorCodeLike(rawError) ? rawError : 'PROMPT_UNKNOWN_SLOT',
      providerDetail: rejection?.message ?? null,
      settingsTarget: { scope: 'chat', section: 'prompts', label: '생성 설정' },
    };
  }

  if (SAFETY_REFUSAL_PATTERN.test(rawError)) {
    const code = isErrorCodeLike(rawError) ? rawError : 'HELPER_RESPONSE_REFUSED';
    return {
      summary:
        '프로바이더가 응답을 거절했어요. 요청이나 다루는 자료가 프로바이더의 안전 정책에 걸렸을 수 있어요.',
      action: '요청 문구, 프롬프트 또는 본문 모델을 바꾼 뒤 다시 시도해 주세요.',
      code,
      providerDetail: rejection?.message ?? (isErrorCodeLike(rawError) ? null : rawError),
      settingsTarget: { scope: 'app', tab: 'models', label: '역할별 모델' },
    };
  }

  const judgment = mainJudgmentError(rawError);
  if (judgment) {
    return {
      summary: judgment,
      action:
        rawError === 'MAIN_JUDGMENT_CALL_BUDGET'
          ? '채팅 설정의 생성 설정에서 최대 호출 횟수를 늘려 주세요.'
          : rawError === 'MAIN_RESPONSE_REFUSED'
            ? '요청 문구, 프롬프트 또는 본문 모델을 바꾼 뒤 다시 시도해 주세요.'
            : null,
      code: isErrorCodeLike(rawError) ? rawError : null,
      providerDetail: rejection?.message ?? null,
      settingsTarget:
        rawError === 'MAIN_JUDGMENT_CALL_BUDGET'
          ? { scope: 'chat', section: 'prompts', label: '생성 설정' }
          : rawError === 'MAIN_RESPONSE_REFUSED'
            ? { scope: 'app', tab: 'models', label: '역할별 모델' }
            : auxiliarySettingsTarget(rawError),
    };
  }

  const contextMessage = knownContextError(rawError);
  if (contextMessage) {
    return {
      summary: contextMessage,
      action: null,
      code: isErrorCodeLike(rawError) ? rawError : null,
      providerDetail: rejection?.message ?? null,
      settingsTarget:
        rawError.startsWith('MODEL_REQUIRED:') ||
        rawError === 'CONTEXT_SUMMARY_MODEL_DISABLED' ||
        rawError === 'IMAGE_INPUT_UNSUPPORTED_MODEL'
          ? { scope: 'app', tab: 'models', label: '역할별 모델' }
          : rawError === 'CONNECTION_NOT_AUTHORIZED' ||
              rawError === 'IMAGE_INPUT_UNSUPPORTED_PROTOCOL'
            ? { scope: 'app', tab: 'connections', label: '프로바이더 설정' }
            : rawError.startsWith('PROMPT_')
              ? { scope: 'chat', section: 'prompts', label: '생성 설정' }
              : rawError.startsWith('CONTEXT_')
                ? { scope: 'chat', section: 'story', label: '로어 컨텍스트' }
                : null,
    };
  }

  const httpMatch = MAIN_HTTP_DIAGNOSTICS[rawError];
  if (httpMatch) {
    return {
      summary: rejection ? rejectionMessage(rejection) : httpMatch.summary,
      action: httpMatch.action,
      code: rawError,
      providerDetail: rejection?.message ?? null,
      settingsTarget: httpMatch.settingsTarget ?? null,
    };
  }

  if (/^HTTP_5\d\d$/u.test(rawError)) {
    return {
      summary: '프로바이더 서버에서 일시적인 오류가 발생했어요.',
      action: '잠시 후 다시 시도해 주세요.',
      code: rawError,
      providerDetail: rejection?.message ?? null,
      settingsTarget: null,
    };
  }

  if (rawError.startsWith('TRANSPORT_ERROR') || rawError.startsWith('UND_ERR_SOCKET')) {
    return {
      summary: providerFailureKey(rawError),
      action: '연결 상태와 프로바이더 설정을 확인한 뒤 다시 시도해 주세요.',
      code: isErrorCodeLike(rawError) ? rawError : null,
      providerDetail: rejection?.message ?? null,
      settingsTarget: { scope: 'app', tab: 'connections', label: '프로바이더 설정' },
    };
  }

  const aux = auxiliaryErrorDiagnostic(rawError);
  if (aux.code) {
    return {
      summary: aux.summary,
      action: aux.action,
      code: aux.code,
      providerDetail: rejection?.message ?? null,
      settingsTarget: auxiliarySettingsTarget(aux.code),
    };
  }

  if (rawError === 'Model call budget exhausted') {
    return {
      summary: '작업의 모델 호출 한도에 도달했어요.',
      action: '채팅 설정의 생성 설정에서 최대 호출 횟수를 확인해 주세요.',
      code: null,
      providerDetail: rejection?.message ?? null,
      settingsTarget: { scope: 'chat', section: 'prompts', label: '생성 설정' },
    };
  }

  if (rawError === 'TOOL_RESULT_MISMATCH' || rawError === 'ANTHROPIC_CONTINUATION_MISMATCH') {
    return {
      summary: '모델 도구 호출 흐름이 맞지 않아 응답을 이어가지 못했어요.',
      action: '다시 시도해 주세요.',
      code: rawError,
      providerDetail: rejection?.message ?? null,
      settingsTarget: null,
    };
  }

  if (rawError === 'Scripted generation failed') {
    return {
      summary: '작품 스크립트 실행 중 오류가 발생해 본문을 생성하지 못했어요.',
      action: '작업 기록에서 오류 상세를 확인해 주세요.',
      code: null,
      providerDetail: rejection?.message ?? null,
      settingsTarget: null,
    };
  }

  if (rawError === 'Provider execution ended') {
    return {
      summary: '프로바이더 응답이 완료되지 않고 종료됐어요.',
      action: '실행 기록과 연결 상태를 확인한 뒤 다시 시도해 주세요.',
      code: null,
      providerDetail: rejection?.message ?? null,
      settingsTarget: null,
    };
  }

  return {
    summary: rejection ? rejectionMessage(rejection) : '본문 생성 중 오류가 발생했어요.',
    action: '실행 기록에서 호출 상세와 연결 상태를 확인해 주세요.',
    code: isErrorCodeLike(rawError) ? rawError : null,
    providerDetail: rejection?.message ?? (isErrorCodeLike(rawError) ? null : rawError),
    settingsTarget: null,
  };
}
