import type { IllustrationDiagnostic } from '../../../core/illustration.js';
import type { ProviderRejection } from '../../../core/provider-rejection.js';
import type { ReaderActivitySummary } from '../../../core/types.js';
import { auxiliaryErrorDiagnostic } from '../story/auxiliary-error.js';
import { knownContextError } from '../story/context-error.js';
import {
  illustrationErrorMessage,
  illustrationGeneratorLabels,
} from '../illustration/illustration-labels.js';
import { mainJudgmentError } from '../story/main-judgment-error.js';
import { providerFailureKey } from '../providers/provider-failure.js';
import { rejectionMessage } from '../providers/provider-rejection.js';

export type ActivityNoticeKind =
  | 'main'
  | 'translation'
  | 'image'
  | 'status'
  | 'illustration'
  | 'request';

export type ActivitySettingsTarget =
  | { scope: 'app'; tab: 'illustrations' | 'models' | 'connections'; label: string }
  | { scope: 'chat'; section: 'prompts' | 'images' | 'story'; label: string };

export type ActivityDiagnostic = {
  summary: string;
  action: string | null;
  code: string | null;
  providerDetail: string | null;
  nodeErrors: { nodeId: string; classType: string; messages: string[] }[];
  settingsTarget: ActivitySettingsTarget | null;
};

const ILLUSTRATION_STAGE_LABELS: Record<string, string> = {
  plan: '장면 선택 단계',
  'content-check': '사전 판단 단계',
  prompt: '프롬프트 작성 단계',
  generate: '이미지 생성 단계',
  store: '이미지 저장 단계',
  placement: '번역 위치 연결 단계',
  reconcile: '결과 확인 단계',
};

const STATUS_BADGE_LABELS: Record<string, string> = {
  sending: '전송 중',
  accepted: '접수됨',
  queued: '대기 중',
  running: '진행 중',
  completed: '완료',
  cancelled: '취소됨',
  refused: '거절됨',
  interrupted: '중단됨',
  partial: '부분 결과',
  stale: '자료 변경',
  uncertain: '확인 중',
  failed: '실패',
};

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

export function activityStatusBadgeLabel(status: string): string {
  return STATUS_BADGE_LABELS[status] ?? '확인 필요';
}

export function activityTaskTitle(
  kind: ActivityNoticeKind,
  summary?: ReaderActivitySummary
): string {
  if (kind === 'main') return '본문 생성';
  if (kind === 'request') return '장면 생성 요청';
  if (kind === 'translation') return '한국어 번역';
  if (kind === 'image') {
    if (summary?.imageMode === 'translation') return '번역 이미지 배치';
    if (summary?.imageMode === 'original') return '원문 이미지 배치';
    return '이미지 배치';
  }
  if (kind === 'illustration') {
    if (summary?.illustrationTask === 'plan') return '삽화 장면 선택';
    if (summary?.illustrationTask === 'render') return '삽화 그림 생성';
    if (summary?.illustrationTask === 'placement') return '삽화 위치 연결';
    return '삽화 생성';
  }
  return '보조 작업';
}

export function activityStageLabel(kind: ActivityNoticeKind, stage?: string | null): string | null {
  if (!stage) return null;
  if (kind === 'illustration') return ILLUSTRATION_STAGE_LABELS[stage] ?? null;
  return null;
}

export function activityGeneratorLabel(
  generator?: ReaderActivitySummary['generator']
): string | null {
  if (!generator) return null;
  return illustrationGeneratorLabels[generator] ?? null;
}

function isErrorCodeLike(value: string): boolean {
  return /^[A-Z][A-Z0-9_:-]{2,}$/u.test(value);
}

function illustrationSettingsTarget(code: string | null): ActivitySettingsTarget | null {
  if (!code) return null;
  if (code.startsWith('NOVELAI_') || code.startsWith('COMFYUI_')) {
    return { scope: 'app', tab: 'illustrations', label: '삽화 설정' };
  }
  if (
    code === 'CODEX_LOGIN_REQUIRED' ||
    code === 'CODEX_DISABLED' ||
    code === 'CODEX_NOT_INSTALLED' ||
    code === 'CODEX_VERSION_UNSUPPORTED' ||
    code === 'CODEX_INVALID_CONNECTION' ||
    code === 'CONNECTION_NOT_AUTHORIZED'
  ) {
    return { scope: 'app', tab: 'connections', label: '프로바이더 설정' };
  }
  if (
    code.startsWith('MODEL_UNAVAILABLE:') ||
    code.startsWith('MODEL_REQUIRED:') ||
    code.startsWith('ILLUSTRATION_PROMPT_')
  ) {
    return { scope: 'app', tab: 'illustrations', label: '삽화 설정' };
  }
  if (code === 'ILLUSTRATION_PROMPT_CALL_BUDGET_EXHAUSTED') {
    return { scope: 'chat', section: 'prompts', label: '생성 설정' };
  }
  return null;
}

function illustrationActionHint(
  code: string | null,
  diagnostic?: IllustrationDiagnostic | null
): string | null {
  if (!code) return null;
  if (code === 'NOVELAI_ANLAS_INSUFFICIENT') {
    return '삽화 설정에서 무료 조건의 해상도와 스텝으로 낮추거나 Anlas 잔액을 확인해 주세요.';
  }
  if (code === 'NOVELAI_UNAUTHORIZED') {
    return '삽화 설정에서 NovelAI Persistent API 토큰을 다시 확인해 주세요.';
  }
  if (code === 'NOVELAI_REQUEST_REJECTED') {
    return '삽화 설정에서 모델 ID, 해상도, 참조 설정 조합을 확인해 주세요.';
  }
  if (code === 'NOVELAI_BUSY') {
    return '이전 생성이 끝난 뒤 다시 요청해 주세요.';
  }
  if (code === 'COMFYUI_UNREACHABLE') {
    return '삽화 설정에서 ComfyUI 주소와 서버 실행 상태를 점검해 주세요.';
  }
  if (code === 'COMFYUI_PROMPT_REJECTED') {
    return '아래 노드 오류를 확인해 워크플로 JSON이나 모델 파일 이름을 맞춰 주세요.';
  }
  if (code === 'COMFYUI_TIMEOUT' && diagnostic?.comfyui?.promptId) {
    return '원격 생성이 끝났다면 결과 확인으로 새 비용 없이 이미지를 가져올 수 있어요.';
  }
  if (code === 'ILLUSTRATION_CODEX_CONTENT_BLOCKED') {
    return '이 장면은 Codex 정책으로 차단됐어요. 다른 생성기 프리셋으로 다시 그릴 수 있어요.';
  }
  if (code === 'ILLUSTRATION_PROMPT_TIMEOUT') {
    return '프롬프트 모델 응답이 지연됐어요. 연결 상태를 확인한 뒤 다시 요청해 주세요.';
  }
  if (
    code === 'ILLUSTRATION_PROMPT_INPUT_CONTEXT_LIMIT_EXCEEDED' ||
    code === 'INPUT_CONTEXT_LIMIT_EXCEEDED'
  ) {
    return '삽화 프롬프트 지침을 줄이거나 입력 한도가 더 큰 프롬프트 모델을 선택해 주세요.';
  }
  if (code === 'ILLUSTRATION_INTERRUPTED') {
    return '자동으로 재실행하지 않아요. 필요하면 아래에서 직접 다시 요청해 주세요.';
  }
  if (code.startsWith('MODEL_UNAVAILABLE:') || code === 'CONNECTION_NOT_AUTHORIZED') {
    return '삽화 설정에서 연결 활성화 상태와 모델 프리셋을 확인해 주세요.';
  }
  return null;
}

function extractIllustrationProviderDetail(
  diagnostic?: IllustrationDiagnostic | null,
  summaryErrorDetail?: string
): {
  providerDetail: string | null;
  nodeErrors: { nodeId: string; classType: string; messages: string[] }[];
} {
  const nodeErrors = diagnostic?.comfyui?.nodeErrors ?? [];
  const parts: string[] = [];
  if (diagnostic?.novelai?.message) {
    const prefix = diagnostic.novelai.httpStatus ? `HTTP ${diagnostic.novelai.httpStatus}: ` : '';
    parts.push(`${prefix}${diagnostic.novelai.message}`);
  } else if (diagnostic?.novelai?.httpStatus && diagnostic.novelai.httpStatus >= 400) {
    parts.push(`NovelAI HTTP ${diagnostic.novelai.httpStatus}`);
  }
  if (diagnostic?.codex?.unavailableReason) {
    parts.push(diagnostic.codex.unavailableReason);
  }
  if (diagnostic?.codex?.usageLimit) {
    const resets = diagnostic.codex.usageLimit.resetsAt
      ? ` (해제 시각 ${new Date(diagnostic.codex.usageLimit.resetsAt * 1000).toLocaleString('ko-KR')})`
      : '';
    parts.push(`사용량 제한: ${diagnostic.codex.usageLimit.limitId}${resets}`);
  }
  if (
    diagnostic?.comfyui?.httpStatus &&
    diagnostic.comfyui.httpStatus >= 400 &&
    !nodeErrors.length
  ) {
    parts.push(`ComfyUI HTTP ${diagnostic.comfyui.httpStatus}`);
  }
  if (diagnostic?.comfyui?.statusMessages?.length) {
    parts.push(diagnostic.comfyui.statusMessages.join(' / '));
  }
  if (diagnostic?.refusalReason) {
    parts.push(`거절 사유: ${diagnostic.refusalReason}`);
  }
  if (diagnostic?.contentCheck?.status === 'blocked') {
    parts.push(
      diagnostic.contentCheck.code
        ? `사전 판단에서 차단됨 (${diagnostic.contentCheck.code})`
        : '사전 판단에서 차단됨'
    );
  }
  if (!parts.length && !nodeErrors.length && summaryErrorDetail) {
    parts.push(summaryErrorDetail);
  }
  return {
    providerDetail: parts.length ? parts.join('\n') : null,
    nodeErrors,
  };
}

function auxiliarySettingsTarget(code: string | null): ActivitySettingsTarget | null {
  if (!code) return null;
  if (
    code.startsWith('MODEL_REQUIRED:') ||
    code === 'JUDGMENT_CONNECTION_UNAVAILABLE' ||
    code === 'JUDGMENT_CONNECTION_INVALID' ||
    code.includes('BATCH_INLINE_TOO_LARGE') ||
    code.includes('VERTEX_DEFERRED_TOO_LARGE') ||
    code.includes('BATCH_EXECUTION_UNSUPPORTED_PROTOCOL')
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

export function resolveActivityDiagnostic({
  kind,
  status,
  error,
  executionUncertain = false,
  summaryErrorDetail,
  illustrationDiagnostic,
  rejection,
}: {
  kind: ActivityNoticeKind;
  status: string;
  error?: string | null;
  executionUncertain?: boolean;
  summaryErrorDetail?: string;
  illustrationDiagnostic?: IllustrationDiagnostic | null;
  rejection?: ProviderRejection;
}): ActivityDiagnostic | null {
  const rawError = typeof error === 'string' && error.trim() ? error.trim() : null;

  if (kind === 'illustration') {
    const code = rawError ?? illustrationDiagnostic?.code ?? null;
    const { providerDetail, nodeErrors } = extractIllustrationProviderDetail(
      illustrationDiagnostic,
      summaryErrorDetail
    );
    if (!code && !providerDetail && !nodeErrors.length) {
      if (status === 'interrupted') {
        return {
          summary: '서버가 재시작되어 삽화 생성이 중단됐어요.',
          action: '자동으로 다시 생성하지 않아요. 필요하면 직접 다시 요청해 주세요.',
          code: null,
          providerDetail: null,
          nodeErrors: [],
          settingsTarget: null,
        };
      }
      if (status === 'failed') {
        return {
          summary: '삽화 생성을 완료하지 못했어요.',
          action: '삽화 설정과 생성기 연결 상태를 확인한 뒤 다시 요청해 주세요.',
          code: null,
          providerDetail: null,
          nodeErrors: [],
          settingsTarget: { scope: 'app', tab: 'illustrations', label: '삽화 설정' },
        };
      }
      return null;
    }
    const summary = illustrationErrorMessage(code);
    const knownCode = code && isErrorCodeLike(code) ? code : null;
    const fallbackDetail = !knownCode && code && code !== summary ? code : null;
    return {
      summary,
      action: illustrationActionHint(knownCode, illustrationDiagnostic),
      code: knownCode,
      providerDetail: providerDetail ?? fallbackDetail,
      nodeErrors,
      settingsTarget: illustrationSettingsTarget(knownCode),
    };
  }

  if (kind === 'main') {
    if (status === 'cancelled' && (!rawError || rawError === 'Run cancelled')) {
      return {
        summary: '본문 생성이 취소됐어요.',
        action: null,
        code: null,
        providerDetail: null,
        nodeErrors: [],
        settingsTarget: null,
      };
    }
    if (status === 'refused' && !rawError) {
      return {
        summary: '모델이 이 요청의 본문 생성을 거절했어요.',
        action: '요청 문구, 프롬프트 또는 본문 모델을 바꾼 뒤 다시 시도해 주세요.',
        code: null,
        providerDetail: null,
        nodeErrors: [],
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
          nodeErrors: [],
          settingsTarget: null,
        };
      }
      if (status === 'partial') {
        return {
          summary: '본문 응답이 끝까지 생성되지 않고 중간에 멈췄어요.',
          action: '실행 기록에서 보관된 부분 응답을 확인하거나 다시 요청할 수 있어요.',
          code: null,
          providerDetail: null,
          nodeErrors: [],
          settingsTarget: null,
        };
      }
      if (status === 'failed') {
        return {
          summary: '본문 생성을 완료하지 못했어요.',
          action: '실행 기록과 프로바이더 연결 상태를 확인해 주세요.',
          code: null,
          providerDetail: null,
          nodeErrors: [],
          settingsTarget: null,
        };
      }
      return null;
    }

    const judgment = mainJudgmentError(rawError);
    if (judgment) {
      return {
        summary: judgment,
        action:
          rawError === 'MAIN_JUDGMENT_CALL_BUDGET'
            ? '채팅 설정의 생성 설정에서 최대 호출 횟수를 늘려 주세요.'
            : null,
        code: isErrorCodeLike(rawError) ? rawError : null,
        providerDetail: rejection?.message ?? null,
        nodeErrors: [],
        settingsTarget:
          rawError === 'MAIN_JUDGMENT_CALL_BUDGET'
            ? { scope: 'chat', section: 'prompts', label: '생성 설정' }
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
        nodeErrors: [],
        settingsTarget: rawError.startsWith('MODEL_REQUIRED:')
          ? { scope: 'app', tab: 'models', label: '역할별 모델' }
          : rawError === 'CONNECTION_NOT_AUTHORIZED'
            ? { scope: 'app', tab: 'connections', label: '프로바이더 설정' }
            : rawError.startsWith('CONTEXT_')
              ? { scope: 'chat', section: 'story', label: '기억과 메모' }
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
        nodeErrors: [],
        settingsTarget: httpMatch.settingsTarget ?? null,
      };
    }

    if (rawError.startsWith('TRANSPORT_ERROR') || rawError.startsWith('UND_ERR_SOCKET')) {
      return {
        summary: providerFailureKey(rawError),
        action: '연결 상태와 프로바이더 설정을 확인한 뒤 다시 시도해 주세요.',
        code: isErrorCodeLike(rawError) ? rawError : null,
        providerDetail: rejection?.message ?? null,
        nodeErrors: [],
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
        nodeErrors: [],
        settingsTarget: auxiliarySettingsTarget(aux.code),
      };
    }

    return {
      summary: rejection ? rejectionMessage(rejection) : '본문 생성 중 오류가 발생했어요.',
      action: '실행 기록에서 호출 상세와 연결 상태를 확인해 주세요.',
      code: isErrorCodeLike(rawError) ? rawError : null,
      providerDetail: rejection?.message ?? (isErrorCodeLike(rawError) ? null : rawError),
      nodeErrors: [],
      settingsTarget: null,
    };
  }

  if (kind === 'translation' || kind === 'image') {
    if (!rawError) {
      if (status === 'stale') {
        return {
          summary: '원문이 바뀌어 이전 결과를 그대로 쓸 수 없어요.',
          action: '현재 원문 기준으로 작업을 다시 실행해 주세요.',
          code: null,
          providerDetail: null,
          nodeErrors: [],
          settingsTarget: null,
        };
      }
      if (status === 'interrupted' || executionUncertain) {
        return {
          summary: '서버가 재시작되어 작업이 중단됐어요.',
          action: '필요하면 아래에서 다시 시도해 주세요.',
          code: null,
          providerDetail: null,
          nodeErrors: [],
          settingsTarget: null,
        };
      }
      if (status === 'partial') {
        return {
          summary: '응답을 끝까지 받지 못했어요.',
          action: '출력 한도나 연결 상태를 확인한 뒤 다시 시도해 주세요.',
          code: null,
          providerDetail: null,
          nodeErrors: [],
          settingsTarget: null,
        };
      }
      if (status === 'failed') {
        return {
          summary:
            kind === 'translation'
              ? '번역 작업을 완료하지 못했어요.'
              : '이미지 배치 작업을 완료하지 못했어요.',
          action: '연결 설정과 모델 상태를 확인한 뒤 다시 시도해 주세요.',
          code: null,
          providerDetail: null,
          nodeErrors: [],
          settingsTarget: null,
        };
      }
      return null;
    }

    const aux = auxiliaryErrorDiagnostic(rawError);
    const knownCode = aux.code ?? (isErrorCodeLike(rawError) ? rawError : null);
    const fallbackSummary =
      aux.code !== null
        ? aux.summary
        : kind === 'translation'
          ? '번역 작업을 완료하지 못했어요.'
          : '이미지 배치 작업을 완료하지 못했어요.';
    return {
      summary: rejection ? rejectionMessage(rejection) : fallbackSummary,
      action: aux.action,
      code: knownCode,
      providerDetail: rejection?.message ?? (!knownCode ? rawError : null),
      nodeErrors: [],
      settingsTarget: auxiliarySettingsTarget(knownCode),
    };
  }

  return null;
}

export function formatActivityDiagnosticCopy({
  title,
  statusLabel,
  sceneLabel,
  startedAt,
  duration,
  modelOrGenerator,
  presetTitle,
  stageLabel,
  attempt,
  diagnostic,
  runId,
}: {
  title: string;
  statusLabel: string;
  sceneLabel?: string | null;
  startedAt: string;
  duration?: string | null;
  modelOrGenerator?: string | null;
  presetTitle?: string | null;
  stageLabel?: string | null;
  attempt?: number | null;
  diagnostic: ActivityDiagnostic | null;
  runId: string;
}): string {
  const lines = [
    `작업: ${title}`,
    `상태: ${statusLabel}`,
    ...(sceneLabel ? [`대상 장면: ${sceneLabel}`] : []),
    ...(modelOrGenerator ? [`생성기/모델: ${modelOrGenerator}`] : []),
    ...(presetTitle ? [`프리셋: ${presetTitle}`] : []),
    ...(stageLabel ? [`단계: ${stageLabel}`] : []),
    ...(attempt && attempt > 1 ? [`시도: ${attempt}회`] : []),
    `시작 시각: ${startedAt}`,
    ...(duration ? [`소요 시간: ${duration}`] : []),
    ...(diagnostic?.code ? [`오류 코드: ${diagnostic.code}`] : []),
    ...(diagnostic?.summary ? [`원인: ${diagnostic.summary}`] : []),
    ...(diagnostic?.action ? [`조치: ${diagnostic.action}`] : []),
    ...(diagnostic?.providerDetail ? [`상세 응답:\n${diagnostic.providerDetail}`] : []),
    ...(diagnostic?.nodeErrors.length
      ? [
          'ComfyUI 노드 오류:',
          ...diagnostic.nodeErrors.map(
            (node) => `- ${node.classType} (#${node.nodeId}): ${node.messages.join(', ')}`
          ),
        ]
      : []),
    `작업 ID: ${runId}`,
  ];
  return lines.join('\n');
}
