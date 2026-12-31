type AcpChatScope = { kind: 'chat'; chatId: string };
export type AcpScope = AcpChatScope | { kind: 'library'; libraryTab: string };

// HTTP and acp_sessions JSON retain the historical workId key for the library tab.
export type AcpScopeWire = AcpChatScope | { kind: 'library'; workId: string };

export function acpScopeFromWire(scope: AcpScopeWire): AcpScope {
  return scope.kind === 'chat'
    ? scope
    : { kind: 'library', libraryTab: scope.workId.replace(/^library:/u, '') };
}

export function acpScopeToWire(scope: AcpScope): AcpScopeWire {
  return scope.kind === 'chat' ? scope : { kind: 'library', workId: scope.libraryTab };
}

export function acpScopeKey(scope: AcpScope): string {
  return scope.kind === 'chat' ? `chat:${scope.chatId}` : `library:${scope.libraryTab}`;
}

export type AcpConnectionState = 'idle' | 'running' | 'login_required' | 'missing' | 'error';

export type AcpConfigChoice = {
  value: string;
  name: string;
  description?: string;
  secondary?: boolean;
};

export type AcpConfigOption = {
  id: string;
  name: string;
  category?: string;
  currentValue: string;
  options: AcpConfigChoice[];
};

export const ACP_THOUGHT_ORDER = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

const ACP_THOUGHT_LABELS: Record<string, string> = {
  default: '기본',
  none: '없음',
  minimal: '최소',
  low: '낮음',
  medium: '중간',
  high: '높음',
  xhigh: '매우 높음',
  extra: '매우 높음',
  max: '최대',
};

export function formatAcpThoughtLabel(value: string, fallback?: string): string {
  return ACP_THOUGHT_LABELS[value.trim().toLowerCase()] ?? fallback ?? value;
}

export function acpThoughtOption(options: AcpConfigOption[], modelId: string | null) {
  if (modelId) {
    const exact = options.find((option) => option.id === `thought_level:${modelId}`);
    if (exact) return exact;
    if (options.some((option) => option.id.startsWith('thought_level:'))) {
      return undefined;
    }
  }
  return options.find(
    (option) =>
      option.id === 'thought_level' ||
      (option.category === 'thought_level' && !option.id.startsWith('thought_level:'))
  );
}

export type AcpQuotaBucket = {
  id: string;
  name: string;
  window: string;
  remainingFraction: number;
  resetTime: string | null;
};

export type AcpQuotaGroup = {
  name: string;
  description: string | null;
  buckets: AcpQuotaBucket[];
};

export type AcpQuotaSnapshot = {
  groups: AcpQuotaGroup[];
  credits: { remaining: number } | null;
  checkedAt: string;
};

export type AcpStatus = {
  state: AcpConnectionState;
  executable: string;
  version: string | null;
  accountTier: string | null;
  idleShutdownMs: number;
  activeSessions: number;
  configOptions: AcpConfigOption[];
  loginCommand: string;
  customInstructions: string;
  quota?: AcpQuotaSnapshot | null;
  modelsPending?: boolean;
  quotaPending?: boolean;
  error: string | null;
};

export type AcpSession = {
  id: string;
  scopeKey: string;
  chatId: string | null;
  scope: AcpScopeWire;
  title: string;
  modelId: string | null;
  thoughtLevel: string | null;
  createdAt: string;
  updatedAt: string;
};

export type AcpSessionSummary = AcpSession & {
  chatTitle?: string;
  running: boolean;
  pendingPermissions: number;
};

export type AcpImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

export type AcpImageAttachment = {
  mimeType: AcpImageMimeType;
  data: string;
  name?: string;
};

export type AcpGeneratedImage = {
  id: string;
  url: string;
  caption?: string;
  targetLabel?: string;
  width?: number;
  height?: number;
};

export type AcpEditorPayload = {
  targetId: string | null;
  revision: number | null;
  title: string;
  kind: 'content' | 'prompt-preset' | 'prompt-workspace' | 'theme' | 'illustration-preset';
  source?: 'saved' | 'unsaved';
  location?: {
    path: string;
    label?: string;
  };
  focus?: unknown;
  model?: unknown;
};

export type AcpSelectionPayload = {
  sourceId: string;
  sourceHash: string;
  text: string;
};

export const ACP_SELECTION_PAGE_CHARS = 32_000;

export type AcpTurnContext = {
  sessionId?: string;
  activeChatId?: string;
  editor?: AcpEditorPayload;
  selection?: AcpSelectionPayload;
};

export type AcpToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'rejected';

export type AcpPlanEntryStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled';

export type AcpPlanEntry = {
  content: string;
  status: AcpPlanEntryStatus;
  priority?: string;
};

export type AcpPermissionRisk = 'delete' | 'paid';

export type AcpToolCallState = {
  toolCallId: string;
  name: string;
  title: string;
  status: AcpToolCallStatus;
  summary?: string;
  error?: string;
  risk?: AcpPermissionRisk;
};

export type AcpPermissionRequest = {
  requestId: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  action?: string;
  risk: AcpPermissionRisk;
  title: string;
  summary: string;
  createdAt: string;
};

export type AcpUsageState = {
  used: number;
  size: number;
};

export type AcpMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  thought?: string;
  images?: AcpImageAttachment[];
  generatedImages?: AcpGeneratedImage[];
  toolCalls?: AcpToolCallState[];
  plan?: AcpPlanEntry[];
  stopReason?: string | null;
  error?: string | null;
  createdAt: string;
};

export type AcpSessionDetail = {
  session: AcpSession;
  messages: AcpMessage[];
  running: boolean;
  pendingPermissions: AcpPermissionRequest[];
  configOptions: AcpConfigOption[];
  usage: AcpUsageState | null;
  loadedFromAcp: boolean;
};

export type AcpStreamEvent =
  | { type: 'snapshot'; detail: AcpSessionDetail }
  | { type: 'turn.started'; message: AcpMessage }
  | { type: 'message.delta'; text: string }
  | { type: 'thought.delta'; text: string }
  | { type: 'tool.update'; toolCall: AcpToolCallState }
  | { type: 'plan.updated'; entries: AcpPlanEntry[] }
  | { type: 'image.added'; image: AcpGeneratedImage }
  | { type: 'permission.requested'; permission: AcpPermissionRequest }
  | { type: 'permission.resolved'; requestId: string; decision: 'allow' | 'deny' }
  | { type: 'usage.updated'; usage: AcpUsageState }
  | { type: 'config.updated'; configOptions: AcpConfigOption[] }
  | { type: 'session.updated'; session: AcpSession }
  | { type: 'turn.finished'; message: AcpMessage; stopReason: string | null }
  | { type: 'turn.failed'; error: string };
