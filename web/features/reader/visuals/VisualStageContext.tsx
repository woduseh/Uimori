import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import type { NativeStageStyle } from '../../../../core/native-work.js';
import {
  computeStageStateAtBeat,
  hasRenderableStage,
  type ComputedStageState,
  type VisualSceneLike,
} from './visual-state.js';

export type ActiveVisualStageState = ComputedStageState & {
  sourceId: string;
};

export type VisualStageActions = {
  registerScene: (sourceId: string, scene: VisualSceneLike | undefined) => void;
  unregisterScene: (sourceId: string) => void;
  recompute: () => void;
};

export type VisualStageState = {
  activeStage: ActiveVisualStageState | null;
  vnStageEnabled: boolean;
};

const defaultActions: VisualStageActions = {
  registerScene: () => {},
  unregisterScene: () => {},
  recompute: () => {},
};

const defaultState: VisualStageState = {
  activeStage: null,
  vnStageEnabled: false,
};

const VisualStageActionsContext = createContext<VisualStageActions>(defaultActions);
const VisualStageStateContext = createContext<VisualStageState>(defaultState);

function sameStageState(
  left: ActiveVisualStageState | null,
  right: ActiveVisualStageState | null
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (
    left.sourceId !== right.sourceId ||
    left.activeBeatOrdinal !== right.activeBeatOrdinal ||
    left.focus !== right.focus ||
    left.atmosphere !== right.atmosphere ||
    left.aspect !== right.aspect ||
    left.framing !== right.framing ||
    left.locationName !== right.locationName ||
    left.backdrop?.url !== right.backdrop?.url ||
    left.actors.length !== right.actors.length
  ) {
    return false;
  }
  for (let i = 0; i < left.actors.length; i++) {
    const a = left.actors[i]!;
    const b = right.actors[i]!;
    if (a.slotKey !== b.slotKey || a.url !== b.url || a.expression !== b.expression) return false;
  }
  return true;
}

export function VisualStageProvider({
  scrollportRef,
  sourceIds,
  vnStageEnabled,
  stageStyleOverride,
  children,
}: {
  scrollportRef: RefObject<HTMLDivElement | null>;
  sourceIds: readonly string[];
  vnStageEnabled: boolean;
  stageStyleOverride?: NativeStageStyle;
  children?: ReactNode;
}) {
  const scenesRef = useRef<Map<string, VisualSceneLike>>(new Map());
  const [activeStage, setActiveStage] = useState<ActiveVisualStageState | null>(null);
  const rafRef = useRef(0);
  const cachedSourcesRef = useRef<{
    scrollport: HTMLElement;
    sourceIds: readonly string[];
    elements: HTMLElement[];
  } | null>(null);
  const cachedBeatsRef = useRef<{
    sourceEl: HTMLElement;
    beatCount: number;
    anchors: HTMLElement[];
  } | null>(null);

  const computeNow = useCallback(() => {
    rafRef.current = 0;
    if (!vnStageEnabled) {
      setActiveStage((prev) => (prev === null ? prev : null));
      return;
    }

    const scrollport = scrollportRef.current;
    const order = sourceIds;
    const scenes = scenesRef.current;
    if (!scrollport || order.length === 0 || scenes.size === 0) {
      setActiveStage((prev) => (prev === null ? prev : null));
      return;
    }

    const viewport = scrollport.getBoundingClientRect();
    const readingLine = viewport.top + Math.min(180, Math.max(72, viewport.height * 0.32));
    const atBottom =
      scrollport.scrollHeight > scrollport.clientHeight + 8 &&
      scrollport.scrollTop + scrollport.clientHeight >= scrollport.scrollHeight - 12;

    let sourceEls: HTMLElement[];
    const cachedSources = cachedSourcesRef.current;
    if (
      cachedSources &&
      cachedSources.scrollport === scrollport &&
      cachedSources.sourceIds === order &&
      cachedSources.elements.length > 0 &&
      cachedSources.elements.every((el) => el.isConnected)
    ) {
      sourceEls = cachedSources.elements;
    } else {
      sourceEls = [...scrollport.querySelectorAll<HTMLElement>('[data-source-id]')];
      cachedSourcesRef.current = { scrollport, sourceIds: order, elements: sourceEls };
    }
    let activeSourceId: string | undefined;
    let activeSourceEl: HTMLElement | undefined;

    if (atBottom && sourceEls.length > 0) {
      for (let i = sourceEls.length - 1; i >= 0; i--) {
        const el = sourceEls[i]!;
        const id = el.dataset.sourceId;
        if (id && scenes.has(id)) {
          activeSourceId = id;
          activeSourceEl = el;
          break;
        }
      }
    } else {
      for (const el of sourceEls) {
        const id = el.dataset.sourceId;
        if (!id || !scenes.has(id)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.top <= readingLine) {
          activeSourceId = id;
          activeSourceEl = el;
        } else {
          if (!activeSourceId) {
            activeSourceId = id;
            activeSourceEl = el;
          }
          break;
        }
      }
    }

    if (!activeSourceId) {
      const firstId = order.find((id) => scenes.has(id));
      if (firstId) {
        activeSourceId = firstId;
        activeSourceEl = sourceEls.find((el) => el.dataset.sourceId === firstId);
      }
    }

    if (!activeSourceId) {
      setActiveStage((prev) => (prev === null ? prev : null));
      return;
    }

    const visualScene = scenes.get(activeSourceId);
    if (!visualScene || !hasRenderableStage(visualScene)) {
      setActiveStage((prev) => (prev === null ? prev : null));
      return;
    }

    let activeBeatOrdinal = -1;
    if (activeSourceEl && visualScene.beats.length > 0) {
      let beatAnchors: HTMLElement[];
      const cachedBeats = cachedBeatsRef.current;
      if (
        cachedBeats &&
        cachedBeats.sourceEl === activeSourceEl &&
        cachedBeats.beatCount === visualScene.beats.length &&
        cachedBeats.anchors.length > 0 &&
        cachedBeats.anchors.every((el) => el.isConnected)
      ) {
        beatAnchors = cachedBeats.anchors;
      } else {
        beatAnchors = [...activeSourceEl.querySelectorAll<HTMLElement>('[data-visual-stage-beat]')];
        cachedBeatsRef.current = {
          sourceEl: activeSourceEl,
          beatCount: visualScene.beats.length,
          anchors: beatAnchors,
        };
      }
      if (atBottom && beatAnchors.length > 0) {
        const lastOrdinal = Number(beatAnchors.at(-1)?.dataset.visualStageBeat);
        if (Number.isFinite(lastOrdinal)) activeBeatOrdinal = lastOrdinal;
      } else {
        for (const anchor of beatAnchors) {
          const ordinal = Number(anchor.dataset.visualStageBeat);
          if (!Number.isFinite(ordinal)) continue;
          const rect = anchor.getBoundingClientRect();
          if (rect.top <= readingLine) {
            activeBeatOrdinal = ordinal;
          } else {
            break;
          }
        }
        const initialEmpty =
          !visualScene.initial.backdrop && visualScene.initial.actors.length === 0;
        const cannotScroll = scrollport.scrollHeight <= scrollport.clientHeight + 8;
        if (activeBeatOrdinal === -1 && initialEmpty && cannotScroll && beatAnchors.length > 0) {
          const lastOrdinal = Number(beatAnchors.at(-1)?.dataset.visualStageBeat);
          if (Number.isFinite(lastOrdinal)) activeBeatOrdinal = lastOrdinal;
        }
      }
    }

    const computed = computeStageStateAtBeat(visualScene, activeBeatOrdinal, stageStyleOverride);
    const next: ActiveVisualStageState = { sourceId: activeSourceId, ...computed };
    setActiveStage((prev) => (sameStageState(prev, next) ? prev : next));
  }, [scrollportRef, vnStageEnabled, sourceIds, stageStyleOverride]);

  const computeNowRef = useRef(computeNow);
  computeNowRef.current = computeNow;

  const scheduleCompute = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      computeNowRef.current();
    });
  }, []);

  const registerScene = useCallback(
    (sourceId: string, scene: VisualSceneLike | undefined) => {
      if (scene) scenesRef.current.set(sourceId, scene);
      else scenesRef.current.delete(sourceId);
      cachedSourcesRef.current = null;
      cachedBeatsRef.current = null;
      scheduleCompute();
    },
    [scheduleCompute]
  );

  const unregisterScene = useCallback(
    (sourceId: string) => {
      if (scenesRef.current.delete(sourceId)) {
        cachedSourcesRef.current = null;
        cachedBeatsRef.current = null;
        scheduleCompute();
      }
    },
    [scheduleCompute]
  );

  useEffect(() => {
    void computeNow;
    scheduleCompute();
  }, [computeNow, scheduleCompute]);

  useEffect(() => {
    const scrollport = scrollportRef.current;
    if (!scrollport || !vnStageEnabled) return;
    const onScroll = () => scheduleCompute();
    scrollport.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onScroll) : undefined;
    observer?.observe(scrollport);
    scheduleCompute();
    return () => {
      scrollport.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      observer?.disconnect();
    };
  }, [scrollportRef, vnStageEnabled, scheduleCompute]);

  useEffect(
    () => () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    },
    []
  );

  const actions = useMemo<VisualStageActions>(
    () => ({
      registerScene,
      unregisterScene,
      recompute: scheduleCompute,
    }),
    [registerScene, unregisterScene, scheduleCompute]
  );

  const state = useMemo<VisualStageState>(
    () => ({
      activeStage,
      vnStageEnabled,
    }),
    [activeStage, vnStageEnabled]
  );

  return (
    <VisualStageActionsContext value={actions}>
      <VisualStageStateContext value={state}>{children}</VisualStageStateContext>
    </VisualStageActionsContext>
  );
}

export function useVisualStageActions(): VisualStageActions {
  return useContext(VisualStageActionsContext);
}

export function useVisualStageState(): VisualStageState {
  return useContext(VisualStageStateContext);
}
