import {
  type Endpoint,
  type EndpointInput,
  type EndpointOutput,
  endpointRequest,
} from '#contracts';
import { focusManager, type Query, QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect, useSyncExternalStore } from 'react';
import { callEndpoint, libraryChangedKey, registerEndpointInvalidator } from './api.js';
import {
  acpSessionsFrame,
  acpStatusFrame,
  activityFrame,
  agentPermissionsFrame,
  chatListFrame,
  cliRuntimeFrame,
  illustrationSettingsFrame,
  mcpAuditFrame,
  modelsFrame,
  presentationFrame,
  promptWorkspaceFrame,
  resourceFrame,
  settingsFrame,
  usageFrame,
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
  diagnosticsMetrics: ['diagnostics', 'metrics'] as const,
  updateStatus: ['update-status'] as const,
  session: ['session'] as const,
  chats: ['chats'] as const,
  resourcePrevious: (kind: string, id: string, revision: number) =>
    ['resource-previous', kind, id, revision] as const,
  packagePresentation: (key: string) => ['package-presentation', key] as const,
  packagePresentationBatch: (chatId: string | undefined, signature: string) =>
    ['package-presentation-batch', chatId ?? '', signature] as const,
  illustrationGalleryPrefix: ['illustration-gallery'] as const,
  illustrationGallery: (filters: Record<string, string>) =>
    ['illustration-gallery', filters] as const,
  library: ['library'] as const,
  libraryOrganization: ['library-organization'] as const,
  // A live read may return a newer revision than the listing. Pinned openings use exact snapshots.
  contentRevision: (id: string, revision: number) => ['content-revision', id, revision] as const,
  contentSnapshot: (id: string, revision: number) => ['content-snapshot', id, revision] as const,
  narrativeGraphPrefix: ['narrative-graph'] as const,
  narrativeGraph: (contentId: string) => ['narrative-graph', contentId] as const,
  narrativeLedgerAllPrefix: ['narrative-ledger'] as const,
  narrativeLedgerPrefix: (chatId: string) => ['narrative-ledger', chatId] as const,
  narrativeLedger: (chatId: string, headRevision: string | null) =>
    ['narrative-ledger', chatId, headRevision ?? ''] as const,
  narrativeSourceEventsPrefix: (chatId: string) => ['narrative-source-events', chatId] as const,
  narrativeSourceEvents: (chatId: string, sourceId: string) =>
    ['narrative-source-events', chatId, sourceId] as const,
  narrativeFrame: (chatId: string) => ['narrative-frame', chatId] as const,
  workControls: (chatId: string) => ['work-controls', chatId] as const,
  workStatePrefix: (chatId: string) => ['work-state', chatId] as const,
  workState: (chatId: string, sourceId?: string | null) =>
    ['work-state', chatId, sourceId ?? ''] as const,
  narrativeEyesAllPrefix: ['narrative-eyes'] as const,
  narrativeEyesPrefix: (chatId: string) => ['narrative-eyes', chatId] as const,
  narrativeEyes: (chatId: string, entityId: string, anchorSourceId?: string | null) =>
    ['narrative-eyes', chatId, entityId, anchorSourceId ?? ''] as const,
  promptWorkspace: ['prompt-workspace'] as const,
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
  novelaiSubscription: ['novelai-subscription'] as const,
  agentPermissions: ['agent-permissions'] as const,
  mcpStatus: ['mcp-status'] as const,
  autoTranslationDefaults: ['auto-translation-defaults'] as const,
  chatGenerationDefaults: ['chat-generation-defaults'] as const,
  generationPolicy: ['generation-policy'] as const,
  userPreferences: ['user-preferences'] as const,
  inputSuggestionSettings: ['input-suggestion-settings'] as const,
  inputSuggestionStats: ['input-suggestion-stats'] as const,
  inputSuggestionAllPrefix: ['input-suggestion'] as const,
  inputSuggestionPrefix: (chatId: string) => ['input-suggestion', chatId] as const,
  inputSuggestion: (chatId: string, sourceId: string) =>
    ['input-suggestion', chatId, sourceId] as const,
  loreContextDefaults: ['lore-context-defaults'] as const,
  backups: ['backups'] as const,
  push: (clientId: string) => ['push', clientId] as const,
  codexRuntime: ['codex-runtime'] as const,
  agentCliUpdates: ['agent-cli-updates'] as const,
  jev: ['jev'] as const,
  providerTest: (id: string) => ['provider-test', id] as const,
  connectionCatalog: (id: string, revision: number, updatedAt: string) =>
    ['connection-catalog', id, revision, updatedAt] as const,
  usagePrefix: ['usage'] as const,
  usage: (from: string, to: string) => ['usage', from, to] as const,
  maintenance: ['maintenance'] as const,
  botDefaultsPrefix: ['bot-defaults'] as const,
  botDefaults: (botId: string) => ['bot-defaults', botId] as const,
  bookmarks: (chatId: string) => ['bookmarks', chatId] as const,
  chatOptionsPrefix: ['chat-options'] as const,
  chatOptions: (chatId: string) => ['chat-options', chatId] as const,
  assetGuidanceTargetsPrefix: ['asset-guidance-targets'] as const,
  assetGuidanceTargets: (chatId: string) => ['asset-guidance-targets', chatId] as const,
  chatVariables: (chatId: string) => ['chat-variables', chatId] as const,
  storyDetailPrefix: (chatId: string) => ['story-detail', chatId] as const,
  storyDetail: (chatId: string, scopeKey: string) => ['story-detail', chatId, scopeKey] as const,
  illustrationReferences: (chatId: string) => ['illustration-references', chatId] as const,
  illustrationDetail: (jobId: string, revision: string) =>
    ['illustration-detail', jobId, revision] as const,
  storyBoardPinsPrefix: ['story-board-pins'] as const,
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
  risuStartPreview: (identity: string, viewportKey: string) =>
    ['risu-start-preview', identity, viewportKey] as const,
  risuDraftStartPreview: (key: string) => ['risu-draft-preview', key] as const,
  risuOnboardingFabPrefix: (chatId: string) => ['risu-onboarding-fab', chatId] as const,
  risuOnboardingFab: (chatId: string, refreshKey: string) =>
    ['risu-onboarding-fab', chatId, refreshKey] as const,
  risuInteractions: (chatId: string) => ['risu-interactions', chatId] as const,
  activityAcknowledgements: (chatId: string) => ['activity-acknowledgements', chatId] as const,
  chatActivities: (chatId: string) => ['chat-activities', chatId] as const,
  activityNotificationDetail: (kind: string, runId: string) =>
    ['activity-notification-detail', kind, runId] as const,
  sceneDeletionImpact: (chatId: string, sourceId: string) =>
    ['scene-deletion-impact', chatId, sourceId] as const,
  acpStatus: ['acp-status'] as const,
  acpStatusQuota: ['acp-status', 'quota'] as const,
  acpSessionsPrefix: ['acp-sessions'] as const,
  acpSessions: (scopeKey: string) => ['acp-sessions', scopeKey] as const,
  record: (path: string, revision: number | string) => ['record', path, revision] as const,
} as const;

const FOCUS_COALESCE_MS = 250;
const chatTitleKind = /^chat\.title\.(?:manual|generated)$/u;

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
      refetchOnWindowFocus: () => liveStream().state() !== 'open',
    },
  },
});

// Hidden tabs receive invalidations without refetching, even with an open stream.
export const refetchInvalidatedOnFocus = (query: Pick<Query, 'state'>) =>
  query.state.isInvalidated || liveStream().state() !== 'open';

registerEndpointInvalidator((invalidates) => {
  const providerSettings = invalidates.includes('provider-settings');
  if (providerSettings || invalidates.includes('library')) {
    void appQueryClient.invalidateQueries({ queryKey: queryKeys.library });
    void appQueryClient.invalidateQueries({ queryKey: queryKeys.libraryOrganization });
    void appQueryClient.invalidateQueries({ queryKey: queryKeys.narrativeGraphPrefix });
    void appQueryClient.invalidateQueries({ queryKey: queryKeys.requestPreviewPrefix });
    void appQueryClient.invalidateQueries({ queryKey: queryKeys.assetGuidanceTargetsPrefix });
  }
  if (providerSettings || invalidates.includes('prompt-workspace')) {
    void appQueryClient.invalidateQueries({ queryKey: queryKeys.promptWorkspace });
  }
});

export function useLiveStreamDown(): boolean {
  return useSyncExternalStore(
    (onStoreChange) => liveStream().watchState(onStoreChange),
    () => liveStream().state() === 'down',
    () => false
  );
}

function createInvalidationQueue(
  coalesceMs: number,
  spacingMs: number,
  dispatch: (key: readonly unknown[]) => void
) {
  const pending = new Map<string, readonly unknown[]>();
  let burstTimer: ReturnType<typeof setTimeout> | undefined;
  const cooldowns = new Map<string, { nextAt: number; timer?: ReturnType<typeof setTimeout> }>();

  function flush() {
    burstTimer = undefined;
    const keys = [...pending.values()];
    pending.clear();
    for (const key of keys) dispatch(key);
  }

  function enqueue(key: readonly unknown[], spaced: boolean) {
    const id = JSON.stringify(key);
    // The queued fetch will see every change up to dispatch. Only a change
    // arriving after that boundary can require a trailing read.
    if (pending.has(id)) return;
    const slot = cooldowns.get(id);
    if (spaced || slot) {
      const now = Date.now();
      if (spaced && slot && slot.nextAt > now) {
        slot.timer ??= setTimeout(() => enqueue(key, false), slot.nextAt - now);
        return;
      }
      // An immediate storage notification also covers a waiting SSE refresh.
      clearTimeout(slot?.timer);
      cooldowns.set(id, { nextAt: now + spacingMs });
    }
    if (coalesceMs <= 0) {
      dispatch(key);
      return;
    }
    pending.set(id, key);
    burstTimer ??= setTimeout(flush, coalesceMs);
  }

  return {
    invalidate: (key: readonly unknown[]) => enqueue(key, false),
    throttle: (key: readonly unknown[]) => enqueue(key, true),
    clear() {
      clearTimeout(burstTimer);
      burstTimer = undefined;
      pending.clear();
      for (const slot of cooldowns.values()) clearTimeout(slot.timer);
      cooldowns.clear();
    },
  };
}

const DEFAULT_SSE_COALESCE_MS = 50;

type BridgeEnvironment = {
  stream: Pick<LiveStream, 'subscribe' | 'state'>;
  hidden: () => boolean;
  target: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  spacingMs?: number;
  coalesceMs?: number;
};

export function attachSseInvalidationBridge(
  queryClient: QueryClient,
  env: BridgeEnvironment
): () => void {
  const coalesceMs = env.coalesceMs ?? (env.spacingMs === 0 ? 0 : DEFAULT_SSE_COALESCE_MS);
  const refetchType = () => (env.hidden() ? ('none' as const) : ('active' as const));
  let disposed = false;
  const trailingPending = new Map<string, readonly unknown[]>();

  const invalidateNow = (queryKey: readonly unknown[], exact = false) => {
    if (disposed) return;
    const matching = queryClient
      .getQueryCache()
      .findAll({ queryKey, ...(exact ? { exact: true } : {}) });
    for (const query of matching) {
      if (query.state.fetchStatus === 'fetching') {
        trailingPending.set(query.queryHash, query.queryKey);
      }
    }
    void queryClient.invalidateQueries(
      { queryKey, ...(exact ? { exact: true } : {}), refetchType: refetchType() },
      { cancelRefetch: false }
    );
  };

  const { invalidate, throttle, clear } = createInvalidationQueue(
    coalesceMs,
    env.spacingMs ?? helperRefreshSpacing,
    invalidateNow
  );

  const unsubscribeCache = queryClient.getQueryCache().subscribe((event) => {
    if (disposed) return;
    const hash = event.query.queryHash;
    if (event.type === 'removed') {
      trailingPending.delete(hash);
      return;
    }
    if (event.type === 'updated' && event.query.state.fetchStatus !== 'fetching') {
      const pendingKey = trailingPending.get(hash);
      if (!pendingKey) return;
      trailingPending.delete(hash);
      queueMicrotask(() => {
        invalidateNow(pendingKey, true);
      });
    }
  });

  const handleSignal = (signal: LiveSignal) => {
    if (signal === 'visible') {
      if (env.stream.state() !== 'open') {
        void queryClient.invalidateQueries({ refetchType: 'none' });
      }
      return;
    }
    if (signal === 'resync') {
      clear();
      for (const query of queryClient.getQueryCache().getAll()) {
        if (query.state.fetchStatus === 'fetching') {
          trailingPending.set(query.queryHash, query.queryKey);
        }
      }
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
        throttle(queryKeys.acpSessionsPrefix);
    }
    if (resourceFrame(signal)) {
      invalidate(queryKeys.library);
      invalidate(queryKeys.libraryOrganization);
      invalidate(queryKeys.narrativeGraphPrefix);
      invalidate(queryKeys.promptPresetPrefix);
      invalidate(queryKeys.archivedContentsPrefix);
      invalidate(queryKeys.storyBoardPinsPrefix);
      throttle(queryKeys.requestPreviewPrefix);
      throttle(queryKeys.chatOptionsPrefix);
      throttle(queryKeys.assetGuidanceTargetsPrefix);
    }
    if (modelsFrame(signal)) {
      invalidate(queryKeys.promptWorkspace);
      invalidate(queryKeys.library);
      throttle(queryKeys.requestPreviewPrefix);
    }
    if (promptWorkspaceFrame(signal)) {
      invalidate(queryKeys.promptWorkspace);
      invalidate(queryKeys.generationPolicy);
      invalidate(queryKeys.library);
      throttle(queryKeys.requestPreviewPrefix);
      throttle(queryKeys.chatOptionsPrefix);
      throttle(queryKeys.assetGuidanceTargetsPrefix);
    }
    if (presentationFrame('themes')(signal)) invalidate(queryKeys.themes);
    if (presentationFrame('fonts')(signal)) invalidate(queryKeys.fonts);
    if (presentationFrame('illustration-presets')(signal))
      invalidate(queryKeys.illustrationPresets);
    if (illustrationSettingsFrame(signal)) {
      invalidate(queryKeys.illustrationSettings);
      invalidate(queryKeys.novelaiSubscription);
    }
    if (settingsFrame(signal)) {
      invalidate(queryKeys.botDefaultsPrefix);
      invalidate(queryKeys.chatGenerationDefaults);
      invalidate(queryKeys.autoTranslationDefaults);
      invalidate(queryKeys.generationPolicy);
      invalidate(queryKeys.userPreferences);
      invalidate(queryKeys.inputSuggestionSettings);
      invalidate(queryKeys.loreContextDefaults);
      invalidate(queryKeys.storyBoardPinsPrefix);
      throttle(queryKeys.requestPreviewPrefix);
    }
    if (acpStatusFrame(signal)) invalidate(queryKeys.acpStatus);
    if (cliRuntimeFrame(signal)) {
      invalidate(queryKeys.agentCliUpdates);
      invalidate(queryKeys.acpStatus);
      invalidate(queryKeys.codexRuntime);
    }
    if (agentPermissionsFrame(signal)) invalidate(queryKeys.agentPermissions);
    if (usageFrame(signal)) invalidate(queryKeys.usagePrefix);
    if (mcpAuditFrame(signal)) throttle(queryKeys.mcpStatus);
    if (activityFrame(signal)) invalidate(queryKeys.activityFeed);
    if (acpSessionsFrame(signal)) throttle(queryKeys.acpSessionsPrefix);
    if (signal.event === 'chats' && signal.chatId === null && signal.kind === 'chat.updated') {
      // A stream switch skipped one or more chat events. Their chat IDs are unknown.
      invalidate(queryKeys.chatOptionsPrefix);
      invalidate(queryKeys.narrativeLedgerAllPrefix);
      invalidate(queryKeys.inputSuggestionAllPrefix);
    }
    if (signal.event === 'chats' && signal.chatId) {
      if (signal.kind.startsWith('context.')) {
        invalidate(queryKeys.workStatePrefix(signal.chatId));
        if (signal.kind === 'context.notes.updated')
          invalidate(queryKeys.storyDetailPrefix(signal.chatId));
      }
      if (signal.kind === 'options.updated') {
        invalidate(queryKeys.chatOptions(signal.chatId));
        invalidate(queryKeys.assetGuidanceTargets(signal.chatId));
      }
      if (signal.kind === 'chat.variables.changed')
        invalidate(queryKeys.chatVariables(signal.chatId));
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
      if (
        signal.kind === 'input.suggestion.updated' ||
        signal.kind === 'source.edited' ||
        signal.kind === 'source.deleted'
      )
        invalidate(queryKeys.inputSuggestionPrefix(signal.chatId));
      if (signal.kind === 'work-controls.updated') {
        invalidate(queryKeys.workControls(signal.chatId));
        invalidate(queryKeys.workStatePrefix(signal.chatId));
        throttle(queryKeys.requestPreviewPrefix);
      }
      if (signal.kind === 'narrative.frame.updated') {
        invalidate(queryKeys.narrativeFrame(signal.chatId));
        invalidate(queryKeys.narrativeEyesPrefix(signal.chatId));
        throttle(queryKeys.requestPreviewPrefix);
      }
      if (
        signal.kind === 'narrative.ledger.updated' ||
        signal.kind === 'profile.updated' ||
        signal.kind === 'source.deleted' ||
        signal.kind === 'source.edited' ||
        signal.kind === 'chat.branch-switched' ||
        signal.kind === 'chat.branch-rewound' ||
        signal.kind === 'run.completed'
      ) {
        invalidate(queryKeys.narrativeLedgerPrefix(signal.chatId));
        invalidate(queryKeys.narrativeSourceEventsPrefix(signal.chatId));
        invalidate(queryKeys.narrativeEyesPrefix(signal.chatId));
        if (signal.kind === 'narrative.ledger.updated' || signal.kind === 'profile.updated') {
          throttle(queryKeys.requestPreviewPrefix);
        }
      }
      if (
        signal.kind === 'profile.updated' ||
        signal.kind === 'chat.branch-switched' ||
        signal.kind === 'chat.branch-rewound' ||
        signal.kind === 'source.deleted' ||
        signal.kind === 'source.updated' ||
        signal.kind === 'run.completed'
      ) {
        invalidate(queryKeys.narrativeFrame(signal.chatId));
        invalidate(queryKeys.workStatePrefix(signal.chatId));
      }
      if (
        signal.kind === 'profile.updated' ||
        signal.kind === 'chat.branch-switched' ||
        signal.kind === 'chat.branch-rewound' ||
        signal.kind === 'source.deleted' ||
        signal.kind === 'source.updated' ||
        signal.kind === 'run.queued' ||
        signal.kind === 'run.running' ||
        signal.kind === 'run.started' ||
        signal.kind === 'run.completed' ||
        signal.kind === 'run.cancelled' ||
        signal.kind === 'run.failed' ||
        signal.kind === 'run.partial' ||
        signal.kind === 'run.interrupted'
      ) {
        invalidate(queryKeys.workControls(signal.chatId));
      }
    }
  };

  const unsubscribe = env.stream.subscribe(() => true, handleSignal);
  const onStorage = (event: StorageEvent) => {
    if (event.key !== libraryChangedKey) return;
    invalidate(queryKeys.library);
    invalidate(queryKeys.promptWorkspace);
    invalidate(queryKeys.narrativeGraphPrefix);
    invalidate(queryKeys.narrativeEyesAllPrefix);
    invalidate(queryKeys.storyBoardPinsPrefix);
    invalidate(queryKeys.requestPreviewPrefix);
  };
  const onResourceSaved = () => {
    invalidate(queryKeys.library);
    invalidate(queryKeys.narrativeGraphPrefix);
    invalidate(queryKeys.narrativeEyesAllPrefix);
    invalidate(queryKeys.storyBoardPinsPrefix);
    throttle(queryKeys.requestPreviewPrefix);
  };

  env.target.addEventListener('storage', onStorage);
  env.target.addEventListener('uimori-resource-saved', onResourceSaved);

  return () => {
    disposed = true;
    clear();
    trailingPending.clear();
    unsubscribeCache();
    unsubscribe();
    env.target.removeEventListener('storage', onStorage);
    env.target.removeEventListener('uimori-resource-saved', onResourceSaved);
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
