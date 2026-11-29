export { MAX_FONT_BYTES } from '#contracts';
export type { FontAsset, FontCatalog, FontFormat, FontPreferences } from '#contracts';
export const defaultAppFont =
  '"Pretendard Variable", "Pretendard", "SUIT Variable", -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Noto Sans KR", "Segoe UI", "Malgun Gothic", sans-serif';
export const fontFamily = (id: string) => `uimori-font-${id}`;
