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
import { useStoryContext } from './StoryContext.js';

export type FocusReadingValue = {
  focus: boolean;
  setFocus: (value: boolean) => void;
  toggleFocus: () => void;
};

const FocusReadingContext = createContext<FocusReadingValue | null>(null);

export function FocusReadingProvider({ children }: { children: ReactNode }) {
  const [focus, setFocus] = useState(false);
  const toggleFocus = useCallback(() => setFocus((value) => !value), []);
  const value = useMemo<FocusReadingValue>(
    () => ({ focus, setFocus, toggleFocus }),
    [focus, toggleFocus]
  );
  return <FocusReadingContext value={value}>{children}</FocusReadingContext>;
}

export function useFocusReading(): FocusReadingValue {
  const value = useContext(FocusReadingContext);
  if (!value) throw new Error('useFocusReading must be used inside FocusReadingProvider');
  return value;
}

export type ScenePositionValue = {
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
  const { s } = useStoryContext();
  const { focus } = useFocusReading();
  const [sceneList, setSceneList] = useState(false);
  const sceneListOpener = useRef<HTMLButtonElement>(null);
  const [scenePosition, setScenePosition] = useState<{ scope: string; label: string } | null>(null);
  const [latestPosition, setLatestPosition] = useState<{ scope: string; visible: boolean } | null>(
    null
  );

  const updateScenePosition = useCallback(
    (label: string) => setScenePosition({ scope: s.viewKey, label }),
    [s.viewKey]
  );
  const updateLatestPosition = useCallback(
    (visible: boolean) => setLatestPosition({ scope: s.viewKey, visible }),
    [s.viewKey]
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: A new chat starts with the scene list closed.
  useEffect(() => {
    setSceneList(false);
  }, [s.viewKey]);

  useEffect(() => {
    if (focus) setSceneList(false);
  }, [focus]);

  const value = useMemo<ScenePositionValue>(
    () => ({
      sceneList,
      setSceneList,
      sceneListOpener,
      scenePosition,
      updateScenePosition,
      latestPosition,
      updateLatestPosition,
    }),
    [sceneList, scenePosition, updateScenePosition, latestPosition, updateLatestPosition]
  );

  return <ScenePositionContext value={value}>{children}</ScenePositionContext>;
}

export function useScenePosition(): ScenePositionValue {
  const value = useContext(ScenePositionContext);
  if (!value) throw new Error('useScenePosition must be used inside ScenePositionProvider');
  return value;
}
