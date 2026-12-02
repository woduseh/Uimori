import { appErrorTakesParams, isAppErrorCode } from '#contracts';
import { isStoredRequestImageError } from '../../../core/request-images.js';

const requestImageMessages: Record<string, string> = {
  REQUEST_IMAGE_COUNT_INVALID: '참고 이미지는 최대 8장까지 첨부할 수 있어요.',
  REQUEST_IMAGE_UPLOAD_INVALID: '첨부 이미지 업로드를 확인해 주세요. 파일을 다시 첨부할 수 있어요.',
  REQUEST_IMAGE_ANIMATED: '움직이는 이미지는 사용할 수 없어요. 정지 이미지를 첨부해 주세요.',
  REQUEST_IMAGE_FORMAT_INVALID: 'PNG, JPEG 또는 정지 WebP 이미지를 첨부해 주세요.',
  REQUEST_IMAGE_DIMENSIONS_INVALID:
    '이미지 해상도가 처리 범위를 넘어요. 크기를 줄여 첨부해 주세요.',
  REQUEST_IMAGE_TOO_LARGE: '보존할 이미지가 64MiB를 넘어요. 이미지 크기를 줄여 첨부해 주세요.',
  REQUEST_IMAGE_INVALID: '첨부 이미지를 읽거나 변환하지 못했어요. 파일을 확인해 주세요.',
  REQUEST_IMAGE_MISSING:
    '저장된 첨부 이미지를 찾을 수 없어요. 채팅 백업과 이미지 파일을 확인해 주세요.',
};

export function requestImageError(error: string | null | undefined): string | undefined {
  if (!error) return undefined;
  if (isStoredRequestImageError(error)) return requestImageMessages[error] ?? error;
  return error.startsWith('REQUEST_IMAGE_') && isAppErrorCode(error) && !appErrorTakesParams(error)
    ? (requestImageMessages[error] ?? error)
    : undefined;
}
