import { auxiliaryErrorDiagnostic, auxiliaryErrorMessage } from './auxiliary-error.js';
import { requestImageError } from './request-image-errors.js';

export function mainJudgmentError(error: string | null | undefined): string | undefined {
  const image = requestImageError(error);
  if (image) return image;
  if (error?.startsWith('JEV_') || error?.startsWith('JUDGMENT_')) {
    const diagnostic = auxiliaryErrorDiagnostic(error);
    return diagnostic.code
      ? auxiliaryErrorMessage(error)
      : '판단을 완료하지 못했어요. 연결을 확인해 주세요.';
  }
  if (error === 'MAIN_RESPONSE_REFUSED') return '모델이 요청을 거절한 것으로 판단했어요.';
  if (error === 'MAIN_JUDGMENT_CALL_BUDGET')
    return '호출 한도가 부족해요. 최소 2회로 설정해 주세요.';
  return undefined;
}
