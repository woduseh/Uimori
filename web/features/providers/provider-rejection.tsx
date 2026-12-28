import type { ProviderRejection, RejectedOption } from '../../../core/provider-rejection.js';

const rejectedOptionLabels: Record<RejectedOption, string> = {
  thinking: '추론 강도',
  temperature: 'Temperature',
  topP: 'Top-p',
  maxOutputTokens: '최대 출력 토큰',
  stopSequences: '생성 중단 문자열',
  serviceTier: '서비스 등급',
  cache: '프롬프트 캐시',
  structuredOutput: '구조화 출력',
  verbosity: '응답 상세도',
  reasoningMode: '추론 모드',
  reasoningContext: '추론 컨텍스트',
  model: '모델 ID',
  tools: '도구 정의',
  input: '요청 본문',
};
export function rejectionMessage(rejection: ProviderRejection): string {
  const names = [
    ...rejection.options.map((option) =>
      /^(errors|providers)\./.test(rejectedOptionLabels[option])
        ? rejectedOptionLabels[option]
        : rejectedOptionLabels[option]
    ),
    ...(rejection.unmappedFields ?? []),
  ];
  return names.length
    ? `프로바이더가 ${names.join(', ')} 설정을 받아들이지 않았어요.`
    : rejection.message
      ? '프로바이더가 요청 설정을 받아들이지 않았어요. 자세한 이유는 오류 상세를 확인해 주세요.'
      : '프로바이더가 요청 설정을 받아들이지 않았어요.';
}
export function ProviderRejectionNotice({ rejection }: { rejection: ProviderRejection }) {
  const optionNamed = rejection.options.some((option) => option !== 'input');
  const detail = rejection.message;
  return (
    <div className="provider-rejection" role="status">
      <p>
        {rejectionMessage(rejection)}{' '}
        {optionNamed
          ? '모델 프리셋에서 해당 설정을 다른 값이나 모델 기본값으로 바꾼 뒤 다시 시도해 주세요.'
          : '모델 ID와 프로바이더 주소, 생성 설정을 확인해 주세요.'}
        {rejection.providerCode && <small> {`프로바이더 코드 ${rejection.providerCode}`}</small>}
      </p>
      {detail && (
        <details>
          <summary>{'프로바이더 오류 상세'}</summary>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{detail}</pre>
        </details>
      )}
    </div>
  );
}
