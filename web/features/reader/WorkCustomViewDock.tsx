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
  Shirt,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CustomViewMetaContext,
  NativeCustomViewDefinition,
  ParsedCustomViewOccurrence,
} from '../../../core/custom-views.js';
import type { WorkStateMutationOp } from '../../../core/work-state-actions.js';
import { Dialog } from '../../ui/Dialog.js';
import { IconButton } from '../../ui/IconButton.js';
import {
  CustomViewSurface,
  type CustomViewScriptRuntimeEnv,
  type WorkScriptActionCall,
  type WorkScriptActionCallResult,
} from './CustomViewSurface.js';
import { subscribeWorkDockCommands } from './work-dock-events.js';
import './work-custom-view-dock.css';

function renderDockIcon(iconName?: string) {
  switch (iconName?.trim().toLowerCase()) {
    case 'key':
    case 'keychain':
      return <KeyRound size={16} aria-hidden="true" />;
    case 'sparkles':
    case 'magic':
      return <Sparkles size={16} aria-hidden="true" />;
    case 'bag':
    case 'backpack':
    case 'inventory':
      return <Backpack size={16} aria-hidden="true" />;
    case 'shirt':
    case 'wardrobe':
    case 'outfit':
      return <Shirt size={16} aria-hidden="true" />;
    case 'image':
    case 'gallery':
    case 'album':
      return <Image size={16} aria-hidden="true" />;
    case 'book':
    case 'journal':
    case 'codex':
      return <BookOpen size={16} aria-hidden="true" />;
    case 'sliders':
    case 'settings':
    case 'controls':
      return <SlidersHorizontal size={16} aria-hidden="true" />;
    case 'compass':
    case 'map':
      return <Compass size={16} aria-hidden="true" />;
    case 'heart':
    case 'affinity':
      return <Heart size={16} aria-hidden="true" />;
    case 'menu':
      return <Menu size={16} aria-hidden="true" />;
    default:
      return <Layers size={16} aria-hidden="true" />;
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
  onExecuteMutations,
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
  onExecuteMutations?: (ops: WorkStateMutationOp[]) => Promise<void>;
  onRunScriptAction?: (
    call: WorkScriptActionCall
  ) => Promise<WorkScriptActionCallResult | undefined>;
  onOpenDirectingPanel?: (panel: StoryUiHostPanel, pinSlot?: string) => void;
  readComposerDraft?: () => string;
  onApplyComposerPrefill?: (mode: 'insert' | 'replace', text: string) => void;
}) {
  const dockViews = useMemo(
    () =>
      views
        .filter((v) => v.placement === 'dock')
        .sort((a, b) => (a.dock?.order ?? 100) - (b.dock?.order ?? 100)),
    [views]
  );

  const [openTag, setOpenTag] = useState<string | null>(null);
  const autoOpenedChatRef = useRef<string | null>(null);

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
    if (!openTag) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenTag(null);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [openTag]);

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

  const rightViews = useMemo(
    () => dockViews.filter((v) => (v.dock?.position ?? 'bottom-right') === 'bottom-right'),
    [dockViews]
  );
  const leftViews = useMemo(
    () => dockViews.filter((v) => v.dock?.position === 'bottom-left'),
    [dockViews]
  );
  const topRightViews = useMemo(
    () => dockViews.filter((v) => v.dock?.position === 'top-right'),
    [dockViews]
  );

  if (dockViews.length === 0) return null;

  const renderFabList = (
    list: readonly NativeCustomViewDefinition[],
    position: 'bottom-right' | 'bottom-left' | 'top-right'
  ) =>
    list.length > 0 ? (
      <div
        className="work-dock-fab-group"
        data-position={position}
        data-testid={`work-dock-fabs-${position}`}
      >
        {list.map((view) => {
          const isOpen = openTag === view.tag;
          const label = view.dock?.label || view.title || view.tag;
          const badge = formatDockBadge(workState, view.dock?.badgeStateKey);
          return (
            <button
              key={view.tag}
              type="button"
              className="work-dock-fab"
              data-active={isOpen ? 'true' : 'false'}
              data-work-dock-fab={view.tag}
              data-testid={`work-dock-fab-${view.tag}`}
              aria-expanded={isOpen}
              aria-label={label}
              onClick={() => setOpenTag((prev) => (prev === view.tag ? null : view.tag))}
            >
              {renderDockIcon(view.dock?.icon)}
              <span>{label}</span>
              {badge && <span className="work-dock-fab-badge">{badge}</span>}
            </button>
          );
        })}
      </div>
    ) : null;

  const activePresentation = activeView?.dock?.presentation ?? 'drawer';
  const activePosition = activeView?.dock?.position ?? 'bottom-right';
  const activeTitle = activeView
    ? activeView.dock?.label || activeView.title || activeView.tag
    : '';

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
        onExecuteMutations={onExecuteMutations}
        onRunScriptAction={onRunScriptAction}
        onOpenDirectingPanel={onOpenDirectingPanel}
        readComposerDraft={readComposerDraft}
        onApplyComposerPrefill={onApplyComposerPrefill}
      />
    ) : null;

  return (
    <>
      {renderFabList(rightViews, 'bottom-right')}
      {renderFabList(leftViews, 'bottom-left')}
      {renderFabList(topRightViews, 'top-right')}

      {activeView && activePresentation === 'modal' && (
        <Dialog open title={activeTitle} onClose={() => setOpenTag(null)} wide>
          {surfaceBody}
        </Dialog>
      )}

      {activeView && activePresentation === 'drawer' && (
        <>
          <div className="work-dock-backdrop" aria-hidden="true" onClick={() => setOpenTag(null)} />
          <aside
            className="work-dock-drawer"
            data-position={activePosition}
            data-work-dock-panel={activeView.tag}
            data-testid={`work-dock-panel-${activeView.tag}`}
            aria-label={activeTitle}
          >
            <header className="work-dock-header">
              <h2 className="work-dock-title">{activeTitle}</h2>
              <IconButton icon={X} label="닫기" size={16} onClick={() => setOpenTag(null)} />
            </header>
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
          className="work-dock-popover"
          data-position={activePosition}
          data-work-dock-panel={activeView.tag}
          data-testid={`work-dock-panel-${activeView.tag}`}
          aria-label={activeTitle}
        >
          <header className="work-dock-header">
            <h2 className="work-dock-title">{activeTitle}</h2>
            <IconButton icon={X} label="닫기" size={16} onClick={() => setOpenTag(null)} />
          </header>
          <div className="work-dock-body">{surfaceBody}</div>
        </aside>
      )}
    </>
  );
});
