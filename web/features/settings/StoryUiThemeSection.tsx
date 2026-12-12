import type { StoryUiStyle } from '#story-ui/scan';
import type { Theme, ThemeDefinition } from '../../../core/themes.js';
import { AddIcon } from '../../ui/ui-icons.js';
import { themeText } from '../library/builtin-labels.js';
import { ThemeGrid, type ThemeCardActions } from './ThemeGrid.js';
import type { ThemeBotOption } from './ThemeScopeBar.js';
import { baselineThemeColors } from './theme-color-input.js';

const namedStoryUiBaseSwatches: Record<
  Exclude<StoryUiStyle, 'default'>,
  readonly [string, string, string, string]
> = {
  'east-asian': ['#f4efe2', '#fbf7ec', '#a8372a', '#1f221f'],
  fantasy: ['#f1e5c8', '#f9f0da', '#8a6418', '#35291d'],
  modern: ['#f2f5fb', '#ffffff', '#0071e3', '#111827'],
  period: ['#eee8dd', '#f8f4ec', '#7a3b34', '#262120'],
  'blue-archive': ['#f3f7f8', '#ffffff', '#77d4fb', '#2a323e'],
  idol: ['#ffffff', '#f6f3fb', '#e3206f', '#1f1830'],
  neon: ['#08090d', '#10141c', '#fcee0a', '#d9f6f4'],
  horror: ['#0c0b0b', '#171413', '#c4b9ad', '#d2cbc3'],
  tactical: ['#e9e8dc', '#f3f2e8', '#4c5a2a', '#20241a'],
  romance: ['#fbf3ee', '#fffaf6', '#b24c63', '#4a3438'],
  pop: ['#ffffff', '#f5f5f5', '#e60012', '#111111'],
};

function extractRootDeclarations(cleanedCss: string): string {
  const rootStart = /(?:^|[}\s])&\s*\{/u.exec(cleanedCss);
  if (!rootStart) return '';
  let index = rootStart.index + rootStart[0].length;
  let depth = 0;
  let out = '';
  let quote = '';
  for (; index < cleanedCss.length; index++) {
    const ch = cleanedCss[index]!;
    if (quote) {
      if (ch === '\\') {
        if (depth === 0) out += ch + (cleanedCss[index + 1] ?? '');
        index++;
        continue;
      }
      if (ch === quote) quote = '';
      if (depth === 0) out += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      if (depth === 0) out += ch;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      if (depth === 0) break;
      depth--;
      if (depth === 0) out += ';';
    } else if (depth === 0) {
      out += ch;
    }
  }
  return out;
}

function readStoryUiProperty(
  cleanedCss: string,
  rootBlock: string,
  pattern: RegExp
): string | undefined {
  const raw =
    (rootBlock ? pattern.exec(rootBlock)?.[1] : undefined) ?? pattern.exec(cleanedCss)?.[1];
  const value = raw?.replace(/\s*!\s*important\s*$/iu, '').trim();
  return value || undefined;
}

export function storyUiCardPreview(
  storyUi: NonNullable<ThemeDefinition['storyUi']>,
  mode: 'light' | 'dark'
): {
  swatches: [string, string, string, string];
  colorScheme: 'light' | 'dark';
} {
  const cleaned = storyUi.css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rootBlock = extractRootDeclarations(cleaned);
  const explicitScheme = readStoryUiProperty(
    cleaned,
    rootBlock,
    /color-scheme\s*:\s*([^;{}]+)/i
  )?.toLowerCase();
  const colorScheme: 'light' | 'dark' =
    explicitScheme === 'light' || explicitScheme === 'dark'
      ? explicitScheme
      : storyUi.baseStyle === 'neon' || storyUi.baseStyle === 'horror'
        ? 'dark'
        : storyUi.baseStyle === 'default'
          ? mode
          : 'light';
  const readVar = (name: string) => {
    const value = readStoryUiProperty(
      cleaned,
      rootBlock,
      new RegExp(`--story-${name}\\s*:\\s*([^;{}]+)`)
    );
    return value && !/var\(|url\(/iu.test(value) ? value : undefined;
  };
  const fallbackColors = baselineThemeColors[colorScheme];
  const base: readonly [string, string, string, string] =
    storyUi.baseStyle === 'default'
      ? [fallbackColors.panel, fallbackColors.surface, fallbackColors.accent, fallbackColors.text]
      : namedStoryUiBaseSwatches[storyUi.baseStyle];
  return {
    swatches: [
      readVar('paper') ?? base[0],
      readVar('surface') ?? base[1],
      readVar('accent') ?? base[2],
      readVar('ink') ?? base[3],
    ],
    colorScheme,
  };
}

export function StoryUiThemeSection({
  themes,
  mode,
  selectedBot,
  selectedStoryUiId,
  hasScopeBot,
  hasAnyBot,
  actions,
  onSelectBotScope,
  onChooseStoryUi,
}: {
  themes: Theme[];
  mode: 'light' | 'dark';
  selectedBot?: ThemeBotOption;
  selectedStoryUiId: string;
  hasScopeBot: boolean;
  hasAnyBot: boolean;
  actions: ThemeCardActions;
  onSelectBotScope: () => void;
  onChooseStoryUi: (botId: string, themeId: string | null) => void;
}) {
  const { disabled, loading, onEdit } = actions;
  const canChooseBotStoryUi = Boolean(selectedBot);
  if (themes.length === 0 && !canChooseBotStoryUi) return null;
  const selectedTheme =
    canChooseBotStoryUi && selectedStoryUiId
      ? themes.find((theme) => theme.id === selectedStoryUiId)
      : undefined;

  return (
    <section className="theme-dimension" aria-labelledby="story-ui-default-heading">
      <div className="theme-dimension-heading">
        <div>
          <h3 id="story-ui-default-heading">{'이야기 UI 테마'}</h3>
          {selectedBot ? (
            <small>
              {`${selectedBot.title}, ${
                selectedTheme
                  ? `${themeText(selectedTheme).title} 적용 중`
                  : selectedStoryUiId
                    ? '사용할 수 없는 테마'
                    : '모델 스타일 따르기'
              }`}
            </small>
          ) : !hasAnyBot ? (
            <small>{'봇을 만든 뒤 적용할 수 있어요.'}</small>
          ) : null}
        </div>
        <div className="theme-dimension-actions">
          {selectedBot && (
            <button
              type="button"
              disabled={disabled || loading || !selectedStoryUiId}
              onClick={() => onChooseStoryUi(selectedBot.id, null)}
            >
              {'모델 스타일 따르기'}
            </button>
          )}
          {!selectedBot && (hasScopeBot || hasAnyBot) && (
            <button
              type="button"
              className="secondary"
              disabled={disabled}
              onClick={onSelectBotScope}
            >
              {hasScopeBot ? '현재 봇에 적용하기' : '봇별로 적용하기'}
            </button>
          )}
          <button type="button" disabled={disabled} onClick={() => onEdit(undefined, false, true)}>
            <AddIcon size={16} aria-hidden="true" /> {'이야기 UI 테마 만들기'}
          </button>
        </div>
      </div>
      {themes.length > 0 ? (
        <ThemeGrid
          kind="story"
          themes={themes}
          selectedId={selectedBot ? selectedStoryUiId : undefined}
          actions={actions}
          onApply={selectedBot ? (id) => onChooseStoryUi(selectedBot.id, id) : undefined}
          swatch={(theme) => {
            const { swatches, colorScheme } = storyUiCardPreview(theme.storyUi!, mode);
            return (
              <span className="theme-palette-swatches" aria-hidden="true" style={{ colorScheme }}>
                {swatches.map((color, index) => (
                  <span key={index} style={{ background: color }} />
                ))}
              </span>
            );
          }}
        />
      ) : (
        <p className="theme-inherited">{'저장된 이야기 UI 테마가 없어요.'}</p>
      )}
    </section>
  );
}
