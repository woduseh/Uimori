import { tryParseJson } from './json.js';
import {
  readOptionalJson,
  readOptionalStorage,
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
  font: exact('uimori:font', local, 'setting'),
  fontSize: exact('uimori:font-size', local, 'setting'),
  readability: exact('uimori:readability', local, 'setting'),
  readingWidth: exact('uimori:reading-width', local, 'setting'),
  readerPageSize: exact('uimori:reader-page-size', local, 'setting'),
  readingLanguage: exact('uimori:reading-language', local, 'setting'),
  responseDisplay: exact('uimori:response-display', local, 'setting'),
  enterSend: exact('uimori:enter-send', local, 'setting'),
  sidebarWidth: exact('uimori:sidebar-width', local, 'setting'),
  sidebarCollapsed: exact('uimori:sidebar-collapsed', local, 'setting'),
  sceneNavigator: exact('uimori:scene-navigator', local, 'setting'),
  illustrationsCollapsed: exact('uimori:illustrations-collapsed', local, 'setting'),
  firstMessageFont: exact('uimori:first-message-font', local, 'setting'),
  changeReviewLayout: exact('uimori:change-review-layout', local, 'setting'),
  shortcuts: exact('uimori:shortcuts', local, 'setting'),
  shortcutBindings: exact('uimori:shortcut-bindings', local, 'setting'),
  panelWidth: exact('uimori:panel-width', local, 'setting'),
  workspacePanel: exact('uimori:workspace-panel', local, 'setting'),
  helperRunningSend: exact('uimori:helper-running-send', local, 'setting'),
  helperLiveActivity: exact('uimori:helper-live-activity', local, 'setting'),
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
  draft: keyed('draft:', both, 'chat', one, { work: true, cap: 30 }),
  draftCursor: keyed('cursor:', session, 'chat', one),
  loreReset: keyed('lore-reset:', session, 'chat', one, { work: true }),
  inputTranslationOriginal: keyed('input-translation:', session, 'chat', one, { work: true }),
  queuedRequest: keyed('queued-request:', both, 'chat', one, { work: true, cap: 15 }),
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
  outlineWorkspace: keyed('outline-workspace:', both, 'chat', joined, { work: true, cap: 20 }),
  outlinePending: keyed('outline-pending:', session, 'chat', one, { work: true }),
  chatVariableDraft: keyed('uimori:chat-variable-draft:', session, 'chat', one, { work: true }),
  worldHubDraft: keyed('uimori:world-hub-draft:', session, 'chat', one, { work: true }),
  storyUiDraft: keyed('uimori:story-ui-draft:', session, 'chat', joined, { work: true }),
  textDraft: keyed('uimori:text-draft:', both, 'chat', joined, { work: true, cap: 20 }),
  helperResponseEdit: keyed('helper-response-edit:', session, 'helper-conversation', one, {
    work: true,
  }),
  helperInput: keyed('helper-input:', session, 'helper-conversation', one, { work: true }),
  helperSelection: keyed('helper-selection:', session, 'helper-conversation', one, { work: true }),
  helperOutline: keyed('helper-outline:', session, 'helper-conversation', one, { work: true }),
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

export function localKeysStartingWith(prefix: string): string[] {
  return localKeys().filter((key) => key.startsWith(prefix));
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

export const PERSISTENT_DRAFT_MAX_CHARS = 200_000;
export const PERSISTENT_SCENE_DRAFT_MAX_CHARS = 500_000;

function evictOldestInFamily(key: string): boolean {
  const family = cappedFamily(key);
  if (!family) return false;
  const present = localKeys().filter((item) => item.startsWith(family.key) && item !== key);
  if (!present.length) return false;
  const recency = readRecency();
  const known = (Array.isArray(recency[family.key]) ? recency[family.key]! : []).filter(
    (item) => typeof item === 'string' && present.includes(item)
  );
  const order = [...present.filter((item) => !known.includes(item)), ...known];
  const oldest = order.shift();
  if (!oldest) return false;
  removeOptionalStorage('local', oldest);
  writeOptionalStorage(
    'local',
    storageKeys.storageRecency,
    JSON.stringify({ ...recency, [family.key]: order })
  );
  return true;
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

export function readPersistentDraft(key: string): string | null {
  return readOptionalStorage('local', key) ?? readOptionalStorage('session', key);
}

export function writePersistentDraft(
  key: string,
  value: string,
  maxChars = PERSISTENT_DRAFT_MAX_CHARS
): boolean {
  if (value.length > maxChars) {
    if (writeOptionalStorage('session', key, value)) removeRecentStorage(key);
    return false;
  }
  if (writeRecentStorage(key, value)) {
    removeOptionalStorage('session', key);
    return true;
  }
  const maxEvictions = cappedFamily(key)?.cap ?? 5;
  for (let attempt = 0; attempt < maxEvictions; attempt++) {
    if (!evictOldestInFamily(key)) break;
    if (writeRecentStorage(key, value)) {
      removeOptionalStorage('session', key);
      return true;
    }
  }
  if (writeOptionalStorage('session', key, value)) removeRecentStorage(key);
  return false;
}

export function removePersistentDraft(key: string) {
  removeRecentStorage(key);
  removeOptionalStorage('session', key);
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
  if (key.startsWith(storageKeys.draft.prefix)) return key.slice(storageKeys.draft.prefix.length);
  if (key.startsWith(storageKeys.queuedRequest.prefix))
    return key.slice(storageKeys.queuedRequest.prefix.length);
  if (key.startsWith(storageKeys.outlineWorkspace.prefix)) {
    const rest = key.slice(storageKeys.outlineWorkspace.prefix.length);
    const colon = rest.indexOf(':');
    return colon > 0 ? rest.slice(0, colon) : undefined;
  }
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
  removeLocal((key) => chatOf(key) === chatId);
  removeOptionalStorage('session', storageKeys.readingPosition(chatId));
  removeOptionalStorage('session', storageKeys.draft(chatId));
  removeOptionalStorage('session', storageKeys.queuedRequest(chatId));
  for (const key of sessionKeys()) {
    if (key.startsWith(`${storageKeys.outlineWorkspace.prefix}${chatId}:`)) {
      removeOptionalStorage('session', key);
      continue;
    }
    if (!key.startsWith(storageKeys.textDraft.prefix)) continue;
    const value = readOptionalJson('session', key, null) as { chatId?: unknown } | null;
    if (value?.chatId === chatId) removeOptionalStorage('session', key);
  }
}

export function forgetMissingChats(liveChatIds: ReadonlySet<string>) {
  removeLocal((key) => {
    const chatId = chatOf(key);
    return chatId !== undefined && !liveChatIds.has(chatId);
  });
}

export function forgetBotStorage(_botId: string) {}

export function forgetMissingBots(_liveBotIds: ReadonlySet<string>) {}
