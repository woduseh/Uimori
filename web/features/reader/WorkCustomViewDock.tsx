import type { StoryUiHostPanel } from '#story-ui/scan';
import {
  Backpack,
  BookOpen,
  Compass,
  Heart,
  Image,
  KeyRound,
  Layers,
  Menu,
  RotateCcw,
  Shirt,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  memo,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  CustomViewDockCornerPosition,
  CustomViewMetaContext,
  NativeCustomViewDefinition,
  ParsedCustomViewOccurrence,
} from '../../../core/custom-views.js';
import { Dialog } from '../../ui/Dialog.js';
import { IconButton } from '../../ui/IconButton.js';
import {
  type CustomViewRenderMeta,
  type CustomViewScriptRuntimeEnv,
  CustomViewSurface,
  type CustomViewTriggerState,
  CustomViewTriggerSurface,
  type WorkScriptActionCall,
  type WorkScriptActionCallResult,
} from './CustomViewSurface.js';
import { subscribeWorkDockCommands } from './work-dock-events.js';
import {
  clampDockCoords,
  computeDockSafeBounds,
  DOCK_DRAG_THRESHOLD_PX,
  type DockSafeBounds,
  type DockSnapAnchor,
  type DockViewportMode,
  defaultCornerToAnchor,
  nudgeDockAnchor,
  readStoredDockAnchors,
  resolveAnchorCoords,
  resolveDockCornerPosition,
  type StoredDockAnchors,
  snapDockAnchor,
  writeStoredDockAnchor,
} from './work-dock-layout.js';
import './work-custom-view-dock.css';

const COMPACT_MEDIA_QUERY = '(max-width: 760px)';

function renderDockIcon(iconName?: string) {
  switch (iconName?.trim().toLowerCase()) {
    case 'key':
    case 'keychain':
      return <KeyRound size={18} aria-hidden="true" />;
    case 'sparkles':
    case 'magic':
      return <Sparkles size={18} aria-hidden="true" />;
    case 'bag':
    case 'backpack':
    case 'inventory':
      return <Backpack size={18} aria-hidden="true" />;
    case 'shirt':
    case 'wardrobe':
    case 'outfit':
      return <Shirt size={18} aria-hidden="true" />;
    case 'image':
    case 'gallery':
    case 'album':
      return <Image size={18} aria-hidden="true" />;
    case 'book':
    case 'journal':
    case 'codex':
      return <BookOpen size={18} aria-hidden="true" />;
    case 'sliders':
    case 'settings':
    case 'controls':
      return <SlidersHorizontal size={18} aria-hidden="true" />;
    case 'compass':
    case 'map':
      return <Compass size={18} aria-hidden="true" />;
    case 'heart':
    case 'affinity':
      return <Heart size={18} aria-hidden="true" />;
    case 'menu':
      return <Menu size={18} aria-hidden="true" />;
    default:
      return <Layers size={18} aria-hidden="true" />;
  }
}

function formatDockBadge(
  workState: Record<string, unknown> | undefined,
  badgeKey: string | undefined
): string | null {
  if (!badgeKey || !workState) return null;
  let cur: unknown = workState;
  for (const part of badgeKey.split('.')) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return null;
    cur = (cur as Record<string, unknown>)[part];
  }
  if (cur === null || cur === undefined || cur === false) return null;
  if (Array.isArray(cur)) return cur.length > 0 ? String(cur.length) : null;
  if (typeof cur === 'number') return cur !== 0 ? String(cur) : null;
  if (typeof cur === 'string') return cur.trim() ? cur.trim().slice(0, 16) : null;
  if (cur === true) return '●';
  return null;
}

function useCompactFallback(explicitCompact?: boolean): boolean {
  const [matched, setMatched] = useState<boolean>(() => {
    if (explicitCompact !== undefined) return explicitCompact;
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia(COMPACT_MEDIA_QUERY).matches;
  });

  useEffect(() => {
    if (explicitCompact !== undefined) return;
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(COMPACT_MEDIA_QUERY);
    setMatched(mq.matches);
    const onChange = (event: MediaQueryListEvent) => setMatched(event.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [explicitCompact]);

  return explicitCompact ?? matched;
}

function measureStageBounds(
  stage: HTMLElement,
  group: HTMLElement,
  isCompact: boolean
): DockSafeBounds {
  const insetX = isCompact ? 12 : 16;
  const insetY = isCompact ? 12 : 14;
  let leftClearance = 0;
  if (!isCompact && stage.classList.contains('has-scenes')) {
    const nav = stage.querySelector<HTMLElement>('.scene-navigator');
    leftClearance = nav ? nav.offsetLeft + nav.offsetWidth : 58;
  }
  let topClearance = 0;
  const audioDock = stage.querySelector<HTMLElement>('.work-audio-dock');
  if (audioDock && audioDock.offsetHeight > 0) {
    topClearance = audioDock.offsetTop + audioDock.offsetHeight;
  }
  return computeDockSafeBounds({
    stageWidth: stage.clientWidth,
    stageHeight: stage.clientHeight,
    fabWidth: group.offsetWidth || 48,
    fabHeight: group.offsetHeight || 48,
    insetX,
    insetY,
    leftClearance,
    topClearance,
  });
}

type DragSession = {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startLeft: number;
  startTop: number;
  bounds: DockSafeBounds;
  groupEl: HTMLElement;
  groupKey: string;
  label: string;
  moved: boolean;
  lastLeft: number;
  lastTop: number;
};

type DragPreview = {
  groupKey: string;
  left: number;
  top: number;
};

export const WorkCustomViewDock = memo(function WorkCustomViewDock({
  chatId,
  views,
  workViewCss,
  workControls,
  workState,
  viewMeta,
  scriptRuntime,
  imageAliases,
  disableBotAssets = false,
  interactive = true,
  compact,
  onRunScriptAction,
  onOpenDirectingPanel,
  readComposerDraft,
  onApplyComposerPrefill,
}: {
  chatId: string;
  views: readonly NativeCustomViewDefinition[];
  workViewCss?: string;
  workControls?: Record<string, unknown> | null;
  workState?: Record<string, unknown>;
  viewMeta?: CustomViewMetaContext;
  scriptRuntime?: CustomViewScriptRuntimeEnv;
  imageAliases?: Readonly<Record<string, string | null | undefined>>;
  disableBotAssets?: boolean;
  interactive?: boolean;
  compact?: boolean;
  onRunScriptAction?: (
    call: WorkScriptActionCall
  ) => Promise<WorkScriptActionCallResult | undefined>;
  onOpenDirectingPanel?: (panel: StoryUiHostPanel, pinSlot?: string) => void;
  readComposerDraft?: () => string;
  onApplyComposerPrefill?: (mode: 'insert' | 'replace', text: string) => void;
}) {
  const isCompact = useCompactFallback(compact);
  const viewportMode: DockViewportMode = isCompact ? 'mobile' : 'desktop';

  const dockViews = useMemo(
    () =>
      views
        .filter((v) => v.placement === 'dock')
        .sort((a, b) => (a.dock?.order ?? 100) - (b.dock?.order ?? 100)),
    [views]
  );

  const [openTag, setOpenTag] = useState<string | null>(null);
  const [storedAnchors, setStoredAnchors] = useState<StoredDockAnchors>(() =>
    readStoredDockAnchors()
  );
  const [anchoredCoords, setAnchoredCoords] = useState<{ left: number; top: number } | null>(null);
  const [dragPreview, setDragPreview] = useState<DragPreview | null>(null);
  const [snapping, setSnapping] = useState(false);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const [triggerStates, setTriggerStates] = useState<Record<string, CustomViewTriggerState>>({});
  const [panelRenderMeta, setPanelRenderMeta] = useState<CustomViewRenderMeta>({
    hasCloseDockControl: false,
  });

  const autoOpenedChatRef = useRef<string | null>(null);
  const anchoredGroupRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragSession | null>(null);
  const suppressClickUntilRef = useRef<number>(0);
  const announceTimerRef = useRef<number | null>(null);
  const snapTimerRef = useRef<number | null>(null);
  const pendingSnapFromRef = useRef<{ left: number; top: number } | null>(null);

  const userAnchor: DockSnapAnchor | null = storedAnchors[viewportMode] ?? null;

  const announce = useCallback((message: string) => {
    setLiveAnnouncement(message);
    if (announceTimerRef.current !== null) window.clearTimeout(announceTimerRef.current);
    announceTimerRef.current = window.setTimeout(() => {
      setLiveAnnouncement('');
      announceTimerRef.current = null;
    }, 1500);
  }, []);

  useEffect(() => {
    return () => {
      if (announceTimerRef.current !== null) window.clearTimeout(announceTimerRef.current);
      if (snapTimerRef.current !== null) window.clearTimeout(snapTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (autoOpenedChatRef.current === chatId) return;
    autoOpenedChatRef.current = chatId;
    const defaultView = dockViews.find((v) => v.dock?.defaultOpen);
    if (defaultView && (viewMeta?.canChangeOpening || (viewMeta?.sceneCount ?? 0) <= 1)) {
      setOpenTag(defaultView.tag);
    } else {
      setOpenTag(null);
    }
  }, [chatId, dockViews, viewMeta?.canChangeOpening, viewMeta?.sceneCount]);

  useEffect(() => {
    return subscribeWorkDockCommands((cmd) => {
      if (cmd.chatId && cmd.chatId !== chatId) return;
      if (cmd.type === 'closeDock') {
        setOpenTag((prev) => (!cmd.tag || prev === cmd.tag ? null : prev));
        return;
      }
      if (!dockViews.some((v) => v.tag === cmd.tag)) return;
      if (cmd.type === 'openDock') {
        setOpenTag(cmd.tag);
      } else if (cmd.type === 'toggleDock') {
        setOpenTag((prev) => (prev === cmd.tag ? null : cmd.tag));
      }
    });
  }, [chatId, dockViews]);

  useEffect(() => {
    if (!openTag) {
      setPanelRenderMeta({ hasCloseDockControl: false });
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenTag(null);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [openTag]);

  const syncAnchoredCoords = useCallback(() => {
    if (!userAnchor) {
      setAnchoredCoords(null);
      return;
    }
    const group = anchoredGroupRef.current;
    const stage = group?.closest<HTMLElement>('.reader-stage');
    if (!group || !stage) return;
    const bounds = measureStageBounds(stage, group, isCompact);
    const next = resolveAnchorCoords(userAnchor, bounds);
    setAnchoredCoords((prev) =>
      prev && prev.left === next.left && prev.top === next.top ? prev : next
    );
  }, [userAnchor, isCompact]);

  useLayoutEffect(() => {
    if (!userAnchor) {
      pendingSnapFromRef.current = null;
      setAnchoredCoords(null);
      return;
    }
    let snapFrame = 0;
    if (pendingSnapFromRef.current) {
      const origin = pendingSnapFromRef.current;
      pendingSnapFromRef.current = null;
      setAnchoredCoords(origin);
      snapFrame = requestAnimationFrame(() => {
        snapFrame = 0;
        syncAnchoredCoords();
      });
    } else {
      syncAnchoredCoords();
    }
    const group = anchoredGroupRef.current;
    const stage = group?.closest<HTMLElement>('.reader-stage');
    if (!group || !stage || typeof ResizeObserver !== 'function') {
      return () => {
        if (snapFrame) cancelAnimationFrame(snapFrame);
      };
    }

    let frame = 0;
    const schedule = () => {
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          syncAnchoredCoords();
        });
      }
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(stage);
    observer.observe(group);
    const audioDock = stage.querySelector<HTMLElement>('.work-audio-dock');
    if (audioDock) observer.observe(audioDock);

    return () => {
      if (snapFrame) cancelAnimationFrame(snapFrame);
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [userAnchor, syncAnchoredCoords]);

  const commitAnchor = useCallback(
    (nextAnchor: DockSnapAnchor | null, message: string, animateSnap: boolean) => {
      const updated = writeStoredDockAnchor(viewportMode, nextAnchor);
      setStoredAnchors(updated);
      if (animateSnap && nextAnchor) {
        setSnapping(true);
        if (snapTimerRef.current !== null) window.clearTimeout(snapTimerRef.current);
        snapTimerRef.current = window.setTimeout(() => {
          setSnapping(false);
          snapTimerRef.current = null;
        }, 220);
      } else {
        setSnapping(false);
      }
      announce(message);
    },
    [viewportMode, announce]
  );

  const handleResetAnchor = useCallback(() => {
    commitAnchor(null, '버튼 위치를 기본값으로 되돌렸어요.', false);
  }, [commitAnchor]);

  const handleTriggerStateChange = useCallback((tag: string, state: CustomViewTriggerState) => {
    setTriggerStates((prev) => {
      const cur = prev[tag];
      if (cur && cur.ready === state.ready && cur.handlesBadge === state.handlesBadge) return prev;
      return { ...prev, [tag]: state };
    });
  }, []);

  const handleFabPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>, groupKey: string, label: string) => {
      if (event.button !== 0) return;
      const groupEl = event.currentTarget.closest<HTMLElement>('.work-dock-fab-group');
      const stage = groupEl?.closest<HTMLElement>('.reader-stage');
      if (!groupEl || !stage) return;

      const stageRect = stage.getBoundingClientRect();
      const groupRect = groupEl.getBoundingClientRect();
      const bounds = measureStageBounds(stage, groupEl, isCompact);
      const startLeft = Math.round(groupRect.left - stageRect.left);
      const startTop = Math.round(groupRect.top - stageRect.top);

      dragRef.current = {
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startLeft,
        startTop,
        bounds,
        groupEl,
        groupKey,
        label,
        moved: false,
        lastLeft: startLeft,
        lastTop: startTop,
      };
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {}
    },
    [isCompact]
  );

  const handleFabPointerMove = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    const dx = event.clientX - session.startClientX;
    const dy = event.clientY - session.startClientY;
    if (!session.moved) {
      if (Math.hypot(dx, dy) < DOCK_DRAG_THRESHOLD_PX) return;
      session.moved = true;
      setSnapping(false);
    }
    const clamped = clampDockCoords(session.startLeft + dx, session.startTop + dy, session.bounds);
    session.lastLeft = clamped.left;
    session.lastTop = clamped.top;
    setDragPreview({ groupKey: session.groupKey, left: clamped.left, top: clamped.top });
  }, []);

  const finishDrag = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>, cancelled: boolean) => {
      const session = dragRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
      dragRef.current = null;
      try {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {}

      if (session.moved) {
        suppressClickUntilRef.current = performance.now() + 260;
        if (!cancelled) {
          const snapped = snapDockAnchor(session.lastLeft, session.lastTop, session.bounds);
          pendingSnapFromRef.current = { left: session.lastLeft, top: session.lastTop };
          commitAnchor(
            snapped,
            `${session.label} 버튼을 ${snapped.edge === 'left' ? '왼쪽' : '오른쪽'} 가장자리로 옮겼어요.`,
            true
          );
        }
      }
      setDragPreview(null);
    },
    [commitAnchor]
  );

  const handleFabKeyDown = useCallback(
    (
      event: ReactKeyboardEvent<HTMLButtonElement>,
      corner: CustomViewDockCornerPosition,
      label: string
    ) => {
      if (event.key === 'Home') {
        if (!userAnchor) return;
        event.preventDefault();
        handleResetAnchor();
        return;
      }
      const dirMap: Record<string, 'up' | 'down' | 'left' | 'right'> = {
        ArrowUp: 'up',
        ArrowDown: 'down',
        ArrowLeft: 'left',
        ArrowRight: 'right',
      };
      const dir = dirMap[event.key];
      if (!dir) return;
      event.preventDefault();
      const base = userAnchor ?? defaultCornerToAnchor(corner);
      const next = nudgeDockAnchor(base, dir);
      const dirLabel =
        dir === 'left'
          ? '왼쪽 가장자리'
          : dir === 'right'
            ? '오른쪽 가장자리'
            : dir === 'up'
              ? '위쪽'
              : '아래쪽';
      commitAnchor(next, `${label} 버튼을 ${dirLabel}으로 옮겼어요.`, true);
    },
    [userAnchor, commitAnchor, handleResetAnchor]
  );

  const activeView = useMemo(
    () => (openTag ? (dockViews.find((v) => v.tag === openTag) ?? null) : null),
    [dockViews, openTag]
  );

  const activeOccurrence = useMemo<ParsedCustomViewOccurrence | null>(
    () =>
      activeView
        ? {
            id: `dock:${activeView.tag}`,
            tag: activeView.tag,
            raw: `<ui:${activeView.tag} />`,
            start: 0,
            end: 0,
            attrs: {},
            slots: {},
            selfClosing: true,
            standalone: true,
          }
        : null,
    [activeView]
  );

  const groupedCorners = useMemo(() => {
    const groups: Record<CustomViewDockCornerPosition, NativeCustomViewDefinition[]> = {
      'bottom-right': [],
      'bottom-left': [],
      'top-right': [],
      'top-left': [],
    };
    for (const view of dockViews) {
      const corner = resolveDockCornerPosition(view.dock, isCompact);
      groups[corner].push(view);
    }
    return groups;
  }, [dockViews, isCompact]);

  if (dockViews.length === 0) return null;

  const isAnyOpen = activeView !== null;

  const renderFabButton = (
    view: NativeCustomViewDefinition,
    groupKey: string,
    defaultCorner: CustomViewDockCornerPosition
  ) => {
    const isOpen = openTag === view.tag;
    const label = view.dock?.label || view.title || view.tag;
    const badge = formatDockBadge(workState, view.dock?.badgeStateKey);
    const wantsCustomTrigger = Boolean(
      view.dock?.customTrigger && scriptRuntime?.bundle?.modules.length
    );
    const triggerState = triggerStates[view.tag];
    const customReady = wantsCustomTrigger && Boolean(triggerState?.ready);
    const showHostBadge = Boolean(badge && !(customReady && triggerState?.handlesBadge));
    const isDraggingThis = dragPreview?.groupKey === groupKey;

    return (
      <button
        key={view.tag}
        type="button"
        className={`work-dock-fab${customReady ? ' is-custom-trigger' : ''}`}
        data-active={isOpen ? 'true' : 'false'}
        data-custom-trigger={customReady ? 'true' : 'false'}
        data-dragging={isDraggingThis ? 'true' : 'false'}
        data-work-dock-fab={view.tag}
        data-testid={`work-dock-fab-${view.tag}`}
        aria-expanded={isOpen}
        aria-label={label}
        title={`${label} (끌어서 위치를 옮길 수 있어요)`}
        tabIndex={isAnyOpen ? -1 : 0}
        onPointerDown={(e) => handleFabPointerDown(e, groupKey, label)}
        onPointerMove={handleFabPointerMove}
        onPointerUp={(e) => finishDrag(e, false)}
        onPointerCancel={(e) => finishDrag(e, true)}
        onLostPointerCapture={(e) => finishDrag(e, true)}
        onKeyDown={(e) => handleFabKeyDown(e, defaultCorner, label)}
        onClick={() => {
          if (performance.now() < suppressClickUntilRef.current) return;
          setOpenTag((prev) => (prev === view.tag ? null : view.tag));
        }}
      >
        {wantsCustomTrigger && (
          <span className="work-dock-custom-trigger-slot" hidden={!customReady}>
            <CustomViewTriggerSurface
              view={view}
              workViewCss={workViewCss}
              workControls={workControls}
              workState={workState}
              viewMeta={viewMeta}
              scriptRuntime={scriptRuntime}
              imageAliases={imageAliases}
              disableBotAssets={disableBotAssets}
              chatId={chatId}
              onTriggerStateChange={(state) => handleTriggerStateChange(view.tag, state)}
            />
          </span>
        )}
        {!customReady ? (
          <>
            <span className="work-dock-fab-icon">{renderDockIcon(view.dock?.icon)}</span>
            <span className="work-dock-fab-label">{label}</span>
          </>
        ) : (
          <span className="work-dock-sr-only">{label}</span>
        )}
        {showHostBadge && <span className="work-dock-fab-badge">{badge}</span>}
      </button>
    );
  };

  const renderAnchoredGroup = () => {
    const primaryCorner = resolveDockCornerPosition(dockViews[0]?.dock, isCompact);
    const edge = userAnchor?.edge ?? (primaryCorner.endsWith('left') ? 'left' : 'right');
    const isDragging = dragPreview?.groupKey === 'anchored';
    const coords = isDragging ? { left: dragPreview.left, top: dragPreview.top } : anchoredCoords;
    const style: CSSProperties | undefined = coords
      ? {
          left: `${coords.left}px`,
          top: `${coords.top}px`,
          right: 'auto',
          bottom: 'auto',
        }
      : undefined;

    return (
      <div
        ref={anchoredGroupRef}
        className="work-dock-fab-group"
        data-anchored="true"
        data-edge={edge}
        data-position={primaryCorner}
        data-dragging={isDragging ? 'true' : 'false'}
        data-snapping={snapping && !isDragging ? 'true' : 'false'}
        data-dock-open={isAnyOpen ? 'true' : 'false'}
        data-testid={`work-dock-fabs-${primaryCorner}`}
        aria-hidden={isAnyOpen || undefined}
        style={style}
      >
        {dockViews.map((view) => renderFabButton(view, 'anchored', primaryCorner))}
      </div>
    );
  };

  const renderCornerGroup = (
    list: readonly NativeCustomViewDefinition[],
    corner: CustomViewDockCornerPosition
  ) => {
    if (list.length === 0) return null;
    const isDragging = dragPreview?.groupKey === corner;
    const style: CSSProperties | undefined = isDragging
      ? {
          left: `${dragPreview.left}px`,
          top: `${dragPreview.top}px`,
          right: 'auto',
          bottom: 'auto',
        }
      : undefined;
    return (
      <div
        key={corner}
        className="work-dock-fab-group"
        data-position={corner}
        data-edge={corner.endsWith('left') ? 'left' : 'right'}
        data-dragging={isDragging ? 'true' : 'false'}
        data-dock-open={isAnyOpen ? 'true' : 'false'}
        data-testid={`work-dock-fabs-${corner}`}
        aria-hidden={isAnyOpen || undefined}
        style={style}
      >
        {list.map((view) => renderFabButton(view, corner, corner))}
      </div>
    );
  };

  const activePresentation = activeView?.dock?.presentation ?? 'drawer';
  const activeCorner = resolveDockCornerPosition(activeView?.dock, isCompact);
  const activeEdge = userAnchor?.edge ?? (activeCorner.endsWith('left') ? 'left' : 'right');
  const activeVertical =
    userAnchor !== null
      ? userAnchor.yRatio < 0.5
        ? 'top'
        : 'bottom'
      : activeCorner.startsWith('top')
        ? 'top'
        : 'bottom';
  const activeTitle = activeView
    ? activeView.dock?.label || activeView.title || activeView.tag
    : '';
  const isFrameless = Boolean(activeView?.dock?.chrome === 'frameless' && dockViews.length === 1);
  const showFloatingFramelessClose = isFrameless && !panelRenderMeta.hasCloseDockControl;

  const surfaceBody =
    activeView && activeOccurrence ? (
      <CustomViewSurface
        key={`dock-surface:${chatId}:${activeView.tag}`}
        view={activeView}
        occurrence={activeOccurrence}
        workViewCss={workViewCss}
        workControls={workControls}
        workState={workState}
        viewMeta={viewMeta}
        scriptRuntime={scriptRuntime}
        imageAliases={imageAliases}
        disableBotAssets={disableBotAssets}
        interactive={interactive}
        chatId={chatId}
        onRunScriptAction={onRunScriptAction}
        onOpenDirectingPanel={onOpenDirectingPanel}
        readComposerDraft={readComposerDraft}
        onApplyComposerPrefill={onApplyComposerPrefill}
        onRenderMeta={setPanelRenderMeta}
      />
    ) : null;

  return (
    <>
      <div className="work-dock-sr-only" role="status" aria-live="polite">
        {liveAnnouncement}
      </div>

      {userAnchor ? (
        renderAnchoredGroup()
      ) : (
        <>
          {renderCornerGroup(groupedCorners['bottom-right'], 'bottom-right')}
          {renderCornerGroup(groupedCorners['bottom-left'], 'bottom-left')}
          {renderCornerGroup(groupedCorners['top-right'], 'top-right')}
          {renderCornerGroup(groupedCorners['top-left'], 'top-left')}
        </>
      )}

      {activeView && activePresentation === 'modal' && (
        <Dialog open title={activeTitle} onClose={() => setOpenTag(null)} wide>
          {surfaceBody}
        </Dialog>
      )}

      {activeView && activePresentation === 'drawer' && (
        <>
          <div className="work-dock-backdrop" aria-hidden="true" onClick={() => setOpenTag(null)} />
          <aside
            className={`work-dock-drawer${isFrameless ? ' is-frameless' : ''}`}
            data-position={activeCorner}
            data-edge={activeEdge}
            data-chrome={isFrameless ? 'frameless' : 'default'}
            data-work-dock-panel={activeView.tag}
            data-testid={`work-dock-panel-${activeView.tag}`}
            aria-label={activeTitle}
          >
            {isCompact && <div className="work-dock-sheet-handle" aria-hidden="true" />}
            {!isFrameless && (
              <header className="work-dock-header">
                <h2 className="work-dock-title">{activeTitle}</h2>
                <div className="work-dock-header-actions">
                  {userAnchor && (
                    <IconButton
                      icon={RotateCcw}
                      label="버튼 위치 초기화"
                      size={14}
                      onClick={handleResetAnchor}
                    />
                  )}
                  <IconButton icon={X} label="닫기" size={16} onClick={() => setOpenTag(null)} />
                </div>
              </header>
            )}
            {showFloatingFramelessClose && (
              <div className="work-dock-floating-controls">
                {userAnchor && (
                  <IconButton
                    icon={RotateCcw}
                    label="버튼 위치 초기화"
                    size={14}
                    className="work-dock-floating-btn"
                    onClick={handleResetAnchor}
                  />
                )}
                <IconButton
                  icon={X}
                  label="닫기"
                  size={16}
                  className="work-dock-floating-btn"
                  onClick={() => setOpenTag(null)}
                />
              </div>
            )}
            {dockViews.length > 1 && (
              <nav className="work-dock-tabs" aria-label="작품 독 패널 목록">
                {dockViews.map((v) => {
                  const tabLabel = v.dock?.label || v.title || v.tag;
                  return (
                    <button
                      key={v.tag}
                      type="button"
                      className="work-dock-tab"
                      data-active={v.tag === activeView.tag ? 'true' : 'false'}
                      onClick={() => setOpenTag(v.tag)}
                    >
                      {tabLabel}
                    </button>
                  );
                })}
              </nav>
            )}
            <div className="work-dock-body">{surfaceBody}</div>
          </aside>
        </>
      )}

      {activeView && activePresentation === 'popover' && (
        <aside
          className={`work-dock-popover${isFrameless ? ' is-frameless' : ''}`}
          data-position={activeCorner}
          data-edge={activeEdge}
          data-vertical={activeVertical}
          data-chrome={isFrameless ? 'frameless' : 'default'}
          data-work-dock-panel={activeView.tag}
          data-testid={`work-dock-panel-${activeView.tag}`}
          aria-label={activeTitle}
        >
          {!isFrameless && (
            <header className="work-dock-header">
              <h2 className="work-dock-title">{activeTitle}</h2>
              <div className="work-dock-header-actions">
                {userAnchor && (
                  <IconButton
                    icon={RotateCcw}
                    label="버튼 위치 초기화"
                    size={14}
                    onClick={handleResetAnchor}
                  />
                )}
                <IconButton icon={X} label="닫기" size={16} onClick={() => setOpenTag(null)} />
              </div>
            </header>
          )}
          {showFloatingFramelessClose && (
            <div className="work-dock-floating-controls">
              {userAnchor && (
                <IconButton
                  icon={RotateCcw}
                  label="버튼 위치 초기화"
                  size={14}
                  className="work-dock-floating-btn"
                  onClick={handleResetAnchor}
                />
              )}
              <IconButton
                icon={X}
                label="닫기"
                size={16}
                className="work-dock-floating-btn"
                onClick={() => setOpenTag(null)}
              />
            </div>
          )}
          <div className="work-dock-body">{surfaceBody}</div>
        </aside>
      )}
    </>
  );
});
