import type { DirectingSection } from '../story/DirectingPanel.js';
import { memo, useLayoutEffect, useMemo, useRef } from 'react';
import {
  readWorkspaceChromeInsets,
  writeChromeInsetsToElement,
} from '../workspace/chrome-insets.js';
import type {
  CustomViewMetaContext,
  NativeCustomViewDefinition,
  ParsedCustomViewOccurrence,
} from '../../../core/custom-views.js';
import {
  type CustomViewScriptRuntimeEnv,
  CustomViewSurface,
  type WorkScriptActionCall,
  type WorkScriptActionCallResult,
} from './CustomViewSurface.js';
import './work-stage-layer.css';

export const WorkStageLayer = memo(function WorkStageLayer({
  chatId,
  views,
  workViewCss,
  workControls,
  workState,
  workStateReady = true,
  viewMeta,
  scriptRuntime,
  imageAliases,
  disableBotAssets = false,
  interactive = true,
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
  workStateReady?: boolean;
  viewMeta?: CustomViewMetaContext;
  scriptRuntime?: CustomViewScriptRuntimeEnv;
  imageAliases?: Readonly<Record<string, string | null | undefined>>;
  disableBotAssets?: boolean;
  interactive?: boolean;
  onRunScriptAction?: (
    call: WorkScriptActionCall
  ) => Promise<WorkScriptActionCallResult | undefined>;
  onOpenDirectingPanel?: (panel: DirectingSection, pinSlot?: string) => void;
  readComposerDraft?: () => string;
  onApplyComposerPrefill?: (mode: 'insert' | 'replace', text: string) => void;
}) {
  const stageViews = useMemo(() => views.filter((v) => v.placement === 'stage'), [views]);

  const occurrences = useMemo(() => {
    const map = new Map<string, ParsedCustomViewOccurrence>();
    for (const view of stageViews) {
      map.set(view.tag, {
        id: `stage:${view.tag}`,
        tag: view.tag,
        raw: `<ui:${view.tag} />`,
        start: 0,
        end: 0,
        attrs: {},
        slots: {},
        selfClosing: true,
        standalone: true,
      });
    }
    return map;
  }, [stageViews]);

  const layerRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!stageViews.length) return;
    const layer = layerRef.current;
    const workspace = layer?.closest<HTMLElement>('.story-workspace');
    if (layer && workspace) {
      writeChromeInsetsToElement(layer, readWorkspaceChromeInsets(workspace));
    }
  }, [stageViews.length]);

  if (stageViews.length === 0) return null;

  return (
    <div
      ref={layerRef}
      className="work-stage-layer"
      data-work-stage-layer=""
      data-testid="work-stage-layer"
    >
      {stageViews.map((view) => (
        <CustomViewSurface
          key={`stage-surface:${chatId}:${view.tag}`}
          view={view}
          occurrence={occurrences.get(view.tag)!}
          workViewCss={workViewCss}
          workControls={workControls}
          workState={workState}
          workStateReady={workStateReady}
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
        />
      ))}
    </div>
  );
});
