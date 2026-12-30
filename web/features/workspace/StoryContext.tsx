import { indexChatsByBot, type ChatsByBot } from '../story/chat-activity-summaries.js';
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
import type { ChatOptionState } from '../../../core/chat-options.js';
import type { SavedPromptCombination } from '../../../core/product.js';
import {
  resolveWorkVisualPresentation,
  type WorkVisualDefaults,
} from '../../../core/native-visual-scene.js';
import type {
  NativeReaderPresentation,
  ReaderWorkPresentation,
} from '../../../core/native-work.js';
import { combinationOwner, matchesPromptCombination } from '../../../core/prompt-combinations.js';
import { imageInputSupported } from '../../../core/provider-image-reference.js';
import { promptControls } from '../../../core/risu-prompt.js';
import type { SceneDeletionResult } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { workControlsQuery } from '../story/work-controls-query.js';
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
import { useChatOptions } from '../story/useChatOptions.js';
import { usePresentation } from './PresentationContext.js';

type SceneDeletionState = {
  chatId: string;
  sourceId: string;
  onDeleted: (result: SceneDeletionResult) => Promise<void>;
};

type StoryWorkspaceContextValue = {
  s: StoryState;
  readerContent: RefObject<HTMLElement | null>;
  sourceEditing: boolean;
  optionsDirty: boolean;
  optionsBusy: boolean;
  sceneCount: number;
  sceneDeletion: SceneDeletionState | null;
  promptAvailable: boolean;
  chatOptions: ChatOptionState | undefined;
  hasCreativeOptions: boolean;
  creativePresets: SavedPromptCombination[];
  chatsByBot: ChatsByBot;
  mainAvailable: boolean;
  imageSupport: boolean | null;
  modelCheckReady: boolean;
  mainDescription: string;
  mainShortDescription: string;
  inputTranslationDisabled: boolean;
  composerStatus: string;
  resolvedWorkPresentation?: NativeReaderPresentation;
  workVisualDefaults?: WorkVisualDefaults;
  onReaderScroll: () => void;
  generate: StoryState['generate'];
  pendingObserver: RefObject<IntersectionObserver | null>;
  onSourceEditing: (sourceId: string, editing: boolean) => void;
  setOptionsDirty: (dirty: boolean) => void;
  setOptionsBusy: (busy: boolean) => void;
  openSceneDeletion: (chatId: string, sourceId: string) => void;
  closeSceneDeletion: (target: SceneDeletionState) => void;
  pushNativeNotices: (messages: string[]) => void;
};

type StoryLibraryContextValue = Pick<
  StoryState,
  | 'chats'
  | 'library'
  | 'libraryError'
  | 'selected'
  | 'destination'
  | 'viewKey'
  | 'tasks'
  | 'copyChat'
  | 'loadChats'
  | 'retryLibrary'
  | 'setError'
> & {
  chatsByBot: ChatsByBot;
  copyingChats: string[];
};

type StoryEditorFlagsContextValue = {
  composerDraft: StoryState['composerDraft'];
  sourceEditing: boolean;
  optionsDirty: boolean;
  profileDirty: boolean;
};

const StoryLibraryContext = createContext<StoryLibraryContextValue | null>(null);
const StoryEditorFlagsContext = createContext<StoryEditorFlagsContextValue | null>(null);
const StoryWorkspaceContext = createContext<StoryWorkspaceContextValue | null>(null);
const StorySeenRunsContext = createContext<string[] | null>(null);

function StorySeenRunsProvider({
  viewKey,
  onRunSeenRef,
  children,
}: {
  viewKey: string;
  onRunSeenRef: RefObject<((id: string) => void) | null>;
  children: ReactNode;
}) {
  const [seenRuns, setSeenRuns] = useState<string[]>([]);
  onRunSeenRef.current = (id: string) =>
    setSeenRuns((old) => (old.includes(id) ? old : [...old, id]));

  // biome-ignore lint/correctness/useExhaustiveDependencies: A new chat starts with nothing seen yet.
  useEffect(() => {
    setSeenRuns([]);
  }, [viewKey]);

  return <StorySeenRunsContext value={seenRuns}>{children}</StorySeenRunsContext>;
}

export function StoryProvider({ children }: { children: ReactNode }) {
  const { testMode, workDesignEnabled } = usePresentation();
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
  const themeWorkPresentation =
    themeChatId && s.detail?.chat.id === themeChatId ? s.detail.reader.workPresentation : undefined;
  const workSession =
    themeChatId && s.detail?.chat.id === themeChatId ? s.detail.profile?.workSession : undefined;
  const hasVisualVariants = Boolean(
    themeWorkPresentation?.visuals?.variants?.length && workSession?.fields.length
  );
  const controls = useQuery({
    ...workControlsQuery(themeChatId ?? ''),
    enabled: Boolean(themeChatId && hasVisualVariants),
  });
  const activeWorkValues = controls.data?.values ?? workSession?.initialValues;
  const resolvedWorkVisuals = useMemo(
    () =>
      themeWorkPresentation
        ? resolveWorkVisualPresentation({
            presentation: themeWorkPresentation.reader
              ? { reader: themeWorkPresentation.reader }
              : undefined,
            visuals: themeWorkPresentation.visuals,
            workValues: activeWorkValues,
          })
        : undefined,
    [themeWorkPresentation, activeWorkValues]
  );
  const effectiveThemeWorkPresentation = useMemo<ReaderWorkPresentation | undefined>(() => {
    if (!themeWorkPresentation) return undefined;
    const resolvedReader = workDesignEnabled
      ? (resolvedWorkVisuals?.resolvedReaderPresentation ?? themeWorkPresentation.reader)
      : undefined;
    if (!resolvedReader && !themeWorkPresentation.visuals) {
      return undefined;
    }
    return {
      ...(resolvedReader ? { reader: resolvedReader } : {}),
      ...(themeWorkPresentation.visuals ? { visuals: themeWorkPresentation.visuals } : {}),
    };
  }, [themeWorkPresentation, resolvedWorkVisuals?.resolvedReaderPresentation, workDesignEnabled]);
  useEffect(() => {
    setThemeScope({
      chatId: themeChatId || undefined,
      botId: themeBotId,
      workPresentation: effectiveThemeWorkPresentation,
    });
  }, [themeChatId, themeBotId, effectiveThemeWorkPresentation, setThemeScope]);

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

  const sceneCount = s.detail?.reader.navigation.length ?? 0;
  const currentPrompt = s.currentPrompt;
  const pinned = s.detail?.profile?.pinned;
  const promptAvailable = !pinned?.mainPromptPresetId || !!currentPrompt;
  const selectedDetail = s.detail?.chat.id === s.selected ? s.detail : null;
  const chatOptions = useChatOptions(
    s.selected,
    s.destination === 'story',
    selectedDetail
      ? `${selectedDetail.chat.settingsRevision}:${selectedDetail.profile?.revision ?? ''}`
      : null,
    selectedDetail ? `${selectedDetail.chat.headRevision}:${s.active?.id ?? ''}` : null
  ).data;
  const hasCreativeOptions =
    optionsDirty ||
    (!!currentPrompt &&
      (chatOptions?.controls ?? promptControls(currentPrompt.program)).length > 0);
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

  const chatsByBot = useMemo(() => indexChatsByBot(s.chats), [s.chats]);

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

  const workspace = useMemo<StoryWorkspaceContextValue>(
    () => ({
      s,
      readerContent,
      sourceEditing,
      optionsDirty,
      optionsBusy,
      sceneCount,
      sceneDeletion,
      promptAvailable,
      chatOptions,
      hasCreativeOptions,
      creativePresets,
      chatsByBot,
      mainAvailable,
      imageSupport,
      modelCheckReady,
      mainDescription,
      mainShortDescription,
      inputTranslationDisabled,
      composerStatus,
      resolvedWorkPresentation: resolvedWorkVisuals?.resolvedReaderPresentation,
      workVisualDefaults: resolvedWorkVisuals?.workVisualDefaults,
      onReaderScroll,
      generate,
      pendingObserver,
      onSourceEditing,
      setOptionsDirty,
      setOptionsBusy,
      openSceneDeletion,
      closeSceneDeletion,
      pushNativeNotices,
    }),
    [
      s,
      sourceEditing,
      optionsDirty,
      optionsBusy,
      sceneCount,
      sceneDeletion,
      promptAvailable,
      chatOptions,
      hasCreativeOptions,
      creativePresets,
      chatsByBot,
      mainAvailable,
      imageSupport,
      modelCheckReady,
      mainDescription,
      mainShortDescription,
      inputTranslationDisabled,
      composerStatus,
      resolvedWorkVisuals?.resolvedReaderPresentation,
      resolvedWorkVisuals?.workVisualDefaults,
      onReaderScroll,
      generate,
      onSourceEditing,
      openSceneDeletion,
      closeSceneDeletion,
      pushNativeNotices,
    ]
  );

  const libraryValue = useMemo<StoryLibraryContextValue>(
    () => ({
      chats: s.chats,
      library: s.library,
      libraryError: s.libraryError,
      selected: s.selected,
      destination: s.destination,
      viewKey: s.viewKey,
      tasks: s.tasks,
      copyChat: s.copyChat,
      loadChats: s.loadChats,
      retryLibrary: s.retryLibrary,
      setError: s.setError,
      chatsByBot,
      copyingChats,
    }),
    [
      s.chats,
      s.library,
      s.libraryError,
      s.selected,
      s.destination,
      s.viewKey,
      s.tasks,
      s.copyChat,
      s.loadChats,
      s.retryLibrary,
      s.setError,
      chatsByBot,
      copyingChats,
    ]
  );

  const editorFlagsValue = useMemo<StoryEditorFlagsContextValue>(
    () => ({
      composerDraft: s.composerDraft,
      sourceEditing,
      optionsDirty,
      profileDirty: s.profileDirty,
    }),
    [s.composerDraft, sourceEditing, optionsDirty, s.profileDirty]
  );

  return (
    <StoryLibraryContext value={libraryValue}>
      <StoryEditorFlagsContext value={editorFlagsValue}>
        <StoryWorkspaceContext value={workspace}>
          <StorySeenRunsProvider viewKey={s.viewKey} onRunSeenRef={onRunSeenRef}>
            <TransientNotice content={s.notice} />
            <ReaderEditingContext value={onSourceEditing}>{children}</ReaderEditingContext>
            <Dialog
              open={nativeNotices.length > 0}
              title={'카드 알림'}
              onClose={() => setNativeNotices((notices) => notices.slice(1))}
            >
              <p style={{ whiteSpace: 'pre-wrap' }}>{nativeNotices[0]}</p>
              <button type="button" onClick={() => setNativeNotices((notices) => notices.slice(1))}>
                {'확인'}
              </button>
            </Dialog>
          </StorySeenRunsProvider>
        </StoryWorkspaceContext>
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

export function useStorySeenRuns(): string[] {
  const value = useContext(StorySeenRunsContext);
  if (!value) throw new Error('useStorySeenRuns must be used inside StoryProvider');
  return value;
}

export function useStoryContext(): StoryWorkspaceContextValue {
  const value = useContext(StoryWorkspaceContext);
  if (!value) throw new Error('useStoryContext must be used inside StoryProvider');
  return value;
}
