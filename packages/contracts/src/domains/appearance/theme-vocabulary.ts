export const THEME_COLOR_KEYS = [
  'bg',
  'nav',
  'panel',
  'surface',
  'surface-raised',
  'surface-active',
  'hover',
  'line',
  'input-border',
  'border-hover',
  'focus-ring',
  'text',
  'muted',
  'faint',
  'accent',
  'accent-ink',
  'accent-hover',
  'accent-hover-ink',
  'accent-text',
  'accent-line',
  'accent-soft',
  'user',
  'error',
  'error-ink',
  'error-bg',
  'error-line',
  'error-solid',
  'error-hover',
  'success',
  'success-bg',
  'success-line',
  'warning',
  'warning-bg',
  'warning-line',
  'info',
  'info-bg',
  'info-line',
  'shade',
] as const;

export const BUILTIN_THEME_IDS = [
  'builtin:forest',
  'builtin:cinematic',
  'builtin:letter',
  'builtin:scrapbook',
  'builtin:classic-frame',
] as const;

export const WORK_SURFACE_PALETTE_KEYS = [
  'paper',
  'surface',
  'ink',
  'muted',
  'border',
  'accent',
  'accentInk',
] as const;

const HEX_COLOR_RE = /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i;
const CSS_COLOR_FN_RE =
  /^(?:transparent|(?:rgba?|hsla?|oklch|oklab|lch|lab|hwb|color|color-mix)\([a-z0-9\s.,/%+\-#()]+?\))$/i;

export function isSafeThemeColor(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120 || /[;{}<>\\]|url\(|expression\(/i.test(trimmed))
    return false;
  return HEX_COLOR_RE.test(trimmed) || CSS_COLOR_FN_RE.test(trimmed);
}
