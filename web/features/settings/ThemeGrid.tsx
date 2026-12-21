import { useRef, useState, type ReactNode } from 'react';
import type { Theme } from '../../../core/themes.js';
import { readOptionalJson } from '../../lib/optional-storage.js';
import { usePresentationSetting } from '../../lib/presentation-settings.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { IconButton } from '../../ui/IconButton.js';
import {
  CheckIcon,
  CopyIcon,
  DeleteIcon,
  DownloadIcon,
  FavoriteIcon,
  SearchIcon,
} from '../../ui/ui-icons.js';
import { storyUiStyleLabel, themeText } from '../library/builtin-labels.js';
import { matchesSettingsSearch } from './settings-search.js';

export function useFavoriteThemes() {
  return usePresentationSetting<string[]>(
    storageKeys.favoriteThemes,
    () => {
      const ids = readOptionalJson('local', storageKeys.favoriteThemes, []);
      return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
    },
    { serialize: JSON.stringify }
  );
}

export type ThemeCardActions = {
  favorites: string[];
  onFavorite: (id: string) => void;
  disabled: boolean;
  loading: boolean;
  deleteDisabled: boolean;
  onEdit: (theme?: Theme, copy?: boolean, storyOnly?: boolean) => void;
  onExport: (theme: Theme) => void;
  onDelete: (theme: Theme) => void;
};

export function ThemeGrid({
  kind,
  themes,
  selectedId,
  actions,
  onApply,
  swatch,
}: {
  kind: 'layout' | 'story';
  themes: Theme[];
  selectedId?: string;
  actions: ThemeCardActions;
  onApply?: (id: string) => void;
  swatch: (theme: Theme) => ReactNode;
}) {
  const [query, setQuery] = useState('');
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const filter = useRef<HTMLButtonElement>(null);
  const story = kind === 'story';
  const name = story ? '이야기 UI 테마' : '레이아웃';
  const items = themes.flatMap((theme) => {
    const favorite = actions.favorites.includes(theme.id);
    if (favoritesOnly && !favorite) return [];
    const { title, description } = themeText(theme);
    const style = story && theme.storyUi ? storyUiStyleLabel(theme.storyUi.baseStyle) : '';
    if (!matchesSettingsSearch(`${title} ${description} ${style}`, query)) return [];
    return [{ theme, title, description, style, favorite }];
  });

  return (
    <>
      {(themes.length > 1 || query || favoritesOnly) && (
        <div className="theme-filters">
          <label className="settings-search-field">
            <SearchIcon size={16} aria-hidden="true" />
            <input
              type="search"
              className="settings-search"
              aria-label={`${name} 검색`}
              placeholder={`${name} 검색`}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <IconButton
            ref={filter}
            icon={FavoriteIcon}
            className="theme-favorite"
            label={`${name} 즐겨찾기만 보기`}
            aria-pressed={favoritesOnly}
            onClick={() => setFavoritesOnly(!favoritesOnly)}
          />
        </div>
      )}
      {items.length === 0 && (
        <p role="status" className="theme-inherited">
          {favoritesOnly && !query.trim() ? '즐겨찾기한 테마가 없어요.' : '검색 결과가 없어요.'}
        </p>
      )}
      <div className="theme-grid" role="group" aria-label={`저장된 ${name}`}>
        {items.map(({ theme, title, description, style, favorite }) => {
          const selected = theme.id === selectedId;
          const builtin = theme.id.startsWith('builtin:');
          const label = story ? `${title} 이야기 UI 테마` : `${title} 테마`;
          return (
            <article
              className={`theme-card${story ? ' theme-story-ui-card' : ''}${selected ? ' selected' : ''}`}
              key={theme.id}
            >
              <button
                type="button"
                className="theme-card-apply"
                aria-label={`${label} ${onApply ? '적용' : '편집'}`}
                aria-pressed={onApply ? selected : undefined}
                disabled={actions.disabled || actions.loading}
                onClick={() => (onApply ? onApply(theme.id) : actions.onEdit(theme))}
              >
                {swatch(theme)}
                <strong className="theme-choice-title">
                  <span>{title}</span>
                  {selected && <CheckIcon size={18} aria-hidden="true" />}
                </strong>
                {style && <span className="theme-story-ui-meta">{`${style} 기반`}</span>}
                {description && (
                  <small className={story ? 'theme-story-ui-desc' : undefined}>{description}</small>
                )}
              </button>
              <div className="theme-card-actions">
                <button
                  type="button"
                  aria-label={builtin ? `${title} 복제해서 꾸미기` : `${title} 편집`}
                  disabled={actions.disabled}
                  onClick={() => actions.onEdit(theme)}
                >
                  {builtin ? '꾸미기' : '편집'}
                </button>
                <IconButton
                  label={`${label} 즐겨찾기 ${favorite ? '해제' : '추가'}`}
                  icon={FavoriteIcon}
                  size={18}
                  className="theme-favorite"
                  aria-pressed={favorite}
                  onClick={() => {
                    if (favoritesOnly) filter.current?.focus({ preventScroll: true });
                    actions.onFavorite(theme.id);
                  }}
                />
                {builtin ? (
                  <IconButton
                    label={`${title} 내보내기`}
                    icon={DownloadIcon}
                    size={18}
                    disabled={actions.disabled}
                    onClick={() => actions.onExport(theme)}
                  />
                ) : (
                  <ActionMenu label={`${title} 관리`}>
                    <div className="action-menu-group">
                      <button
                        type="button"
                        disabled={actions.disabled}
                        onClick={() => actions.onEdit(theme, true)}
                      >
                        <CopyIcon size={18} aria-hidden="true" /> {'복제해서 편집'}
                        <span className="sr-only">{` (${title})`}</span>
                      </button>
                      <button
                        type="button"
                        aria-label={`${title} 내보내기`}
                        disabled={actions.disabled}
                        onClick={() => actions.onExport(theme)}
                      >
                        <DownloadIcon size={18} aria-hidden="true" /> {'내보내기'}
                      </button>
                    </div>
                    <div className="action-menu-group">
                      <button
                        type="button"
                        className="danger"
                        aria-label={`${title} 삭제`}
                        disabled={actions.deleteDisabled}
                        onClick={(event) => {
                          event.currentTarget.closest('details')?.querySelector('summary')?.focus();
                          actions.onDelete(theme);
                        }}
                      >
                        <DeleteIcon size={18} aria-hidden="true" /> {'삭제'}
                      </button>
                    </div>
                  </ActionMenu>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </>
  );
}
