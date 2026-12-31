import { Fragment, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { toUiMessage } from '../../lib/api-errors.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { useReleaseUpdateStatus } from '../../lib/useReleaseUpdateStatus.js';
import { Dialog } from '../../ui/Dialog.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { IconButton } from '../../ui/IconButton.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { SettingsSectionStrip } from '../../ui/SettingsSectionStrip.js';
import { BackIcon, ListIcon, SearchIcon } from '../../ui/ui-icons.js';
import { useCompactLayout } from '../../ui/useCompactLayout.js';
import { isNativeWorkContent, type PromptRole } from '../../../core/product.js';
import { contentFolderName } from '../library/ContentIdentity.js';
import {
  discardActiveEditor,
  ResourceEditorLeaveWarning,
} from '../library/active-editor-bridge.js';
import type { ProviderDetailRequest } from '../providers/ProviderManagement.js';
import type { StoryState } from '../story/useStory.js';
import type { BotThemeTarget } from '../workspace/workspace-nav-reducer.js';
import { SessionRequiredContext } from '../workspace/SessionGate.js';
import { PreferenceSyncNotice } from '../workspace/PreferenceSyncNotice.js';
import { backFromSettingsDetail, openSettingsDetail } from './SettingsDetail.js';
import { SettingsPageHeader } from './SettingsPageHeader.js';
import { SettingsSearch } from './SettingsSearch.js';
import { hasSettingsSearch } from './settings-search.js';
import { useSettingTarget, settingDetail } from './useSettingTarget.js';
import {
  getSettingsCategories,
  settingsEntries,
  SETTINGS_GROUP_LABELS,
  type SettingScope,
  type SettingTarget,
  type SettingsGroup,
} from './settings-categories.js';
import type { ThemeSubTab } from './ThemeSettings.js';
import { readSettingsLocation, rememberSettingsLocation } from './settings-location.js';
import {
  AboutSettingsTab,
  AgentsAndSubscriptionsSettingsTab,
  ConnectionSettingsTab,
  DataSettingsTab,
  DiagnosticsSettingsTab,
  GeneralSettingsTab,
  GenerationSettingsTab,
  IllustrationSettingsTab,
  InputSuggestionSettingsTab,
  LoreSettingsTab,
  ModelSettingsTab,
  PromptSettingsTab,
  ReadingSettingsTab,
  ThemeSettingsTab,
  UsageSettingsTab,
  preloadSettingsTab,
} from './settings-tab-panels.js';
import { useDirtyGuard } from '../../lib/dirty-registry.js';
import { useSettingsHistory } from './useSettingsHistory.js';
import { useSettingsSaveGroup } from './useSettingsSaveHandler.js';
import './recovery-settings.css';
import '../../ui/settings-layout.css';

const appSaveSections = [
  'archive',
  'connection',
  'model',
  'prompt',
  'lore',
  'agentPermissions',
  'illustration',
  'themes',
] as const;

const librarySettingsSubjects: Partial<Record<string, { loading: string; error: string }>> = {
  models: {
    loading: '역할별 모델 설정을 불러오는 중이에요…',
    error: '역할별 모델 설정을 불러오지 못했어요.',
  },
  prompts: {
    loading: '기본 프롬프트를 불러오는 중이에요…',
    error: '기본 프롬프트를 불러오지 못했어요.',
  },
  connections: {
    loading: '프로바이더 목록을 불러오는 중이에요…',
    error: '프로바이더 목록을 불러오지 못했어요.',
  },
  illustrations: {
    loading: '삽화 설정을 불러오는 중이에요…',
    error: '삽화 설정을 불러오지 못했어요.',
  },
  'input-suggestions': {
    loading: '다음 입력 제안 설정을 불러오는 중이에요…',
    error: '다음 입력 제안 설정을 불러오지 못했어요.',
  },
};

const wideSettingsSections = new Set([
  'themes',
  'connections',
  'illustrations',
  'usage',
  'diagnostics',
]);

function providerDetailForTarget(target?: SettingTarget): ProviderDetailRequest | null {
  if (target === 'providers') return { kind: 'providers' };
  if (target === 'addModel') return { kind: 'new-model' };
  if (target === 'apiKeys') return { kind: 'connections' };
  return null;
}

function promptRoleForTarget(target?: SettingTarget): PromptRole | null {
  if (target === 'mainPrompt') return 'main';
  if (target === 'translationPrompt') return 'translation';
  return null;
}

function themeSubTabForTarget(key: string, target?: SettingTarget): ThemeSubTab | null {
  if (key !== 'themes') return null;
  if (target === 'palette') return 'palette';
  if (target === 'storyUiTheme') return 'storyUi';
  if (target === 'fonts') return 'fonts';
  if (target === 'background') return 'background';
  if (target === 'layout' || target === 'themeManage') return 'layout';
  return null;
}

export function AppSettingsPanel({
  initialTab,
  initialTarget,
  initialScope,
  themeTarget,
  state,
  theme,
  setTheme,
  enterSend,
  setEnterSend,
  sidebarWidth,
  setSidebarWidth,
  onClose,
  onEditPrompt,
  onOpenGuide,
}: {
  initialTab?: string;
  initialTarget?: SettingTarget;
  initialScope?: SettingScope;
  themeTarget?: BotThemeTarget;
  state: StoryState;
  theme: 'system' | 'dark' | 'light';
  setTheme: (theme: 'system' | 'dark' | 'light') => void;
  enterSend: boolean;
  setEnterSend: (value: boolean) => void;
  sidebarWidth: number;
  setSidebarWidth: (value: number) => void;
  onClose: () => void;
  onEditPrompt?: (presetId?: string) => void;
  onOpenGuide?: () => void;
}) {
  const sessionRequired = useContext(SessionRequiredContext);
  const { hasUnseenUpdate } = useReleaseUpdateStatus();
  const settingsCategories = getSettingsCategories(sessionRequired);
  const normalizedInitialTab = initialTab === 'agents' ? 'agent-permissions' : initialTab;
  const startTab =
    normalizedInitialTab && settingsCategories.some((item) => item.key === normalizedInitialTab)
      ? normalizedInitialTab
      : readSettingsLocation(
          storageKeys.appSettingsSection,
          settingsCategories.map((item) => item.key),
          'general'
        );
  const [active, setActive] = useState(startTab);
  const [visited, setVisited] = useState([startTab]);
  const themeBots = useMemo(
    () =>
      state.library
        ? state.library.contents
            .filter((content) => content.kind === 'bot')
            .map((content) => ({
              id: content.id,
              title: content.title,
              isWork: isNativeWorkContent(content),
              folder: contentFolderName(state.library!, content),
            }))
        : undefined,
    [state.library]
  );
  useEffect(() => {
    if (!themeTarget) return;
    setActive('themes');
    setDetail(true);
    setVisited((previous) => (previous.includes('themes') ? previous : [...previous, 'themes']));
  }, [themeTarget]);
  const requestSeq = useRef(0);
  const [providerDetail, setProviderDetail] = useState<ProviderDetailRequest | null>(() =>
    providerDetailForTarget(initialTarget)
  );
  const [promptRoleRequest, setPromptRoleRequest] = useState<{
    role: PromptRole;
    seq: number;
  } | null>(() => {
    const role = promptRoleForTarget(initialTarget);
    return role ? { role, seq: 0 } : null;
  });
  const [themeTabRequest, setThemeTabRequest] = useState<{
    tab: ThemeSubTab;
    scope?: 'global' | 'bot' | 'chat';
    seq: number;
  } | null>(() => {
    const tab = themeSubTabForTarget(startTab, initialTarget);
    return tab ? { tab, scope: initialScope, seq: 0 } : null;
  });
  const [shortcutDetail, setShortcutDetail] = useState(initialTarget === 'editShortcuts');
  const [search, setSearch] = useState('');
  const compact = useCompactLayout();
  const [detail, setDetail] = useState(true);
  const [connectionDirty, setConnectionDirty] = useState(false);
  const [modelDirty, setModelDirty] = useState(false);
  const [promptDirty, setPromptDirty] = useState(false);
  const [archiveDirty, setArchiveDirty] = useState(false);
  const [themeDirty, setThemeDirty] = useState(false);
  const [illustrationDirty, setIllustrationDirty] = useState(false);
  const [loreDirty, setLoreDirty] = useState(false);
  const [agentPermissionsDirty, setAgentPermissionsDirty] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [savingClose, setSavingClose] = useState(false);
  const afterClose = useRef<(() => void) | null>(null);
  const saveGroup = useSettingsSaveGroup(appSaveSections);
  const [discardError, setDiscardError] = useState<string | null>(null);
  const dirtyByKey: Partial<Record<string, boolean>> = {
    connections: connectionDirty,
    models: modelDirty,
    prompts: promptDirty,
    lore: loreDirty,
    'agent-permissions': agentPermissionsDirty,
    illustrations: illustrationDirty,
    themes: themeDirty,
    data: archiveDirty,
  };
  const dirty = Object.values(dirtyByKey).some(Boolean);
  const root = useRef<HTMLElement>(null);
  const [drillDown, setDrillDown] = useState(false);
  useEffect(() => {
    const node = root.current;
    if (!node || !compact) {
      setDrillDown(false);
      return;
    }
    const update = () => setDrillDown(!!openSettingsDetail(node));
    update();
    const observer = new MutationObserver(update);
    observer.observe(node, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['hidden'],
    });
    return () => observer.disconnect();
  }, [compact]);
  const searchInput = useRef<HTMLInputElement>(null);
  const positions = useRef(
    new Map<
      string,
      { scroll: number; element: HTMLElement | null; start: number | null; end: number | null }
    >()
  );
  const lastFocused = useRef<HTMLElement | null>(null);
  const wasCompact = useRef(compact);
  const id = useId();
  const revealSetting = useSettingTarget(root, initialTarget);
  const showingDetail = !compact || detail;
  useEffect(() => {
    rememberSettingsLocation(storageKeys.appSettingsSection, active);
  }, [active]);
  function backToList(focusSearch = false) {
    rememberPosition();
    if (!focusSearch) setSearch('');
    setDetail(false);
    requestAnimationFrame(() => {
      if (focusSearch) searchInput.current?.focus();
      else document.getElementById(`${id}-${active}-tab`)?.focus();
    });
  }
  const closeHistory = useSettingsHistory(
    (samePage) => {
      if (savingClose) return true;
      const nested = root.current
        ?.closest('dialog')
        ?.querySelector<HTMLDialogElement>('dialog[open]');
      if (nested) {
        nested.dispatchEvent(new Event('cancel', { cancelable: true }));
        return true;
      }
      if (samePage && backFromSettingsDetail(root.current)) return true;
      if (compact && !detail) {
        select(active);
        return true;
      }
      if (dirty) {
        setDiscard(true);
        return true;
      }
      return false;
    },
    () => {
      const next = afterClose.current;
      afterClose.current = null;
      onClose();
      next?.();
    }
  );
  function requestClose(next?: () => void) {
    if (savingClose) return;
    afterClose.current = next ?? null;
    if (dirty) setDiscard(true);
    else closeHistory();
  }
  function continueEditing() {
    if (discarding || savingClose) return;
    afterClose.current = null;
    setDiscard(false);
  }
  useEffect(() => {
    if (compact && !wasCompact.current) setDetail(true);
    wasCompact.current = compact;
    const frame = requestAnimationFrame(() => {
      const focused = document.activeElement;
      if (
        focused instanceof HTMLElement &&
        root.current?.contains(focused) &&
        !focused.checkVisibility()
      )
        document.getElementById(`${id}-${active}-panel`)?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [compact, active, id]);
  useDirtyGuard('app-settings', dirty);
  function rememberPosition() {
    const pane = document.getElementById(`${id}-${active}-panel`);
    if (!pane?.checkVisibility()) return;
    const element =
      lastFocused.current && pane.contains(lastFocused.current) ? lastFocused.current : null;
    const input =
      element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
        ? element
        : null;
    positions.current.set(active, {
      scroll: pane.scrollTop,
      element,
      start: input?.selectionStart ?? null,
      end: input?.selectionEnd ?? null,
    });
  }
  function select(
    key: string,
    fromSearch = false,
    target?: SettingTarget,
    themeScope?: 'global' | 'bot' | 'chat'
  ) {
    const moveFocusToPanel = !detail || fromSearch;
    rememberPosition();
    setShortcutDetail(target === 'editShortcuts');
    const nextProvider = providerDetailForTarget(target);
    if (nextProvider) setProviderDetail(nextProvider);
    const nextPromptRole = promptRoleForTarget(target);
    if (nextPromptRole) setPromptRoleRequest({ role: nextPromptRole, seq: ++requestSeq.current });
    const nextThemeTab = themeSubTabForTarget(key, target);
    if (nextThemeTab)
      setThemeTabRequest({ tab: nextThemeTab, scope: themeScope, seq: ++requestSeq.current });
    revealSetting(target);
    setActive(key);
    setDetail(true);
    setVisited((previous) => (previous.includes(key) ? previous : [...previous, key]));
    if (target) return;
    if (compact || fromSearch)
      requestAnimationFrame(() => {
        const destination = document.getElementById(id + '-' + key + '-panel');
        const position = positions.current.get(key);
        if (destination) destination.scrollTop = fromSearch ? 0 : (position?.scroll ?? 0);
        if (moveFocusToPanel) {
          if (!fromSearch && position?.element?.isConnected && position.element.checkVisibility()) {
            position.element.focus({ preventScroll: true });
            if (
              position.start !== null &&
              position.end !== null &&
              (position.element instanceof HTMLInputElement ||
                position.element instanceof HTMLTextAreaElement)
            )
              position.element.setSelectionRange(position.start, position.end);
          } else destination?.focus({ preventScroll: true });
        }
      });
  }
  return (
    <Dialog
      open
      title={'설정'}
      onClose={() => requestClose()}
      wide
      page
      className="settings-dialog"
      headerLeading={
        compact && (drillDown || !detail) ? (
          <IconButton
            label={drillDown ? '목록으로' : '설정으로 돌아가기'}
            icon={BackIcon}
            onClick={() => {
              if (drillDown) {
                if (!backFromSettingsDetail(root.current)) backToList();
              } else {
                select(active);
              }
            }}
          />
        ) : compact ? (
          <button
            type="button"
            className="secondary settings-mobile-all-button"
            aria-label={'설정 전체 항목'}
            aria-controls={`${id}-navigation`}
            onClick={() => backToList()}
          >
            <ListIcon size={18} aria-hidden="true" />
            <span>{'전체'}</span>
          </button>
        ) : undefined
      }
      headerActions={
        compact && detail && !drillDown ? (
          <IconButton
            className="secondary"
            label={'설정 검색'}
            icon={SearchIcon}
            onClick={() => backToList(true)}
          />
        ) : undefined
      }
    >
      <section
        ref={root}
        className="app-settings-panel"
        aria-label={'앱 설정'}
        onFocusCapture={(event) => {
          if (!(event.target instanceof HTMLElement)) return;
          if (event.target.closest('.settings-page')) lastFocused.current = event.target;
          if (event.target.id.startsWith(`${id}-`) && event.target.id.endsWith('-strip-tab')) {
            const key = event.target.id.slice(id.length + 1, -'-strip-tab'.length);
            if (key) preloadSettingsTab(key);
          }
        }}
      >
        {compact && detail && (
          <SettingsSectionStrip
            label={'설정 영역 선택'}
            value={active}
            idPrefix={id}
            items={settingsCategories.map((item) => ({
              id: item.key,
              label: item.label,
              icon: item.icon,
              group: item.group,
              panelId: `${id}-${item.key}-panel`,
            }))}
            onSelect={(next) => select(next)}
          />
        )}
        <div
          id={`${id}-navigation`}
          className="settings-navigation"
          hidden={compact && detail}
          role="navigation"
          aria-label={'설정 탐색'}
        >
          <SettingsSearch
            value={search}
            onChange={setSearch}
            inputRef={searchInput}
            items={settingsEntries(settingsCategories)}
            onPreview={({ key, target }) => preloadSettingsTab(key, settingDetail(target))}
            onSelect={({ key, target }) => select(key, true, target)}
          />
          <div
            className="settings-navigation-list"
            hidden={hasSettingsSearch(search)}
            role={compact ? undefined : 'tablist'}
            aria-label={compact ? undefined : '설정 항목'}
            aria-orientation={compact ? undefined : 'vertical'}
            onKeyDown={(event) => {
              if (compact) return;
              const index = settingsCategories.findIndex((item) => item.key === active);
              const next =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? settingsCategories.length - 1
                    : ['ArrowDown', 'ArrowRight'].includes(event.key)
                      ? (index + 1) % settingsCategories.length
                      : ['ArrowUp', 'ArrowLeft'].includes(event.key)
                        ? (index + settingsCategories.length - 1) % settingsCategories.length
                        : -1;
              if (next < 0) return;
              event.preventDefault();
              select(settingsCategories[next].key);
              event.currentTarget
                .querySelectorAll<HTMLButtonElement>('[role="tab"]')
                [next]?.focus();
            }}
          >
            {compact
              ? (['display', 'models', 'creation', 'system'] as SettingsGroup[]).map((group) => {
                  const groupItems = settingsCategories.filter((item) => item.group === group);
                  if (!groupItems.length) return null;
                  return (
                    <div
                      key={group}
                      className="settings-navigation-group-block"
                      role="group"
                      aria-labelledby={`${id}-group-${group}`}
                    >
                      <span id={`${id}-group-${group}`} className="settings-navigation-group">
                        {SETTINGS_GROUP_LABELS[group]}
                      </span>
                      {groupItems.map(({ key, label, icon: Icon }) => {
                        const isDirty = Boolean(dirtyByKey[key]);
                        const hasUpdate = key === 'about' && hasUnseenUpdate;
                        const ariaSuffix = [
                          isDirty ? '저장하지 않은 변경 있음' : '',
                          hasUpdate ? '새 릴리스 있음' : '',
                        ]
                          .filter(Boolean)
                          .join(', ');
                        return (
                          <button
                            key={key}
                            type="button"
                            id={`${id}-${key}-tab`}
                            aria-controls={`${id}-${key}-panel`}
                            aria-label={ariaSuffix ? `${label} (${ariaSuffix})` : label}
                            aria-current={active === key ? 'page' : undefined}
                            tabIndex={0}
                            onMouseEnter={() => preloadSettingsTab(key)}
                            onFocus={() => preloadSettingsTab(key)}
                            onClick={() => select(key)}
                          >
                            <Icon size={18} aria-hidden="true" />
                            <span>{label}</span>
                            {isDirty && (
                              <span className="settings-nav-dirty-dot" aria-hidden="true" />
                            )}
                            {hasUpdate && (
                              <span className="settings-nav-update-dot" aria-hidden="true" />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  );
                })
              : settingsCategories.map(({ key, label, icon: Icon, group }, index) => {
                  const isDirty = Boolean(dirtyByKey[key]);
                  const hasUpdate = key === 'about' && hasUnseenUpdate;
                  const ariaSuffix = [
                    isDirty ? '저장하지 않은 변경 있음' : '',
                    hasUpdate ? '새 릴리스 있음' : '',
                  ]
                    .filter(Boolean)
                    .join(', ');
                  return (
                    <Fragment key={key}>
                      {settingsCategories[index - 1]?.group !== group && (
                        <span className="settings-navigation-group" role="presentation">
                          {SETTINGS_GROUP_LABELS[group]}
                        </span>
                      )}
                      <button
                        type="button"
                        role="tab"
                        id={`${id}-${key}-tab`}
                        aria-controls={`${id}-${key}-panel`}
                        aria-label={ariaSuffix ? `${label} (${ariaSuffix})` : label}
                        aria-selected={active === key}
                        tabIndex={active === key ? 0 : -1}
                        onMouseEnter={() => preloadSettingsTab(key)}
                        onFocus={() => preloadSettingsTab(key)}
                        onClick={() => select(key)}
                      >
                        <Icon size={18} aria-hidden="true" />
                        <span>{label}</span>
                        {isDirty && <span className="settings-nav-dirty-dot" aria-hidden="true" />}
                        {hasUpdate && (
                          <span className="settings-nav-update-dot" aria-hidden="true" />
                        )}
                      </button>
                    </Fragment>
                  );
                })}
          </div>
        </div>
        <div className="settings-pages" hidden={!showingDetail}>
          {settingsCategories.map(({ key, label }) => {
            const subject = librarySettingsSubjects[key];
            const isWide = wideSettingsSections.has(key);
            return (
              <section
                className="settings-page"
                data-settings-section={key}
                role="tabpanel"
                id={`${id}-${key}-panel`}
                aria-labelledby={compact ? `${id}-${key}-strip-tab` : `${id}-${key}-tab`}
                hidden={active !== key || !showingDetail}
                tabIndex={0}
                key={key}
              >
                {visited.includes(key) && (
                  <div className={`settings-page-inner${isWide ? ' is-wide' : ''}`}>
                    {key !== 'about' && <SettingsPageHeader title={label} />}
                    {active === key && <PreferenceSyncNotice />}
                    {key === 'themes' && (
                      <ThemeSettingsTab
                        themeTarget={themeTarget}
                        tabRequest={themeTabRequest}
                        bots={themeBots}
                        active={active === 'themes' && showingDetail}
                        onDirtyChange={setThemeDirty}
                        onSaveHandlerChange={saveGroup.registrations.themes}
                      />
                    )}
                    {key === 'about' && (
                      <AboutSettingsTab
                        onOpenGuide={onOpenGuide && (() => requestClose(onOpenGuide))}
                      />
                    )}
                    {subject && !state.library && (
                      <LoadingState
                        presentation="region"
                        loading={!state.libraryError}
                        error={state.libraryError}
                        label={subject.loading}
                        errorLabel={subject.error}
                        onRetry={() => void state.retryLibrary().catch(() => {})}
                      />
                    )}
                    {key === 'general' && (
                      <GeneralSettingsTab
                        compact={compact}
                        sessionRequired={sessionRequired}
                        shortcutDetail={shortcutDetail}
                        onOpenShortcutDetail={() => setShortcutDetail(true)}
                        onCloseShortcutDetail={() => setShortcutDetail(false)}
                        theme={theme}
                        setTheme={setTheme}
                        enterSend={enterSend}
                        setEnterSend={setEnterSend}
                        sidebarWidth={sidebarWidth}
                        setSidebarWidth={setSidebarWidth}
                        onError={state.setError}
                      />
                    )}
                    {key === 'reading' && (
                      <ReadingSettingsTab
                        onOpenThemes={(target, scope) => select('themes', false, target, scope)}
                      />
                    )}
                    {key === 'generation' && <GenerationSettingsTab />}
                    {key === 'usage' && (
                      <UsageSettingsTab
                        connections={state.library?.connections}
                        active={active === 'usage' && showingDetail}
                      />
                    )}
                    {key === 'diagnostics' && (
                      <DiagnosticsSettingsTab active={active === 'diagnostics' && showingDetail} />
                    )}
                    {key === 'models' && state.library && (
                      <ModelSettingsTab
                        library={state.library}
                        onDirtyChange={setModelDirty}
                        onSaveHandlerChange={saveGroup.registrations.model}
                        onManage={() => select('connections')}
                        onOpenJev={() => {
                          setProviderDetail({ kind: 'jev' });
                          select('connections');
                        }}
                        onOpenGeneration={() => select('generation')}
                        onEditModel={(modelId) => {
                          setProviderDetail({ kind: 'model', id: modelId });
                          select('connections');
                        }}
                      />
                    )}
                    {key === 'prompts' && state.library && (
                      <PromptSettingsTab
                        library={state.library}
                        reload={state.loadLibrary}
                        onDirtyChange={setPromptDirty}
                        onSaveHandlerChange={saveGroup.registrations.prompt}
                        onEditPrompt={onEditPrompt}
                        navigationDisabled={dirty}
                        roleRequest={promptRoleRequest}
                      />
                    )}
                    {key === 'connections' && (
                      <div data-testid="connection-settings">
                        {state.library && (
                          <ConnectionSettingsTab
                            library={state.library}
                            reload={state.loadLibrary}
                            onError={state.setError}
                            onDirtyChange={setConnectionDirty}
                            onSaveHandlerChange={saveGroup.registrations.connection}
                            detailRequest={providerDetail}
                            onDetailRequestHandled={() => setProviderDetail(null)}
                            onOpenAgents={() => select('agent-permissions')}
                          />
                        )}
                      </div>
                    )}
                    {key === 'agent-permissions' && (
                      <AgentsAndSubscriptionsSettingsTab
                        active={active === 'agent-permissions' && showingDetail}
                        onDirtyChange={setAgentPermissionsDirty}
                        onSaveHandlerChange={saveGroup.registrations.agentPermissions}
                        onOpenModels={() => select('connections')}
                        onOpenIllustrations={() => select('illustrations')}
                      />
                    )}
                    {key === 'lore' && (
                      <LoreSettingsTab
                        onDirtyChange={setLoreDirty}
                        onSaveHandlerChange={saveGroup.registrations.lore}
                      />
                    )}
                    {key === 'illustrations' && state.library && (
                      <IllustrationSettingsTab
                        library={state.library}
                        initialScope={startTab === 'illustrations' ? initialScope : undefined}
                        scope={{
                          chatId:
                            state.destination === 'story' ? state.selected || undefined : undefined,
                          botId:
                            state.destination === 'story'
                              ? ((state.detail?.chat.id === state.selected
                                  ? state.detail.chat.botId
                                  : undefined) ??
                                state.chats.find((chat) => chat.id === state.selected)?.botId)
                              : undefined,
                        }}
                        onDirtyChange={setIllustrationDirty}
                        onSaveHandlerChange={saveGroup.registrations.illustration}
                        onOpenModels={() => select('models')}
                        onOpenAgents={() => select('agent-permissions')}
                      />
                    )}
                    {key === 'input-suggestions' && state.library && (
                      <InputSuggestionSettingsTab
                        library={state.library}
                        onOpenModels={() => select('models', false, 'inputSuggestionModel')}
                      />
                    )}
                    {key === 'data' && (
                      <DataSettingsTab
                        expanded
                        onImported={async () => {
                          await Promise.all([state.loadChats(), state.loadLibrary()]);
                          if (state.selected) await state.refresh(state.selected);
                        }}
                        onError={state.setError}
                        onDirtyChange={setArchiveDirty}
                        onSaveHandlerChange={saveGroup.registrations.archive}
                      />
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      </section>
      {state.error && (
        <p className="error" role="alert">
          {state.error}
        </p>
      )}
      <Dialog
        open={discard}
        title={'미저장 설정 확인'}
        variant="confirmation"
        role="alertdialog"
        onClose={continueEditing}
      >
        <p>{'저장하지 않은 편집 내용이나 선택한 파일이 있어요. 닫으면 이 초안이 사라져요.'}</p>
        {promptDirty && <ResourceEditorLeaveWarning />}
        {discardError && (
          <p role="alert" className="error">
            {discardError}
          </p>
        )}
        <DraftDiscardActions
          open={discard}
          disabled={discarding}
          onSavingChange={setSavingClose}
          saveLabel={'저장하고 닫기'}
          onSave={async () => {
            if (
              !(await saveGroup.save({
                archive: archiveDirty,
                connection: connectionDirty,
                model: modelDirty,
                prompt: promptDirty,
                lore: loreDirty,
                agentPermissions: agentPermissionsDirty,
                illustration: illustrationDirty,
                themes: themeDirty,
              }))
            )
              return false;
            setDiscard(false);
            closeHistory();
            return true;
          }}
          onContinue={continueEditing}
          onDiscard={async () => {
            setDiscarding(true);
            setDiscardError(null);
            try {
              if (promptDirty) await discardActiveEditor('prompt-workspace:current');
              setDiscard(false);
              closeHistory();
            } catch (error) {
              setDiscardError(toUiMessage(error));
            } finally {
              setDiscarding(false);
            }
          }}
          discardLabel={'초안 버리고 닫기'}
        />
      </Dialog>
    </Dialog>
  );
}
