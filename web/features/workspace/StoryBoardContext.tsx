import { chatEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import type { ChatGenerationDefaults } from '../../../core/chat-settings.js';
import type { Source } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import {
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import { queryKeys } from '../../lib/query-client.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { useStoryBoard } from '../story/useStoryBoard.js';
import { useStoryContext } from './StoryContext.js';
import { useWorkspaceNavState } from './WorkspaceNavContext.js';

const noSources: Source[] = [];
const noopSubscribe = () => () => {};
const readUndefined = () => undefined;

type StoryBoardContextValue = {
  storyBoard: ReturnType<typeof useStoryBoard>;
  effectiveBotAssets: boolean;
  dockedPinSlot: string | null;
  setDockedPinSlot: (slot: string | null) => void;
};

const StoryBoardContext = createContext<StoryBoardContextValue | null>(null);
const DirectingStatusLabelContext = createContext<string>('');

export function StoryBoardProvider({ children }: { children: ReactNode }) {
  const { story } = useStoryContext();
  const { directingVisible } = useWorkspaceNavState();

  const subscribeReadingSource = useMemo(
    () => (directingVisible ? story.readingSourceStore.subscribe : noopSubscribe),
    [directingVisible, story.readingSourceStore]
  );
  const readReadingSource = useMemo(
    () => (directingVisible ? story.readingSourceStore.read : readUndefined),
    [directingVisible, story.readingSourceStore]
  );
  const readingSourceId = useSyncExternalStore(subscribeReadingSource, readReadingSource);

  const storyPanels = story.destination === 'story' && !!story.selected;
  const activeChatId = storyPanels ? story.selected : '';
  const generationDefaultsQuery = useQuery<ChatGenerationDefaults>({
    queryKey: queryKeys.chatGenerationDefaults,
    queryFn: ({ signal }) => callEndpoint(chatEndpoints.readGenerationDefaults, {}, signal),
    enabled: Boolean(activeChatId),
  });
  const effectiveBotAssets =
    story.detail?.chat.settings.botAssets ?? generationDefaultsQuery.data?.botAssets ?? true;
  const activeBotId = story.detail?.chat.botId;
  const liveWorkRevision = activeBotId
    ? story.library?.contents.find((item) => item.id === activeBotId)?.revision
    : undefined;
  const attachedWorkRevision = story.detail?.profile?.packageAttachments?.find(
    (item) => item.role === 'bot'
  )?.revision;
  const workRevision = liveWorkRevision ?? attachedWorkRevision;

  const trackedAt =
    directingVisible &&
    readingSourceId &&
    story.detail?.sources.some((source) => source.id === readingSourceId)
      ? readingSourceId
      : undefined;

  const storyBoard = useStoryBoard(
    activeChatId,
    trackedAt,
    !!story.detail?.chat.settings.storyUi,
    story.detail?.sources ?? noSources,
    story.detail?.jobs,
    {
      botAssets: effectiveBotAssets,
      workRevision,
      headRevision: story.detail?.chat.headRevision,
    }
  );

  const [dockedPinSlot, setDockedPinSlotState] = useState<string | null>(() =>
    activeChatId
      ? readOptionalStorage('local', storageKeys.pinnedBoardDock(activeChatId)) || null
      : null
  );
  useEffect(() => {
    setDockedPinSlotState(
      activeChatId
        ? readOptionalStorage('local', storageKeys.pinnedBoardDock(activeChatId)) || null
        : null
    );
  }, [activeChatId]);
  const setDockedPinSlot = useCallback(
    (slot: string | null) => {
      setDockedPinSlotState(slot);
      if (!activeChatId) return;
      const key = storageKeys.pinnedBoardDock(activeChatId);
      if (slot) writeOptionalStorage('local', key, slot);
      else removeOptionalStorage('local', key);
    },
    [activeChatId]
  );

  const directingStatusLabel = storyBoard.pins.length ? `현황판 ${storyBoard.pins.length}` : '';

  const boardValue = useMemo<StoryBoardContextValue>(
    () => ({
      storyBoard,
      effectiveBotAssets,
      dockedPinSlot,
      setDockedPinSlot,
    }),
    [storyBoard, effectiveBotAssets, dockedPinSlot, setDockedPinSlot]
  );

  return (
    <StoryBoardContext value={boardValue}>
      <DirectingStatusLabelContext value={directingStatusLabel}>
        {children}
      </DirectingStatusLabelContext>
    </StoryBoardContext>
  );
}

export function useStoryBoardContext(): StoryBoardContextValue {
  const value = useContext(StoryBoardContext);
  if (!value) throw new Error('useStoryBoardContext must be used inside StoryBoardProvider');
  return value;
}

export function useDirectingStatusLabel(): string {
  return useContext(DirectingStatusLabelContext);
}
