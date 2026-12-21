import type { ThemeColorKey, ThemeColors } from './themes.js';
import { RADIX_COLOR_SCALES } from './radix-colors.js';

export const THEME_PALETTE_ID = 'theme';
export type PaletteColors = Record<ThemeColorKey, string>;
export type ThemePalette = {
  id: string;
  title: string;
  description: string;
  colors: { light: PaletteColors; dark: PaletteColors };
};

type NeutralScale = 'gray' | 'mauve' | 'slate' | 'sage' | 'olive' | 'sand';
type AccentScale = 'gray' | 'grass' | 'jade' | 'bronze' | 'crimson' | 'indigo';
type ColorScale = readonly [undefined, ...string[]];

const WCAG_AA_TEXT_CONTRAST = 4.5;

export function relativeLuminance(hex: string) {
  const [red, green, blue] = [1, 3, 5].map((offset) => {
    const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

export function contrastRatio(first: string, second: string) {
  const [lighter, darker] = [relativeLuminance(first), relativeLuminance(second)].sort(
    (a, b) => b - a
  );
  return (lighter + 0.05) / (darker + 0.05);
}

function inkOn(background: string) {
  return contrastRatio('#000000', background) >= contrastRatio('#ffffff', background)
    ? '#000000'
    : '#ffffff';
}

function accentTextOn(accent: ColorScale, background: string) {
  return contrastRatio(accent[11], background) >= WCAG_AA_TEXT_CONTRAST ? accent[11] : accent[12];
}

function colors(
  mode: 'light' | 'dark',
  neutralName: NeutralScale,
  accentName: AccentScale
): PaletteColors {
  const scales = RADIX_COLOR_SCALES[mode];
  const neutral = scales[neutralName];
  const accent = scales[accentName];
  const { red, jade, amber, blue } = scales;
  return {
    bg: neutral[1],
    nav: neutral[2],
    panel: neutral[2],
    surface: neutral[3],
    'surface-raised': mode === 'light' ? neutral[1] : neutral[4],
    'surface-active': neutral[5],
    hover: neutral[4],
    line: neutral[6],
    'input-border': mode === 'light' ? neutral[9] : neutral[10],
    'border-hover': mode === 'light' ? neutral[10] : neutral[11],
    'focus-ring': accent[11],
    text: neutral[12],
    muted: neutral[11],
    faint: neutral[11],
    accent: accent[9],
    'accent-ink': inkOn(accent[9]),
    'accent-hover': accent[10],
    'accent-hover-ink': inkOn(accent[10]),
    'accent-text': accentTextOn(accent, neutral[2]),
    'accent-line': accent[10],
    'accent-soft': mode === 'light' ? accent[3] : accent[4],
    user: accent[3],
    error: mode === 'light' ? '#b31d24' : red[11],
    'error-ink': '#000000',
    'error-bg': red[3],
    'error-line': red[7],
    'error-solid': red[9],
    'error-hover': red[10],
    success: mode === 'light' ? jade[12] : jade[11],
    'success-bg': jade[3],
    'success-line': jade[7],
    warning: mode === 'light' ? amber[12] : amber[11],
    'warning-bg': amber[3],
    'warning-line': amber[7],
    info: mode === 'light' ? blue[12] : blue[11],
    'info-bg': blue[3],
    'info-line': blue[7],
    shade: mode === 'light' ? '#00000099' : '#000000b3',
  };
}

export type BuiltinPaletteId =
  | 'ui'
  | 'forest'
  | 'cream'
  | 'charcoal'
  | 'midnight'
  | 'rose'
  | 'sage';
function palette(
  id: BuiltinPaletteId,
  title: string,
  description: string,
  neutral: NeutralScale,
  accent: AccentScale
): ThemePalette {
  return {
    id,
    title,
    description,
    colors: { light: colors('light', neutral, accent), dark: colors('dark', neutral, accent) },
  };
}

export const DEFAULT_PALETTE_COLORS: ThemePalette['colors'] = {
  light: {
    ...colors('light', 'sand', 'indigo'),
    bg: '#f5f2eb',
    nav: '#ede8df',
    panel: '#faf8f4',
    surface: '#e6e0d5',
    'surface-raised': '#fdfcf9',
    'surface-active': '#dad2c5',
    hover: '#e2dcd1',
    line: '#d5cec2',
    'input-border': '#8e8678',
    'border-hover': '#877f73',
    'focus-ring': '#2c385c',
    text: '#1e222d',
    muted: '#585960',
    faint: '#606168',
    accent: '#273046',
    'accent-ink': '#fbf3e4',
    'accent-hover': '#1e2638',
    'accent-hover-ink': '#fbf3e4',
    'accent-text': '#2c385c',
    'accent-line': '#8f846e',
    'accent-soft': '#e8e2d5',
    user: '#ece7dc',
  },
  dark: {
    ...colors('dark', 'slate', 'bronze'),
    bg: '#171920',
    nav: '#1d2029',
    panel: '#20232d',
    surface: '#262a36',
    'surface-raised': '#2a2f3c',
    'surface-active': '#343a4a',
    hover: '#2c313f',
    line: '#353a47',
    'input-border': '#777f94',
    'border-hover': '#7a8196',
    'focus-ring': '#f0d7b0',
    text: '#ebe7df',
    muted: '#aaa6a0',
    faint: '#9c9892',
    accent: '#ecd3ad',
    'accent-ink': '#181b24',
    'accent-hover': '#f5e0be',
    'accent-hover-ink': '#181b24',
    'accent-text': '#f0d7b0',
    'accent-line': '#8f7e62',
    'accent-soft': '#2c2b29',
    user: '#222632',
  },
};

export const FOREST_ATELIER_PALETTE_COLORS: ThemePalette['colors'] = {
  light: {
    ...colors('light', 'sage', 'jade'),
    bg: '#faf9f5',
    nav: '#f1f2ed',
    panel: '#fcfbf8',
    surface: '#e7e9e2',
    'surface-raised': '#ffffff',
    'surface-active': '#d9ddd4',
    hover: '#e2e5dd',
    line: '#d5d8d0',
    'input-border': '#878e84',
    'border-hover': '#777e75',
    'focus-ring': '#1e4635',
    text: '#181a19',
    muted: '#545955',
    faint: '#606661',
    accent: '#1e4635',
    'accent-ink': '#ffffff',
    'accent-hover': '#163628',
    'accent-hover-ink': '#ffffff',
    'accent-text': '#1e4635',
    'accent-line': '#5d8c73',
    'accent-soft': '#e2ece5',
    user: '#edf1ee',
  },
  dark: {
    ...colors('dark', 'sage', 'jade'),
    bg: '#121514',
    nav: '#171b19',
    panel: '#1a1f1d',
    surface: '#212724',
    'surface-raised': '#252c29',
    'surface-active': '#2f3834',
    hover: '#262e2b',
    line: '#313a36',
    'input-border': '#718079',
    'border-hover': '#72827a',
    'focus-ring': '#84cfa7',
    text: '#e6e8e5',
    muted: '#a3aaa6',
    faint: '#969e99',
    accent: '#7ec8a0',
    'accent-ink': '#0e1f17',
    'accent-hover': '#93d4b1',
    'accent-hover-ink': '#0e1f17',
    'accent-text': '#88d1aa',
    'accent-line': '#4d8a6d',
    'accent-soft': '#1e2d26',
    user: '#1b221f',
  },
};

export const BUILTIN_PALETTES: ThemePalette[] = [
  {
    id: 'ui',
    title: '고서관 (우이)',
    description: '따뜻한 오트밀 종이와 짙은 고서 네이비, 금박 책갈피 포인트',
    colors: DEFAULT_PALETTE_COLORS,
  },
  {
    id: 'forest',
    title: '수묵과 숲',
    description: '맑은 한지 미색과 깊은 먹빛 활자, 소나무 숲 포인트',
    colors: FOREST_ATELIER_PALETTE_COLORS,
  },
  palette('cream', '크림', '따뜻한 종이와 잉크의 온기', 'sand', 'bronze'),
  palette('charcoal', '차콜', '중립적인 회색과 또렷한 활자', 'gray', 'gray'),
  palette('midnight', '미드나이트', '청회색 바탕과 선명한 푸른 포인트', 'slate', 'indigo'),
  palette('rose', '로즈', '절제된 분홍빛과 부드러운 대비', 'mauve', 'crimson'),
  palette('sage', '세이지', '옅은 허브빛과 고요한 청록 포인트', 'sage', 'jade'),
];

export function isPaletteId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    (id === THEME_PALETTE_ID || BUILTIN_PALETTES.some((palette) => palette.id === id))
  );
}

export type PaletteDefinition = {
  title: string;
  description: string;
  colors: { light: ThemeColors; dark: ThemeColors };
};
export type Palette = PaletteDefinition & { id: string; revision: number };
