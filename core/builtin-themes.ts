import {
  cinematicTheme,
  classicFrameTheme,
  letterTheme,
  scrapbookTheme,
} from './narrative-themes.js';
import { DEFAULT_BUILTIN_THEME, type BuiltinThemeId, type Theme } from './themes.js';

export const BUILTIN_THEMES: (Theme & { id: BuiltinThemeId })[] = [
  DEFAULT_BUILTIN_THEME,
  { ...cinematicTheme, id: 'builtin:cinematic', revision: 6 },
  { ...letterTheme, id: 'builtin:letter', revision: 5 },
  { ...scrapbookTheme, id: 'builtin:scrapbook', revision: 6 },
  { ...classicFrameTheme, id: 'builtin:classic-frame', revision: 4 },
];

export function getBuiltinTheme(id: string): Theme | undefined {
  return BUILTIN_THEMES.find((theme) => theme.id === id);
}
