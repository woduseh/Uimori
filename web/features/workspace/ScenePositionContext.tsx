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
import { useFocusReading } from './FocusReadingContext.js';
import { useStoryLibrary } from './StoryContext.js';

export type ScenePositionValue = {
  progressHost: HTMLSpanElement | null;
  setProgressHost: (host: HTMLSpanElement | null) => void;
  sceneList: boolean;
  setSceneList: (open: boolean) => void;
  sceneListOpener: RefObject<HTMLButtonElement | null>;
  scenePosition: { scope: string; label: string } | null;
  updateScenePosition: (label: string) => void;
  latestPosition: { scope: string; visible: boolean } | null;
  updateLatestPosition: (visible: boolean) => void;
};

const ScenePositionContext = createContext<ScenePositionValue | null>(null);

export function ScenePositionProvider({ children }: { children: ReactNode }) {
  const { viewKey } = useStoryLibrary();
  const { focus } = useFocusReading();
  const [progressHost, setProgressHost] = useState<HTMLSpanElement | null>(null);
  const [sceneList, setSceneList] = useState(false);
  const sceneListOpener = useRef<HTMLButtonElement>(null);
  const [scenePosition, setScenePosition] = useState<{ scope: string; label: string } | null>(null);
  const [latestPosition, setLatestPosition] = useState<{ scope: string; visible: boolean } | null>(
    null
  );

  const updateScenePosition = useCallback(
    (label: string) => setScenePosition({ scope: viewKey, label }),
    [viewKey]
  );
  const updateLatestPosition = useCallback(
    (visible: boolean) => setLatestPosition({ scope: viewKey, visible }),
    [viewKey]
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: A new chat starts with the scene list closed.
  useEffect(() => {
    setSceneList(false);
  }, [viewKey]);

  useEffect(() => {
    if (focus) setSceneList(false);
  }, [focus]);

  const value = useMemo<ScenePositionValue>(
    () => ({
      progressHost,
      setProgressHost,
      sceneList,
      setSceneList,
      sceneListOpener,
      scenePosition,
      updateScenePosition,
      latestPosition,
      updateLatestPosition,
    }),
    [
      progressHost,
      sceneList,
      scenePosition,
      updateScenePosition,
      latestPosition,
      updateLatestPosition,
    ]
  );

  return <ScenePositionContext value={value}>{children}</ScenePositionContext>;
}

export function useScenePosition(): ScenePositionValue {
  const value = useContext(ScenePositionContext);
  if (!value) throw new Error('useScenePosition must be used inside ScenePositionProvider');
  return value;
}
