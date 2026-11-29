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
} from 'react';
import type { SavedPromptCombination } from '../../../core/product.js';
import { combinationOwner, matchesPromptCombination } from '../../../core/prompt-combinations.js';
import { imageInputSupported } from '../../../core/provider-image-reference.js';
import { promptControls } from '../../../core/risu-prompt.js';
import type { SceneDeletionResult } from '../../../core/scene-deletion.js';
import type { Source } from '../../../core/types.js';
import { ReaderEditingContext } from '../../Bookmarks.js';
import { Dialog } from '../../Dialog.js';
import { isModelSelectable } from '../../model-selection.js';
import { watchPresentationWriteFailure } from '../../presentation-settings.js';
import { pendingSceneDeletions } from '../../SceneDeleteAction.js';
import { modelLabel } from '../../storyLabels.js';
import { useThemes } from '../../ThemeContext.js';
import { TransientNotice } from '../../TransientNotice.js';
import { useBottomFollow } from '../../useBottomFollow.js';
import { useStableHandler } from '../../useStableHandler.js';
import { type StoryState, useStory } from '../../useStory.js';
import { useStoryBoard } from '../../useStoryBoard.js';
import { useWorldStateSummary } from '../../useWorldStateSummary.js';
import { usePresentation } from './PresentationContext.js';

const noSources: Source[] = [];

export type SceneDeletionState = {
  chatId: string;
  sourceId: string;
  onDeleted: (result: SceneDeletionResult) => Promise<void>;
};

export type StoryWorkspaceContextValue = {
  s: StoryState;
  readerContent: RefObject<HTMLElement | null>;
  onReaderScroll: () => void;
  generate: StoryState['generate'];
  pendingObserver: RefObject<IntersectionObserver | null>;
  seenRuns: string[];
  sourceEditing: boolean;
  onSourceEditing: (sourceId: string, editing: boolean) => void;
  optionsDirty: boolean;
  setOptionsDirty: (dirty: boolean) => void;
  optionsBusy: boolean;
  setOptionsBusy: (busy: boolean) => void;
  sceneCount: number;
  sceneDeletion: SceneDeletionState | null;
  pendingScenes: string[];
  openSceneDeletion: (chatId: string, sourceId: string) => void;
  closeSceneDeletion: (target: SceneDeletionState) => void;
  bumpSceneDeletionVersion: () => void;
  pushNativeNotices: (messages: string[]) => void;
  storyBoard: ReturnType<typeof useStoryBoard>;
  worldStatusLabel: string;
  bumpWorldStateRefresh: () => void;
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
  chooseSource: StoryState['chooseSource'];
  chooseLatest: StoryState['chooseLatest'];
  copyChat: StoryState['copyChat'];
};

const StoryContext = createContext<StoryWorkspaceContextValue | null>(null);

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
  const [sceneDeletionVersion, setSceneDeletionVersion] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: The version invalidates the session storage snapshot.
  const pendingScenes = useMemo(
    () => pendingSceneDeletions(s.selected),
    [s.selected, sceneDeletionVersion]
  );
  const openSceneDeletion = useStableHandler((chatId: string, sourceId: string) => {
    setSceneDeletion({ chatId, sourceId, onDeleted: s.sceneDeletionCompletion(chatId) });
  });
  const closeSceneDeletion = useCallback((target: SceneDeletionState) => {
    setSceneDeletion((current) => (current === target ? null : current));
  }, []);
  const bumpSceneDeletionVersion = useCallback(
    () => setSceneDeletionVersion((version) => version + 1),
    []
  );

  const [seenRuns, setSeenRuns] = useState<string[]>([]);
  const pendingObserver = useRef<IntersectionObserver | null>(null);
  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.runId;
          if (id && entry.isIntersecting)
            setSeenRuns((old) => (old.includes(id) ? old : [...old, id]));
        }
      },
      { threshold: 0.4 }
    );
    pendingObserver.current = observer;
    return () => observer.disconnect();
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new chat starts with nothing seen yet.
  useEffect(() => {
    setSeenRuns([]);
  }, [s.viewKey]);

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

  const storyPanels = s.destination === 'story' && !!s.selected;
  const storyBoard = useStoryBoard(
    storyPanels ? s.selected : '',
    s.detail?.sources.some((source) => source.id === s.readingSourceId)
      ? s.readingSourceId
      : undefined,
    !!s.detail?.chat.settings.storyUi,
    s.detail?.sources ?? noSources,
    s.detail?.jobs
  );
  const [worldStateRefresh, setWorldStateRefresh] = useState(0);
  const bumpWorldStateRefresh = useCallback(() => setWorldStateRefresh((value) => value + 1), []);
  const worldSummary = useWorldStateSummary(
    storyPanels ? s.selected : '',
    `${s.detail?.reader.cursor ?? 0}:${worldStateRefresh}`
  );
  const worldStatusLabel =
    [worldSummary?.location, worldSummary?.time].filter(Boolean).join(' · ') ||
    (storyBoard.pins.length ? `고정 화면 ${storyBoard.pins.length}` : '');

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

  const syncReaderScrolled = useCallback(() => {
    const reader = s.reader.current;
    const workspace = reader?.closest('.story-workspace');
    if (workspace) workspace.toggleAttribute('data-reader-scrolled', (reader?.scrollTop ?? 0) > 4);
  }, [s.reader]);

  const onReaderScroll = useCallback(() => {
    readerFollow.onScroll();
    syncReaderScrolled();
  }, [readerFollow.onScroll, syncReaderScrolled]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Reset header scroll chrome when switching chats or views.
  useEffect(() => {
    syncReaderScrolled();
  }, [s.viewKey, s.selected, s.destination, syncReaderScrolled]);

  const value = useMemo<StoryWorkspaceContextValue>(
    () => ({
      s,
      readerContent,
      onReaderScroll,
      generate,
      pendingObserver,
      seenRuns,
      sourceEditing,
      onSourceEditing,
      optionsDirty,
      setOptionsDirty,
      optionsBusy,
      setOptionsBusy,
      sceneCount,
      sceneDeletion,
      pendingScenes,
      openSceneDeletion,
      closeSceneDeletion,
      bumpSceneDeletionVersion,
      pushNativeNotices,
      storyBoard,
      worldStatusLabel,
      bumpWorldStateRefresh,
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
      chooseSource,
      chooseLatest,
      copyChat,
    }),
    [
      s,
      onReaderScroll,
      generate,
      seenRuns,
      sourceEditing,
      onSourceEditing,
      optionsDirty,
      optionsBusy,
      sceneCount,
      sceneDeletion,
      pendingScenes,
      openSceneDeletion,
      closeSceneDeletion,
      bumpSceneDeletionVersion,
      pushNativeNotices,
      storyBoard,
      worldStatusLabel,
      bumpWorldStateRefresh,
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
      chooseSource,
      chooseLatest,
      copyChat,
    ]
  );

  return (
    <StoryContext value={value}>
      <TransientNotice content={s.notice} />
      <ReaderEditingContext value={onSourceEditing}>{children}</ReaderEditingContext>
      <Dialog
        open={nativeNotices.length > 0}
        title={'카드 알림'}
        onClose={() => setNativeNotices((notices) => notices.slice(1))}
      >
        <p style={{ whiteSpace: 'pre-wrap' }}>{nativeNotices[0]}</p>
        <button onClick={() => setNativeNotices((notices) => notices.slice(1))}>{'확인'}</button>
      </Dialog>
    </StoryContext>
  );
}

export function useStoryContext(): StoryWorkspaceContextValue {
  const value = useContext(StoryContext);
  if (!value) throw new Error('useStoryContext must be used inside StoryProvider');
  return value;
}
