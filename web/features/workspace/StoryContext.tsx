import {
  createContext,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { SavedPromptCombination } from '../../../core/product.js';
import { combinationOwner, matchesPromptCombination } from '../../../core/prompt-combinations.js';
import { imageInputSupported } from '../../../core/provider-image-reference.js';
import { promptControls } from '../../../core/risu-prompt.js';
import type { SceneDeletionResult } from '#contracts';
import type { Source } from '../../../core/types.js';
import { ReaderEditingContext } from '../reader/Bookmarks.js';
import { Dialog } from '../../ui/Dialog.js';
import { isModelSelectable } from '../providers/model-selection.js';
import { watchPresentationWriteFailure } from '../../lib/presentation-settings.js';
import { modelLabel } from '../story/storyLabels.js';
import { useThemes } from '../settings/ThemeContext.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { useBottomFollow } from '../../ui/useBottomFollow.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { type StoryState, useStory } from '../story/useStory.js';
import { useStoryBoard } from '../story/useStoryBoard.js';
import { useWorldStateSummary } from '../story/useWorldStateSummary.js';
import { usePresentation } from './PresentationContext.js';

const noSources: Source[] = [];

export type SceneDeletionState = {
  chatId: string;
  sourceId: string;
  onDeleted: (result: SceneDeletionResult) => Promise<void>;
};

export type StoryDataContextValue = {
  s: StoryState;
  readerContent: RefObject<HTMLElement | null>;
  sourceEditing: boolean;
  optionsDirty: boolean;
  optionsBusy: boolean;
  sceneCount: number;
  sceneDeletion: SceneDeletionState | null;
  promptAvailable: boolean;
  hasCreativeOptions: boolean;
  creativePresets: SavedPromptCombination[];
  recentChatByContent: Record<string, string>;
  copyingChats: string[];
  mainAvailable: boolean;
  imageSupport: boolean | null;
  modelCheckReady: boolean;
  mainDescription: string;
  mainShortDescription: string;
  helperModelTitle: string;
  helperDescription: string;
  inputTranslationDisabled: boolean;
  composerStatus: string;
};

export type StoryLibraryContextValue = {
  chats: StoryState['chats'];
  chatsLoaded: boolean;
  library: StoryState['library'];
  libraryError: StoryState['libraryError'];
  selected: string;
  destination: StoryState['destination'];
  viewKey: string;
  copyingChats: string[];
  recentChatByContent: Record<string, string>;
  tasks: StoryState['tasks'];
};

export type StoryEditorFlagsContextValue = {
  composerDraft: StoryState['composerDraft'];
  sourceEditing: boolean;
  optionsDirty: boolean;
  optionsBusy: boolean;
  profileDirty: boolean;
};

export type StoryActionsContextValue = {
  onReaderScroll: () => void;
  generate: StoryState['generate'];
  pendingObserver: RefObject<IntersectionObserver | null>;
  onSourceEditing: (sourceId: string, editing: boolean) => void;
  setOptionsDirty: (dirty: boolean) => void;
  setOptionsBusy: (busy: boolean) => void;
  openSceneDeletion: (chatId: string, sourceId: string) => void;
  closeSceneDeletion: (target: SceneDeletionState) => void;
  pushNativeNotices: (messages: string[]) => void;
  bumpWorldStateRefresh: () => void;
  chooseSource: StoryState['chooseSource'];
  chooseLatest: StoryState['chooseLatest'];
  copyChat: StoryState['copyChat'];
  loadChats: StoryState['loadChats'];
  loadLibrary: StoryState['loadLibrary'];
  retryLibrary: StoryState['retryLibrary'];
  setError: StoryState['setError'];
  setNotice: StoryState['setNotice'];
};

export type StoryScrollContextValue = {
  readingSourceId: string;
  seenRuns: string[];
  storyBoard: ReturnType<typeof useStoryBoard>;
  worldStatusLabel: string;
};

export type StoryWorkspaceContextValue = StoryDataContextValue & StoryActionsContextValue;

const StoryLibraryContext = createContext<StoryLibraryContextValue | null>(null);
const StoryEditorFlagsContext = createContext<StoryEditorFlagsContextValue | null>(null);
const StoryDataContext = createContext<StoryDataContextValue | null>(null);
const StoryActionsContext = createContext<StoryActionsContextValue | null>(null);
const StoryScrollContext = createContext<StoryScrollContextValue | null>(null);

function StoryScrollProvider({
  s,
  worldStateRefresh,
  onRunSeenRef,
  children,
}: {
  s: StoryState;
  worldStateRefresh: number;
  onRunSeenRef: RefObject<((id: string) => void) | null>;
  children: ReactNode;
}) {
  const readingSourceId = useSyncExternalStore(
    s.readingSourceStore.subscribe,
    s.readingSourceStore.get
  );
  const [seenRuns, setSeenRuns] = useState<string[]>([]);
  onRunSeenRef.current = (id: string) =>
    setSeenRuns((old) => (old.includes(id) ? old : [...old, id]));

  // biome-ignore lint/correctness/useExhaustiveDependencies: A new chat starts with nothing seen yet.
  useEffect(() => {
    setSeenRuns([]);
  }, [s.viewKey]);

  const storyPanels = s.destination === 'story' && !!s.selected;
  const storyBoard = useStoryBoard(
    storyPanels ? s.selected : '',
    s.detail?.sources.some((source) => source.id === readingSourceId) ? readingSourceId : undefined,
    !!s.detail?.chat.settings.storyUi,
    s.detail?.sources ?? noSources,
    s.detail?.jobs
  );
  const worldSummary = useWorldStateSummary(
    storyPanels ? s.selected : '',
    `${s.detail?.reader.cursor ?? 0}:${worldStateRefresh}`
  );
  const worldStatusLabel =
    [worldSummary?.location, worldSummary?.time].filter(Boolean).join(', ') ||
    (storyBoard.pins.length ? `고정 화면 ${storyBoard.pins.length}` : '');

  const value = useMemo<StoryScrollContextValue>(
    () => ({
      readingSourceId,
      seenRuns,
      storyBoard,
      worldStatusLabel,
    }),
    [readingSourceId, seenRuns, storyBoard, worldStatusLabel]
  );

  return <StoryScrollContext value={value}>{children}</StoryScrollContext>;
}

export function StoryProvider({ children }: { children: ReactNode }) {
  const { testMode } = usePresentation();
  const s = useStory();
  const readerContent = useRef<HTMLElement>(null);
  const readerFollow = useBottomFollow(
    s.reader,
    readerContent,
    !!s.active || s.submitting.includes(s.viewKey),
    false
  );
  const generate: StoryState['generate'] = useStableHandler(
    (...args: Parameters<StoryState['generate']>) => {
      readerFollow.follow();
      return s.generate(...args);
    }
  );
  const readerFollowing = readerFollow.following;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Changing the chat ends following the previous chat.
  useEffect(() => {
    readerFollowing.current = false;
  }, [s.viewKey]);

  const { setScope: setThemeScope } = useThemes();
  const themeChatId = s.destination === 'story' ? s.selected : undefined;
  const themeBotId = themeChatId
    ? s.chats.find((chat) => chat.id === themeChatId)?.botId
    : undefined;
  useEffect(() => {
    setThemeScope({ chatId: themeChatId || undefined, botId: themeBotId });
  }, [themeChatId, themeBotId, setThemeScope]);

  useEffect(
    () =>
      watchPresentationWriteFailure(() =>
        s.setError(
          '이 브라우저에 설정을 저장하지 못했어요. 새로고침하면 이전 값으로 돌아가요. 브라우저의 사이트 저장 공간을 확인해 주세요.'
        )
      ),
    [s.setError]
  );

  const [nativeNotices, setNativeNotices] = useState<string[]>([]);
  const pushNativeNotices = useCallback(
    (messages: string[]) => setNativeNotices((previous) => [...previous, ...messages]),
    []
  );

  const [sceneDeletion, setSceneDeletion] = useState<SceneDeletionState | null>(null);
  const openSceneDeletion = useStableHandler((chatId: string, sourceId: string) => {
    setSceneDeletion({ chatId, sourceId, onDeleted: s.sceneDeletionCompletion(chatId) });
  });
  const closeSceneDeletion = useCallback((target: SceneDeletionState) => {
    setSceneDeletion((current) => (current === target ? null : current));
  }, []);

  const onRunSeenRef = useRef<((id: string) => void) | null>(null);
  const pendingObserver = useRef<IntersectionObserver | null>(null);
  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.runId;
          if (id && entry.isIntersecting) onRunSeenRef.current?.(id);
        }
      },
      { threshold: 0.4 }
    );
    pendingObserver.current = observer;
    return () => observer.disconnect();
  }, []);

  const [editingSources, setEditingSources] = useState<string[]>([]);
  const onSourceEditing = useCallback((sourceId: string, editing: boolean) => {
    setEditingSources((current) =>
      editing === current.includes(sourceId)
        ? current
        : editing
          ? [...current, sourceId]
          : current.filter((id) => id !== sourceId)
    );
  }, []);
  const sourceEditing = editingSources.length > 0;

  const [optionsDirty, setOptionsDirty] = useState(false);
  const [optionsBusy, setOptionsBusy] = useState(false);

  const [worldStateRefresh, setWorldStateRefresh] = useState(0);
  const bumpWorldStateRefresh = useCallback(() => setWorldStateRefresh((value) => value + 1), []);

  const sceneCount = s.detail?.reader.navigation.length ?? 0;
  const currentPrompt = s.currentPrompt;
  const pinned = s.detail?.profile?.pinned;
  const promptAvailable = !pinned?.mainPromptPresetId || !!currentPrompt;
  const hasCreativeOptions = !!currentPrompt && promptControls(currentPrompt.program).length > 0;
  const creativePresets = useMemo(
    () =>
      s.library?.promptCombinations?.filter(
        (item) =>
          currentPrompt &&
          matchesPromptCombination(
            item,
            combinationOwner(currentPrompt, 'main'),
            'main',
            currentPrompt.program
          )
      ) ?? [],
    [s.library?.promptCombinations, currentPrompt]
  );

  const recentChatByContent = useMemo(() => {
    const map: Record<string, string> = {};
    const recentActivity: Record<string, string> = {};
    for (const chat of s.chats) {
      if (
        chat.botId &&
        chat.lastActivityAt &&
        (!recentActivity[chat.botId] || chat.lastActivityAt > recentActivity[chat.botId])
      ) {
        recentActivity[chat.botId] = chat.lastActivityAt;
        map[chat.botId] = chat.id;
      }
    }
    return map;
  }, [s.chats]);

  const copyingChats = useMemo(() => s.forking.map((key) => key.split(':')[0]), [s.forking]);

  const mainModelRef = pinned?.mainModel ?? s.promptWorkspace?.modelRoutes.main;
  const mainModel = s.library?.models.find((item) => item.id === mainModelRef?.id);
  const mainAvailable =
    !!mainModel &&
    !!s.library &&
    isModelSelectable(mainModel, s.library.models, s.library.connections);
  const mainConnection = s.library?.connections.find(
    (connection) => connection.id === mainModel?.connectionId
  );
  const imageSupport =
    mainModel && mainConnection
      ? imageInputSupported(mainConnection.protocol, mainModel.modelId)
      : null;
  const modelCheckReady = !!s.detail && !!s.library && !!s.promptWorkspace;
  const mainDescription = !modelCheckReady
    ? '본문 모델을 확인하고 있어요'
    : mainModel
      ? `${modelLabel(mainModel, s.library)}${mainAvailable ? '' : ', 사용 불가'}`
      : mainModelRef
        ? '선택한 본문 모델: 확인 필요'
        : '본문 모델을 선택해 주세요';
  const mainShortDescription = !modelCheckReady
    ? '모델 확인 중'
    : mainModel
      ? `${mainModel.title}${mainAvailable ? '' : ', 사용 불가'}`
      : mainModelRef
        ? '모델 확인 필요'
        : '모델 선택';

  const helperModel = s.library?.models.find(
    (item) => item.id === s.promptWorkspace?.helperModel?.id
  );
  const helperAvailable =
    !!helperModel &&
    !!s.library &&
    isModelSelectable(helperModel, s.library.models, s.library.connections);
  const helperDescription = helperModel
    ? `${modelLabel(helperModel, s.library)}${helperAvailable ? '' : ', 사용 불가'}`
    : s.promptWorkspace?.helperModel
      ? '선택한 도우미 모델: 확인 필요'
      : '도우미 모델을 선택해 주세요';
  const helperModelTitle =
    helperModel?.title ?? (s.promptWorkspace?.helperModel ? helperDescription : '모델 선택');

  const inputTranslationDisabled =
    optionsBusy || !s.detail || s.hasPendingRequest || s.submitting.includes(s.viewKey);

  const composerStatus = [
    s.hasPendingRequest && !s.submitting.includes(s.viewKey)
      ? '이전 요청이 접수됐는지 확인해 주세요.'
      : '',
    s.cancelling ? '원문 생성 취소 중…' : '',
    s.imagesDecoding ? '참고 이미지를 준비하고 있어요…' : '',
    s.draftImages.length && !testMode && imageSupport === false
      ? '선택한 모델은 이미지 입력을 지원하지 않아요.'
      : '',
    s.profileDirty ? '채팅 설정에 저장하지 않은 변경이 있어요.' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const chooseSource = useStableHandler(s.chooseSource);
  const chooseLatest = useStableHandler(s.chooseLatest);
  const copyChat = useStableHandler(s.copyChat);
  const loadChats = useStableHandler(s.loadChats);
  const loadLibrary = useStableHandler(s.loadLibrary);
  const retryLibrary = useStableHandler(s.retryLibrary);
  const setError = useStableHandler(s.setError);
  const setNotice = useStableHandler(s.setNotice);

  const syncReaderScrolled = useCallback(() => {
    const reader = s.reader.current;
    const workspace = reader?.closest('.story-workspace');
    if (workspace) workspace.toggleAttribute('data-reader-scrolled', (reader?.scrollTop ?? 0) > 4);
  }, [s.reader]);

  const onReaderScroll = useStableHandler(() => {
    readerFollow.onScroll();
    syncReaderScrolled();
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: Reset header scroll chrome when switching chats or views.
  useEffect(() => {
    syncReaderScrolled();
  }, [s.viewKey, s.selected, s.destination, syncReaderScrolled]);

  const dataValue = useMemo<StoryDataContextValue>(
    () => ({
      s,
      readerContent,
      sourceEditing,
      optionsDirty,
      optionsBusy,
      sceneCount,
      sceneDeletion,
      promptAvailable,
      hasCreativeOptions,
      creativePresets,
      recentChatByContent,
      copyingChats,
      mainAvailable,
      imageSupport,
      modelCheckReady,
      mainDescription,
      mainShortDescription,
      helperModelTitle,
      helperDescription,
      inputTranslationDisabled,
      composerStatus,
    }),
    [
      s,
      sourceEditing,
      optionsDirty,
      optionsBusy,
      sceneCount,
      sceneDeletion,
      promptAvailable,
      hasCreativeOptions,
      creativePresets,
      recentChatByContent,
      copyingChats,
      mainAvailable,
      imageSupport,
      modelCheckReady,
      mainDescription,
      mainShortDescription,
      helperModelTitle,
      helperDescription,
      inputTranslationDisabled,
      composerStatus,
    ]
  );

  const libraryValue = useMemo<StoryLibraryContextValue>(
    () => ({
      chats: s.chats,
      chatsLoaded: s.chatsLoaded,
      library: s.library,
      libraryError: s.libraryError,
      selected: s.selected,
      destination: s.destination,
      viewKey: s.viewKey,
      copyingChats,
      recentChatByContent,
      tasks: s.tasks,
    }),
    [
      s.chats,
      s.chatsLoaded,
      s.library,
      s.libraryError,
      s.selected,
      s.destination,
      s.viewKey,
      copyingChats,
      recentChatByContent,
      s.tasks,
    ]
  );

  const editorFlagsValue = useMemo<StoryEditorFlagsContextValue>(
    () => ({
      composerDraft: s.composerDraft,
      sourceEditing,
      optionsDirty,
      optionsBusy,
      profileDirty: s.profileDirty,
    }),
    [s.composerDraft, sourceEditing, optionsDirty, optionsBusy, s.profileDirty]
  );

  const actionsValue = useMemo<StoryActionsContextValue>(
    () => ({
      onReaderScroll,
      generate,
      pendingObserver,
      onSourceEditing,
      setOptionsDirty,
      setOptionsBusy,
      openSceneDeletion,
      closeSceneDeletion,
      pushNativeNotices,
      bumpWorldStateRefresh,
      chooseSource,
      chooseLatest,
      copyChat,
      loadChats,
      loadLibrary,
      retryLibrary,
      setError,
      setNotice,
    }),
    [
      onReaderScroll,
      generate,
      onSourceEditing,
      openSceneDeletion,
      closeSceneDeletion,
      pushNativeNotices,
      bumpWorldStateRefresh,
      chooseSource,
      chooseLatest,
      copyChat,
      loadChats,
      loadLibrary,
      retryLibrary,
      setError,
      setNotice,
    ]
  );

  return (
    <StoryLibraryContext value={libraryValue}>
      <StoryEditorFlagsContext value={editorFlagsValue}>
        <StoryDataContext value={dataValue}>
          <StoryActionsContext value={actionsValue}>
            <StoryScrollProvider
              s={s}
              worldStateRefresh={worldStateRefresh}
              onRunSeenRef={onRunSeenRef}
            >
              <TransientNotice content={s.notice} />
              <ReaderEditingContext value={onSourceEditing}>{children}</ReaderEditingContext>
              <Dialog
                open={nativeNotices.length > 0}
                title={'카드 알림'}
                onClose={() => setNativeNotices((notices) => notices.slice(1))}
              >
                <p style={{ whiteSpace: 'pre-wrap' }}>{nativeNotices[0]}</p>
                <button
                  type="button"
                  onClick={() => setNativeNotices((notices) => notices.slice(1))}
                >
                  {'확인'}
                </button>
              </Dialog>
            </StoryScrollProvider>
          </StoryActionsContext>
        </StoryDataContext>
      </StoryEditorFlagsContext>
    </StoryLibraryContext>
  );
}

export function useStoryLibrary(): StoryLibraryContextValue {
  const value = useContext(StoryLibraryContext);
  if (!value) throw new Error('useStoryLibrary must be used inside StoryProvider');
  return value;
}

export function useStoryEditorFlags(): StoryEditorFlagsContextValue {
  const value = useContext(StoryEditorFlagsContext);
  if (!value) throw new Error('useStoryEditorFlags must be used inside StoryProvider');
  return value;
}

export function useStoryData(): StoryDataContextValue {
  const value = useContext(StoryDataContext);
  if (!value) throw new Error('useStoryData must be used inside StoryProvider');
  return value;
}

export function useStoryActions(): StoryActionsContextValue {
  const value = useContext(StoryActionsContext);
  if (!value) throw new Error('useStoryActions must be used inside StoryProvider');
  return value;
}

export function useStoryScroll(): StoryScrollContextValue {
  const value = useContext(StoryScrollContext);
  if (!value) throw new Error('useStoryScroll must be used inside StoryProvider');
  return value;
}

export function useStoryContext(): StoryWorkspaceContextValue {
  const data = useStoryData();
  const actions = useStoryActions();
  return useMemo(() => ({ ...data, ...actions }), [data, actions]);
}
