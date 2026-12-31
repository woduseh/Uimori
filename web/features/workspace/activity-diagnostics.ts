import type { IllustrationDiagnostic } from '../../../core/illustration.js';
import type { ProviderRejection } from '../../../core/provider-rejection.js';
import type { ReaderActivitySummary } from '../../../core/types.js';
import { jobErrorDiagnostic } from '../story/job-error-diagnostics.js';
import {
  type ActivitySettingsTarget,
  jobErrorSettingsTarget,
  isErrorCodeLike,
  resolveMainRunDiagnostic,
} from '../story/main-run-diagnostics.js';
import {
  illustrationErrorMessage,
  illustrationGeneratorLabels,
} from '../illustration/illustration-labels.js';
import { rejectionMessage } from '../providers/provider-rejection.js';

export type { ActivitySettingsTarget };

export type ActivityNoticeKind =
  | 'main'
  | 'translation'
  | 'image'
  | 'status'
  | 'illustration'
  | 'request';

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
  if (code === 'ILLUSTRATION_PROMPT_CALL_BUDGET_EXHAUSTED') {
    return { scope: 'chat', section: 'prompts', label: '생성 설정' };
  }
  if (code === 'ILLUSTRATION_PROMPT_MODEL_REQUIRED') {
    return { scope: 'app', tab: 'models', label: '역할별 모델' };
  }
  if (
    code.startsWith('MODEL_UNAVAILABLE:') ||
    code.startsWith('MODEL_REQUIRED:') ||
    code.startsWith('ILLUSTRATION_PROMPT_')
  ) {
    return { scope: 'app', tab: 'illustrations', label: '삽화 설정' };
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
  if (!parts.length && !nodeErrors.length && summaryErrorDetail) {
    parts.push(summaryErrorDetail);
  }
  return {
    providerDetail: parts.length ? parts.join('\n') : null,
    nodeErrors,
  };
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
    const main = resolveMainRunDiagnostic({
      status,
      error,
      executionUncertain,
      rejection,
    });
    return main ? { ...main, nodeErrors: [] } : null;
  }

  if (kind === 'translation') {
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
          summary: '번역 작업을 완료하지 못했어요.',
          action: '연결 설정과 모델 상태를 확인한 뒤 다시 시도해 주세요.',
          code: null,
          providerDetail: null,
          nodeErrors: [],
          settingsTarget: null,
        };
      }
      return null;
    }

    const aux = jobErrorDiagnostic(rawError);
    const knownCode = aux.code ?? (isErrorCodeLike(rawError) ? rawError : null);
    const fallbackSummary = aux.code !== null ? aux.summary : '번역 작업을 완료하지 못했어요.';
    return {
      summary: rejection ? rejectionMessage(rejection) : fallbackSummary,
      action: aux.action,
      code: knownCode,
      providerDetail: rejection?.message ?? (!knownCode ? rawError : null),
      nodeErrors: [],
      settingsTarget: jobErrorSettingsTarget(knownCode),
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
