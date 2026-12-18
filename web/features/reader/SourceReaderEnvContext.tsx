import { createContext, type ReactNode, useContext } from 'react';
import type { BulkReplacePrefill } from '../../../core/bulk-replace.js';
import type { WorkVisualDefaults } from '../../../core/native-visual-scene.js';
import type {
  NativeReaderPresentation,
  ReaderWorkPresentation,
} from '../../../core/native-work.js';
import type { CustomViewMetaContext } from '../../../core/custom-views.js';
import type { WorkStateMutationOp } from '../../../core/work-state-actions.js';
import type {
  CustomViewScriptRuntimeEnv,
  WorkScriptActionCall,
  WorkScriptActionCallResult,
} from './CustomViewSurface.js';
import type { Asset } from '../../../core/product.js';
import type { ReadingImageAliases } from '../../../core/reading-markdown.js';
import type { StoryUiHostPanel, StoryUiStyleSetting } from '#story-ui/scan';
import type { RunReceipt, Source } from '../../../core/types.js';
import type { SceneContext } from '../../../core/scene-context.js';

export type SourceReaderEnv = {
  botId?: string;
  portrait?: ReactNode;
  requestPersona?: ReactNode;
  illustrationsCollapsed?: boolean;
  assets: Asset[];
  refresh: () => Promise<void>;
  onSceneContextSaved: (source: Source, context: SceneContext) => SceneContext;
  onError: (error: string | null) => void;
  onNativeNotice?: (messages: string[]) => void;
  onFork: (sourceId: string) => Promise<void>;
  onSelectBranch?: (targetHeadRevision: string, focusSourceId?: string) => Promise<void>;
  onRewindBranch?: (toSourceId: string) => Promise<void>;
  onDeleteScene?: (chatId: string, sourceId: string) => void;
  onModelSettings?: () => void;
  onEditingChange?: (sourceId: string, editing: boolean) => void;
  onAskHelper?: (sourceId: string, sourceHash: string, text: string) => void;
  onRegisterLore?: (sourceId: string, text: string) => void;
  onOpenChatBulkReplace?: (prefill: BulkReplacePrefill) => void;
  onStartChanged?: () => void;
  beginStoryUiAdmission?: () => (run: RunReceipt) => void;
  storyUiStyle?: StoryUiStyleSetting;
  storyUiEnabled?: boolean;
  botAssetsEnabled?: boolean;
  imageAliases?: ReadingImageAliases;
  isNativeWork?: boolean;
  hasNarrativeGraph?: boolean;
  hasWorkControls?: boolean;
  resolvedWorkPresentation?: NativeReaderPresentation;
  workPresentation?: ReaderWorkPresentation;
  workVisualDefaults?: WorkVisualDefaults;
  customViewScriptRuntime?: CustomViewScriptRuntimeEnv;
  readComposerDraft?: () => string;
  onApplyComposerPrefill?: (mode: 'insert' | 'replace', text: string) => void;
  onOpenDirectingPanel?: (panel: StoryUiHostPanel, pinSlot?: string) => void;
};

export type SourceReaderVolatileEnv = {
  deletionDisabled?: boolean;
  retryDisabled?: boolean;
  nativeInteractionRevision?: number;
  storyUiRunActive?: boolean;
  workState?: Record<string, unknown>;
  workControls?: Record<string, unknown> | null;
  customViewMeta?: CustomViewMetaContext;
  onExecuteWorkStateOps?: (ops: WorkStateMutationOp[]) => Promise<void>;
  onRunWorkScriptAction?: (
    call: WorkScriptActionCall
  ) => Promise<WorkScriptActionCallResult | undefined>;
};

const defaultSourceReaderEnv: SourceReaderEnv = {
  assets: [],
  refresh: async () => {},
  onSceneContextSaved: (_, context) => context,
  onError: () => {},
  onFork: async () => {},
};

const defaultSourceReaderVolatileEnv: SourceReaderVolatileEnv = {};

export const SourceReaderEnvContext = createContext<SourceReaderEnv>(defaultSourceReaderEnv);
export const SourceReaderVolatileContext = createContext<SourceReaderVolatileEnv>(
  defaultSourceReaderVolatileEnv
);

export function useSourceReaderEnv(): SourceReaderEnv {
  return useContext(SourceReaderEnvContext);
}

export function useSourceReaderVolatile(): SourceReaderVolatileEnv {
  return useContext(SourceReaderVolatileContext);
}
