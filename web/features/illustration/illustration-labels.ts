import { appErrorTakesParams, isAppErrorCode } from '#contracts';
import { appErrorUiMessage } from '../../lib/api-errors.js';
import type {
  Illustration,
  IllustrationDiagnostic,
  IllustrationDirectingMode,
} from '../../../core/illustration.js';

const messages: Record<string, string> = {
  ILLUSTRATION_STORYBOARD_INVALID: '삽화 구간 응답을 해석하지 못했어요. 다시 요청해 주세요.',
  ILLUSTRATION_PLACEMENT_INVALID: '번역문에서 삽화 위치를 찾지 못했어요.',
  ILLUSTRATION_SOURCE_UNAVAILABLE: '요청 당시의 원문을 더 읽을 수 없어요.',
  ILLUSTRATION_SOURCE_EMPTY: '삽화에 사용할 공개 본문이 없어요.',
  ILLUSTRATION_SOURCE_SEGMENTS_INVALID:
    '원문의 구간 표시가 맞지 않아 삽화 생성을 멈췄어요. 원문을 확인해 주세요.',
  ILLUSTRATION_IMAGE_INVALID:
    '이미지 형식이나 크기가 맞지 않아요. 16MB 이하의 PNG, JPEG, WebP만 저장할 수 있어요.',
  ILLUSTRATION_CANCELLED: '삽화 생성을 취소했어요.',
  ILLUSTRATION_INTERRUPTED: '서버가 중단돼 결과를 확인할 수 없어요. 자동으로 다시 생성하지 않아요.',
  ILLUSTRATION_SUPERSEDED: '취소된 뒤 도착한 결과라 저장하지 않았어요.',
  ILLUSTRATION_FAILED: '삽화 생성을 완료하지 못했어요.',
  ILLUSTRATION_PROMPT_REFUSED: '프롬프트 모델이 장면 설명 작성을 거절했어요.',
  ILLUSTRATION_PROMPT_INVALID: '프롬프트 모델의 응답을 해석할 수 없었어요.',
  INPUT_CONTEXT_LIMIT_EXCEEDED:
    '삽화 입력이 너무 길어요. 지침을 줄이거나 모델의 입력 한도를 늘려 주세요.',
  ILLUSTRATION_PROMPT_INPUT_CONTEXT_LIMIT_EXCEEDED:
    '프롬프트 입력이 너무 길어요. 지침을 줄이거나 모델의 입력 한도를 늘려 주세요.',
  CONNECTION_NOT_AUTHORIZED: '연결이 비활성화됐거나 설정이 바뀌었어요.',
  CODEX_IMAGE_NOT_GENERATED:
    'Codex가 이미지를 만들지 않았어요. 모델 선택과 Codex 로그인 상태를 확인하고 다시 요청해 주세요.',
  CODEX_IMAGE_UNAVAILABLE: 'Codex 이미지 도구를 사용할 수 없거나 요청이 거절됐어요.',
  ILLUSTRATION_PROMPT_TIMEOUT:
    '프롬프트 모델 응답 시간이 초과됐어요. 다시 요청하면 사용량이 추가될 수 있어요.',
  ILLUSTRATION_PROMPT_CALL_BUDGET_EXHAUSTED:
    '프롬프트를 준비하며 자료를 읽다가 모델 호출 횟수 한도에 닿았어요. 다시 요청하거나 채팅 설정에서 모델 호출 횟수를 늘려 주세요.',
  CODEX_IMAGE_USAGE_LIMIT: 'Codex 이미지 생성 사용량 한도에 도달했어요.',
  CODEX_IMAGE_INVALID_REFERENCE: '참고 이미지를 Codex에 보낼 수 없어요.',
  CODEX_IMAGE_TOO_MANY_REFERENCES: '참고 이미지는 8장까지 보낼 수 있어요.',
  CODEX_LOGIN_REQUIRED: 'ChatGPT 구독으로 Codex에 로그인해 주세요.',
  CODEX_DISABLED: '서버에서 Codex 연결 기능을 활성화해 주세요.',
  CODEX_NOT_INSTALLED: '서버에 공식 Codex 실행기가 없어요.',
  CODEX_VERSION_UNSUPPORTED: '서버의 Codex 실행기 버전을 업데이트해 주세요.',
  CODEX_TURN_FAILED: 'Codex 작업이 실패했어요.',
  CODEX_EXECUTION_INTERRUPTED: 'Codex 작업이 중단됐어요.',
  CODEX_TOOL_NOT_ALLOWED: 'Codex가 허용되지 않은 도구를 실행하려 해 작업을 중단했어요.',
  CODEX_BUSY: 'Codex가 다른 작업을 처리하고 있어요. 잠시 후 다시 시도해 주세요.',
  CODEX_UNAVAILABLE: 'Codex 실행기를 사용할 수 없어요.',
  CODEX_INVALID_CONNECTION: 'Codex 연결 설정을 확인해 주세요.',
  TIMEOUT: '제한 시간 안에 완료되지 않았어요.',
  COMFYUI_WORKFLOW_UI_FORMAT:
    'UI용 워크플로 파일이에요. ComfyUI에서 "Export (API)"로 저장한 JSON을 사용해 주세요.',
  COMFYUI_WORKFLOW_PROMPT_PLACEHOLDER_MISSING:
    '노드의 inputs 문자열 값에 {{prompt}} (또는 {{prompt_anima}}, {{prompt_ilxl}}, {{risu_prompt}})를 넣어 주세요.',
  COMFYUI_CREDENTIAL_UNAVAILABLE: 'ComfyUI 인증 환경변수를 서버에서 읽을 수 없어요.',
  COMFYUI_CREDENTIAL_ENV_INVALID:
    'ComfyUI 인증 환경변수는 UIMORI_COMFYUI_, COMFYUI_, COMFY_로 시작하는 이름만 사용할 수 있어요.',
  COMFYUI_REDIRECT_REFUSED: '리디렉션 후의 ComfyUI 주소를 입력해 주세요.',
  COMFYUI_UNREACHABLE:
    'ComfyUI 서버에 연결할 수 없어요. 주소와 원격 PC의 ComfyUI 실행 상태, 방화벽을 확인해 주세요.',
  COMFYUI_PROMPT_REJECTED: 'ComfyUI가 워크플로를 거절했어요. 아래 노드 오류를 확인해 주세요.',
  COMFYUI_EXECUTION_FAILED: 'ComfyUI 실행 중 오류가 났어요.',
  COMFYUI_TIMEOUT:
    'ComfyUI 응답을 제한 시간 안에 받지 못했어요. 원격 작업이 끝났으면 결과 확인으로 가져올 수 있어요.',
  COMFYUI_RESULT_PENDING: 'ComfyUI에 아직 결과가 없어요. 잠시 후 결과 확인을 다시 눌러 주세요.',
  COMFYUI_SUBMISSION_UNCERTAIN: '접수 여부가 불분명해요. ComfyUI 작업 목록을 확인해 주세요.',
  COMFYUI_NO_IMAGE: 'ComfyUI 실행은 끝났지만 출력 이미지가 없어요. SaveImage 노드를 확인해 주세요.',
  COMFYUI_IMAGE_INVALID:
    'ComfyUI가 보낸 이미지를 읽을 수 없어요. 16MB 이하의 PNG, JPEG, WebP만 저장할 수 있어요.',
  COMFYUI_RESPONSE_INVALID: 'ComfyUI 응답 형식을 해석할 수 없어요.',
  COMFYUI_HTTP_5XX: 'ComfyUI 서버 오류가 났어요.',
  COMFYUI_HTTP_ERROR: 'ComfyUI 요청이 거절됐어요.',
  FIXTURE_FAILURE: '모의 실패예요.',
  NOVELAI_UNAUTHORIZED: 'NovelAI가 토큰을 거부했어요. Persistent API 토큰을 확인해 주세요.',
  NOVELAI_ANLAS_INSUFFICIENT:
    'Anlas가 부족해요. 크기와 스텝을 무료 조건 안으로 줄이거나 Anlas를 충전해 주세요.',
  NOVELAI_BUSY: 'NovelAI에서 다른 생성이 진행 중이에요. 끝난 뒤 다시 요청해 주세요.',
  NOVELAI_REQUEST_REJECTED: 'NovelAI가 요청을 거부했어요. 모델 ID와 크기 설정을 확인해 주세요.',
  NOVELAI_RESULT_UNCERTAIN:
    'NovelAI 응답을 받지 못해 생성 여부를 알 수 없어요. 필요하면 다시 요청해 주세요.',
  NOVELAI_UNREACHABLE: 'NovelAI에 연결하지 못했어요.',
  NOVELAI_RESPONSE_INVALID: 'NovelAI 응답을 읽지 못했어요.',
  NOVELAI_IMAGE_INVALID: 'NovelAI 응답에 사용할 수 있는 이미지가 없어요.',
};
export function illustrationErrorMessage(
  code: string | null | undefined,
  diagnostic?: Pick<IllustrationDiagnostic, 'refusalReason'> | null
): string {
  if (!code) return '삽화 생성을 완료하지 못했어요.';
  if (isAppErrorCode(code) && !appErrorTakesParams(code)) return appErrorUiMessage(code);
  if (code === 'ILLUSTRATION_PROMPT_REFUSED' && diagnostic?.refusalReason) {
    return `${messages.ILLUSTRATION_PROMPT_REFUSED} (${diagnostic.refusalReason})`;
  }
  return (
    messages[code] ??
    (code.startsWith('ILLUSTRATION_PROMPT_')
      ? '프롬프트 모델 호출을 완료하지 못했어요.'
      : code.startsWith('MODEL_UNAVAILABLE:')
        ? '삽화 모델 또는 연결을 사용할 수 없어요. 모델 프리셋과 연결 상태를 확인해 주세요.'
        : '삽화 생성을 완료하지 못했어요.')
  );
}
export const illustrationErrorUiMessage = illustrationErrorMessage;
export const illustrationGeneratorLabels: Record<Illustration['generator'], string> = {
  codex: 'Codex',
  comfyui: 'ComfyUI',
  novelai: 'NovelAI',
  nanobanana: 'Nano Banana',
  fixture: '모의 생성기',
};
export const illustrationDirectingModeLabels: Record<IllustrationDirectingMode, string> = {
  standard: '표준 (Standard)',
  pov: '1인칭 시점 (POV)',
  ensemble: '다인물 군상 (Ensemble)',
  comic: '만화와 말풍선 (Comic)',
};
export const illustrationActive = (item: Pick<Illustration, 'status'>) =>
  item.status === 'queued' || item.status === 'running';
const terminalFailure = (item: Pick<Illustration, 'status'>) =>
  ['failed', 'cancelled', 'interrupted'].includes(item.status);
export const illustrationRetryable = (
  item: Pick<Illustration, 'status' | 'generator' | 'diagnostic'> & { error?: string | null }
) =>
  terminalFailure(item) &&
  item.error !== 'ILLUSTRATION_CODEX_CONTENT_BLOCKED' &&
  item.diagnostic?.code !== 'ILLUSTRATION_CODEX_CONTENT_BLOCKED' &&
  !(
    item.generator === 'comfyui' &&
    (item.diagnostic?.comfyui?.submission === 'uncertain' ||
      (!!item.diagnostic?.comfyui?.promptId && item.diagnostic.comfyui.submission !== 'finished'))
  );
export const illustrationReconcilable = (
  item: Pick<Illustration, 'status' | 'generator' | 'diagnostic'>
) => item.generator === 'comfyui' && !!item.diagnostic?.comfyui?.promptId && terminalFailure(item);
export const illustrationSkipped = (item: Pick<Illustration, 'status' | 'images' | 'diagnostic'>) =>
  item.status === 'completed' &&
  !item.images.length &&
  typeof item.diagnostic?.skipped === 'string';
