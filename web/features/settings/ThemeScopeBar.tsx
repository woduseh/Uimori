import { Moon, Sun } from 'lucide-react';
import type { Theme, ThemePreferences } from '../../../core/themes.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { themeText } from '../library/builtin-labels.js';

export type ThemeBotOption = { id: string; title: string; isWork?: boolean; folder?: string };

export function hasBotThemeOverride(preferences: ThemePreferences, botId: string): boolean {
  return Boolean(
    preferences.botThemes[botId] ||
      preferences.botPalettes?.[botId] ||
      preferences.botStoryUiThemes?.[botId] ||
      preferences.botBackgrounds?.[botId]
  );
}

export function ThemeScopeBar({
  scope,
  onScopeChange,
  mode,
  onModeChange,
  availableBots,
  selectedBotId,
  onSelectedBotChange,
  activeBotId,
  hasActiveChat,
  preferences,
  activeTheme,
  resolvedTheme,
  activePaletteTitle,
  editedPaletteTitle,
  previewing,
  editingBot,
  editingOtherBot,
  disabled,
}: {
  scope: 'global' | 'bot' | 'chat';
  onScopeChange: (next: 'global' | 'bot' | 'chat') => void;
  mode: 'light' | 'dark';
  onModeChange: (next: 'light' | 'dark') => void;
  availableBots: readonly ThemeBotOption[];
  selectedBotId: string;
  onSelectedBotChange: (botId: string) => void;
  activeBotId?: string;
  hasActiveChat: boolean;
  preferences: ThemePreferences;
  activeTheme: Theme;
  resolvedTheme: Theme;
  activePaletteTitle: string;
  editedPaletteTitle: string;
  previewing: boolean;
  editingBot?: ThemeBotOption;
  editingOtherBot: boolean;
  disabled: boolean;
}) {
  const showingOtherBot = editingOtherBot && !previewing && Boolean(editingBot);
  const duplicateTitles = new Set<string>();
  const seenTitles = new Set<string>();
  for (const bot of availableBots) {
    if (seenTitles.has(bot.title)) duplicateTitles.add(bot.title);
    else seenTitles.add(bot.title);
  }

  function botOptionLabel(bot: ThemeBotOption) {
    const tags: string[] = [];
    if (bot.isWork !== undefined) tags.push(bot.isWork ? '작품' : 'Risu 카드');
    if (duplicateTitles.has(bot.title) && bot.folder) tags.push(bot.folder);
    if (bot.id === activeBotId) tags.push('현재 채팅');
    if (hasBotThemeOverride(preferences, bot.id)) tags.push('지정됨');
    return tags.length ? `${bot.title} (${tags.join(', ')})` : bot.title;
  }

  return (
    <div className="theme-toolbar theme-control-bar">
      <div className="theme-scope-controls">
        <SegmentedControl<'global' | 'bot' | 'chat'>
          label={'테마 적용 범위'}
          value={scope}
          disabled={disabled}
          options={[
            { value: 'global', label: '전체 기본값' },
            ...(availableBots.length > 0 ? [{ value: 'bot' as const, label: '봇별' }] : []),
            ...(hasActiveChat ? [{ value: 'chat' as const, label: '현재 채팅' }] : []),
          ]}
          onChange={onScopeChange}
        />
        <SegmentedControl<'light' | 'dark'>
          label={'테마 색상 보기'}
          value={mode}
          options={[
            { value: 'light', label: '밝은 색', icon: Sun },
            { value: 'dark', label: '어두운 색', icon: Moon },
          ]}
          onChange={onModeChange}
        />
      </div>
      {scope === 'bot' && availableBots.length > 0 && (
        <label className="theme-bot-picker">
          <span>{'대상 봇'}</span>
          <select
            aria-label={'대상 봇'}
            value={selectedBotId}
            disabled={disabled}
            onChange={(event) => onSelectedBotChange(event.target.value)}
          >
            {availableBots.map((bot) => (
              <option key={bot.id} value={bot.id}>
                {botOptionLabel(bot)}
              </option>
            ))}
          </select>
        </label>
      )}
      <span className="theme-current">
        <small>
          {previewing
            ? '미리보기'
            : showingOtherBot && editingBot
              ? `${editingBot.title} 적용 중`
              : '현재 적용'}
        </small>
        <strong>{themeText(showingOtherBot ? resolvedTheme : activeTheme).title}</strong>
        <small>
          {previewing ? '미리보기 색상' : showingOtherBot ? editedPaletteTitle : activePaletteTitle}
        </small>
      </span>
      {editingOtherBot && editingBot && (
        <p className="theme-scope-hint">
          {`현재 열린 화면이 아니라 ‘${editingBot.title}’ 봇의 채팅에 적용돼요.`}
        </p>
      )}
    </div>
  );
}
