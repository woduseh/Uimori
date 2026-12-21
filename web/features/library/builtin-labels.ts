import type { ProviderProtocol } from '../../../core/product.js';
import type { TokenizerProfileId } from '../../../core/tokenizer-profiles.js';
import type { UsageKind } from '#contracts';
import { normalizeStoryUiStyle, type StoryUiStyle } from '#story-ui/scan';
import type { BuiltinThemeId, ThemeColorKey } from '../../../core/themes.js';
import type { BuiltinPaletteId } from '../../../core/theme-palettes.js';
import { DEFAULT_ILLUSTRATION_PRESET_ID } from '../../../core/illustration-presets.js';

const providerLabels: Record<ProviderProtocol, () => string> = {
  'codex-app-server-v1': () => 'Codex, ChatGPT 구독',
  'fixture-sse-v1': () => '로컬 fixture (검사용)',
  'vertex-gemini-v1': () => 'Google Vertex AI',
  'google-gemini-v1': () => 'Google AI Studio Gemini',
  'openai-responses-v1': () => 'OpenAI Responses',
  'anthropic-messages-v1': () => 'Anthropic Messages',
  'vercel-chat-v1': () => 'Vercel AI Gateway',
  'deepseek-chat-v1': () => 'DeepSeek, OpenAI 호환',
  'openai-chat-v1': () => 'OpenAI 호환, 별도 프로바이더',
};
const providerLimitationKeys: Record<ProviderProtocol, readonly string[]> = {
  'codex-app-server-v1': [
    '서버의 공식 Codex 실행기에 직접 로그인해 사용해요. API 키를 저장하지 않아요.',
    '도구 실행은 우이모리가 관리해요. 최대 출력 토큰은 출력량을 조절하는 참고값이며, 실제 출력이 이 값을 넘을 수 있어요.',
    '작업 횟수와 내부 모델 호출 횟수는 별개예요.',
    'Risu 프롬프트는 메시지 역할과 순서를 담은 JSON으로 전달해요. Codex 자체 지침도 추가돼 API에 메시지를 직접 보낼 때와 역할 해석이 다를 수 있어요. 응답 시작 부분을 미리 채우는 prefill과 캐시 사용을 필수로 지정하는 옵션은 지원하지 않아요.',
  ],
  'fixture-sse-v1': [
    '이 컴퓨터의 127.0.0.1 또는 [::1] 주소에서만 사용하는 검사용 연결이에요.',
    '모델 목록은 로컬 검사 서버에서 가져와요.',
  ],
  'vertex-gemini-v1': [
    'Vertex AI Gemini 연결은 global, us, eu 위치를 지원하며 global에서는 지연 할인(비동기, 50% 할인) 실행을 사용할 수 있어요.',
    '등록한 Vertex 인증으로 Google Model Garden의 Gemini 목록을 조회할 수 있어요.',
    'ADC는 서버의 GOOGLE_APPLICATION_CREDENTIALS에 지정한 파일을 사용해요.',
  ],
  'google-gemini-v1': [
    'Google AI Studio에서 발급한 Gemini API 키로 공식 Gemini 서비스에 연결해요. Google Cloud 서비스 계정은 필요하지 않아요.',
    '공식 Gemini API에서 생성과 모델 목록 조회에 같은 API 키를 사용해요. 실시간 일반, 유연, 우선 등급을 선택할 수 있어요.',
    '요금은 모델 프리셋에서 직접 설정해요.',
  ],
  'openai-responses-v1': [
    '서버에서 허용한 HTTPS 주소나 이 컴퓨터의 로컬 HTTP 주소를 사용할 수 있어요.',
  ],
  'anthropic-messages-v1': [
    '공식 API 기본 주소와 API 키 인증을 사용해요.',
    'Claude 모델의 추론 강도와 사고 모드를 모델이 지원하는 조합으로 사용해요.',
  ],
  'vercel-chat-v1': [
    'Vercel의 공식 API 기본 주소에서 Chat Completions 형식을 사용해요.',
    '모델 계열을 선택하면 OpenAI, Anthropic, Google, DeepSeek, xAI 계열의 생성 옵션을 같은 게이트웨이에서 사용할 수 있어요. providerOptions는 추가 라우팅이나 새 프로바이더 옵션용이에요.',
  ],
  'deepseek-chat-v1': [
    'DeepSeek 공식 주소에서 OpenAI Chat Completions 형식을 사용해요.',
    'V4 Pro와 V4.1 Flash를 지원해요. Reasoning Effort의 none은 사고를 끄며 기본값은 high예요.',
    '사고를 켜면 temperature를 사용할 수 없어요.',
  ],
  'openai-chat-v1': ['서버에서 허용한 HTTPS 주소나 이 컴퓨터의 로컬 HTTP 주소를 사용할 수 있어요.'],
};
export const providerLabel = (protocol: ProviderProtocol): string => providerLabels[protocol]();
export const providerLimitations = (protocol: ProviderProtocol): string[] =>
  providerLimitationKeys[protocol].map((key) => key);

export const judgmentProviderNames: Record<string, string> = {
  typesafe: 'TypeSafe AI (JEV 판단)',
  openai: 'OpenAI 판단 모델',
  gemini: 'Gemini 판단 모델',
  'openai-compatible': 'OpenAI 호환 판단',
  'typesafe-compatible': 'TypeSafe 호환 판단',
  compatible: '호환 API',
};
export const judgmentProviderLabel = (provider: string): string =>
  judgmentProviderNames[provider] ?? provider;

const tokenizerLabels: Record<TokenizerProfileId, () => string> = {
  'openai-o200k': () => 'OpenAI o200k_base',
  'openai-cl100k': () => 'OpenAI cl100k_base',
  'gemini-gemma3': () => 'Gemini, Gemma 3 토크나이저',
  'gemini-gemma4': () => 'Gemini, Gemma 4 토크나이저',
  'deepseek-v3': () => 'DeepSeek V3.2',
  'deepseek-v4': () => 'DeepSeek V4 Pro',
  'deepseek-v4.1': () => 'DeepSeek V4.1 Flash',
  'glm-4.7': () => 'GLM 4.5 / 4.6 / 4.7',
  'glm-5': () => 'GLM 5 / 5.1 / 5.2',
  'kimi-k2': () => 'Kimi K2 / K2.5',
  'claude-legacy': () => 'Claude (근사)',
  'grok-estimate': () => 'Grok (근사)',
  generic: () => '일반 (근사)',
};
export const tokenizerLabel = (id: TokenizerProfileId): string => tokenizerLabels[id]();

const usageKindKeys: Record<UsageKind, string> = {
  writing: '본문 작성',
  translation: '번역',
  'input-translation': '입력 번역',
  'story-guide': '원작 참고',
  summary: '컨텍스트 요약',
  advisor: '협업 조언',
  helper: '도우미',
  'helper-artifact': '도우미 산출물',
  judgment: '판정',
  image: '삽화와 이미지',
  status: '상태 작업',
  script: '카드 스크립트',
  title: '제목',
  'connection-test': '연결 테스트',
  unclassified: '용도 미분류',
};
export const usageKindLabel = (kind: string): string =>
  Object.hasOwn(usageKindKeys, kind)
    ? usageKindKeys[kind as UsageKind]
    : usageKindKeys.unclassified;

type BuiltinText = { title: string; description: string };
type BuiltinKeys = { title: string; description: string };
const themeKeys: Record<BuiltinThemeId, BuiltinKeys> = {
  'builtin:forest': {
    title: '기본',
    description: '군더더기 없는 기본 읽기 레이아웃',
  },
  'builtin:cinematic': {
    title: '시네마틱',
    description: '가장자리로 스며드는 등장인물과 긴 이야기를 담은 장면',
  },
  'builtin:letter': {
    title: '편지지',
    description: '작은 인물 사진과 섬세한 줄, 여백이 있는 한 장의 편지',
  },
  'builtin:scrapbook': {
    title: '스크랩북',
    description: '테이프로 붙인 인물 사진과 나란히 놓인 기록',
  },
  'builtin:classic-frame': {
    title: '클래식 프레임',
    description: '얇은 사각 프레임 안에 인물과 이야기를 나란히 담은 정갈한 장면',
  },
};
const paletteKeys: Record<BuiltinPaletteId, BuiltinKeys> = {
  ui: {
    title: '고서관 (우이)',
    description: '따뜻한 오트밀 종이와 짙은 고서 네이비, 금박 책갈피 포인트',
  },
  forest: {
    title: '수묵과 숲',
    description: '맑은 한지 미색과 깊은 먹빛 활자, 소나무 숲 포인트',
  },
  cream: {
    title: '크림',
    description: '따뜻한 종이와 잉크의 온기',
  },
  charcoal: {
    title: '차콜',
    description: '중립적인 회색과 또렷한 활자',
  },
  midnight: {
    title: '미드나이트',
    description: '청회색 바탕과 선명한 푸른 포인트',
  },
  rose: { title: '로즈', description: '절제된 분홍빛과 부드러운 대비' },
  sage: { title: '세이지', description: '옅은 허브빛과 고요한 청록 포인트' },
};

type Labeled = { id: string; title: string; description?: string };
const builtinText = (keys: Record<string, BuiltinKeys>, item: Labeled): BuiltinText =>
  Object.hasOwn(keys, item.id)
    ? { title: keys[item.id].title, description: keys[item.id].description }
    : { title: item.title, description: item.description ?? '' };
export const themeText = (theme: Labeled): BuiltinText => builtinText(themeKeys, theme);
export const paletteText = (palette: Labeled & { revision?: number }): BuiltinText =>
  builtinText(palette.revision === undefined ? paletteKeys : {}, palette);
export const illustrationPresetText = (preset: Labeled): BuiltinText =>
  builtinText(
    {
      [DEFAULT_ILLUSTRATION_PRESET_ID]: {
        title: '기본',
        description: '추가 화풍 지침 없이 Codex로 장면과 캐릭터를 따라 그려요.',
      },
    },
    preset
  );
export const illustrationPresetTitle = (preset: Labeled): string =>
  illustrationPresetText(preset).title;

const storyUiStyleLabels: Record<StoryUiStyle | 'auto', string> = {
  auto: '자동',
  default: '기본',
  modern: '현대',
  editorial: '종이와 인쇄',
  'east-asian': '동양풍',
  tactical: '택티컬',
  neon: '네온',
};
export const storyUiStyleLabel = (style: string): string => {
  if (style === 'auto') return storyUiStyleLabels.auto;
  const normalized = normalizeStoryUiStyle(style);
  return normalized ? storyUiStyleLabels[normalized] : style;
};

const themeColorLabels: Record<ThemeColorKey, string> = {
  bg: '바탕',
  nav: '사이드바',
  panel: '패널',
  surface: '표면',
  'surface-raised': '높은 표면',
  'surface-active': '선택된 표면',
  hover: '마우스 올린 배경',
  line: '구분선',
  'input-border': '입력창 테두리',
  'border-hover': '마우스 올린 테두리',
  'focus-ring': '키보드 초점',
  text: '본문',
  muted: '보조 글자',
  faint: '흐린 글자',
  accent: '강조',
  'accent-ink': '강조 위 글자',
  'accent-hover': '강조 버튼 호버',
  'accent-hover-ink': '강조 호버 글자',
  'accent-text': '강조 글자',
  'accent-line': '강조 테두리',
  'accent-soft': '옅은 강조',
  user: '요청 배경',
  error: '오류 글자',
  'error-ink': '오류 버튼 글자',
  'error-bg': '오류 배경',
  'error-line': '오류 테두리',
  'error-solid': '오류 버튼',
  'error-hover': '오류 버튼 호버',
  success: '성공 글자',
  'success-bg': '성공 배경',
  'success-line': '성공 테두리',
  warning: '주의 글자',
  'warning-bg': '주의 배경',
  'warning-line': '주의 테두리',
  info: '정보 글자',
  'info-bg': '정보 배경',
  'info-line': '정보 테두리',
  shade: '배경 오버레이',
};
export const themeColorLabel = (key: ThemeColorKey): string => themeColorLabels[key] ?? key;
