import { Check } from 'lucide-react';
import type { StoryUiStyle } from '#story-ui/scan';
import type { Theme, ThemeDefinition } from '../../../core/themes.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { IconButton } from '../../ui/IconButton.js';
import { AddIcon, CopyIcon, DeleteIcon, DownloadIcon } from '../../ui/ui-icons.js';
import { themeText } from '../library/builtin-labels.js';

const storyUiBaseSwatches: Record<StoryUiStyle, readonly [string, string, string, string]> = {
  default: ['#f2f0eb', '#fbfaf8', '#73572f', '#24211c'],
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

function readStoryUiVar(css: string, name: string): string | undefined {
  const cleaned = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const pattern = new RegExp(`--story-${name}\\s*:\\s*([^;{}]+)`);
  const rootMatch = /(?:^|})\s*&\s*\{([^{}]*)/.exec(cleaned);
  const raw =
    (rootMatch ? pattern.exec(rootMatch[1])?.[1] : undefined) ?? pattern.exec(cleaned)?.[1];
  const value = raw?.trim();
  if (!value || /var\(|url\(/iu.test(value)) return undefined;
  return value;
}

function storyUiSwatches(
  storyUi: NonNullable<ThemeDefinition['storyUi']>
): [string, string, string, string] {
  const base = storyUiBaseSwatches[storyUi.baseStyle] ?? storyUiBaseSwatches.default;
  return [
    readStoryUiVar(storyUi.css, 'paper') ?? base[0],
    readStoryUiVar(storyUi.css, 'surface') ?? base[1],
    readStoryUiVar(storyUi.css, 'accent') ?? base[2],
    readStoryUiVar(storyUi.css, 'ink') ?? base[3],
  ];
}

function readStoryUiColorScheme(css: string): 'light' | 'dark' | undefined {
  const cleaned = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rootMatch = /(?:^|})\s*&\s*\{([^{}]*)/.exec(cleaned);
  const pattern = /color-scheme\s*:\s*([^;{}]+)/i;
  const raw =
    (rootMatch ? pattern.exec(rootMatch[1])?.[1] : undefined) ?? pattern.exec(cleaned)?.[1];
  const value = raw?.trim().toLowerCase();
  return value === 'light' || value === 'dark' ? value : undefined;
}

export function StoryUiThemeSection({
  themes,
  styleLabels,
  canChooseBotStoryUi,
  storyUiBotId,
  botTitle,
  hasScopeBot,
  hasAnyBot,
  selectedStoryUiId,
  busy,
  dirty,
  disabled,
  loading,
  onSelectBotScope,
  onChooseStoryUi,
  onEdit,
  onExport,
  onDelete,
}: {
  themes: Theme[];
  styleLabels: Record<string, string>;
  canChooseBotStoryUi: boolean;
  storyUiBotId?: string;
  botTitle?: string;
  hasScopeBot: boolean;
  hasAnyBot: boolean;
  selectedStoryUiId: string;
  busy: boolean;
  dirty: boolean;
  disabled: boolean;
  loading: boolean;
  onSelectBotScope: () => void;
  onChooseStoryUi: (botId: string, themeId: string | null) => void;
  onEdit: (theme?: Theme, copy?: boolean, storyOnly?: boolean) => void;
  onExport: (theme: Theme) => void;
  onDelete: (theme: Theme) => void;
}) {
  if (themes.length === 0 && !canChooseBotStoryUi) return null;
  const selectedTheme = selectedStoryUiId
    ? themes.find((theme) => theme.id === selectedStoryUiId)
    : undefined;

  return (
    <section className="theme-dimension" aria-labelledby="story-ui-default-heading">
      <div className="theme-dimension-heading">
        <div>
          <h3 id="story-ui-default-heading">{'이야기 UI 테마'}</h3>
          {canChooseBotStoryUi ? (
            <small>
              {botTitle
                ? `${botTitle}, ${
                    selectedTheme
                      ? `${themeText(selectedTheme).title} 적용 중`
                      : selectedStoryUiId
                        ? '사용할 수 없는 테마'
                        : '모델 스타일 따르기'
                  }`
                : selectedTheme
                  ? `${themeText(selectedTheme).title} 적용 중`
                  : selectedStoryUiId
                    ? '선택한 테마를 찾을 수 없어요'
                    : '선택한 봇의 이야기 UI와 현황판에 적용할 테마를 골라요'}
            </small>
          ) : (
            <small>
              {hasScopeBot
                ? '봇별로 적용하는 테마예요. 현재 봇 범위에서 바로 선택할 수 있어요.'
                : hasAnyBot
                  ? '봇별로 적용하는 테마예요. 봇별 범위에서 원하는 봇을 골라 적용할 수 있어요.'
                  : '봇을 만든 뒤 봇별 범위에서 적용할 수 있어요.'}
            </small>
          )}
        </div>
        <div className="theme-dimension-actions">
          {canChooseBotStoryUi && storyUiBotId && (
            <button
              type="button"
              disabled={disabled || loading || !selectedStoryUiId}
              onClick={() => onChooseStoryUi(storyUiBotId, null)}
            >
              {'모델 스타일 따르기'}
            </button>
          )}
          {!canChooseBotStoryUi && (hasScopeBot || hasAnyBot) && (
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
        <div className="theme-grid theme-story-ui-grid" aria-label={'저장된 이야기 UI 테마'}>
          {themes.map((theme) => {
            const isSelected = canChooseBotStoryUi && selectedStoryUiId === theme.id;
            const swatches = storyUiSwatches(theme.storyUi!);
            const swatchScheme = readStoryUiColorScheme(theme.storyUi!.css);
            const styleLabel = styleLabels[theme.storyUi!.baseStyle] ?? theme.storyUi!.baseStyle;
            const label = themeText(theme);
            return (
              <article
                className={`theme-card theme-story-ui-card ${isSelected ? 'selected' : ''}`}
                key={theme.id}
              >
                <button
                  type="button"
                  className="theme-card-apply"
                  aria-label={
                    canChooseBotStoryUi
                      ? `${label.title} 이야기 UI 테마 적용`
                      : `${label.title} 이야기 UI 테마 편집`
                  }
                  aria-pressed={canChooseBotStoryUi ? isSelected : undefined}
                  disabled={disabled || loading}
                  onClick={() => {
                    if (canChooseBotStoryUi && storyUiBotId) {
                      onChooseStoryUi(storyUiBotId, theme.id);
                    } else {
                      onEdit(theme);
                    }
                  }}
                >
                  <span
                    className="theme-palette-swatches"
                    aria-hidden="true"
                    style={swatchScheme ? { colorScheme: swatchScheme } : undefined}
                  >
                    {swatches.map((color, index) => (
                      <span key={index} style={{ background: color }} />
                    ))}
                  </span>
                  <strong className="theme-choice-title">
                    <span>{label.title}</span>
                    {isSelected && <Check size={18} aria-hidden="true" />}
                  </strong>
                  <span className="theme-story-ui-meta">{`${styleLabel} 기반`}</span>
                  {theme.description && (
                    <small className="theme-story-ui-desc">{label.description}</small>
                  )}
                </button>
                <div className="theme-card-actions">
                  <button
                    type="button"
                    aria-label={`${label.title} 편집`}
                    title={'편집'}
                    disabled={disabled}
                    onClick={() => onEdit(theme)}
                  >
                    {'편집'}
                  </button>
                  <IconButton
                    label={`${label.title} 내보내기`}
                    icon={DownloadIcon}
                    onClick={() => onExport(theme)}
                  />
                  {!theme.id.startsWith('builtin:') && (
                    <ActionMenu label={`${label.title} 관리`}>
                      <div className="action-menu-group">
                        <button
                          type="button"
                          aria-label={`${label.title} 복제`}
                          disabled={disabled}
                          onClick={() => onEdit(theme, true)}
                        >
                          <CopyIcon size={18} aria-hidden="true" /> {'복제해서 편집'}{' '}
                        </button>
                      </div>
                      <div className="action-menu-group">
                        <button
                          type="button"
                          className="danger"
                          aria-label={`${label.title} 삭제`}
                          disabled={busy || dirty}
                          onClick={(event) => {
                            event.currentTarget
                              .closest('details')
                              ?.querySelector('summary')
                              ?.focus();
                            onDelete(theme);
                          }}
                        >
                          <DeleteIcon size={18} aria-hidden="true" /> {'삭제'}{' '}
                        </button>
                      </div>
                    </ActionMenu>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        <p className="theme-inherited">
          {'저장된 이야기 UI 테마가 아직 없어요. 위의 만들기 버튼으로 새로 만들 수 있어요.'}
        </p>
      )}
    </section>
  );
}
