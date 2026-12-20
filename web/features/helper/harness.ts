import type {
  AcpConfigChoice,
  AcpConfigOption,
  AcpConnectionState,
  AcpStatus,
} from '../../../core/acp.js';

export const HELPER_LABEL = 'Antigravity';
export const HELPER_SHORT_LABEL = 'AGY';
export const HELPER_DESCRIPTION = 'Google 구독, 이미지 작업실 지원';

export function isHelperReady(status?: Pick<AcpStatus, 'state'> | null): boolean {
  return status?.state === 'idle' || status?.state === 'running';
}

export function helperStateLabel(state: AcpConnectionState): string {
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

export function helperModelOption(configOptions: ReadonlyArray<AcpConfigOption>) {
  return configOptions.find((item) => item.id === 'model' || item.category === 'model');
}

export function isAgyHostedClaudeModel(choice: AcpConfigChoice): boolean {
  return /claude/iu.test(choice.value) || /claude/iu.test(choice.name);
}

export function helperModelNote(choice: AcpConfigChoice): string | undefined {
  if (isAgyHostedClaudeModel(choice)) {
    return 'Antigravity 구독 할당량으로 실행';
  }
  return choice.description;
}

export function helperConnectionProblem(status: Pick<AcpStatus, 'state' | 'error'>) {
  switch (status.state) {
    case 'login_required':
      return {
        title: `${HELPER_LABEL} 로그인이 필요해요`,
        body: '서버 터미널에서 아래 명령을 실행해 본인 계정으로 로그인해 주세요.',
      };
    case 'missing':
      return {
        title: `${HELPER_LABEL} 실행기를 찾지 못했어요`,
        body: `서버에 ${HELPER_LABEL} CLI를 설치한 뒤 연결을 다시 확인해 주세요.`,
      };
    case 'error':
      return {
        title: `${HELPER_LABEL} 연결을 확인해 주세요`,
        body: status.error || '도우미 연결 과정에서 오류가 발생했어요. 연결을 다시 확인해 주세요.',
      };
    default:
      return null;
  }
}
