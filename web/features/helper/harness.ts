import type { AcpHarness, AcpHarnessStatus } from '../../../core/acp.js';

export const harnessLabels: Record<AcpHarness, string> = {
  agy: 'Antigravity',
  codex: 'Codex',
  claude: 'Claude Code',
};

export function harnessProblem(status: AcpHarnessStatus) {
  const name = harnessLabels[status.harness];
  switch (status.state) {
    case 'login_required':
      return {
        title: `${name} 로그인이 필요해요`,
        body:
          status.harness === 'codex'
            ? '에이전트와 MCP 설정에서 ChatGPT 계정으로 로그인해 주세요.'
            : '서버 터미널에서 아래 명령을 실행해 본인 계정으로 로그인해 주세요.',
      };
    case 'missing':
      return {
        title: `${name} 실행기를 찾지 못했어요`,
        body:
          status.harness === 'codex'
            ? '에이전트와 MCP 설정에서 Codex 실행 환경을 확인해 주세요.'
            : `서버에 ${name} CLI를 설치한 뒤 연결을 다시 확인해 주세요.`,
      };
    case 'error':
      return {
        title: `${name} 연결을 확인해 주세요`,
        body: status.error || '도우미 연결 과정에서 오류가 발생했어요. 연결을 다시 확인해 주세요.',
      };
    default:
      return null;
  }
}
