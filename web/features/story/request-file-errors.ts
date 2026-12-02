const requestFileMessages: Record<string, string> = {
  REQUEST_FILE_FORMAT_INVALID: '파일 형식을 읽을 수 없어요. 파일을 확인해 주세요.',
  REQUEST_FILE_NAME_INVALID: '파일 이름을 확인해 주세요.',
  REQUEST_FILE_COUNT_INVALID: '파일은 한 요청에 최대 100개까지 첨부할 수 있어요.',
  REQUEST_FILE_UPLOAD_INVALID: '파일을 다시 첨부해 주세요.',
  REQUEST_FILE_CHANGED: '첨부 파일이 저장된 내용과 달라요. 다시 첨부해 주세요.',
  REQUEST_FILE_MISSING: '첨부 파일을 찾을 수 없어요. 다시 첨부해 주세요.',
  REQUEST_FILES_INVALID: '첨부 파일을 확인해 주세요.',
  REQUEST_FILES_TOO_LARGE: '첨부 파일 전체 크기를 100MB 이내로 줄여 주세요.',
  FILE_INPUT_UNSUPPORTED_PROTOCOL: '이 프로바이더는 해당 파일 입력을 지원하지 않아요.',
  FILE_INPUT_UNSUPPORTED_MODEL: '이 모델은 해당 파일 입력을 지원하지 않아요.',
  FILE_INPUT_UNSUPPORTED_TYPE: '이 프로바이더는 해당 파일 형식을 지원하지 않아요.',
  FILE_INPUT_TOO_LARGE: '파일이 선택한 프로바이더의 크기 한도를 넘어요. 크기를 줄여 주세요.',
  FILE_REQUEST_TOO_LARGE: '첨부를 포함한 전송 용량이 너무 커요. 파일 수나 크기를 줄여 주세요.',
  FILE_INPUT_UNAVAILABLE: '전송할 첨부 파일을 불러오지 못했어요.',
  FILE_INPUT_INVALID: '전송할 첨부 파일이 저장된 내용과 달라요.',
};

export function requestFileError(error: string | null | undefined): string | undefined {
  return error && Object.hasOwn(requestFileMessages, error)
    ? requestFileMessages[error]
    : undefined;
}
