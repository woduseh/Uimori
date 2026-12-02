export function providerFailureKey(code: string | null | undefined): string {
  const error = code ?? '';
  if (error.includes('429')) return '요청 한도를 초과했어요. 잠시 후 다시 시도할 수 있어요.';
  if (error.includes('TIMEOUT')) return '제한 시간 안에 응답이 오지 않았어요.';
  if (error.includes('TRANSPORT_ERROR')) return '프로바이더에 연결하지 못했어요.';
  if (error.includes('INTERNAL_FAULT'))
    return '앱 내부 오류로 응답을 만들지 못했어요. 다시 시도해도 같으면 서버 로그를 확인해 주세요.';
  if (/HTTP_40[13]/u.test(error)) return '프로바이더가 인증을 거부했어요.';
  if (/HTTP_5\d\d/u.test(error)) return '프로바이더 서버에서 오류가 났어요.';
  return '응답을 만들지 못했어요.';
}
