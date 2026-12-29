import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import type { SceneDeletionResult } from '#contracts';
import { readerConversation } from '../../../core/reader-conversation.js';
import { readerTargetFromUrl, readerTargetUrl } from '../../../core/reader-target.js';
import type { SceneContext } from '../../../core/scene-context.js';
import { applySceneContext } from './reader-page-cache.js';
import type { RunReceipt, Source } from '../../../core/types.js';
import { ApiError } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { hasDirtyWork } from '../../lib/dirty-registry.js';
import { useReaderLoader } from './useReaderLoader.js';
import { useStoryDraft } from './useStoryDraft.js';
import { useStoryQueries } from './useStoryQueries.js';
import { usePendingActions } from './usePendingActions.js';
import { useStoryBranches } from './useStoryBranches.js';
import { hasPendingCommand, useStoryRequests } from './useStoryRequests.js';
import { useStorySettings } from './useStorySettings.js';
import { readOptionalJson, writeOptionalStorage } from '../../lib/optional-storage.js';
import {
  type ReaderNavigation,
  type ReaderNavigationAction,
  type ReaderNavigationTarget,
  transitionReaderNavigation,
} from '../reader/reader-navigation.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { usePromptWorkspace } from '../library/usePromptWorkspace.js';
import { useStableHandler } from '../../ui/useStableHandler.js';

export type { RequestActivity } from './useStoryRequests.js';

export type StorySession = {
  view: ReaderNavigation;
  navigation: { current: ReaderNavigation };
  loader: ReturnType<typeof useReaderLoader>;
  queries: ReturnType<typeof useStoryQueries>;
  profileDirty: boolean;
  setError: (value: string | Error | null) => void;
  setCaughtError: (cause: unknown, fallback?: string) => void;
  setNotice: (value: string | null) => void;
  select: (id: string) => void;
  chooseSource: (id: string, toEnd?: boolean) => void;
};

const lastWorkspaceKey = storageKeys.lastWorkspace;
function semanticReaderTarget(search: string): ReaderNavigationTarget | null {
  const params = new URLSearchParams(search);
  return ['mode', 'anchor', 'contentHash', 'position', 'match'].some((key) => params.has(key))
    ? readerTargetFromUrl(search)
    : null;
}

function initialView(restore = false) {
  const params = new URLSearchParams(location.search);
  let chat = params.get('chat') || '';
  if (restore && !location.search && !location.hash) {
    const saved = readOptionalJson('local', lastWorkspaceKey, null) as {
      destination?: unknown;
      chatId?: unknown;
    } | null;
    if (saved?.destination === 'story' && typeof saved.chatId === 'string') chat = saved.chatId;
  }
  return {
    chat,
    source: params.get('source') || '',
    destination:
      chat && params.get('workspace') !== 'library' ? ('story' as const) : ('library' as const),
  };
}

type ErrorState = { error: string | null; code: string | null; fromLibrary?: true };
const noError: ErrorState = { error: null, code: null };
const caughtError = (cause: unknown, fallback?: string): ErrorState => ({
  error: toUiMessage(cause, fallback),
  code: cause instanceof ApiError ? cause.code : null,
});

export function useStory() {
  const {
    workspace: promptWorkspace,
    error: promptWorkspaceError,
    refresh: refreshPromptWorkspace,
  } = usePromptWorkspace();
  const [initial] = useState(() => initialView(true));
  const [view, setView] = useState<ReaderNavigation>(() => ({ ...initial, epoch: 0 }));
  const navigation = useRef(view);
  const readerUrl = useRef(location.href);
  const [pendingDirectingLeave, setPendingDirectingLeave] = useState<{
    proceed: () => void;
    cancel?: () => void;
  } | null>(null);
  const { chat: selected, source: readSource, destination } = view;
  const viewKey = selected;
  const reader = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [errorState, updateError] = useState<ErrorState>(noError);
  const error = errorState.error;
  const errorCode = errorState.code;
  const setError = useCallback((value: string | Error | null) => {
    updateError(
      value === null
        ? noError
        : typeof value === 'string'
          ? { error: value, code: null }
          : caughtError(value)
    );
  }, []);
  const setLibraryFailure = useCallback((cause: unknown) => {
    updateError((old) =>
      old.error && !old.fromLibrary ? old : { ...caughtError(cause), fromLibrary: true }
    );
  }, []);
  const clearLibraryError = useCallback(() => {
    updateError((old) => (old.fromLibrary ? noError : old));
  }, []);
  const setCaughtError = useCallback((cause: unknown, fallback?: string) => {
    updateError(caughtError(cause, fallback));
  }, []);
  const [notice, setNotice] = useState<string | null>(null);
  const [readerTarget, setReaderTarget] = useState<ReaderNavigationTarget | null>(() =>
    semanticReaderTarget(location.search)
  );
  const submissions = usePendingActions();
  const [profileDirty, setProfileDirty] = useState(false);

  // Switching chat unmounts the directing panel even when an edited tab is hidden.
  const changeChat = useStableHandler((chat: string, proceed: () => void, cancel?: () => void) => {
    const current = navigation.current.chat;
    if (chat !== current && hasDirtyWork(`directing:${current}`)) {
      setPendingDirectingLeave({ proceed, cancel });
      return;
    }
    proceed();
  });
  const navigate = useStableHandler((action: ReaderNavigationAction) => {
    const previous = navigation.current;
    const next = transitionReaderNavigation(previous, action);
    if (action.kind !== 'rebase-source') {
      readerUrl.current = location.href;
      setPendingDirectingLeave(null);
    }
    navigation.current = next;
    if (next.epoch !== previous.epoch) loader.restoredView.current = '';
    setView(next);
  });

  const openTarget = useStableHandler(
    (target: ReaderNavigationTarget, replace?: boolean, onBeforeNavigate?: () => void) =>
      changeChat(target.chatId, () => {
        onBeforeNavigate?.();
        openReaderTarget(target, replace);
      })
  );
  const resetForChatChange = useCallback(() => setProfileDirty(false), []);

  const loader: ReturnType<typeof useReaderLoader> = useReaderLoader({
    view,
    navigation,
    reader,
    readerTarget,
    setReaderTarget,
    navigate,
    openTarget,
    setChats: useStableHandler((updater) => queries.setChats(updater)),
    loadChats: useStableHandler(() => queries.loadChats()),
    setError,
    setCaughtError,
    setNotice,
    onResetForChatChange: resetForChatChange,
  });

  const queries = useStoryQueries({
    navigation,
    detail: loader.detail,
    navigate,
    onChatDeleted: loader.resetCacheForDeletedChat,
    onLibraryFailure: setLibraryFailure,
    onClearLibraryError: clearLibraryError,
    onError: setError,
  });

  const detail = loader.detail;
  const { chats, chatsLoaded, library, libraryError, loadChats, loadLibrary, retryLibrary } =
    queries;

  const workspaceReady = destination === 'library' || !!detail;
  useEffect(() => {
    if (!workspaceReady) return;
    writeOptionalStorage(
      'local',
      lastWorkspaceKey,
      JSON.stringify({
        destination,
        chatId: destination === 'story' ? selected : null,
      })
    );
  }, [destination, selected, workspaceReady]);
  useEffect(() => {
    if (initial.chat && !location.search && !location.hash) {
      history.replaceState(null, '', `?${new URLSearchParams({ chat: initial.chat })}`);
      readerUrl.current = location.href;
    }
  }, [initial]);

  const draft = useStoryDraft({
    selected,
    destination,
    viewEpoch: view.epoch,
    detail,
    navigation,
    input,
    submitLocks: submissions.locks,
    hasPendingCommand,
    setError,
  });

  const refreshView = useCallback(
    async (id: string, incremental = false): Promise<void> => {
      await loader.refresh(id, incremental);
    },
    [loader.refresh]
  );

  const onSceneContextSaved = useCallback(
    (source: Source, context: SceneContext) => {
      const latest = loader.updateCurrentDetail(source.chatId, (current) =>
        applySceneContext(current, source, context)
      );
      return latest?.sources.find((item) => item.id === source.id)?.sceneContext ?? context;
    },
    [loader.updateCurrentDetail]
  );

  const setViewUrl = (chat: string, source = '') => {
    const params = new URLSearchParams({ chat });
    if (source) params.set('source', source);
    history.pushState(null, '', `?${params}`);
  };
  const select = (id: string, onBeforeNavigate?: () => void) =>
    changeChat(id, () => {
      onBeforeNavigate?.();
      loader.explicitReadingIntent.current = null;
      setReaderTarget(null);
      loader.savePosition();
      draft.rememberCursor();
      setViewUrl(id);
      navigate({ kind: 'chat', chat: id });
    });
  const chooseSource = (id: string, toEnd = false) => {
    loader.explicitReadingIntent.current = { chatId: selected, sourceId: id };
    setReaderTarget(null);
    loader.cancelNavigationScroll.current?.();
    loader.savePosition();
    setViewUrl(selected, id);
    navigate({ kind: 'source', source: id });
    loader.latestIntent.current = toEnd ? { epoch: navigation.current.epoch, source: id } : null;
    if (id === readSource) {
      const key = loader.currentView.current;
      const epoch = navigation.current.epoch;
      requestAnimationFrame(() => {
        const node = reader.current,
          target = document.getElementById(`source-${id}`);
        if (
          loader.currentView.current === key &&
          navigation.current.epoch === epoch &&
          node &&
          target &&
          node.contains(target)
        ) {
          loader.holdNavigationPosition(
            node,
            toEnd ? { kind: 'end' } : { kind: 'source', element: target }
          );
          loader.latestIntent.current = null;
          loader.restoredView.current = key;
        }
      });
    }
  };
  const storyUiFollow = useRef<{ chatId: string; runId: string; epoch: number } | null>(null);
  const beginStoryUiAdmission = () => {
    const { chat: chatId, epoch, destination: target } = navigation.current;
    return (run: RunReceipt) => {
      if (
        target !== 'story' ||
        run.chatId !== chatId ||
        navigation.current.chat !== chatId ||
        navigation.current.epoch !== epoch ||
        navigation.current.destination !== 'story'
      )
        return;
      storyUiFollow.current = null;
      if (run.sourceRevision) {
        chooseSource(run.sourceRevision, true);
      } else {
        chooseSource(run.parentRevision ?? '', true);
        if (run.status === 'queued' || run.status === 'running')
          storyUiFollow.current = { chatId, runId: run.id, epoch: navigation.current.epoch };
      }
    };
  };
  const followSource = useEffectEvent((sourceRevision: string) =>
    chooseSource(sourceRevision, true)
  );
  useEffect(() => {
    const follow = storyUiFollow.current;
    if (!follow) return;
    if (
      navigation.current.chat !== follow.chatId ||
      navigation.current.epoch !== follow.epoch ||
      view.epoch !== follow.epoch ||
      navigation.current.destination !== 'story'
    ) {
      storyUiFollow.current = null;
      return;
    }
    const run = detail?.runs.find((entry) => entry.id === follow.runId);
    if (!run) return;
    if (run.sourceRevision) {
      storyUiFollow.current = null;
      followSource(run.sourceRevision);
    } else if (!['queued', 'running'].includes(run.status)) storyUiFollow.current = null;
  }, [detail, view.epoch]);
  const sceneDeletionCompletion = (chatId: string) => {
    const epoch = navigation.current.epoch;
    return async (result: SceneDeletionResult) => {
      let reportEpoch = epoch;
      const current = () =>
        navigation.current.chat === chatId &&
        navigation.current.epoch === reportEpoch &&
        navigation.current.destination === 'story';
      try {
        if (current() && result.chatId === chatId) {
          chooseSource(result.headRevision ?? '', true);
          reportEpoch = navigation.current.epoch;
        }
        await loadChats();
      } catch (cause) {
        if (current()) setCaughtError(cause);
      }
    };
  };
  function openReaderTarget(target: ReaderNavigationTarget, replace = false) {
    loader.explicitReadingIntent.current = replace
      ? null
      : { chatId: target.chatId, sourceId: target.sourceId };
    loader.cancelNavigationScroll.current?.();
    loader.savePosition();
    draft.rememberCursor();
    setReaderTarget({ ...target });
    if (target.representation)
      writeOptionalStorage(
        'session',
        storageKeys.readerMode(target.sourceId),
        target.representation
      );
    if (replace) history.replaceState(null, '', readerTargetUrl(target));
    else history.pushState(null, '', readerTargetUrl(target));
    navigate({
      kind: 'restore',
      view: {
        chat: target.chatId,
        source: target.sourceId,
        destination: 'story',
      },
    });
  }
  const chooseLatest = () => {
    const last = detail?.reader.navigation.at(-1);
    if (last) chooseSource(last.id, true);
  };
  const restoreHistory = useStableHandler(
    (leaveLibrary: (proceed: () => void, cancel: () => void) => void) => {
      const next = initialView();
      const target = semanticReaderTarget(location.search);
      // Returning to library keeps the active chat mounted, matching showLibrary().
      if (next.destination === 'library') {
        loader.savePosition();
        draft.rememberCursor();
        setReaderTarget(null);
        navigate({ kind: 'library' });
        return;
      }
      // popstate fires after the address changes. Both editors must be able to cancel.
      const cancel = () => history.pushState(null, '', readerUrl.current);
      leaveLibrary(
        () =>
          changeChat(
            next.chat,
            () => {
              loader.savePosition();
              draft.rememberCursor();
              setReaderTarget(target);
              navigate({ kind: 'restore', view: next });
            },
            cancel
          ),
        cancel
      );
    }
  );
  function showLibrary() {
    loader.savePosition();
    draft.rememberCursor();
    history.pushState(null, '', '?workspace=library');
    navigate({ kind: 'library' });
  }

  const session: StorySession = {
    view,
    navigation,
    loader,
    queries,
    profileDirty,
    setError,
    setCaughtError,
    setNotice,
    select,
    chooseSource,
  };
  const settings = useStorySettings(session, promptWorkspace);
  const requests = useStoryRequests(session, draft, submissions, settings.quickBusy);
  const branches = useStoryBranches(session);
  const { visibleRuns } = requests;
  const sources = useMemo(() => detail?.sources ?? [], [detail]);
  const conversation = useMemo(() => {
    const visibleIds = new Set(visibleRuns.map((visible) => visible.id));
    const pendingRunIds = detail?.reader.pendingRunIds;
    return readerConversation(
      sources,
      (detail?.runs ?? []).filter(
        (run) =>
          run.sourceRevision ||
          (visibleIds.has(run.id) && (!pendingRunIds || pendingRunIds.includes(run.id)))
      )
    );
  }, [sources, detail?.runs, detail?.reader.pendingRunIds, visibleRuns]);
  const tasks = detail
    ? (detail.reader.activity?.filter((item) => ['running', 'queued'].includes(item.status))
        .length ??
      detail.runs.filter((run) => ['running', 'queued'].includes(run.status)).length +
        detail.reader.activeJobs)
    : 0;

  return {
    ...settings,
    ...requests,
    ...branches,
    promptWorkspace,
    promptWorkspaceError,
    refreshPromptWorkspace,
    pinnedPromptRevision: queries.pinnedPrompt?.revision,
    chats,
    chatsLoaded,
    selected,
    readSource,
    readingSourceStore: loader.readingSourceStore,
    detail: loader.visibleDetail,
    readerLoading: loader.readerLoading,
    readerLoadError: loader.readerLoadError,
    library,
    libraryError,
    composerDraft: draft.composerDraft,
    viewEpoch: view.epoch,
    acceptInputSuggestion: draft.acceptInputSuggestion,
    draftImages: draft.draftImages,
    imagesDecoding: draft.imagesDecoding,
    addDraftImages: draft.addDraftImages,
    removeDraftImage: draft.removeDraftImage,
    inputTranslation: draft.inputTranslation,
    error,
    errorCode,
    errorFromLibrary: !!errorState.fromLibrary,
    notice,
    connected: loader.connected,
    nativeInteractionRevision: loader.nativeInteractionRevision,
    destination,
    profileDirty,
    reader,
    input,
    viewKey,
    tasks,
    sources,
    conversation,
    setError,
    setNotice,
    setProfileDirty,
    refresh: refreshView,
    onSceneContextSaved,
    loadChats,
    loadLibrary,
    retryLibrary,
    rememberCursor: draft.rememberCursor,
    editDraft: draft.editDraft,
    editLoreContextReset: draft.editLoreContextReset,
    select: useStableHandler(select),
    restoreHistory,
    pendingDirectingLeave,
    cancelDirectingLeave: () => {
      pendingDirectingLeave?.cancel?.();
      setPendingDirectingLeave(null);
    },
    chooseSource: useStableHandler(chooseSource),
    beginStoryUiAdmission: useStableHandler(beginStoryUiAdmission),
    sceneDeletionCompletion: useStableHandler(sceneDeletionCompletion),
    openTarget,
    readerTarget,
    readingSync: loader.readingSync,
    chooseLatest: useStableHandler(chooseLatest),
    showLibrary: useStableHandler(showLibrary),
  };
}
export type StoryState = ReturnType<typeof useStory>;
