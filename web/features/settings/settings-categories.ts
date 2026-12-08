import type { LucideIcon } from 'lucide-react';

import {
  ActivityIcon,
  AgentIcon,
  ConnectionIcon,
  DataIcon,
  IllustrationIcon,
  InfoIcon,
  LoreIcon,
  ModelIcon,
  PermissionsIcon,
  PromptIcon,
  SettingsIcon,
  ThemeIcon,
  UsageIcon,
} from '../../ui/ui-icons.js';

type SettingsDestination = {
  label: string;
  terms: string;
  anchor?: string;
  detail?: 'providers' | 'shortcuts';
};
export type SettingsGroup = 'display' | 'generation' | 'tools' | 'system';
type SettingsCategory = {
  key: string;
  label: string;
  icon: LucideIcon;
  group: SettingsGroup;
  terms?: string;
  destinations?: SettingsDestination[];
};

export const SETTINGS_GROUP_LABELS: Record<SettingsGroup, string> = {
  display: '화면과 읽기',
  generation: '창작과 모델',
  tools: '에이전트와 도구',
  system: '시스템',
};

export function getSettingsCategories(sessionRequired: boolean): SettingsCategory[] {
  return [
    {
      key: 'general',
      label: '일반',
      icon: SettingsIcon,
      group: 'display',
      destinations: [
        {
          label: '화면과 입력',
          terms: `${'화면 언어 테마 Enter 보내기 키 줄바꿈 도우미 패널 폭 사이드바 좌측 탐색 크기'} ${'키보드 단축키'}`,
          anchor: 'display',
        },
        {
          label: '단축키 변경',
          terms: `${'키보드 단축키'} ${'이 브라우저에서 쓰는 단축키를 바꿀 수 있어요.'}`,
          detail: 'shortcuts',
        },
        {
          label: '생성 기본값',
          terms: `${'기본값 자동 번역 본문 생성 번역'} ${'새 채팅 기본값'} ${'작업당 모델 호출 한도'} ${'이야기 UI'} ${'이야기 UI 스타일'} ${'자동 제목 언어'} ${'프롬프트 프리픽스 캐시 안정화 동적 위치 로어 꼬리 격리'}`,
          anchor: 'generation',
        },
        {
          label: '읽기 설정',
          terms:
            '글자 크기 글꼴 폰트 본문 폭 행간 줄 간격 문단 간격 번역 보기 응답 표시 실시간 완료 장면 내비게이터',
          anchor: 'reading',
        },
        { label: '앱과 알림', terms: '알림 푸시 설치 PWA', anchor: 'services' },
        ...(sessionRequired
          ? [{ label: '접속 해제', terms: '로그아웃 접속 해제 세션', anchor: 'session' }]
          : []),
      ],
    },
    {
      key: 'themes',
      label: '테마와 색상',
      icon: ThemeIcon,
      group: 'display',
      terms: '밝게 어둡게 팔레트 색상 배경 배경 이미지 글꼴 폰트 이야기 UI 봇별 봇 테마 CSS HTML',
    },
    {
      key: 'models',
      label: '역할별 모델',
      icon: ModelIcon,
      group: 'generation',
      terms: `${'원문 본문 창작 작문 번역 도우미 컨텍스트 요약 채팅 제목 확장 호출 스크립트 거절 판정 감지 판단 프로바이더 모델 선택'} ${'도우미 작업 제한 시간 (분)'}`,
    },
    {
      key: 'prompts',
      label: '기본 프롬프트',
      icon: PromptIcon,
      group: 'generation',
      terms: '프리셋 기본 옵션 현재 프롬프트',
    },
    {
      key: 'connections',
      label: '프로바이더와 모델',
      icon: ConnectionIcon,
      group: 'generation',
      terms: 'API 연결 키 주소 모델 프리셋 사고 강도 추론 강도 Reasoning Effort 생성 옵션',
      destinations: [
        { label: '프로바이더 추가', terms: '새 프로바이더 입력', detail: 'providers' },
      ],
    },
    {
      key: 'lore',
      label: '로어 컨텍스트',
      icon: LoreIcon,
      group: 'generation',
      terms: '기본값 토큰 선별 예산',
    },
    {
      key: 'agents',
      label: 'Codex 연결',
      icon: AgentIcon,
      group: 'tools',
      terms: '로그인 실행기',
    },
    {
      key: 'agent-permissions',
      label: '도우미와 MCP',
      icon: PermissionsIcon,
      group: 'tools',
      terms: `${'Antigravity ACP 도우미 연결 로그인'} ${'확인과 권한'} ${'유료 생성 전에 확인'} ${'MCP에서 삭제도 확인 없이 허용'}`,
    },
    {
      key: 'illustrations',
      label: '삽화',
      icon: IllustrationIcon,
      group: 'tools',
      terms: '이미지 생성 ComfyUI NovelAI',
    },
    {
      key: 'usage',
      label: '사용량',
      icon: UsageIcon,
      group: 'system',
      terms: '비용 토큰 호출 기록 CSV 내보내기',
    },
    {
      key: 'diagnostics',
      label: '서버 진단',
      icon: ActivityIcon,
      group: 'system',
      terms: '서버 지연 SQL SQLite 쿼리 메트릭 응답 시간 라우트 성능 진단',
    },
    {
      key: 'data',
      label: '데이터 관리',
      icon: DataIcon,
      group: 'system',
      destinations: [
        {
          label: '백업과 복원',
          terms: '자동 백업 시간 보관 개수 다운로드 복원 DB 자료 가져오기 채팅 가져오기',
        },
      ],
    },
    {
      key: 'about',
      label: '앱 정보',
      icon: InfoIcon,
      group: 'system',
      terms:
        '버전 빌드 업데이트 새 버전 릴리스 저작권 사용 안내 온보딩 가이드 사용법 도움말 시작하기 risu risuai 리수 charx risup risum',
    },
  ];
}
