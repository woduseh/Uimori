import {
  type Endpoint,
  type EndpointInput,
  type EndpointOutput,
  endpointRequest,
} from '#contracts';
import { focusManager, QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect, useSyncExternalStore } from 'react';
import {
  callEndpoint,
  libraryChangedKey,
  OUTLINE_REFRESH_EVENT,
  registerEndpointInvalidator,
} from './api.js';
import {
  activityFrame,
  agentPermissionsFrame,
  chatListFrame,
  diagnosticHelperEvent,
  helperListFrame,
  illustrationSettingsFrame,
  mcpAuditFrame,
  modelsFrame,
  presentationFrame,
  promptWorkspaceFrame,
  resourceFrame,
  settingsFrame,
} from './live-frames.js';
import { type LiveSignal, type LiveStream, liveStream } from './live-stream.js';
import { helperRefreshSpacing } from './poll-delays.js';

export type RecordSource<T> = {
  key: string;
  load: (signal?: AbortSignal) => Promise<T>;
};

export const endpointRecord = <E extends Endpoint>(
  endpoint: E,
  input: EndpointInput<E>
): RecordSource<EndpointOutput<E>> => ({
  key: endpointRequest(endpoint, input as Record<string, unknown>).path,
  load: (signal?: AbortSignal) =>
    callEndpoint(endpoint, input as never, signal) as Promise<EndpointOutput<E>>,
});

export const queryKeys = {
  health: ['health'] as const,
  updateStatus: ['update-status'] as const,
  session: ['session'] as const,
  chats: ['chats'] as const,
  resourcePrevious: (kind: string, id: string, revision: number) =>
    ['resource-previous', kind, id, revision] as const,
  packagePresentation: (key: string) => ['package-presentation', key] as const,
  illustrationGalleryPrefix: ['illustration-gallery'] as const,
  illustrationGallery: (filters: Record<string, string>) =>
    ['illustration-gallery', filters] as const,
  library: ['library'] as const,
  libraryOrganization: ['library-organization'] as const,
  contentPrefix: ['content'] as const,
  content: (id: string) => ['content', id] as const,
  contentRevision: (id: string, revision: number) => ['content-revision', id, revision] as const,
  promptWorkspace: ['prompt-workspace'] as const,
  modelWorkspace: ['model-workspace'] as const,
  promptTemplates: ['prompt-templates'] as const,
  promptPresetPrefix: ['prompt-preset'] as const,
  promptPreset: (id: string, revision: number) => ['prompt-preset', id, revision] as const,
  archivedContentsPrefix: ['archived-contents'] as const,
  archivedContents: (ids: readonly string[]) => ['archived-contents', ...ids] as const,
  themes: ['themes'] as const,
  fonts: ['fonts'] as const,
  activityFeed: ['activity-feed'] as const,
  illustrationPresets: ['illustration-presets'] as const,
  illustrationSettings: ['illustration-settings'] as const,
  agentPermissions: ['agent-permissions'] as const,
  mcpStatus: ['mcp-status'] as const,
  autoTranslationDefaults: ['auto-translation-defaults'] as const,
  chatGenerationDefaults: ['chat-generation-defaults'] as const,
  loreContextDefaults: ['lore-context-defaults'] as const,
  backups: ['backups'] as const,
  push: (clientId: string) => ['push', clientId] as const,
  codexRuntime: ['codex-runtime'] as const,
  jev: ['jev'] as const,
  connectionTest: (id: string) => ['connection-test', id] as const,
  connectionCatalog: (id: string, revision: number, updatedAt: string) =>
    ['connection-catalog', id, revision, updatedAt] as const,
  usage: (from: string, to: string) => ['usage', from, to] as const,
  maintenance: ['maintenance'] as const,
  cbsFunctions: ['cbs-functions'] as const,
  botDefaults: (botId: string) => ['bot-defaults', botId] as const,
  worldState: (chatId: string) => ['world-state', chatId] as const,
  bookmarks: (chatId: string) => ['bookmarks', chatId] as const,
  chatOptionsPrefix: ['chat-options'] as const,
  chatOptions: (chatId: string) => ['chat-options', chatId] as const,
  chatVariables: (chatId: string) => ['chat-variables', chatId] as const,
  storyGuide: (chatId: string) => ['story-guide', chatId] as const,
  context: (chatId: string) => ['context', chatId] as const,
  storyDetailPrefix: (chatId: string) => ['story-detail', chatId] as const,
  storyDetail: (chatId: string, scopeKey: string) => ['story-detail', chatId, scopeKey] as const,
  outlinePrefix: ['outline'] as const,
  outline: (chatId: string) => ['outline', chatId] as const,
  outlineFocusPrefix: ['outline-focus'] as const,
  outlineFocus: (chatId: string) => ['outline-focus', chatId] as const,
  illustrationReferences: (chatId: string) => ['illustration-references', chatId] as const,
  illustrationDetail: (jobId: string, revision: string) =>
    ['illustration-detail', jobId, revision] as const,
  storyBoardPins: (chatId: string, at: string | undefined, revision: string) =>
    ['story-board-pins', chatId, at ?? '', revision] as const,
  manuscript: (chatId: string) => ['manuscript', chatId] as const,
  readerRuns: (chatId: string, cursor: number | undefined) =>
    ['reader-runs', chatId, cursor ?? -1] as const,
  chatJobs: (chatId: string, cursor: number | undefined) =>
    ['chat-jobs', chatId, cursor ?? -1] as const,
  requestPreviewPrefix: ['request-preview'] as const,
  requestPreview: (key: string) => ['request-preview', key] as const,
  packageResolve: (viewKey: string) => ['package-resolve', viewKey] as const,
  newStoryPackages: (selection: string, libraryKey: string) =>
    ['new-story-packages', selection, libraryKey] as const,
  sourceVersions: (sourceId: string) => ['source-versions', sourceId] as const,
  storyUiPreview: (kind: 'failures' | 'render', key: string) =>
    ['story-ui-preview', kind, key] as const,
  risuStartPreview: (identity: string, viewportKey: string) =>
    ['risu-start-preview', identity, viewportKey] as const,
  risuDraftStartPreview: (key: string) => ['risu-draft-preview', key] as const,
  risuInteractions: (chatId: string) => ['risu-interactions', chatId] as const,
  activityAcknowledgements: (chatId: string) => ['activity-acknowledgements', chatId] as const,
  chatActivities: (chatId: string) => ['chat-activities', chatId] as const,
  activityNotificationDetail: (kind: string, runId: string) =>
    ['activity-notification-detail', kind, runId] as const,
  sceneDeletionImpact: (chatId: string, sourceId: string) =>
    ['scene-deletion-impact', chatId, sourceId] as const,
  helperSessionsPrefix: ['helper-sessions'] as const,
  helperSessions: (group: string) => ['helper-sessions', group] as const,
  helperConversation: (conversationId: string) => ['helper-conversation', conversationId] as const,
  helperActivity: (taskId: string) => ['helper-activity', taskId] as const,
  helperTaskResults: (taskId: string) => ['helper-task-results', taskId] as const,
  helperReferences: (conversationId: string, query: string) =>
    ['helper-references', conversationId, query] as const,
  record: (path: string, revision: number | string) => ['record', path, revision] as const,
} as const;

const FOCUS_COALESCE_MS = 250;
const chatTitleKind = /^chat\.title\.(?:manual|generated)$/u;
const worldStateKind = /^(?:world-state\.updated|source\.(?:ready|edited|deleted))$/u;

export function createCoalescedFocusSetup(options?: {
  now?: () => number;
  coalesceMs?: number;
  target?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  doc?: Pick<Document, 'hidden'>;
}) {
  const now = options?.now ?? (() => Date.now());
  const coalesceMs = options?.coalesceMs ?? FOCUS_COALESCE_MS;
  return (handleFocus: (focused?: boolean) => void) => {
    const win = options?.target ?? (typeof window !== 'undefined' ? window : undefined);
    const doc = options?.doc ?? (typeof document !== 'undefined' ? document : undefined);
    if (!win || !doc) return;
    let lastTriggeredAt = Number.NEGATIVE_INFINITY;
    const onVisibilityChange = () => {
      if (!doc.hidden) lastTriggeredAt = now();
      handleFocus();
    };
    const onFocus = () => {
      if (doc.hidden) return;
      const current = now();
      if (current - lastTriggeredAt < coalesceMs) return;
      lastTriggeredAt = current;
      handleFocus();
    };
    win.addEventListener('visibilitychange', onVisibilityChange, false);
    win.addEventListener('focus', onFocus, false);
    return () => {
      win.removeEventListener('visibilitychange', onVisibilityChange);
      win.removeEventListener('focus', onFocus);
    };
  };
}

if (typeof window !== 'undefined') {
  focusManager.setEventListener(createCoalescedFocusSetup());
}

export const appQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 5 * 60_000,
      retry: 1,
      refetchOnWindowFocus: true,
    },
  },
});

registerEndpointInvalidator((invalidates) => {
  const providerSettings = invalidates.includes('provider-settings');
  if (providerSettings || invalidates.includes('library')) {
    void appQueryClient.invalidateQueries({ queryKey: queryKeys.library });
    void appQueryClient.invalidateQueries({ queryKey: queryKeys.libraryOrganization });
    void appQueryClient.invalidateQueries({ queryKey: queryKeys.contentPrefix });
    void appQueryClient.invalidateQueries({ queryKey: queryKeys.requestPreviewPrefix });
  }
  if (providerSettings || invalidates.includes('prompt-workspace')) {
    void appQueryClient.invalidateQueries({ queryKey: queryKeys.promptWorkspace });
    void appQueryClient.invalidateQueries({ queryKey: queryKeys.modelWorkspace });
  }
});

export function useLiveStreamDown(): boolean {
  return useSyncExternalStore(
    (onStoreChange) => liveStream().watchState(onStoreChange),
    () => liveStream().state() === 'down',
    () => false
  );
}

function createKeyThrottler(delayMs: number, run: (queryKey: readonly unknown[]) => void) {
  const entries = new Map<
    string,
    { lastAt: number; timer?: ReturnType<typeof setTimeout>; queryKey: readonly unknown[] }
  >();
  return {
    schedule(queryKey: readonly unknown[]) {
      const id = JSON.stringify(queryKey);
      const now = Date.now();
      const entry = entries.get(id) ?? { lastAt: Number.NEGATIVE_INFINITY, queryKey };
      entry.queryKey = queryKey;
      entries.set(id, entry);
      if (entry.timer) return;
      const wait = entry.lastAt + delayMs - now;
      if (wait <= 0) {
        entry.lastAt = now;
        run(queryKey);
        return;
      }
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        entry.lastAt = Date.now();
        run(entry.queryKey);
      }, wait);
    },
    clear() {
      for (const entry of entries.values()) clearTimeout(entry.timer);
      entries.clear();
    },
  };
}

type BridgeEnvironment = {
  stream: Pick<LiveStream, 'subscribe' | 'state'>;
  hidden: () => boolean;
  target: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  spacingMs?: number;
};

export function attachSseInvalidationBridge(
  queryClient: QueryClient,
  env: BridgeEnvironment
): () => void {
  const refetchType = () => (env.hidden() ? ('none' as const) : ('active' as const));
  const invalidate = (queryKey: readonly unknown[]) => {
    void queryClient.invalidateQueries({ queryKey, refetchType: refetchType() });
  };
  const throttled = createKeyThrottler(env.spacingMs ?? helperRefreshSpacing, invalidate);

  const handleSignal = (signal: LiveSignal) => {
    if (signal === 'visible') {
      if (env.stream.state() !== 'open') {
        void queryClient.invalidateQueries({ refetchType: 'none' });
      }
      return;
    }
    if (signal === 'resync') {
      void queryClient.invalidateQueries({ refetchType: refetchType() }, { cancelRefetch: false });
      return;
    }
    if (
      chatListFrame(signal) ||
      (signal.event === 'chats' &&
        (/^chat\./u.test(signal.kind) || signal.kind === 'organization.updated'))
    ) {
      invalidate(queryKeys.chats);
      if (chatListFrame(signal) || (signal.event === 'chats' && chatTitleKind.test(signal.kind)))
        invalidate(queryKeys.illustrationGalleryPrefix);
      if (signal.event === 'chats' && chatTitleKind.test(signal.kind))
        throttled.schedule(queryKeys.helperSessionsPrefix);
    }
    if (resourceFrame(signal)) {
      invalidate(queryKeys.library);
      invalidate(queryKeys.libraryOrganization);
      invalidate(queryKeys.contentPrefix);
      invalidate(queryKeys.promptPresetPrefix);
      invalidate(queryKeys.archivedContentsPrefix);
      throttled.schedule(queryKeys.requestPreviewPrefix);
      throttled.schedule(queryKeys.chatOptionsPrefix);
    }
    if (modelsFrame(signal)) {
      invalidate(queryKeys.modelWorkspace);
      invalidate(queryKeys.promptWorkspace);
      invalidate(queryKeys.library);
      throttled.schedule(queryKeys.requestPreviewPrefix);
    }
    if (promptWorkspaceFrame(signal)) {
      invalidate(queryKeys.promptWorkspace);
      invalidate(queryKeys.modelWorkspace);
      invalidate(queryKeys.library);
      throttled.schedule(queryKeys.requestPreviewPrefix);
      throttled.schedule(queryKeys.chatOptionsPrefix);
    }
    if (presentationFrame('themes')(signal)) invalidate(queryKeys.themes);
    if (presentationFrame('fonts')(signal)) invalidate(queryKeys.fonts);
    if (presentationFrame('illustration-presets')(signal))
      invalidate(queryKeys.illustrationPresets);
    if (illustrationSettingsFrame(signal)) invalidate(queryKeys.illustrationSettings);
    if (settingsFrame(signal)) {
      invalidate(queryKeys.chatGenerationDefaults);
      invalidate(queryKeys.autoTranslationDefaults);
      invalidate(queryKeys.loreContextDefaults);
    }
    if (agentPermissionsFrame(signal)) invalidate(queryKeys.agentPermissions);
    if (mcpAuditFrame(signal)) throttled.schedule(queryKeys.mcpStatus);
    if (activityFrame(signal)) invalidate(queryKeys.activityFeed);
    if (helperListFrame(signal)) throttled.schedule(queryKeys.helperSessionsPrefix);
    if (signal.event === 'helper') {
      if (!diagnosticHelperEvent(signal)) throttled.schedule(queryKeys.helperSessionsPrefix);
      if (signal.taskId) {
        throttled.schedule(queryKeys.helperActivity(signal.taskId));
        throttled.schedule(queryKeys.helperTaskResults(signal.taskId));
      }
      if (signal.conversationId) {
        const cached = queryClient.getQueryData<{
          tasks?: readonly { id: string; status: string }[];
        }>(queryKeys.helperConversation(signal.conversationId));
        const queuedTask =
          signal.taskId !== null &&
          Boolean(
            cached?.tasks?.some((task) => task.id === signal.taskId && task.status === 'queued')
          );
        if (!diagnosticHelperEvent(signal) || queuedTask)
          invalidate(queryKeys.helperConversation(signal.conversationId));
      }
    }
    if (signal.event === 'chats' && signal.chatId) {
      if (worldStateKind.test(signal.kind)) invalidate(queryKeys.worldState(signal.chatId));
      if (signal.kind.startsWith('context.')) {
        invalidate(queryKeys.context(signal.chatId));
        if (signal.kind === 'context.notes.updated')
          invalidate(queryKeys.storyDetailPrefix(signal.chatId));
      }
      if (signal.kind === 'options.updated') invalidate(queryKeys.chatOptions(signal.chatId));
      if (signal.kind === 'chat.variables.changed')
        invalidate(queryKeys.chatVariables(signal.chatId));
      if (signal.kind === 'outline.updated') {
        invalidate(queryKeys.outline(signal.chatId));
        invalidate(queryKeys.outlineFocus(signal.chatId));
      }
      if (signal.kind.startsWith('story-guide.')) invalidate(queryKeys.storyGuide(signal.chatId));
      if (signal.kind === 'illustration-references.updated')
        invalidate(queryKeys.illustrationReferences(signal.chatId));
      if (
        signal.kind === 'illustration.completed' ||
        signal.kind === 'illustration-layout.updated' ||
        signal.kind === 'source.deleted' ||
        signal.kind === 'chat.branch-switched' ||
        signal.kind === 'chat.branch-rewound' ||
        signal.kind === 'scene.title-changed'
      )
        invalidate(queryKeys.illustrationGalleryPrefix);
      if (signal.kind.startsWith('native.interaction.'))
        invalidate(queryKeys.risuInteractions(signal.chatId));
      if (signal.kind === 'bookmarks.updated' || signal.kind === 'source.deleted')
        invalidate(queryKeys.bookmarks(signal.chatId));
    }
  };

  const unsubscribe = env.stream.subscribe(() => true, handleSignal);
  const onStorage = (event: StorageEvent) => {
    if (event.key !== libraryChangedKey) return;
    invalidate(queryKeys.library);
    invalidate(queryKeys.promptWorkspace);
    invalidate(queryKeys.modelWorkspace);
    invalidate(queryKeys.contentPrefix);
    invalidate(queryKeys.requestPreviewPrefix);
  };
  const onResourceSaved = () => {
    invalidate(queryKeys.library);
    invalidate(queryKeys.contentPrefix);
    invalidate(queryKeys.requestPreviewPrefix);
  };
  const onOutlineRefresh = () => {
    invalidate(queryKeys.outlinePrefix);
    invalidate(queryKeys.outlineFocusPrefix);
  };

  env.target.addEventListener('storage', onStorage);
  env.target.addEventListener('uimori-resource-saved', onResourceSaved);
  env.target.addEventListener(OUTLINE_REFRESH_EVENT, onOutlineRefresh);

  return () => {
    throttled.clear();
    unsubscribe();
    env.target.removeEventListener('storage', onStorage);
    env.target.removeEventListener('uimori-resource-saved', onResourceSaved);
    env.target.removeEventListener(OUTLINE_REFRESH_EVENT, onOutlineRefresh);
  };
}

export function useSseInvalidationBridge(queryClient: QueryClient) {
  useEffect(
    () =>
      attachSseInvalidationBridge(queryClient, {
        stream: liveStream(),
        hidden: () => document.hidden,
        target: window,
      }),
    [queryClient]
  );
}

export function SseQueryBridge() {
  useSseInvalidationBridge(useQueryClient());
  return null;
}
