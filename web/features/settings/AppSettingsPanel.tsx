import { ChevronRight, Monitor, Moon, Sun } from 'lucide-react';
import { Fragment, type ReactNode, useContext, useEffect, useId, useRef, useState } from 'react';
import { AgentPermissionSettings } from './AgentPermissionSettings.js';
import { AppAbout } from './AppAbout.js';
import { ArchivePanel } from './ArchivePanel.js';
import { AutoTranslationDefaults } from '../story/AutoTranslationDefaults.js';
import { personalWorkspaceEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { Switch } from '../../ui/BooleanControls.js';
import { isApplePlatform } from '../../lib/shortcut-bindings.js';
import { ChatGenerationDefaults } from '../story/ChatGenerationDefaults.js';
import { CodexAgentSettings } from '../providers/CodexAgentSettings.js';
import { Dialog } from '../../ui/Dialog.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { IconButton } from '../../ui/IconButton.js';
import { IllustrationSettingsEditor } from '../illustration/IllustrationSettingsEditor.js';
import { InstallApp } from './InstallApp.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { LoreContextDefaultsEditor } from '../story/LoreContextDefaultsEditor.js';
import { ModelWorkspaceEditor } from '../providers/ModelWorkspaceEditor.js';
import { PromptWorkspaceEditor } from '../library/PromptWorkspaceEditor.js';
import { ConnectionEditor, type ProviderDetailRequest } from '../providers/ProviderManagement.js';
import { PushSettings } from './PushSettings.js';
import {
  discardActiveEditor,
  ResourceEditorLeaveWarning,
} from '../library/active-editor-bridge.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { SessionRequiredContext } from '../workspace/SessionGate.js';
import { backFromSettingsDetail, openSettingsDetail, SettingsDetail } from './SettingsDetail.js';
import { SettingsPageHeader } from './SettingsPageHeader.js';
import {
  matchesSettingsSearch as matchesSearch,
  settingsSearchText as searchText,
} from './SettingsSearch.js';
import { ShortcutSettings } from './ShortcutSettings.js';
import {
  getSettingsCategories,
  getSettingsGroupLabels,
  type SettingsGroup,
} from './settings-categories.js';
import { readSettingsLocation, rememberSettingsLocation } from './settings-location.js';
import {
  defaultShortcutBindings,
  sameShortcutKey,
  shortcutActionIds,
  shortcutActions,
} from '../../lib/shortcut-bindings.js';
import {
  setShortcutsEnabled,
  useShortcutBindings,
  useShortcutLabel,
  useShortcutsEnabled,
} from '../../lib/shortcuts.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { ThemeSettings } from './ThemeSettings.js';
import { BackIcon, SearchIcon } from '../../ui/ui-icons.js';
import { UsagePanel } from '../providers/UsagePanel.js';
import { useCompactLayout } from '../../ui/useCompactLayout.js';
import { useSettingsHistory } from './useSettingsHistory.js';
import { useSettingsSaveGroup } from './useSettingsSaveHandler.js';
import type { StoryState } from '../story/useStory.js';
import './recovery-settings.css';
import '../../ui/settings-layout.css';

const appSaveSections = [
  'archive',
  'connection',
  'model',
  'prompt',
  'lore',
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

const wideSettingsSections = new Set(['themes', 'connections', 'illustrations', 'usage']);

const settingsPageDescriptions: Record<string, string> = {
  general: '화면 모드, 입력 방식, 새 채팅 생성 기본값과 읽기 환경을 설정해요.',
  themes: '레이아웃, 색상 팔레트, 배경 이미지와 글꼴을 범위별로 설정해요.',
  models: '본문 집필, 번역, 도우미 등 역할마다 사용할 기본 모델을 지정해요.',
  prompts: '새 채팅에 적용할 창작과 번역 프롬프트, 기본 옵션을 관리해요.',
  connections: 'API 프로바이더 연결과 모델 프리셋을 등록하고 응답을 테스트해요.',
  lore: '새 채팅에 적용할 로어 컨텍스트 유지 방식과 토큰 예산을 설정해요.',
  agents: 'ChatGPT 구독 기반 Codex 실행기 인증과 구독 사용량을 확인해요.',
  'agent-permissions': '도우미의 유료 작업 확인과 외부 MCP 에이전트 삭제 권한을 설정해요.',
  illustrations: '장면 삽화 프리셋과 엔진별 생성 환경을 한곳에서 관리해요.',
  usage: '기간별 모델 호출 비용과 토큰 사용 추이를 확인해요.',
  data: '작업실 전체 백업, 서버 자동 백업 일정과 파일 가져오기를 관리해요.',
};

export function AppSettingsPanel({
  initialTab,
  storyUiThemeTarget,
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
  storyUiThemeTarget?: { botId: string; title: string };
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
  const settingsCategories = getSettingsCategories(sessionRequired);
  const settingsGroupLabels = getSettingsGroupLabels();
  const [signingOut, setSigningOut] = useState(false);
  const shortcutsEnabled = useShortcutsEnabled();
  const shortcutBindings = useShortcutBindings();
  const safeModeKey = useShortcutLabel('theme.safeMode');
  const defaultShortcuts = defaultShortcutBindings();
  const customShortcutCount = shortcutActionIds.filter(
    (action) =>
      shortcutActions[action].when.rebindable &&
      !sameShortcutKey(shortcutBindings[action], defaultShortcuts[action])
  ).length;
  const startTab =
    initialTab && settingsCategories.some((item) => item.key === initialTab)
      ? initialTab
      : readSettingsLocation(
          storageKeys.appSettingsSection,
          settingsCategories.map((item) => item.key),
          'general'
        );
  const [active, setActive] = useState(startTab);
  const [visited, setVisited] = useState([startTab]);
  const [providerDetail, setProviderDetail] = useState<ProviderDetailRequest | null>(null);
  const [shortcutDetail, setShortcutDetail] = useState(false);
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
    observer.observe(node, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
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
  const query = searchText(search).replace(/[\/·-]/g, '');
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
  const title = settingsCategories.find((item) => item.key === active)?.label ?? '일반';
  const showingDetail = !compact || detail;
  useEffect(() => {
    rememberSettingsLocation(storageKeys.appSettingsSection, active);
  }, [active]);
  function backToList() {
    rememberPosition();
    setDetail(false);
    requestAnimationFrame(() => {
      if (query) searchInput.current?.focus();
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
    if (compact && detail) {
      backToList();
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
  useEffect(() => {
    if (!dirty) return;
    const guard = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener('beforeunload', guard);
    return () => removeEventListener('beforeunload', guard);
  }, [dirty]);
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
    rememberPosition();
    setShortcutDetail(false);
    setActive(key);
    setDetail(true);
    setVisited((previous) => (previous.includes(key) ? previous : [...previous, key]));
    if (compact || target)
      requestAnimationFrame(() => {
        const destination = document.getElementById(`${id}-${key}-${target ?? 'panel'}`);
        const position = positions.current.get(key);
        if (destination && !target) destination.scrollTop = position?.scroll ?? 0;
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
        if (target && target !== 'panel') destination?.scrollIntoView({ block: 'start' });
      });
  }
  const apple = isApplePlatform();
  const sidebarWidthRow = (
    <div className="settings-row">
      <span className="settings-row-copy">
        <strong>{'사이드바 폭'}</strong>
        <small>{'데스크톱 좌측 탐색 패널의 기본 너비를 조절해요.'}</small>
      </span>
      <span className="settings-row-control">
        <SegmentedControl<string>
          label={'사이드바 폭'}
          value={String(sidebarWidth)}
          options={[
            { value: '248', label: '보통' },
            { value: '320', label: '넓게' },
            { value: '400', label: '매우 넓게' },
          ]}
          onChange={(next) => setSidebarWidth(Number(next))}
        />
      </span>
    </div>
  );
  return (
    <Dialog
      open
      title={'설정'}
      onClose={requestClose}
      wide
      className="settings-dialog"
      headerTitle={compact && detail ? title : undefined}
      headerLeading={
        compact && detail ? (
          <IconButton
            label={drillDown ? '목록으로' : '설정 목록으로'}
            icon={BackIcon}
            onClick={() => {
              if (!backFromSettingsDetail(root.current)) backToList();
            }}
          />
        ) : undefined
      }
      headerActions={
        compact && detail ? (
          <select
            className="settings-section-select"
            aria-label={'설정 영역 선택'}
            value={active}
            onChange={(event) => select(event.target.value)}
          >
            <button type="button">
              <span>{title}</span>
            </button>
            {(Object.keys(settingsGroupLabels) as SettingsGroup[]).map((group) => (
              <optgroup key={group} label={settingsGroupLabels[group]}>
                {settingsCategories
                  .filter((item) => item.group === group)
                  .map((item) => (
                    <option key={item.key} value={item.key}>
                      {item.label}
                    </option>
                  ))}
              </optgroup>
            ))}
          </select>
        ) : undefined
      }
    >
      <section
        ref={root}
        className="app-settings-panel"
        aria-label={'앱 설정'}
        onFocusCapture={(event) => {
          if (event.target instanceof HTMLElement && event.target.closest('.settings-page'))
            lastFocused.current = event.target;
        }}
      >
        <div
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
                    {settingsGroupLabels[group]}
                  </span>
                )}
                <button
                  type="button"
                  role={compact ? undefined : 'tab'}
                  id={`${id}-${key}-tab`}
                  aria-controls={`${id}-${key}-panel`}
                  aria-label={label}
                  aria-selected={compact ? undefined : active === key}
                  tabIndex={compact || active === key ? 0 : -1}
                  onClick={() => select(key)}
                >
                  <Icon size={18} aria-hidden="true" />
                  <span>{label}</span>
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
            const description = settingsPageDescriptions[key];
            return (
              <section
                className="settings-page"
                data-settings-section={key}
                role="tabpanel"
                id={`${id}-${key}-panel`}
                aria-labelledby={`${id}-${key}-tab`}
                hidden={active !== key || !showingDetail}
                tabIndex={0}
                key={key}
              >
                {visited.includes(key) && (
                  <div className={`settings-page-inner${isWide ? ' is-wide' : ''}`}>
                    {key !== 'about' && (
                      <SettingsPageHeader title={label} description={description} />
                    )}
                    {key === 'themes' && (
                      <ThemeSettings
                        storyUiThemeTarget={storyUiThemeTarget}
                        active={active === 'themes' && showingDetail}
                        onDirtyChange={setThemeDirty}
                        onSaveHandlerChange={saveGroup.registrations.themes}
                      />
                    )}
                    {key === 'about' && <AppAbout onOpenGuide={onOpenGuide} />}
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
                      <SettingsDetail
                        open={shortcutDetail}
                        location={['일반', '단축키 변경']}
                        onBack={() => setShortcutDetail(false)}
                      >
                        {shortcutDetail && <ShortcutSettings />}
                      </SettingsDetail>
                    )}
                    {key === 'general' && (
                      <section
                        id={`${id}-general-display`}
                        tabIndex={-1}
                        className="settings-section settings-group"
                        hidden={shortcutDetail}
                      >
                        <h3>{'화면과 입력'}</h3>
                        <div className="settings-group-body">
                          <div className="settings-row">
                            <span className="settings-row-copy">
                              <strong>{'화면 테마'}</strong>
                            </span>
                            <span className="settings-row-control">
                              <SegmentedControl<'system' | 'dark' | 'light'>
                                label={'앱 화면 테마'}
                                value={theme}
                                options={[
                                  { value: 'system', label: '시스템', icon: Monitor },
                                  { value: 'dark', label: '어둡게', icon: Moon },
                                  { value: 'light', label: '밝게', icon: Sun },
                                ]}
                                onChange={setTheme}
                              />
                            </span>
                          </div>
                          <div className="settings-row">
                            <span className="settings-row-copy">
                              <strong>{'보내기 키'}</strong>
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
                              <strong>{'키보드 단축키'}</strong>
                              <small>{`꺼도 테마 안전 모드(${safeModeKey})는 동작해요.`}</small>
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
                              <small>{'이 브라우저에서 쓰는 단축키를 바꿀 수 있어요.'}</small>
                            </span>
                            <span className="settings-row-control">
                              {customShortcutCount > 0 && (
                                <small className="muted">{`${customShortcutCount}개 변경됨`}</small>
                              )}
                              <button
                                type="button"
                                className="secondary"
                                onClick={() => setShortcutDetail(true)}
                              >
                                {'변경'}
                              </button>
                            </span>
                          </div>
                        </div>
                        {compact && (
                          <details className="settings-disclosure-panel settings-desktop-panels">
                            <summary>
                              <ChevronRight
                                size={16}
                                className="settings-disclosure-chevron"
                                aria-hidden="true"
                              />
                              <span>{'데스크톱 패널'}</span>
                            </summary>
                            <div className="settings-group-body">{sidebarWidthRow}</div>
                          </details>
                        )}
                      </section>
                    )}
                    {key === 'general' && (
                      <section
                        id={`${id}-general-generation`}
                        tabIndex={-1}
                        className="settings-section settings-group"
                        hidden={shortcutDetail}
                      >
                        <h3>{'생성 기본값'}</h3>
                        <AutoTranslationDefaults />
                        <ChatGenerationDefaults />
                      </section>
                    )}
                    {key === 'general' && (
                      <section
                        id={`${id}-general-reading`}
                        tabIndex={-1}
                        className="settings-section settings-group"
                        hidden={shortcutDetail}
                      >
                        <h3>{'읽기 설정'}</h3>
                        {readingSettings}
                      </section>
                    )}
                    {key === 'general' && (
                      <section
                        id={`${id}-general-services`}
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
                    )}
                    {key === 'usage' && (
                      <UsagePanel
                        connections={state.library?.connections}
                        active={active === 'usage' && showingDetail}
                      />
                    )}
                    {key === 'models' && state.library && (
                      <ModelWorkspaceEditor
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
                      <PromptWorkspaceEditor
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
                          <ConnectionEditor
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
                    {key === 'agents' && (
                      <CodexAgentSettings
                        active={active === 'agents' && showingDetail}
                        onOpenModels={() => select('connections')}
                      />
                    )}
                    {key === 'agent-permissions' && (
                      <AgentPermissionSettings
                        active={active === 'agent-permissions' && showingDetail}
                      />
                    )}
                    {key === 'lore' && (
                      <LoreContextDefaultsEditor
                        onDirtyChange={setLoreDirty}
                        onSaveHandlerChange={saveGroup.registrations.lore}
                      />
                    )}
                    {key === 'illustrations' && state.library && (
                      <IllustrationSettingsEditor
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
                      />
                    )}
                    {key === 'data' && (
                      <ArchivePanel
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
                    {key === 'general' && sessionRequired && (
                      <section
                        id={`${id}-general-session`}
                        tabIndex={-1}
                        className="settings-section settings-group"
                        hidden={shortcutDetail}
                      >
                        <h3>{'접속 세션'}</h3>
                        <div className="settings-group-body">
                          <div className="settings-row">
                            <div className="settings-row-copy">
                              <strong>{'현재 브라우저'}</strong>
                              <small>{'접속을 해제하면 다시 접속 토큰으로 로그인해야 해요.'}</small>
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
                                      state.setError(toUiMessage(error));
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
