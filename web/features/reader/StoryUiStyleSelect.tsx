import { storyUiStyles, type StoryUiStyleSetting } from '#story-ui/scan';

import { useThemes } from '../settings/ThemeContext.js';
import { storyUiStyleLabel, themeText } from '../library/builtin-labels.js';

export function StoryUiStyleSelect({
  value,
  onChange,
  botId,
  'aria-label': label,
}: {
  value: StoryUiStyleSetting;
  onChange: (value: StoryUiStyleSetting) => void;
  botId?: string;
  'aria-label'?: string;
}) {
  const { catalog } = useThemes();
  const themes = catalog.themes.filter((theme) => theme.storyUi);
  const unavailable =
    value.startsWith('theme:') && !themes.some((theme) => `theme:${theme.id}` === value);
  const botThemeId = botId ? catalog.preferences.botStoryUiThemes?.[botId] : undefined;
  const botTheme = botThemeId ? themes.find((theme) => theme.id === botThemeId) : undefined;
  const autoLabel = botTheme
    ? `자동 (봇 테마: ${themeText(botTheme).title})`
    : botThemeId
      ? '자동 (봇 테마 사용 불가)'
      : storyUiStyleLabel('auto');
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(event) => onChange(event.target.value as StoryUiStyleSetting)}
    >
      {unavailable && <option value={value}>{'사용할 수 없는 테마'}</option>}
      {(['auto', ...storyUiStyles] as const).map((style) => (
        <option key={style} value={style}>
          {style === 'auto' ? autoLabel : storyUiStyleLabel(style)}
        </option>
      ))}
      {themes.map((theme) => (
        <option key={theme.id} value={`theme:${theme.id}`}>
          {themeText(theme).title}
        </option>
      ))}
    </select>
  );
}
