import type { AcpConfigOption, AcpConnectionState, AcpStatus } from '../../../core/acp.js';

export const ACP_HELPER_LABEL = 'Antigravity';
export const ACP_HELPER_DESCRIPTION = 'Google 구독, 이미지 작업실 지원';

export function isAcpHelperReady(status?: Pick<AcpStatus, 'state'> | null): boolean {
  return status?.state === 'idle' || status?.state === 'running';
}

export function acpConnectionStateLabel(state: AcpConnectionState): string {
  switch (state) {
    case 'running':
    case 'idle':
      return '연결됨';
    case 'login_required':
      return '로그인 필요';
    case 'missing':
      return '설치 필요';
    case 'error':
      return '연결 오류';
  }
}

export function acpModelOption(configOptions: ReadonlyArray<AcpConfigOption>) {
  return configOptions.find((item) => item.id === 'model' || item.category === 'model');
}

export function acpConnectionProblem(status: Pick<AcpStatus, 'state' | 'error'>) {
  switch (status.state) {
    case 'login_required':
      return {
        title: `${ACP_HELPER_LABEL} 로그인이 필요해요`,
        body: 'Google 계정으로 로그인한 뒤 인증 코드(또는 완료 후 이동한 주소)를 붙여넣어 연결해 주세요.',
      };
    case 'missing':
      return {
        title: `${ACP_HELPER_LABEL} 실행기를 찾지 못했어요`,
        body: `아래 자동 설치 버튼으로 ${ACP_HELPER_LABEL} 실행기를 바로 내려받거나, 서버에 CLI를 직접 설치한 뒤 다시 연결해 주세요.`,
      };
    case 'error':
      return {
        title: `${ACP_HELPER_LABEL} 연결을 확인해 주세요`,
        body: status.error || '도우미 연결 과정에서 오류가 발생했어요. 연결을 다시 확인해 주세요.',
      };
    default:
      return null;
  }
}
