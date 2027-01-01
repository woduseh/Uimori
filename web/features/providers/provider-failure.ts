const DNS_CAUSES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_NODATA', 'EAI_NONAME']);
const TLS_CAUSES = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);
const CONNECT_CAUSES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'EPROTO',
]);

export function parseTransportCause(
  code: string | null | undefined,
  explicitCause?: string | null
): string | null {
  if (explicitCause) return explicitCause;
  if (!code) return null;
  const match = /^(?:TRANSPORT_ERROR|UND_ERR_SOCKET):([A-Z][A-Z0-9_]{1,79})$/u.exec(code);
  return match ? match[1]! : null;
}

export function transportCauseHint(cause: string | null | undefined): string | null {
  if (!cause) return null;
  if (cause === 'PROXY_CONFIG_INVALID') {
    return '프록시 환경변수(HTTP_PROXY, HTTPS_PROXY) 형식이 올바르지 않아요. http:// 또는 https://로 시작하는 주소를 확인해 주세요.';
  }
  if (DNS_CAUSES.has(cause)) {
    return '프로바이더 주소를 찾지 못했어요. 인터넷 연결이나 DNS, 프록시 설정을 확인해 주세요.';
  }
  if (TLS_CAUSES.has(cause) || cause.startsWith('ERR_SSL_') || cause.startsWith('ERR_TLS_')) {
    return '보안 인증서(TLS) 확인에 실패했어요. 백신 HTTPS 검사, 사내 인증서, 시스템 시각을 확인해 주세요.';
  }
  if (CONNECT_CAUSES.has(cause)) {
    return '프로바이더 서버에 연결할 수 없어요. 방화벽, VPN, 프록시 또는 요청 주소를 확인해 주세요.';
  }
  if (cause === 'REDIRECT_BLOCKED') {
    return '요청 주소가 다른 주소로 리다이렉트돼 연결을 차단했어요. 프로바이더 요청 주소를 확인해 주세요.';
  }
  if (cause === 'UND_ERR_INVALID_ARG') {
    return '실행 환경의 HTTP 클라이언트 호환 오류가 발생했어요. Node.js 버전(26.13 이상)과 설치 상태를 확인해 주세요.';
  }
  return null;
}

export function providerFailureMessage(
  code: string | null | undefined,
  transportCause?: string | null
): string {
  const error = code ?? '';
  if (error.includes('429')) return '요청 한도를 초과했어요. 잠시 후 다시 시도할 수 있어요.';
  if (error.includes('TIMEOUT')) return '제한 시간 안에 응답이 오지 않았어요.';
  if (error.includes('TRANSPORT_ERROR') || error.includes('UND_ERR_SOCKET')) {
    return (
      transportCauseHint(parseTransportCause(error, transportCause)) ??
      '프로바이더에 연결하지 못했어요.'
    );
  }
  if (error.includes('VERTEX_INTERACTIONS_LOCATION_UNSUPPORTED'))
    return '현재 Vertex 연결 위치는 Interactions API를 지원하지 않아요. 프로바이더 설정에서 global, us, eu 중 하나로 변경해 주세요.';
  if (error.includes('VERTEX_DEFERRED_GLOBAL_LOCATION_REQUIRED'))
    return 'Vertex Deferred 실행은 위치가 global인 연결에서만 사용할 수 있어요.';
  if (error.includes('JUDGMENT_CREDENTIAL_REQUIRED') || error.includes('JEV_CREDENTIAL_REQUIRED'))
    return '먼저 API 키를 저장해 주세요.';
  if (error.includes('JUDGMENT_RESPONSE_INVALID') || error.includes('JEV_RESPONSE_INVALID'))
    return '판단 결과 형식이 예상과 달랐어요.';
  if (error.includes('INTERNAL_FAULT'))
    return '앱 내부 오류로 응답을 만들지 못했어요. 다시 시도해도 같으면 서버 로그를 확인해 주세요.';
  if (/HTTP_40[13]/u.test(error)) return '프로바이더가 인증을 거부했어요.';
  if (/HTTP_5\d\d/u.test(error)) return '프로바이더 서버에서 오류가 났어요.';
  return '응답을 만들지 못했어요.';
}
