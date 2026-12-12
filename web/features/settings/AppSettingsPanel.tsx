import {
  Fragment,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { toUiMessage } from '../../lib/api-errors.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { useReleaseUpdateStatus } from '../../lib/useUpdateStatus.js';
import { Dialog } from '../../ui/Dialog.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { IconButton } from '../../ui/IconButton.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { SettingsSectionStrip } from '../../ui/SettingsSectionStrip.js';
import { BackIcon, ListIcon, SearchIcon } from '../../ui/ui-icons.js';
import { useCompactLayout } from '../../ui/useCompactLayout.js';
import {
  discardActiveEditor,
  ResourceEditorLeaveWarning,
} from '../library/active-editor-bridge.js';
import type { ProviderDetailRequest } from '../providers/ProviderManagement.js';
import type { StoryState } from '../story/useStory.js';
import type { BotThemeTarget } from '../workspace/workspace-nav-reducer.js';
import { SessionRequiredContext } from '../workspace/SessionGate.js';
import { backFromSettingsDetail, openSettingsDetail } from './SettingsDetail.js';
import { SettingsPageHeader } from './SettingsPageHeader.js';
import {
  matchesSettingsSearch as matchesSearch,
  settingsSearchText as searchText,
} from './SettingsSearch.js';
import { getSettingsCategories, SETTINGS_GROUP_LABELS } from './settings-categories.js';
import { readSettingsLocation, rememberSettingsLocation } from './settings-location.js';
import {
  AboutSettingsTab,
  AgentPermissionSettingsTab,
  ConnectionSettingsTab,
  DataSettingsTab,
  DiagnosticsSettingsTab,
  GeneralSettingsTab,
  IllustrationSettingsTab,
  LoreSettingsTab,
  ModelSettingsTab,
  PromptSettingsTab,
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
};

const wideSettingsSections = new Set([
  'themes',
  'connections',
  'illustrations',
  'usage',
  'diagnostics',
]);

export function AppSettingsPanel({
  initialTab,
  themeTarget,
  state,
  theme,
  setTheme,
  enterSend,
  setEnterSend,
  sidebarWidth,
  setSidebarWidth,
  readingSettings,
  onClose,
  onEditPrompt,
  onOpenGuide,
}: {
  initialTab?: string;
  themeTarget?: BotThemeTarget;
  state: StoryState;
  theme: 'system' | 'dark' | 'light';
  setTheme: (theme: 'system' | 'dark' | 'light') => void;
  enterSend: boolean;
  setEnterSend: (value: boolean) => void;
  sidebarWidth: number;
  setSidebarWidth: (value: number) => void;
  readingSettings: ReactNode;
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
      state.library?.contents
        .filter((content) => content.kind === 'bot')
        .map(({ id: botId, title }) => ({ id: botId, title })),
    [state.library]
  );
  useEffect(() => {
    if (!themeTarget) return;
    setActive('themes');
    setDetail(true);
    setVisited((previous) => (previous.includes('themes') ? previous : [...previous, 'themes']));
  }, [themeTarget]);
  const [providerDetail, setProviderDetail] = useState<ProviderDetailRequest | null>(null);
  const [shortcutDetail, setShortcutDetail] = useState(false);
  const [pendingAnchor, setPendingAnchor] = useState<{
    key: string;
    anchor: string;
    token: number;
  } | null>(null);
  const anchorCounter = useRef(0);
  const clearPendingAnchor = useCallback(() => setPendingAnchor(null), []);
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
  const saveGroup = useSettingsSaveGroup(appSaveSections);
  const [discardError, setDiscardError] = useState<string | null>(null);
  const dirty =
    connectionDirty ||
    archiveDirty ||
    modelDirty ||
    promptDirty ||
    loreDirty ||
    agentPermissionsDirty ||
    illustrationDirty ||
    themeDirty;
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
  const query = searchText(search).replace(/[/\u00b7-]/g, '');
  const results: {
    key: string;
    label: string;
    section: string;
    anchor?: string;
    detail?: 'providers' | 'shortcuts';
  }[] = query
    ? settingsCategories.flatMap((category) => {
        if (matchesSearch(`${category.label} ${category.terms ?? ''}`, search))
          return [{ key: category.key, label: category.label, section: '' }];
        return (category.destinations ?? [])
          .filter((destination) =>
            matchesSearch(`${category.label} ${destination.label} ${destination.terms}`, search)
          )
          .map((destination) => ({
            key: category.key,
            label: destination.label,
            section: category.label,
            anchor: destination.anchor,
            detail: destination.detail,
          }));
      })
    : [];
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
  const closeHistory = useSettingsHistory((samePage) => {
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
  }, onClose);
  function requestClose() {
    if (savingClose) return;
    if (dirty) setDiscard(true);
    else closeHistory();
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
  function select(key: string, target?: string) {
    const moveFocusToPanel = !detail || !!target;
    rememberPosition();
    setShortcutDetail(false);
    setActive(key);
    setDetail(true);
    setVisited((previous) => (previous.includes(key) ? previous : [...previous, key]));
    if (target && target !== 'panel') {
      anchorCounter.current += 1;
      setPendingAnchor({ key, anchor: target, token: anchorCounter.current });
    } else {
      setPendingAnchor(null);
    }
    if (compact || target)
      requestAnimationFrame(() => {
        const destination = document.getElementById(`${id}-${key}-${target ?? 'panel'}`);
        const position = positions.current.get(key);
        if (destination && !target) destination.scrollTop = position?.scroll ?? 0;
        if (moveFocusToPanel) {
          if (!target && position?.element?.isConnected && position.element.checkVisibility()) {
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
        if (target && target !== 'panel') destination?.scrollIntoView({ block: 'start' });
      });
  }
  return (
    <Dialog
      open
      title={'설정'}
      onClose={requestClose}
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
          <IconButton
            label={'설정 전체 항목'}
            icon={ListIcon}
            aria-controls={`${id}-navigation`}
            onClick={() => backToList()}
          />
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
          <div className="settings-search-field">
            <SearchIcon size={16} aria-hidden="true" />
            <input
              ref={searchInput}
              type="search"
              className="settings-search"
              aria-label={'설정 검색'}
              placeholder={'설정 검색'}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          <div
            className="settings-navigation-list"
            hidden={!!query}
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
            {settingsCategories.map(({ key, label, icon: Icon, group }, index) => (
              <Fragment key={key}>
                {settingsCategories[index - 1]?.group !== group && (
                  <span className="settings-navigation-group" aria-hidden="true">
                    {SETTINGS_GROUP_LABELS[group]}
                  </span>
                )}
                <button
                  type="button"
                  role={compact ? undefined : 'tab'}
                  id={`${id}-${key}-tab`}
                  aria-controls={`${id}-${key}-panel`}
                  aria-label={
                    key === 'about' && hasUnseenUpdate ? `${label} (새 릴리스 있음)` : label
                  }
                  aria-selected={compact ? undefined : active === key}
                  aria-current={compact && active === key ? 'page' : undefined}
                  tabIndex={compact || active === key ? 0 : -1}
                  onMouseEnter={() => preloadSettingsTab(key)}
                  onFocus={() => preloadSettingsTab(key)}
                  onClick={() => select(key)}
                >
                  <Icon size={18} aria-hidden="true" />
                  <span>{label}</span>
                  {key === 'about' && hasUnseenUpdate && (
                    <span className="settings-nav-update-dot" aria-hidden="true" />
                  )}
                </button>
              </Fragment>
            ))}
          </div>
          {query && (
            <div className="settings-search-results" aria-label={'설정 검색 결과'}>
              {results.length ? (
                results.map(({ key, label, section, anchor, detail }) => (
                  <button
                    type="button"
                    key={`${key}-${label}`}
                    onMouseEnter={() => preloadSettingsTab(key, detail)}
                    onFocus={() => preloadSettingsTab(key, detail)}
                    onClick={() => {
                      if (detail === 'providers') setProviderDetail({ kind: detail });
                      select(key, detail ? undefined : (anchor ?? 'panel'));
                      if (detail === 'shortcuts') setShortcutDetail(true);
                      setSearch('');
                    }}
                  >
                    <span>{label}</span>
                    {section && <small>{section}</small>}
                  </button>
                ))
              ) : (
                <p className="muted" role="status">
                  {'검색 결과가 없어요.'}
                </p>
              )}
            </div>
          )}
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
                    {key === 'themes' && (
                      <ThemeSettingsTab
                        themeTarget={themeTarget}
                        bots={themeBots}
                        active={active === 'themes' && showingDetail}
                        onDirtyChange={setThemeDirty}
                        onSaveHandlerChange={saveGroup.registrations.themes}
                      />
                    )}
                    {key === 'about' && <AboutSettingsTab onOpenGuide={onOpenGuide} />}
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
                        id={id}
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
                        readingSettings={readingSettings}
                        onError={state.setError}
                        pendingAnchor={
                          pendingAnchor?.key === 'general'
                            ? { anchor: pendingAnchor.anchor, token: pendingAnchor.token }
                            : null
                        }
                        onAnchorHandled={clearPendingAnchor}
                      />
                    )}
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
                          />
                        )}
                      </div>
                    )}
                    {key === 'agent-permissions' && (
                      <AgentPermissionSettingsTab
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
        onClose={() => {
          if (!discarding && !savingClose) setDiscard(false);
        }}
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
          onContinue={() => setDiscard(false)}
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
