import {
  createContext,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { captureReaderAnchor } from '../reader/useReaderReflow.js';
import { useStoryLibrary } from './StoryContext.js';

export type FocusReadingValue = {
  focus: boolean;
  setFocus: (value: boolean) => void;
};

const FocusReadingContext = createContext<FocusReadingValue | null>(null);

export function FocusReadingProvider({ children }: { children: ReactNode }) {
  const [focus, setReading] = useState(false);
  const focusRef = useRef(focus);
  focusRef.current = focus;
  const restore = useRef<(() => void) | null>(null);
  // Folding the request or switching overlay chrome can move the prose without resizing the column.
  const setFocus = useCallback((next: boolean) => {
    if (next === focusRef.current) return;
    const reader = document.querySelector<HTMLElement>('[data-reader-scrollport]');
    restore.current = reader?.scrollTop
      ? captureReaderAnchor(reader, undefined, { viewportRelative: true })
      : null;
    setReading(next);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Restore captured anchor only when focus mode flips.
  useLayoutEffect(() => {
    restore.current?.();
    restore.current = null;
  }, [focus]);
  const value = useMemo<FocusReadingValue>(() => ({ focus, setFocus }), [focus, setFocus]);
  return <FocusReadingContext value={value}>{children}</FocusReadingContext>;
}

export function useFocusReading(): FocusReadingValue {
  const value = useContext(FocusReadingContext);
  if (!value) throw new Error('useFocusReading must be used inside FocusReadingProvider');
  return value;
}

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
