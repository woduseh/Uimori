import { createContext, type ReactNode, useContext } from 'react';
import type { BulkReplacePrefill } from '../../../core/bulk-replace.js';
import type { Asset } from '../../../core/product.js';
import type { StoryUiStyleSetting } from '#story-ui/scan';
import type { RunReceipt } from '../../../core/types.js';

export type SourceReaderEnv = {
  botId?: string;
  portrait?: ReactNode;
  requestPersona?: ReactNode;
  illustrationsCollapsed?: boolean;
  assets: Asset[];
  imageOwner?: boolean;
  refresh: () => Promise<void>;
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
};

export type SourceReaderVolatileEnv = {
  deletionDisabled?: boolean;
  retryDisabled?: boolean;
  nativeInteractionRevision?: number;
};

const defaultSourceReaderEnv: SourceReaderEnv = {
  assets: [],
  refresh: async () => {},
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
