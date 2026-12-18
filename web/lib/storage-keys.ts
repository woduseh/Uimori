import {
  discardDraft,
  draftEntries,
  loadDrafts,
  saveDraft,
  storedDraft,
} from './draft-recovery.js';
import { tryParseJson } from './json.js';
import {
  readOptionalJson,
  removeOptionalStorage,
  writeOptionalStorage,
  type BrowserStorageArea,
} from './optional-storage.js';

export type StorageOwner =
  | 'setting'
  | 'browser'
  | 'signal'
  | 'chat'
  | 'bot'
  | 'helper-conversation'
  | 'task'
  | 'illustration'
  | 'prompt-group'
  | 'transient';

export type StorageFamily = {
  readonly key: string;
  readonly match: 'exact' | 'prefix';
  readonly areas: readonly BrowserStorageArea[];
  readonly owner: StorageOwner;
  readonly work?: true;
  readonly cap?: number;
};

type Options = { work?: true; cap?: number };
const families: StorageFamily[] = [];
const local = ['local'] as const;
const session = ['session'] as const;
const both = ['local', 'session'] as const;

function exact<K extends string>(
  key: K,
  areas: readonly BrowserStorageArea[],
  owner: StorageOwner,
  options: Options = {}
): K {
  families.push({ key, match: 'exact', areas, owner, ...options });
  return key;
}
function keyed<A extends unknown[]>(
  prefix: string,
  areas: readonly BrowserStorageArea[],
  owner: StorageOwner,
  suffix: (...args: A) => string,
  options: Options = {}
): ((...args: A) => string) & { readonly prefix: string } {
  families.push({ key: prefix, match: 'prefix', areas, owner, ...options });
  return Object.assign((...args: A) => prefix + suffix(...args), { prefix });
}
const one = (value: string) => value;
const joined = (...parts: string[]) => parts.join(':');

export const storageKeys = {
  theme: exact('uimori:theme', local, 'setting'),
  favoriteThemes: exact('uimori:favorite-themes', local, 'setting'),
  font: exact('uimori:font', local, 'setting'),
  fontSize: exact('uimori:font-size', local, 'setting'),
  readability: exact('uimori:readability', local, 'setting'),
  workAudioVolume: exact('uimori:work-audio-volume', local, 'setting'),
  workAudioMuted: exact('uimori:work-audio-muted', local, 'setting'),
  workAudioAutoSelect: exact('uimori:work-audio-auto', local, 'setting'),
  workDockAnchor: exact('uimori:work-dock-anchor:v1', local, 'setting'),
  workStageDrag: exact('uimori:work-stage-drag:v1', local, 'setting'),
  readingWidth: exact('uimori:reading-width', local, 'setting'),
  readerPageSize: exact('uimori:reader-page-size', local, 'setting'),
  readingLanguage: exact('uimori:reading-language', local, 'setting'),
  responseDisplay: exact('uimori:response-display', local, 'setting'),
  enterSend: exact('uimori:enter-send', local, 'setting'),
  sidebarWidth: exact('uimori:sidebar-width', local, 'setting'),
  sidebarCollapsed: exact('uimori:sidebar-collapsed', local, 'setting'),
  sceneNavigator: exact('uimori:scene-navigator', local, 'setting'),
  illustrationsCollapsed: exact('uimori:illustrations-collapsed', local, 'setting'),
  visualDensity: exact('uimori:visual-density', local, 'setting'),
  visualScale: exact('uimori:visual-scale', local, 'setting'),
  workDesignEnabled: exact('uimori:work-design', local, 'setting'),
  visualStageSize: exact('uimori:visual-stage-size', local, 'setting'),
  visualStageCollapsed: exact('uimori:visual-stage-collapsed', local, 'setting'),
  firstMessageFont: exact('uimori:first-message-font', local, 'setting'),
  changeReviewLayout: exact('uimori:change-review-layout', local, 'setting'),
  shortcuts: exact('uimori:shortcuts', local, 'setting'),
  shortcutBindings: exact('uimori:shortcut-bindings', local, 'setting'),
  panelWidth: exact('uimori:panel-width', local, 'setting'),
  workspacePanel: exact('uimori:workspace-panel', local, 'setting'),
  helperRunningSend: exact('uimori:helper-running-send', local, 'setting'),
  helperLiveActivity: exact('uimori:helper-live-activity', local, 'setting'),
  helperPreference: exact('uimori:helper-preference', local, 'setting'),
  libraryCollapsedFolders: exact('uimori:library-collapsed-folders', local, 'setting'),
  illustrationPresetCollapsedGroups: exact(
    'uimori:illustration-preset-collapsed-groups',
    local,
    'setting'
  ),
  illustrationPresetGroupMode: exact('uimori:illustration-preset-group-mode', local, 'setting'),
  libraryViews: exact('uimori-library-views', local, 'setting'),
  libraryCardRatios: exact('uimori-library-card-ratios', local, 'setting'),
  librarySorts: exact('uimori-library-sorts', local, 'setting'),
  libraryManualOrders: exact('uimori-library-manual-orders', local, 'setting'),
  jevDisplayPosition: exact('uimori-jev-display-position', local, 'setting'),
  chatSettingsSection: exact('uimori:chat-settings-section', local, 'setting'),
  appSettingsSection: exact('uimori:app-settings-section', local, 'setting'),
  dismissedReleaseVersion: exact('uimori:dismissed-release-version', local, 'setting'),
  inputTranslationLanguage: exact('uimori:input-translation-language', local, 'setting'),
  selectionRevisionContext: exact('uimori:selection-revision-context', local, 'setting'),
  lastWorkspace: exact('uimori:last-workspace', local, 'setting'),
  activitySections: exact('uimori:activity-sections:v1', local, 'setting'),
  helperActivitySections: exact('uimori:helper-activity-sections:v1', local, 'setting'),
  botTree: exact('uimori.bot-tree.v1', local, 'setting'),
  helperNavigation: exact('uimori:helper-navigation:v1', local, 'setting'),
  readingClient: exact('uimori:reading-client', local, 'browser'),
  storageRecency: exact('uimori:storage-recency:v1', local, 'browser'),
  libraryChanged: exact('uimori:library-change', local, 'signal'),

  readingPosition: keyed('reading:', both, 'chat', one),
  pinnedBoardDock: keyed('uimori:pinned-board-dock:', local, 'chat', one),
  dismissedRevealChips: keyed(
    'uimori:dismissed-reveal-chips:',
    local,
    'chat',
    (chatId: string, sourceId: string) => joined(chatId, sourceId),
    { cap: 100 }
  ),
  activityAcknowledgement: keyed(
    'uimori:activity-acknowledged:v1:',
    local,
    'chat',
    (scope: string, identity: string) => `${JSON.stringify(scope)}:${identity}`
  ),
  illustrationCollapsed: keyed('uimori:illustration-collapsed:', local, 'illustration', one, {
    cap: 500,
  }),
  promptOptionGroup: keyed('uimori:prompt-option-group:', local, 'prompt-group', one, {
    cap: 200,
  }),
  helperConfirmationDeclined: keyed(
    'uimori:helper-confirmation-declined:',
    local,
    'task',
    (taskId: string, confirmationId: string) => joined(taskId, confirmationId),
    { cap: 200 }
  ),
  helperSession: keyed('uimori:helper-session:', local, 'helper-conversation', one),
  helperSessionScope: keyed('uimori:helper-session-scope:', local, 'helper-conversation', one),
  helperSeen: keyed('uimori:helper-seen:', local, 'helper-conversation', one),

  command: keyed('command:', session, 'chat', one, { work: true }),
  draft: keyed('draft:', both, 'chat', one, { work: true }),
  draftPointer: keyed('uimori:draft-pointer:', session, 'chat', one),
  draftCursor: keyed('cursor:', session, 'chat', one),
  loreReset: keyed('lore-reset:', session, 'chat', one, { work: true }),
  inputTranslationOriginal: keyed('input-translation:', session, 'chat', one, { work: true }),
  queuedRequest: keyed('queued-request:', both, 'chat', one, { work: true }),
  requestEdit: keyed('request-edit:', session, 'chat', one, { work: true }),
  requestContextEdit: keyed('request-context-edit:', session, 'chat', one, { work: true }),
  forkCommand: keyed(
    'fork-command:',
    session,
    'chat',
    (chatId: string, sourceId: string | null) => `${chatId}:${sourceId}`,
    { work: true }
  ),
  sceneDeletion: keyed('scene-delete:', session, 'chat', joined, { work: true }),
  chatVariableDraft: keyed('uimori:chat-variable-draft:', session, 'chat', one, { work: true }),
  storyUiDraft: keyed('uimori:story-ui-draft:', session, 'chat', joined, { work: true }),
  textDraft: keyed('uimori:text-draft:', both, 'chat', joined, { work: true }),
  helperResponseEdit: keyed('helper-response-edit:', session, 'helper-conversation', one, {
    work: true,
  }),
  helperInput: keyed('helper-input:', session, 'helper-conversation', one, { work: true }),
  helperSelection: keyed('helper-selection:', session, 'helper-conversation', one, { work: true }),
  readerMode: keyed('reader-mode:', session, 'transient', one),
  activityHidden: keyed('activity-hidden:', session, 'transient', one),
  turnActivity: keyed('turn-activity:', session, 'transient', joined),
  helperTaskActivity: keyed(
    'helper-task-activity:',
    session,
    'transient',
    (conversationId: string, taskId: string, settled: boolean) =>
      `${conversationId}:${taskId}${settled ? ':settled' : ''}`
  ),
  readingSuggestion: keyed('uimori:reading-suggestion:', session, 'transient', one),
  turnFrameBarOpen: keyed('uimori:turn-frame-bar:', session, 'transient', one),
  editorTabScope: exact('uimori:editor-tab-scope', session, 'transient'),
  themeDisabled: exact('uimori:theme-disabled', session, 'setting'),
};

export function storageFamily(area: BrowserStorageArea, key: string): StorageFamily | undefined {
  return families.find(
    (family) =>
      family.areas.includes(area) &&
      (family.match === 'exact' ? key === family.key : key.startsWith(family.key))
  );
}

function localKeys(): string[] {
  try {
    return Array.from({ length: localStorage.length }, (_, index) =>
      localStorage.key(index)
    ).filter((key): key is string => key !== null);
  } catch {
    return [];
  }
}

function cappedFamily(key: string) {
  const family = storageFamily('local', key);
  return family?.cap && family.match === 'prefix' ? family : undefined;
}
function readRecency(): Record<string, string[]> {
  const value = readOptionalJson('local', storageKeys.storageRecency, null);
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, string[]>)
    : {};
}
function updateRecency(key: string, keep: boolean) {
  const family = cappedFamily(key);
  if (!family?.cap) return;
  const present = localKeys().filter((item) => item.startsWith(family.key));
  const recency = readRecency();
  const known = (Array.isArray(recency[family.key]) ? recency[family.key]! : []).filter(
    (item) => typeof item === 'string' && item !== key && present.includes(item)
  );
  const order = [...present.filter((item) => item !== key && !known.includes(item)), ...known];
  if (keep) order.push(key);
  const evicted = order.splice(0, Math.max(0, order.length - family.cap));
  for (const item of evicted) removeOptionalStorage('local', item);
  writeOptionalStorage(
    'local',
    storageKeys.storageRecency,
    JSON.stringify({ ...recency, [family.key]: order })
  );
}

export function writeRecentStorage(key: string, value: string): boolean {
  const written = writeOptionalStorage('local', key, value);
  if (written) updateRecency(key, true);
  return written;
}

export function removeRecentStorage(key: string) {
  removeOptionalStorage('local', key);
  updateRecency(key, false);
}

export function initializeDraftStorage() {
  return loadDrafts(storageKeys.draftPointer);
}

export const readPersistentDraft = storedDraft;

export function writePersistentDraft(key: string, value: string) {
  return saveDraft(key, value, storageKeys.draftPointer(key));
}

export function removePersistentDraft(key: string) {
  discardDraft(key, storageKeys.draftPointer(key));
}

function forgetDrafts(remove: (chatId: string) => boolean) {
  for (const [key, draft] of draftEntries()) {
    const chatId = key.startsWith(storageKeys.draft.prefix)
      ? key.slice(storageKeys.draft.prefix.length)
      : (tryParseJson(draft.value, null) as { chatId?: unknown } | null)?.chatId;
    if (typeof chatId === 'string' && chatId && remove(chatId))
      discardDraft(key, storageKeys.draftPointer(key), true);
  }
}

function removeLocal(owned: (key: string) => boolean) {
  for (const key of localKeys()) {
    if (!owned(key)) continue;
    if (cappedFamily(key)) removeRecentStorage(key);
    else removeOptionalStorage('local', key);
  }
}

function acknowledgedChat(key: string): string | undefined {
  const { prefix } = storageKeys.activityAcknowledgement;
  const end = key.indexOf('":', prefix.length);
  if (!key.startsWith(`${prefix}"`) || end < 0) return undefined;
  const chatId = tryParseJson(key.slice(prefix.length, end + 1), undefined);
  return typeof chatId === 'string' ? chatId : undefined;
}
const chatGroupPrefix = storageKeys.helperSession('chat:');
function scopedChat(key: string): string | undefined {
  if (key.startsWith(chatGroupPrefix)) return key.slice(chatGroupPrefix.length);
  const { prefix } = storageKeys.helperSessionScope;
  if (!key.startsWith(prefix)) return undefined;
  const scope = tryParseJson(key.slice(prefix.length), null) as {
    kind?: unknown;
    chatId?: unknown;
  } | null;
  return scope?.kind === 'chat' && typeof scope.chatId === 'string' ? scope.chatId : undefined;
}
function textDraftChat(key: string): string | undefined {
  if (!key.startsWith(storageKeys.textDraft.prefix)) return undefined;
  const value = readOptionalJson('local', key, null) as { chatId?: unknown } | null;
  return typeof value?.chatId === 'string' && value.chatId ? value.chatId : undefined;
}
function chatOf(key: string): string | undefined {
  if (key.startsWith(storageKeys.readingPosition.prefix))
    return key.slice(storageKeys.readingPosition.prefix.length);
  if (key.startsWith(storageKeys.pinnedBoardDock.prefix))
    return key.slice(storageKeys.pinnedBoardDock.prefix.length);
  if (key.startsWith(storageKeys.dismissedRevealChips.prefix)) {
    const rest = key.slice(storageKeys.dismissedRevealChips.prefix.length);
    const sep = rest.indexOf(':');
    return sep > 0 ? rest.slice(0, sep) : rest || undefined;
  }
  if (key.startsWith(storageKeys.draft.prefix)) return key.slice(storageKeys.draft.prefix.length);
  if (key.startsWith(storageKeys.queuedRequest.prefix))
    return key.slice(storageKeys.queuedRequest.prefix.length);
  return acknowledgedChat(key) ?? scopedChat(key) ?? textDraftChat(key);
}

function sessionKeys(): string[] {
  try {
    return Array.from({ length: sessionStorage.length }, (_, index) =>
      sessionStorage.key(index)
    ).filter((key): key is string => key !== null);
  } catch {
    return [];
  }
}

export function forgetChatStorage(chatId: string) {
  forgetDrafts((id) => id === chatId);
  removeLocal((key) => chatOf(key) === chatId);
  removeOptionalStorage('session', storageKeys.readingPosition(chatId));
  removeOptionalStorage('session', storageKeys.draft(chatId));
  removeOptionalStorage('session', storageKeys.queuedRequest(chatId));
  for (const key of sessionKeys()) {
    if (!key.startsWith(storageKeys.textDraft.prefix)) continue;
    const value = readOptionalJson('session', key, null) as { chatId?: unknown } | null;
    if (value?.chatId === chatId) removeOptionalStorage('session', key);
  }
}

export function forgetMissingChats(liveChatIds: ReadonlySet<string>) {
  forgetDrafts((id) => !liveChatIds.has(id));
  removeLocal((key) => {
    const chatId = chatOf(key);
    return chatId !== undefined && !liveChatIds.has(chatId);
  });
}
