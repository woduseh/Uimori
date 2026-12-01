import { createContext, type ReactNode, useContext } from 'react';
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
  deletionDisabled?: boolean;
  onModelSettings?: () => void;
  retryDisabled?: boolean;
  onEditingChange?: (sourceId: string, editing: boolean) => void;
  onAskHelper?: (sourceId: string, sourceHash: string, text: string) => void;
  onRegisterLore?: (sourceId: string, text: string) => void;
  onStartChanged?: () => void;
  nativeInteractionRevision?: number;
  beginStoryUiAdmission?: () => (run: RunReceipt) => void;
  storyUiStyle?: StoryUiStyleSetting;
};

const defaultSourceReaderEnv: SourceReaderEnv = {
  assets: [],
  refresh: async () => {},
  onError: () => {},
  onFork: async () => {},
};

export const SourceReaderEnvContext = createContext<SourceReaderEnv>(defaultSourceReaderEnv);

export function useSourceReaderEnv(): SourceReaderEnv {
  return useContext(SourceReaderEnvContext);
}
