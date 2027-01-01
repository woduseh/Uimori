import type { ChatTranscript } from './chat-transcript.js';
import type { NativeTransferFile } from './native-transfer.js';
import type { ChatVariableState } from './chat-variables.js';
import type { Settings } from './types.js';
import type { ChatProfile } from './product.js';

export const CHAT_BACKUP_FORMAT = 'uimori-personal-chat';
export const CHAT_BACKUP_VERSION = 1;
export { CHAT_BACKUP_MAX_BYTES } from '#contracts';
export type ScriptReplay = {
  baseWorkState?: Record<string, unknown> | null;
  baseWorkControls?: import('./work-fields.js').WorkValues | null;
  // Omitted results are identical to their input. Later actions only change the live state.
  appliedWorkState?: Record<string, unknown>;
  appliedWorkControls?: import('./work-fields.js').WorkValues;
  writebackApplied?: boolean;
};
export type CopiedMessageState = {
  sourceId: string;
  sourceHash: string;
  changes?: import('./message-changes.js').MessageChanges;
  authored?: import('./risu-native-execution.js').NativeRisuAuthored;
  opening?: boolean;
  nativeOpening?: {
    startId: string;
    staging?: import('./native-work.js').NativeOpeningStaging;
    visualPresetId?: string;
  };
  readScope?: import('./narrative-ledger.js').NarrativeReadScope;
  workControls?: import('./work-fields.js').WorkValues;
  workState?: Record<string, unknown>;
  // Preserve propagation boundaries, without exporting local revision counters.
  workStateInherited?: boolean;
  workControlsOverridden?: boolean;
  scriptReplay?: ScriptReplay;
};
export type ChatCopyAuthoring = {
  options: Record<string, import('./risu-prompt.js').PromptValue>;
  lore?: unknown[];
};
export type PortableNarrativeLedgerEvent = {
  atSceneIndex: number | null;
  seq: number;
  kind: import('./narrative-ledger.js').NarrativeLedgerKind;
  op: import('./narrative-ledger.js').NarrativeLedgerOp;
  claimId: string;
  supersedesEventId?: string | null;
  status: import('./narrative-ledger.js').NarrativeLedgerStatus;
  origin: import('./narrative-ledger.js').NarrativeLedgerOrigin;
  payload: import('./narrative-ledger.js').NarrativeLedgerPayload;
  sourceTextHash?: string;
  createdAt: string;
  originalEventId?: string;
};
export type PortableNarrativeSceneOverride = {
  atSceneIndex: number;
  override: import('./narrative-ledger.js').SceneVisibilityOverride;
};
export type ChatCopyState = {
  sceneTitles?: { atIndex: number; title: string }[];
  /** @deprecated Retired manual illustration continuity notes; ignored on import for 1.x backup compatibility. */
  illustrationContinuity?: { scenes: number[]; text: string }[];
  bookmarks?: import('./reading-state.js').PortableBookmark[];
  authoring?: ChatCopyAuthoring;
  narrativeLedger?: PortableNarrativeLedgerEvent[];
  /** @deprecated Unified into `transcript.entries[].sceneContext.sceneEnabled`; accepted on import for 1.x backup compatibility. */
  narrativeSceneOverrides?: PortableNarrativeSceneOverride[];
  illustrationReferences?: {
    references: import('./illustration.js').IllustrationReference[];
    characterProfiles: import('./illustration.js').IllustrationCharacterProfile[];
    images: {
      ref: string;
      title: string;
      description: string;
      actor?: string;
      outfit?: string;
      location?: string;
      allowedUse: 'profile' | 'inline' | 'both';
      mime: string;
      base64: string;
    }[];
  };
  messages?: CopiedMessageState[];
  workSession?: import('./work-fields.js').WorkSession;
  rootWorkControls?: import('./work-fields.js').WorkValues;
  rootWorkState?: Record<string, unknown>;
  variables: ChatVariableState;
  checkpoints: (ChatVariableState | null)[];
  settings: Settings;
  profile: Pick<ChatProfile, 'loreContext' | 'pinned' | 'authorNote'> & {
    image?: boolean;
    imageTranslation?: boolean;
  };
};
export type PortableIllustrationAnchor = { index: number; textHash: string };
export type PortableIllustration = {
  group?: string;
  position?: number;
  width?: number;
  height?: number;
  stale?: boolean;
  sourceHash?: string;
  unplacedMoment?: { focus: string; visualBrief: string };
  target?: {
    focus: string;
    visualBrief?: string;
    endExcerpt?: string;
    start: PortableIllustrationAnchor;
    end: PortableIllustrationAnchor;
    hero: boolean;
  };
  translation?: { textHash: string; after: PortableIllustrationAnchor };
  entry: number;
  mime: 'image/webp';
  base64: string;
  title: string;
};
export type ChatCopy = {
  transcript: ChatTranscript;
  state: ChatCopyState;
  illustrations: PortableIllustration[];
};
export type ChatBackup = {
  format: typeof CHAT_BACKUP_FORMAT;
  version: typeof CHAT_BACKUP_VERSION;
  createdAt: string;
  title: string;
  resources: NativeTransferFile;
  chats: ChatCopy[];
};
export type ChatBackupImport = {
  chat: import('./types.js').Chat;
  created: boolean;
  sources: number;
  chats: import('./types.js').Chat[];
};
