import { IDENTITY_PATTERN } from '../../../core/identity.js';
import type { NativeStoryUiPresentation } from '../../../core/native-work.js';
import type { Theme, ThemeCatalog } from '../../../core/themes.js';
import { storyUiStyles } from '#contracts';

export { storyUiStyles };

export type StoryUiStyle = (typeof storyUiStyles)[number];
type StoryUiThemeSetting = `theme:${string}`;
export type StoryUiStyleSetting = StoryUiStyle | 'auto' | StoryUiThemeSetting;
export type WorkStoryUiStyleInput = Pick<
  NativeStoryUiPresentation,
  'baseStyle' | 'tokens' | 'looks'
>;
export type StoryUiPresentation = {
  style: StoryUiStyle;
  theme?: Theme;
  workStoryUi?: WorkStoryUiStyleInput;
};

export function isStoryUiStyle(value: unknown): value is StoryUiStyle {
  return typeof value === 'string' && (storyUiStyles as readonly string[]).includes(value);
}
export function isStoryUiThemeSetting(value: unknown): value is StoryUiThemeSetting {
  if (typeof value !== 'string' || !value.startsWith('theme:')) return false;
  const id = value.slice('theme:'.length);
  return id.length <= 100 && IDENTITY_PATTERN.test(id);
}
export function isStoryUiStyleSetting(value: unknown): value is StoryUiStyleSetting {
  return value === 'auto' || isStoryUiStyle(value) || isStoryUiThemeSetting(value);
}

function blockMetadata(messages: unknown, key: 'style' | 'css' | 'pin'): unknown {
  const record = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value);
  const message = Array.isArray(messages) ? messages[0] : undefined;
  const surface = record(message) ? message.createSurface : undefined;
  const dataModel = record(surface) ? surface.dataModel : undefined;
  const metadata = record(dataModel) ? dataModel._uimori : undefined;
  return record(metadata) ? metadata[key] : undefined;
}
const modelStoryUiStyle = (messages: unknown) => blockMetadata(messages, 'style');

export function storyUiPinSlot(messages: unknown): string | undefined {
  const pin = blockMetadata(messages, 'pin');
  return typeof pin === 'string' && /^[a-z][a-z0-9-]{0,23}$/u.test(pin) ? pin : undefined;
}

export function storyUiBlockCss(
  setting: StoryUiStyleSetting | undefined,
  messages: unknown,
  presentation: StoryUiPresentation
): string {
  const css = blockMetadata(messages, 'css');
  return typeof css === 'string' &&
    (setting === undefined || setting === 'auto') &&
    !presentation.theme
    ? css
    : '';
}

function customStoryUiPresentation(
  catalog: ThemeCatalog | undefined,
  id: string | undefined
): StoryUiPresentation | undefined {
  const theme = id && catalog?.themes.find((item) => item.id === id);
  if (theme && theme.storyUi) return { style: theme.storyUi.baseStyle, theme };
}

export function resolveFixedStoryUiPresentation(
  setting: StoryUiStyleSetting | undefined,
  catalog?: ThemeCatalog,
  botId?: string,
  workStoryUi?: WorkStoryUiStyleInput
): StoryUiPresentation | undefined {
  if (isStoryUiStyle(setting)) return { style: setting };
  if (isStoryUiThemeSetting(setting)) {
    return customStoryUiPresentation(catalog, setting.slice('theme:'.length));
  }
  const botTheme = customStoryUiPresentation(
    catalog,
    botId ? catalog?.preferences.botStoryUiThemes?.[botId] : undefined
  );
  if (botTheme) return botTheme;
  if (workStoryUi && isStoryUiStyle(workStoryUi.baseStyle)) {
    return { style: workStoryUi.baseStyle, workStoryUi };
  }
  return undefined;
}

export function resolveStoryUiPresentation(
  setting: StoryUiStyleSetting | undefined,
  messages: unknown,
  catalog?: ThemeCatalog,
  botId?: string,
  workStoryUi?: WorkStoryUiStyleInput
): StoryUiPresentation {
  const selected = resolveFixedStoryUiPresentation(setting, catalog, botId, workStoryUi);
  if (selected) return selected;
  const hasWorkOverrides = Boolean(
    workStoryUi &&
      (workStoryUi.tokens || (workStoryUi.looks && Object.keys(workStoryUi.looks).length > 0))
  );
  const workOverride = hasWorkOverrides ? { workStoryUi } : {};
  const model = modelStoryUiStyle(messages);
  if (isStoryUiStyle(model)) return { style: model, ...workOverride };
  if (isStoryUiThemeSetting(model)) {
    const modelTheme = customStoryUiPresentation(catalog, model.slice('theme:'.length));
    if (modelTheme) return modelTheme;
  }
  return { style: 'default', ...workOverride };
}

export function resolveStoryUiStyle(
  setting: StoryUiStyleSetting | undefined,
  messages: unknown
): StoryUiStyle {
  return resolveStoryUiPresentation(setting, messages).style;
}
