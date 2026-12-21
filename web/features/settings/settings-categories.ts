import type { LucideIcon } from 'lucide-react';
import {
  ActivityIcon,
  AgentIcon,
  DataIcon,
  IllustrationIcon,
  InfoIcon,
  LoreIcon,
  ModelIcon,
  PromptIcon,
  SettingsIcon,
  ReadingFontIcon,
  ThemeIcon,
  BotIcon,
  OptionsIcon,
  MemoryIcon,
  ImagesIcon,
  CodeIcon,
} from '../../ui/ui-icons.js';
import { settingFields, type SettingName } from './setting-fields.js';

export type SettingTarget =
  | SettingName
  | 'display'
  | 'basicView'
  | 'dialogueAndThought'
  | 'generationDisplay'
  | 'refusalHandling'
  | 'services'
  | 'session'
  | 'providers'
  | 'newModel'
  | 'modelRoles'
  | 'modelPresets'
  | 'providerConnections'
  | 'usage'
  | 'diagnostics'
  | 'editShortcuts';

export const LEGACY_SETTINGS_TABS: Record<string, { key: string; target?: SettingTarget }> = {
  agents: { key: 'agent-permissions' },
  connections: { key: 'model-workspace', target: 'providerConnections' },
  models: { key: 'model-workspace', target: 'modelRoles' },
  usage: { key: 'monitoring', target: 'usage' },
  diagnostics: { key: 'monitoring', target: 'diagnostics' },
};

export function resolveSettingsDestination(
  tab?: string,
  target?: SettingTarget
): { key?: string; target?: SettingTarget } {
  if (!tab) return { key: undefined, target };
  const legacy = LEGACY_SETTINGS_TABS[tab];
  if (legacy) return { key: legacy.key, target: target ?? legacy.target };
  return { key: tab, target };
}
type Destination = {
  label: string;
  aliases?: readonly string[];
  group?: string;
  target?: SettingTarget;
};
type Category<Key extends string = string> = {
  key: Key;
  label: string;
  icon: LucideIcon;
  aliases?: readonly string[];
  destinations?: readonly Destination[];
};

export type SettingsEntry<Key extends string = string> = Omit<Destination, 'group'> & {
  key: Key;
  icon: LucideIcon;
  path: string;
};

export function settingsEntries<Key extends string>(
  categories: readonly Category<Key>[]
): SettingsEntry<Key>[] {
  return categories.flatMap<SettingsEntry<Key>>(({ key, label, icon, aliases, destinations }) => [
    { key, label, icon, aliases, path: '' },
    ...(destinations ?? []).map(({ group, ...item }) => ({
      ...item,
      key,
      icon,
      path: group ? label + ' › ' + group : label,
    })),
  ]);
}

function fields(group: string, ...names: SettingName[]): Destination[] {
  return names.map((target) => {
    const [label, ...aliases] = settingFields[target];
    return { label, aliases, group, target };
  });
}

const loreFields = [
  ...fields('', 'keepLore', 'lorePolicy'),
  ...fields(
    '선별 기준과 용량',
    'maxRetainedTokens',
    'maxRetainedEntries',
    'maxPinnedTokens',
    'threshold',
    'selectedTokens',
    'inputTokens'
  ),
];

export type SettingsGroup = 'display' | 'generation' | 'tools' | 'system';
type SettingsCategory = Category & { group: SettingsGroup };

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
        { label: '화면과 입력', target: 'display' },
        ...fields('화면과 입력', 'theme', 'send', 'sidebar', 'shortcuts'),
        { label: '단축키 변경', aliases: ['키보드 단축키 변경'], target: 'editShortcuts' },
        { label: '앱과 알림', target: 'services' },
        ...fields('앱과 알림', 'install', 'push'),
        ...(sessionRequired
          ? [{ label: '접속 해제', aliases: ['로그아웃', '접속 세션'], target: 'session' as const }]
          : []),
      ],
    },
    {
      key: 'reading',
      label: '읽기 설정',
      icon: ReadingFontIcon,
      group: 'display',
      destinations: [
        { label: '기본 보기', target: 'basicView' },
        ...fields('기본 보기', 'palette', 'font', 'fontSize', 'width', 'pageSize', 'navigator'),
        ...fields('화면 연출', 'visual', 'scale', 'workDesign'),
        ...fields('응답 표시', 'response', 'language', 'collapse'),
        ...fields('읽기 스타일', 'style', 'emphasis', 'line', 'paragraph'),
        { label: '대사와 생각', target: 'dialogueAndThought' },
        ...fields('대사와 생각', 'dialogue', 'thought', 'quotes'),
      ],
    },
    {
      key: 'themes',
      label: '테마와 색상',
      icon: ThemeIcon,
      group: 'display',
      aliases: ['배경', '글꼴', '폰트', '이야기 UI', '봇별 테마', 'CSS', 'HTML'],
      destinations: fields('', 'layout', 'palette', 'themeManage'),
    },
    {
      key: 'model-workspace',
      label: '모델과 프로바이더',
      icon: ModelIcon,
      group: 'generation',
      aliases: [
        '프로바이더와 모델',
        'API 키',
        'API Key',
        'API 연결',
        'API 주소',
        '모델 선택',
        '프로바이더 선택',
        '사고 강도',
        '추론 강도',
        'Reasoning Effort',
        '생성 옵션',
      ],
      destinations: [
        { label: '역할별 모델', aliases: ['모델 선택', '프로바이더 선택'], target: 'modelRoles' },
        {
          label: '모델 프리셋',
          aliases: ['사고 강도', '추론 강도', 'Reasoning Effort', '생성 옵션'],
          target: 'modelPresets',
        },
        { label: '프로바이더', aliases: ['API 연결', 'API 주소'], target: 'providerConnections' },
        { label: '프로바이더 추가', aliases: ['새 프로바이더 입력'], target: 'providers' },
        ...fields('핵심 작업', 'main', 'translation'),
        ...fields('보조 작업', 'helper', 'illustrationPrompt', 'context', 'title', 'script'),
        ...fields(
          '작업 동작',
          'translationContext',
          'previousTokens',
          'translationLimit',
          'mainRefusal',
          'translationRefusal',
          'providerRetry',
          'translationRetries'
        ),
        ...fields('', 'judge'),
      ],
    },
    {
      key: 'prompts',
      label: '기본 프롬프트',
      icon: PromptIcon,
      group: 'generation',
      aliases: [
        '프롬프트 프리셋',
        '현재 프롬프트',
        '기본 옵션',
        '옵션 프리셋',
        '창작 프롬프트',
        '번역 프롬프트',
      ],
    },
    {
      key: 'generation',
      label: '생성 기본값',
      icon: OptionsIcon,
      group: 'generation',
      aliases: ['새 채팅 기본값'],
      destinations: [
        ...fields('새 채팅', 'mainLimit', 'storyUi', 'storyStyle'),
        { label: '생성과 표시', target: 'generationDisplay' },
        ...fields('생성과 표시', 'assets', 'titleLanguage'),
        ...fields('자동 번역', 'autoTranslate', 'translationLanguage', 'translationFallback'),
        { label: '거절 처리', target: 'refusalHandling' },
        ...fields('거절 처리', 'retry', 'retries', 'fallback', 'partial'),
        ...fields('프롬프트 캐시', 'cache', 'isolateLore'),
      ],
    },
    {
      key: 'lore',
      label: '로어 컨텍스트',
      icon: LoreIcon,
      group: 'generation',
      aliases: ['로어 기본값', '로어북'],
      destinations: loreFields,
    },
    {
      key: 'agent-permissions',
      label: '에이전트와 구독',
      icon: AgentIcon,
      group: 'tools',
      aliases: [
        'Antigravity',
        'ACP',
        '도우미 연결',
        '할당량',
        '잔여량',
        '크레딧',
        'Codex 연결',
        'ChatGPT',
        '로그인',
        '확인과 권한',
      ],
      destinations: [
        ...fields('', 'cli', 'subscription', 'instructions', 'mcpHistory'),
        ...fields(
          '확인과 권한',
          'helperConfirmPaidGeneration',
          'mcpAllowPaidGeneration',
          'mcpAllowDelete'
        ),
      ],
    },
    {
      key: 'illustrations',
      label: '삽화',
      icon: IllustrationIcon,
      group: 'tools',
      aliases: ['이미지 생성', '장면 분할 보조 모델'],
      destinations: [
        ...fields('생성 환경', 'autoImage'),
        ...fields('', 'codexImage', 'comfy', 'novel'),
        ...fields('Codex', 'refine', 'references'),
        ...fields('ComfyUI', 'comfyUrl'),
        ...fields('NovelAI', 'naiToken', 'qualityTags', 'characterRef'),
      ],
    },
    {
      key: 'monitoring',
      label: '사용량과 진단',
      icon: ActivityIcon,
      group: 'system',
      aliases: [
        '비용',
        '요금',
        '토큰',
        '호출 기록',
        'CSV 내보내기',
        '서버 지연',
        'SQLite',
        '쿼리',
        '메트릭',
        '응답 시간',
        '라우트 성능',
      ],
      destinations: [
        {
          label: '사용량',
          aliases: ['비용', '요금', '토큰', '호출 기록', 'CSV 내보내기'],
          target: 'usage',
        },
        {
          label: '서버 진단',
          aliases: ['서버 지연', 'SQLite', '쿼리', '메트릭', '응답 시간', '라우트 성능'],
          target: 'diagnostics',
        },
      ],
    },
    {
      key: 'data',
      label: '데이터 관리',
      icon: DataIcon,
      group: 'system',
      destinations: [
        { label: '백업과 복원' },
        ...fields(
          '백업과 복원',
          'backup',
          'restore',
          'scheduled',
          'backupTime',
          'retain',
          'importBackup'
        ),
      ],
    },
    {
      key: 'about',
      label: '앱 정보',
      icon: InfoIcon,
      group: 'system',
      aliases: [
        '버전',
        '빌드',
        '업데이트',
        '새 버전',
        '릴리스',
        '저작권',
        '사용 안내',
        '온보딩 가이드',
        '사용법',
        '도움말',
        '시작하기',
        'risuai',
        '리수',
        'charx',
        'risup',
        'risum',
      ],
    },
  ];
}

export const chatCategories = [
  {
    key: 'characters',
    label: '사용 자료',
    icon: BotIcon,
    group: '기본',
    aliases: [
      '봇',
      '캐릭터',
      '페르소나',
      '인물 자료',
      '카드',
      '로어북',
      '로어 추가',
      '제거',
      '순서',
    ],
  },
  {
    key: 'prompts',
    label: '생성 설정',
    icon: OptionsIcon,
    group: '기본',
    aliases: ['응답 요청 지침'],
    destinations: [
      ...fields('모델과 프롬프트', 'main', 'prompt', 'note'),
      ...fields(
        '표시와 자동 번역',
        'autoTranslate',
        'storyUi',
        'storyStyle',
        'assets',
        'aux',
        'guidance'
      ),
      ...fields('', 'advanced'),
      ...fields(
        '고급 실행 설정',
        'mainLimit',
        'retry',
        'retries',
        'partial',
        'cache',
        'isolateLore'
      ),
    ],
  },
  {
    key: 'story',
    label: '기억과 메모',
    icon: MemoryIcon,
    group: '기본',
    aliases: ['노트', '메모리', '로어 컨텍스트'],
    destinations: loreFields,
  },
  {
    key: 'images',
    label: '이미지',
    icon: ImagesIcon,
    group: '확장',
    aliases: ['이미지 생성'],
    destinations: fields('', 'imagePreset', 'imageManage', 'imageRef'),
  },
  {
    key: 'packages',
    label: '채팅 변수',
    icon: CodeIcon,
    group: '확장',
    aliases: ['카드 변수', '프리셋', '패키지', '기본값', '값 복원', 'JSON 편집', '변수 추가'],
  },
] as const;
export const chatSettingsEntries = settingsEntries(chatCategories);
