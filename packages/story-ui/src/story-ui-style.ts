import { storyUiStyles } from '#contracts';
import { IDENTITY_PATTERN } from '../../../core/identity.js';
import type { Theme, ThemeCatalog } from '../../../core/themes.js';

export { storyUiStyles };

export type StoryUiStyle = (typeof storyUiStyles)[number];
type StoryUiThemeSetting = `theme:${string}`;
export type StoryUiStyleSetting = StoryUiStyle | 'auto' | StoryUiThemeSetting;
export type StoryUiPresentation = {
  style: StoryUiStyle;
  theme?: Theme;
};

export function isStoryUiStyle(value: unknown): value is StoryUiStyle {
  return typeof value === 'string' && (storyUiStyles as readonly string[]).includes(value);
}

export function normalizeStoryUiStyle(value: unknown): StoryUiStyle | undefined {
  return isStoryUiStyle(value) ? value : undefined;
}

export function isStoryUiThemeSetting(value: unknown): value is StoryUiThemeSetting {
  if (typeof value !== 'string' || !value.startsWith('theme:')) return false;
  const id = value.slice('theme:'.length);
  return id.length <= 100 && IDENTITY_PATTERN.test(id);
}

export function normalizeStoryUiStyleSetting(value: unknown): StoryUiStyleSetting | undefined {
  if (value === 'auto') return 'auto';
  const normalized = normalizeStoryUiStyle(value);
  if (normalized) return normalized;
  if (isStoryUiThemeSetting(value)) return value;
  return undefined;
}

export type StoryUiStyleMetadata = {
  style?: string;
  pin?: string;
  css?: string;
};

const PIN_SLOT_RE = /^[a-z][a-z0-9-]{0,23}$/u;

export function storyUiPinSlot(meta: StoryUiStyleMetadata | undefined): string | undefined {
  const pin = meta?.pin?.trim();
  return pin && PIN_SLOT_RE.test(pin) ? pin : undefined;
}

export function storyUiBlockCss(
  setting: StoryUiStyleSetting | undefined,
  meta: StoryUiStyleMetadata | undefined,
  presentation: StoryUiPresentation
): string {
  const css = meta?.css;
  return typeof css === 'string' &&
    css.trim().length > 0 &&
    (setting === undefined || setting === 'auto') &&
    !presentation.theme
    ? css
    : '';
}

function customStoryUiPresentation(
  catalog: ThemeCatalog | undefined,
  id: string | undefined
): StoryUiPresentation | undefined {
  const theme = id ? catalog?.themes.find((item) => item.id === id) : undefined;
  if (theme?.storyUi) {
    return {
      style: normalizeStoryUiStyle(theme.storyUi.baseStyle) ?? 'default',
      theme,
    };
  }
  return undefined;
}

export function resolveFixedStoryUiPresentation(
  setting: StoryUiStyleSetting | undefined,
  catalog?: ThemeCatalog,
  botId?: string
): StoryUiPresentation | undefined {
  const normalized = normalizeStoryUiStyle(setting);
  if (normalized) return { style: normalized };
  if (isStoryUiThemeSetting(setting)) {
    return customStoryUiPresentation(catalog, setting.slice('theme:'.length));
  }
  const botTheme = customStoryUiPresentation(
    catalog,
    botId ? catalog?.preferences.botStoryUiThemes?.[botId] : undefined
  );
  if (botTheme) return botTheme;
  return undefined;
}

export function resolveStoryUiPresentation(
  setting: StoryUiStyleSetting | undefined,
  meta: StoryUiStyleMetadata | undefined,
  catalog?: ThemeCatalog,
  botId?: string
): StoryUiPresentation {
  const selected = resolveFixedStoryUiPresentation(setting, catalog, botId);
  if (selected) return selected;
  const model = meta?.style;
  const modelStyle = normalizeStoryUiStyle(model);
  if (modelStyle) return { style: modelStyle };
  if (isStoryUiThemeSetting(model)) {
    const modelTheme = customStoryUiPresentation(catalog, model.slice('theme:'.length));
    if (modelTheme) return modelTheme;
  }
  return { style: 'default' };
}

export function resolveStoryUiStyle(
  setting: StoryUiStyleSetting | undefined,
  meta: StoryUiStyleMetadata | undefined
): StoryUiStyle {
  return resolveStoryUiPresentation(setting, meta).style;
}
