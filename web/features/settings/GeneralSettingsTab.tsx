import { SettingLabel } from './setting-fields.js';
import { personalWorkspaceEndpoints } from '#contracts';
import { type ReactNode, useState } from 'react';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import {
  defaultShortcutBindings,
  isApplePlatform,
  sameShortcutKey,
  shortcutActionIds,
  shortcutActions,
} from '../../lib/shortcut-bindings.js';
import {
  setShortcutsEnabled,
  useShortcutBindings,
  useShortcutsEnabled,
} from '../../lib/shortcuts.js';
import { Switch } from '../../ui/BooleanControls.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { ExpandIcon, MoonIcon, SunIcon, SystemThemeIcon } from '../../ui/ui-icons.js';
import { AutoTranslationDefaults } from '../story/AutoTranslationDefaults.js';
import { ChatGenerationDefaults } from '../story/ChatGenerationDefaults.js';
import { InstallApp } from './InstallApp.js';
import { PushSettings } from './PushSettings.js';
import { SettingsDetail } from './SettingsDetail.js';
import { ShortcutSettingsTab } from './settings-tab-panels.js';

export function GeneralSettingsTab({
  compact,
  sessionRequired,
  shortcutDetail,
  onOpenShortcutDetail,
  onCloseShortcutDetail,
  theme,
  setTheme,
  enterSend,
  setEnterSend,
  sidebarWidth,
  setSidebarWidth,
  readingSettings,
  onError,
}: {
  compact: boolean;
  sessionRequired: boolean;
  shortcutDetail: boolean;
  onOpenShortcutDetail: () => void;
  onCloseShortcutDetail: () => void;
  theme: 'system' | 'dark' | 'light';
  setTheme: (theme: 'system' | 'dark' | 'light') => void;
  enterSend: boolean;
  setEnterSend: (value: boolean) => void;
  sidebarWidth: number;
  setSidebarWidth: (value: number) => void;
  readingSettings: ReactNode;
  onError: (message: string) => void;
}) {
  const [signingOut, setSigningOut] = useState(false);
  const shortcutsEnabled = useShortcutsEnabled();
  const shortcutBindings = useShortcutBindings();
  const defaultShortcuts = defaultShortcutBindings();
  const customShortcutCount = shortcutActionIds.filter(
    (action) =>
      shortcutActions[action].when.rebindable &&
      !sameShortcutKey(shortcutBindings[action], defaultShortcuts[action])
  ).length;
  const apple = isApplePlatform();

  const sidebarWidthRow = (
    <div className="settings-row">
      <span className="settings-row-copy">
        <SettingLabel name="sidebar" />
      </span>
      <span className="settings-row-control">
        <SegmentedControl<string>
          label={'사이드바 폭'}
          value={String(sidebarWidth)}
          options={[
            { value: '0', label: '자동' },
            { value: '248', label: '보통' },
            { value: '320', label: '넓게' },
            { value: '400', label: '매우 넓게' },
            ...(![0, 248, 320, 400].includes(sidebarWidth)
              ? [{ value: String(sidebarWidth), label: `${sidebarWidth}px` }]
              : []),
          ]}
          onChange={(next) => setSidebarWidth(Number(next))}
        />
      </span>
    </div>
  );

  return (
    <>
      <SettingsDetail
        open={shortcutDetail}
        location={['일반', '단축키 변경']}
        onBack={onCloseShortcutDetail}
      >
        {shortcutDetail && <ShortcutSettingsTab />}
      </SettingsDetail>
      <section
        data-setting="display"
        tabIndex={-1}
        className="settings-section settings-group"
        hidden={shortcutDetail}
      >
        <h3>{'화면과 입력'}</h3>
        <div className="settings-group-body">
          <div className="settings-row">
            <span className="settings-row-copy">
              <SettingLabel name="theme" />
            </span>
            <span className="settings-row-control">
              <SegmentedControl<'system' | 'dark' | 'light'>
                label={'앱 화면 테마'}
                value={theme}
                options={[
                  { value: 'system', label: '시스템', icon: SystemThemeIcon },
                  { value: 'dark', label: '어둡게', icon: MoonIcon },
                  { value: 'light', label: '밝게', icon: SunIcon },
                ]}
                onChange={setTheme}
              />
            </span>
          </div>
          <div className="settings-row">
            <span className="settings-row-copy">
              <SettingLabel name="send" />
              <small>
                {'줄바꿈'} <kbd>{enterSend ? 'Shift + Enter' : 'Enter'}</kbd>
              </small>
            </span>
            <span className="settings-row-control">
              <SegmentedControl<'enter' | 'modifier'>
                label={'보내기 키'}
                value={enterSend ? 'enter' : 'modifier'}
                options={[
                  { value: 'enter', label: 'Enter' },
                  {
                    value: 'modifier',
                    label: apple ? '⌘ + Enter' : 'Ctrl + Enter',
                  },
                ]}
                onChange={(next) => setEnterSend(next === 'enter')}
              />
            </span>
          </div>
          {!compact && sidebarWidthRow}
          <label className="settings-row settings-row-toggle">
            <span className="settings-row-copy">
              <SettingLabel name="shortcuts" />
            </span>
            <span className="settings-row-control">
              <Switch
                aria-label={'키보드 단축키'}
                checked={shortcutsEnabled}
                onChange={(event) => setShortcutsEnabled(event.target.checked)}
              />
            </span>
          </label>
          <div className="settings-row">
            <span className="settings-row-copy">
              <strong>{'단축키 변경'}</strong>
            </span>
            <span className="settings-row-control">
              {customShortcutCount > 0 && (
                <small className="muted">{`${customShortcutCount}개 변경됨`}</small>
              )}
              <button
                type="button"
                className="secondary"
                onMouseEnter={() => ShortcutSettingsTab.preload()}
                onFocus={() => ShortcutSettingsTab.preload()}
                onClick={onOpenShortcutDetail}
              >
                {'변경'}
              </button>
            </span>
          </div>
        </div>
        {compact && (
          <details className="settings-disclosure-panel settings-desktop-panels">
            <summary>
              <ExpandIcon size={16} className="settings-disclosure-chevron" aria-hidden="true" />
              <span>{'데스크톱 패널'}</span>
            </summary>
            <div className="settings-group-body">{sidebarWidthRow}</div>
          </details>
        )}
      </section>
      <section
        data-setting="generation"
        tabIndex={-1}
        className="settings-section settings-group"
        hidden={shortcutDetail}
      >
        <h3>{'생성 기본값'}</h3>
        <AutoTranslationDefaults />
        <ChatGenerationDefaults />
      </section>
      <section
        data-setting="reading"
        tabIndex={-1}
        className="settings-section settings-group"
        hidden={shortcutDetail}
      >
        <h3>{'읽기 설정'}</h3>
        {readingSettings}
      </section>
      <section
        data-setting="services"
        tabIndex={-1}
        className="settings-section settings-group settings-services"
        aria-label={'앱과 알림'}
        hidden={shortcutDetail}
      >
        <h3>{'앱과 알림'}</h3>
        <div className="settings-group-body">
          <InstallApp />
          <PushSettings />
        </div>
      </section>
      {sessionRequired && (
        <section
          data-setting="session"
          tabIndex={-1}
          className="settings-section settings-group"
          hidden={shortcutDetail}
        >
          <h3>{'접속 세션'}</h3>
          <div className="settings-group-body">
            <div className="settings-row">
              <div className="settings-row-copy">
                <strong>{'현재 브라우저'}</strong>
              </div>
              <div className="settings-row-control">
                <button
                  type="button"
                  className="secondary"
                  disabled={signingOut}
                  onClick={() => {
                    setSigningOut(true);
                    void callEndpoint(personalWorkspaceEndpoints.logoutSession)
                      .then(() => location.reload())
                      .catch((error) => {
                        onError(toUiMessage(error));
                        setSigningOut(false);
                      });
                  }}
                >
                  {'접속 해제'}
                </button>
              </div>
            </div>
          </div>
        </section>
      )}
    </>
  );
}
