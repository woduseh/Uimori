import { storyUiStyles, type StoryUiStyleSetting } from '#story-ui/scan';

import { useThemes } from '../settings/ThemeContext.js';
import { themeText } from '../library/builtin-labels.js';
const _ko_storyUi_style: Record<string, string> = {
  auto: '자동',
  'blue-archive': '블루 아카이브',
  idol: '아이돌 스테이지',
  neon: '네온',
  horror: '호러',
  tactical: '택티컬',
  romance: '로맨스',
  default: '기본',
  'east-asian': '동양풍',
  fantasy: '서양 판타지',
  modern: '현대',
  period: '시대극',
  pop: '팝',
};

export function StoryUiStyleSelect({
  value,
  onChange,
  'aria-label': label,
}: {
  value: StoryUiStyleSetting;
  onChange: (value: StoryUiStyleSetting) => void;
  'aria-label'?: string;
}) {
  const { catalog } = useThemes();
  const themes = catalog.themes.filter((theme) => theme.storyUi);
  const unavailable =
    value.startsWith('theme:') && !themes.some((theme) => `theme:${theme.id}` === value);
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(event) => onChange(event.target.value as StoryUiStyleSetting)}
    >
      {unavailable && <option value={value}>{'사용할 수 없는 테마'}</option>}
      {(['auto', ...storyUiStyles] as const).map((style) => (
        <option key={style} value={style}>
          {_ko_storyUi_style[style] ?? style}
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
