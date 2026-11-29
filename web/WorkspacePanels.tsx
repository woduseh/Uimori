import { readerEndpoints } from '#contracts';
import {
  settingsSearchText as searchText,
  matchesSettingsSearch as matchesSearch,
} from './SettingsSearch.js';
import { formatNumber } from './format.js';
import { toUiMessage } from './api-errors.js';

import { PushSettings } from './PushSettings.js';
import { AutoTranslationDefaults } from './AutoTranslationDefaults.js';
import { AgentPermissionSettings } from './AgentPermissionSettings.js';
import { ChatGenerationDefaults } from './ChatGenerationDefaults.js';
import { LoadingState } from './LoadingState.js';
import { InstallApp } from './InstallApp.js';
import { UsagePanel } from './UsagePanel.js';
import { ThemeSettings } from './ThemeSettings.js';
import { useSettingsSaveGroup } from './useSettingsSaveHandler.js';
import { readSettingsLocation, rememberSettingsLocation } from './settings-location.js';
import type { ReactNode } from 'react';
import { DraftDiscardActions } from './DraftDiscardActions.js';
import { ModelWorkspaceEditor } from './ModelWorkspaceEditor.js';
import { PromptWorkspaceEditor } from './PromptWorkspaceEditor.js';
import { discardActiveEditor, ResourceEditorLeaveWarning } from './resource-editor.js';
import { ActivityDetails } from './ActivityStatus.js';
import { CodexAgentSettings } from './CodexAgentSettings.js';
import { AppAbout } from './AppAbout.js';
import './recovery-settings.css';
import './settings-layout.css';
import { IllustrationSettingsEditor } from './IllustrationSettingsEditor.js';
import { LoreContextDefaultsEditor } from './LoreContextDefaultsEditor.js';
import { Fragment, useContext, useEffect, useId, useRef, useState } from 'react';
import { SessionRequiredContext } from './SessionGate.js';
import { Dialog } from './Dialog.js';
import { Switch } from './BooleanControls.js';
import {
  setShortcutsEnabled,
  useShortcutBindings,
  useShortcutLabel,
  useShortcutsEnabled,
} from './shortcuts.js';
import {
  defaultShortcutBindings,
  sameShortcutKey,
  shortcutActionIds,
  shortcutActions,
} from './shortcut-bindings.js';
import { ShortcutSettings } from './ShortcutSettings.js';
import { IconButton } from './IconButton.js';
import { useCompactLayout } from './useCompactLayout.js';
import { useSettingsHistory } from './useSettingsHistory.js';
import {
  getSettingsCategories,
  getSettingsGroupLabels,
  type SettingsGroup,
} from './settings-categories.js';
import { HelperIcon, BackIcon, LibraryIcon } from './ui-icons.js';
import { GitFork } from 'lucide-react';
import type { Job, ReaderRun } from '../core/types.js';
import type { StoryState } from './useStory.js';
import { api, callEndpoint, labels } from './api.js';
import { ConnectionEditor, type ProviderDetailRequest } from './ProviderManagement.js';
import { backFromSettingsDetail, openSettingsDetail, SettingsDetail } from './SettingsDetail.js';
import { ArchivePanel } from './ArchivePanel.js';
import { ChatUsage } from './TaskTrace.js';
import { traceCostSummary } from './task-trace.js';
import { RunCancelButton, RunNotices, RunTaskDetails } from './RunTaskDetails.js';
import {
  matchesTaskHistoryFilter,
  sumTaskHistoryValues,
  TaskHistoryDuration,
  TaskHistoryFilters,
  TaskHistoryRow,
  TaskHistorySummary,
  TaskHistoryTime,
  taskHistoryTotalLabel,
  taskStatusTone,
  type TaskHistoryFilter,
  type TaskHistoryTotal,
} from './TaskHistory.js';
import { formatUsdSubtotal, formatUsdSummary } from './pricing-display.js';
import { useRetryableEffect } from './useRetryableEffect.js';
import { storageKeys } from './storage-keys.js';

export function TasksPanel({
  state,
  inspectedRun,
  onInspect,
  onClose,
  onAskHelper,
}: {
  state: StoryState;
  inspectedRun: string | null;
  onInspect: (runId: string) => void;
  onClose: () => void;
  onAskHelper?: (kind: 'run', id: string) => void;
}) {
  const [pending, setPending] = useState<string[]>([]);
  const detail = state.detail;
  const [jobs, setJobs] = useState<
    Pick<Job, 'id' | 'sourceRevision' | 'kind' | 'status' | 'error' | 'attempt'>[] | null
  >(null);
  const [jobsError, setJobsError] = useState<string | null>(null);
  const [filter, setFilter] = useState<TaskHistoryFilter>('all');
  const [runList, setRunList] = useState<{
    chatId: string;
    runs: ReaderRun[] | null;
    loading: boolean;
    error: string | null;
  } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Full summaries are fetched only while this panel is mounted and on chat/event changes.
  const retryRuns = useRetryableEffect(() => {
    if (!detail) return;
    let alive = true;
    const chatId = detail.chat.id;
    setRunList((old) => ({
      chatId,
      runs: old?.chatId === chatId ? old.runs : null,
      loading: true,
      error: null,
    }));
    void api<ReaderRun[]>(`/chats/${chatId}/reader-runs`)
      .then((runs) => {
        if (alive) setRunList({ chatId, runs, loading: false, error: null });
      })
      .catch((error) => {
        if (alive)
          setRunList((old) => ({
            chatId,
            runs: old?.chatId === chatId ? old.runs : null,
            loading: false,
            error: toUiMessage(error),
          }));
      });
    return () => {
      alive = false;
    };
  }, [detail?.chat.id, detail?.reader.cursor]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Job reads follow the chat and event cursor, not unrelated reader snapshot changes.
  useEffect(() => {
    let alive = true;
    setJobs(null);
    setJobsError(null);
    if (detail)
      void callEndpoint(readerEndpoints.listChatJobs, { chatId: detail.chat.id })
        .then((value) => {
          if (alive) setJobs(value);
        })
        .catch((error) => {
          if (alive) setJobsError(toUiMessage(error));
        });
    return () => {
      alive = false;
    };
  }, [detail?.chat.id, detail?.reader.cursor]);
  if (!detail) return <p className="muted">{'열린 채팅이 없어요.'}</p>;
  const listed = runList?.chatId === detail.chat.id ? runList : null;
  const allRuns = listed?.runs ?? null;
  const tone = (run: ReaderRun) => taskStatusTone(run.status);
  const scoped = inspectedRun
    ? (allRuns?.filter((run) => run.id === inspectedRun) ?? [])
    : [...(allRuns ?? [])].reverse();
  const runs = inspectedRun
    ? scoped
    : scoped.filter((run) => matchesTaskHistoryFilter(tone(run), filter));
  const counts = {
    all: allRuns?.length ?? 0,
    running: allRuns?.filter((run) => matchesTaskHistoryFilter(tone(run), 'running')).length ?? 0,
    issue: allRuns?.filter((run) => matchesTaskHistoryFilter(tone(run), 'issue')).length ?? 0,
  };
  const times = new Map(
    (detail.reader.activity ?? [])
      .filter((item) => item.kind === 'main')
      .map((item) => [item.id, item])
  );
  const refresh = () => state.refresh(detail.chat.id);
  async function perform(key: string, operation: () => Promise<unknown>) {
    if (pending.includes(key)) return;
    setPending((old) => [...old, key]);
    state.setError(null);
    try {
      await operation();
    } catch (error) {
      state.setError(toUiMessage(error));
    } finally {
      setPending((old) => old.filter((item) => item !== key));
    }
  }
  return (
    <section className="tasks-panel" aria-label={'실행 기록'}>
      <div className="panel-intro">
        <p className="muted">{detail.chat.title}</p>
        {inspectedRun && (
          <button type="button" className="secondary" onClick={() => onInspect('')}>
            {'전체 작업 보기'}
          </button>
        )}
      </div>
      {!state.connected && (
        <p className="connection-notice" role="status">
          {'연결을 다시 확인하고 있어요.'}
        </p>
      )}
      <ActivityDetails activities={detail.reader.activity ?? []} />
      {allRuns && !inspectedRun && allRuns.length > 0 && (
        <div className="task-history-toolbar">
          <TaskHistoryFilters value={filter} counts={counts} onChange={setFilter} />
          <TaskHistorySummary items={runTotals(allRuns)} />
        </div>
      )}
      <LoadingState
        presentation={allRuns ? 'inline' : 'placeholder'}
        loading={!listed || listed.loading}
        error={listed?.error}
        label={'작업 목록을 불러오는 중이에요…'}
        errorLabel={'작업 목록을 불러오지 못했어요.'}
        onRetry={retryRuns}
        retryLabel={'작업 목록 다시 불러오기'}
      />
      {allRuns && !listed?.loading && !listed?.error && !scoped.length && (
        <p className="muted">
          {inspectedRun ? '선택한 작업을 찾을 수 없어요.' : '아직 실행한 작업이 없어요.'}
        </p>
      )}
      {scoped.length > 0 && !runs.length && (
        <div className="task-history-empty" role="status">
          <p className="muted">{'조건에 맞는 작업이 없어요.'}</p>
          <button type="button" className="secondary" onClick={() => setFilter('all')}>
            {'전체 보기'}
          </button>
        </div>
      )}
      {runs.length > 0 && (
        <div className="task-history-list">
          {runs.map((run) => {
            const time = times.get(run.id);
            const scene = run.sceneTokens;
            const count =
              scene &&
              sumTaskHistoryValues(
                [scene.inputTokens, scene.outputTokens],
                scene.inputPartial || scene.outputPartial
              );
            const tokens =
              count && !count.empty
                ? taskHistoryTotalLabel(count, (value) => `${formatNumber(Number(value))} 토큰`)
                : null;
            const cost = run.sceneCost ? traceCostSummary(run.sceneCost) : null;
            const failed = !!run.error || ['failed', 'interrupted', 'partial'].includes(run.status);
            return (
              <TaskHistoryRow
                key={run.id}
                tone={tone(run)}
                statusLabel={labels[run.status] ?? run.status}
                request={run.request}
                focused={run.id === inspectedRun}
                dataProps={{ 'data-testid': 'run', 'data-run-id': run.id }}
                meta={[
                  { key: 'model', value: run.modelTitle },
                  {
                    key: 'duration',
                    value: (
                      <TaskHistoryDuration
                        startedAt={time?.startedAt || run.createdAt}
                        finishedAt={
                          time ? time.finishedAt : tone(run) === 'running' ? null : run.updatedAt
                        }
                      />
                    ),
                  },
                  { key: 'tokens', value: tokens },
                  { key: 'cost', value: cost },
                  { key: 'time', value: <TaskHistoryTime at={run.createdAt} /> },
                ]}
                notice={<RunNotices run={run} readyContext={false} />}
                actions={
                  <>
                    <RunCancelButton run={run} refresh={refresh} onError={state.setError} />
                    {onAskHelper && failed && (
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => onAskHelper('run', run.id)}
                      >
                        <HelperIcon size={18} aria-hidden="true" />
                        {'실패 원인 확인'}
                      </button>
                    )}
                    {run.sourceRevision && (
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          state.chooseSource(run.sourceRevision!);
                          onClose();
                        }}
                      >
                        <LibraryIcon size={18} aria-hidden="true" />
                        {'원고 읽기'}
                      </button>
                    )}
                    {run.sourceRevision && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={pending.includes(run.id)}
                        onClick={() => {
                          void perform(run.id, async () => {
                            await state.fork(run.sourceRevision!);
                          });
                        }}
                      >
                        <GitFork size={18} aria-hidden="true" />
                        {'새 채팅으로 분기'}
                      </button>
                    )}
                  </>
                }
              >
                <RunTaskDetails
                  run={run}
                  jobs={jobs ?? []}
                  revision={detail.reader.cursor}
                  refresh={refresh}
                  onError={state.setError}
                />
              </TaskHistoryRow>
            );
          })}
        </div>
      )}
      <LoadingState
        presentation="inline"
        loading={!jobs && !jobsError}
        error={jobsError}
        label={'보조 작업 목록을 불러오는 중이에요…'}
        errorLabel={'보조 작업 목록을 불러오지 못했어요.'}
      />
      {allRuns && (
        <ChatUsage key={detail.chat.id} chatId={detail.chat.id} revision={detail.reader.cursor} />
      )}
    </section>
  );
}

function runTotals(runs: ReaderRun[]) {
  const estimates = runs.flatMap((run) => (run.sceneCost ? [run.sceneCost] : []));
  const cost: TaskHistoryTotal = {
    amount: estimates.reduce((total, item) => total + (item.usd ?? item.subtotalUsd), 0),
    partial: estimates.some((item) => item.usd === null),
    empty: !estimates.length || estimates.every((item) => item.usd === null && !item.subtotalUsd),
  };
  const tokens = runs.flatMap((run) => (run.sceneTokens ? [run.sceneTokens] : []));
  const input = sumTaskHistoryValues(
    tokens.map((usage) => usage.inputTokens),
    tokens.some((usage) => usage.inputPartial)
  );
  const output = sumTaskHistoryValues(
    tokens.map((usage) => usage.outputTokens),
    tokens.some((usage) => usage.outputPartial)
  );
  return [
    { label: '작업', value: formatNumber(runs.length) },
    {
      label: '토큰',
      value:
        input.empty && output.empty
          ? '미확인'
          : `입력 ${taskHistoryTotalLabel(input, formatNumber)} / 출력 ${taskHistoryTotalLabel(output, formatNumber)}`,
    },
    {
      label: '비용',
      value: taskHistoryTotalLabel(cost, formatUsdSummary, formatUsdSubtotal),
    },
  ];
}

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
  const desktopPanelRows = (
    <div className="settings-group-body">
      <label className="settings-row">
        <span className="settings-row-copy">
          <strong>{'사이드바 폭'}</strong>
        </span>
        <select
          aria-label={'사이드바 폭'}
          value={sidebarWidth}
          onChange={(event) => setSidebarWidth(Number(event.target.value))}
        >
          <option value={248}>{'보통'}</option>
          <option value={320}>{'넓게'}</option>
          <option value={400}>{'매우 넓게'}</option>
        </select>
      </label>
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
          <input
            ref={searchInput}
            type="search"
            className="settings-search"
            aria-label={'설정 검색'}
            placeholder={'설정 검색'}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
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
          {settingsCategories.map(({ key }) => {
            const subject = librarySettingsSubjects[key];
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
                  <>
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
                          <label className="settings-row">
                            <span className="settings-row-copy">
                              <strong>{'화면 테마'}</strong>
                            </span>
                            <select
                              aria-label={'앱 화면 테마'}
                              value={theme}
                              onChange={(event) =>
                                setTheme(event.target.value as 'system' | 'dark' | 'light')
                              }
                            >
                              <option value="system">{'기기 설정 따르기'}</option>
                              <option value="dark">{'어둡게'}</option>
                              <option value="light">{'밝게'}</option>
                            </select>
                          </label>
                          <label className="settings-row">
                            <span className="settings-row-copy">
                              <strong>{'보내기 키'}</strong>
                              <small>
                                {'줄바꿈'} <kbd>{enterSend ? 'Shift + Enter' : 'Enter'}</kbd>
                              </small>
                            </span>
                            <span className="settings-row-control">
                              <select
                                aria-label={'보내기 키'}
                                value={enterSend ? 'enter' : 'modifier'}
                                onChange={(event) => setEnterSend(event.target.value === 'enter')}
                              >
                                <option value="enter">Enter</option>
                                <option value="modifier">Ctrl / Cmd + Enter</option>
                              </select>
                            </span>
                          </label>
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
                        {compact ? (
                          <details className="settings-desktop-panels">
                            <summary>{'데스크톱 패널'}</summary>
                            {desktopPanelRows}
                          </details>
                        ) : (
                          <div className="settings-desktop-panels">
                            <h4>{'데스크톱 패널'}</h4>
                            {desktopPanelRows}
                          </div>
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
                        className="settings-section"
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
                        className="settings-section settings-services"
                        aria-label={'앱과 알림'}
                        hidden={shortcutDetail}
                      >
                        <h3>{'앱과 알림'}</h3>
                        <InstallApp />
                        <PushSettings />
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
                              ? state.chats.find((chat) => chat.id === state.selected)?.botId
                              : undefined,
                        }}
                        onDirtyChange={setIllustrationDirty}
                        onSaveHandlerChange={saveGroup.registrations.illustration}
                      />
                    )}
                    {key === 'data' && (
                      <>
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
                      </>
                    )}
                    {key === 'general' && sessionRequired && (
                      <section
                        id={`${id}-general-session`}
                        tabIndex={-1}
                        className="settings-section"
                        hidden={shortcutDetail}
                      >
                        <h3>{'접속 세션'}</h3>
                        <div className="settings-row">
                          <div className="settings-row-copy">
                            <span>{'현재 브라우저'}</span>
                          </div>
                          <div className="settings-row-control">
                            <button
                              type="button"
                              className="secondary"
                              disabled={signingOut}
                              onClick={() => {
                                setSigningOut(true);
                                void api('/session', {}, 'DELETE')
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
                      </section>
                    )}
                  </>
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
