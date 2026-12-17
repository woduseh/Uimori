import type {
  NativeFigureScale,
  NativeFigureStyleName,
  NativeProseDialogue,
  NativeProseDivider,
  NativeProseFrame,
  NativeProseSurface,
  NativeProseTypeface,
  NativeStageAspect,
  NativeStageFraming,
  NativeVisualAtmosphere,
  NativeVisualDensity,
  NativeVisualPresetMode,
  NativeVisualRole,
  NativeVisualUse,
} from '../../../core/native-work.js';

export const VISUAL_DENSITY_LABELS: Record<NativeVisualDensity, string> = {
  off: '끄기',
  subtle: '은은하게',
  expressive: '풍부하게',
  vn: 'VN 무대',
};

export const PROSE_SURFACE_LABELS: Record<NativeProseSurface, string> = {
  plain: '기본',
  stationery: '편지지',
  paper: '종이',
  linen: '린넨',
  manga: '만화 원고지',
  film: '필름',
  night: '밤하늘',
};

export const PROSE_TYPEFACE_LABELS: Record<NativeProseTypeface, string> = {
  reader: '독자 설정 따름',
  serif: '명조체',
  sans: '고딕체',
  editorial: '출판 명조',
  hand: '손글씨 느낌',
};

export const PROSE_FRAME_LABELS: Record<NativeProseFrame, string> = {
  none: '없음',
  letter: '편지 틀',
  panel: '만화 칸',
  book: '책 페이지',
};

export const PROSE_DIALOGUE_LABELS: Record<NativeProseDialogue, string> = {
  plain: '기본',
  accent: '강조 밑줄',
  bubble: '말풍선 음영',
  marker: '형광펜 표시',
};

export const PROSE_DIVIDER_LABELS: Record<NativeProseDivider, string> = {
  line: '단선',
  ornament: '장식 문양 (❖)',
  camellia: '동백꽃 (❀)',
  stars: '별자리 (✦)',
  film: '필름 눈금',
  manga: '만화 이중선',
};

export const FIGURE_STYLE_LABELS: Record<NativeFigureStyleName, string> = {
  plain: '기본',
  polaroid: '폴라로이드',
  editorial: '에디토리얼',
  manga: '만화 컷',
  cinema: '시네마 와이드',
  print: '인화지 액자',
  paper: '마스킹 테이프',
};

export const FIGURE_SCALE_LABELS: Record<NativeFigureScale, string> = {
  sm: '작게',
  md: '보통',
  lg: '크게',
};

export const STAGE_ASPECT_LABELS: Record<NativeStageAspect, string> = {
  '16:9': '16:9 (표준)',
  '4:3': '4:3 (클래식)',
  wide: '21:9 (와이드)',
};

export const STAGE_FRAMING_LABELS: Record<NativeStageFraming, string> = {
  bust: '상반신 (클로즈업)',
  knee: '무릎 위 (표준)',
  full: '전신',
};

export const VISUAL_ATMOSPHERE_LABELS: Record<NativeVisualAtmosphere, string> = {
  clear: '맑음 (기본)',
  day: '낮 햇살',
  dusk: '노을',
  night: '밤',
  rain: '비',
  blackout: '암전',
  festival: '축제 조명',
  comic: '만화 톤',
};

export const VISUAL_ROLE_LABELS: Record<NativeVisualRole, string> = {
  background: '배경',
  cutout: '스탠딩',
  portrait: '인물',
  cg: 'CG',
  prop: '소품',
  icon: '아이콘',
  illustration: '삽화',
};

export const VISUAL_USE_LABELS: Record<NativeVisualUse, string> = {
  ambient: '자동 배치',
  cue: '신호 사용',
  explicit: '명시 전용',
  hidden: '숨김',
};

export const VISUAL_PRESET_MODE_LABELS: Record<NativeVisualPresetMode, string> = {
  stage: 'VN 무대',
  portrait: '인물 중심',
  figure: '삽화 중심',
  none: '연출 없음',
};
