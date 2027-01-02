import {
  ACP_SELECTION_PAGE_CHARS,
  acpScopeFromWire,
  acpScopeKey,
  acpScopeToWire,
  type AcpConfigOption,
  type AcpEditorPayload,
  type AcpMessage,
  type AcpPermissionRequest,
  type AcpPlanEntry,
  type AcpPlanEntryStatus,
  type AcpSelectionPayload,
  type AcpSession,
  type AcpSessionDetail,
  type AcpSessionSummary,
  type AcpStreamEvent,
  type AcpToolCallState,
  type AcpUsageState,
} from '../../core/acp.js';
import { textPageEnd } from '../../core/text-pages.js';
import { AppError } from '../app-errors.js';
import type { Store } from '../store.js';
import type { AcpPaths } from './acp-environment.js';
import type { AcpQuotaProbeResult } from './acp-quota.js';
import type { AcpModelsProbeResult } from './agy-models.js';
import type { AcpPermissionWireParams } from './permission-gate.js';

const CONTEXT_HEADER_START = '[UIMORI_CONTEXT]';
const CONTEXT_HEADER_END = '[/UIMORI_CONTEXT]';
const ACP_CUSTOM_INSTRUCTIONS_KEY = 'acp:custom-instructions';

export const UIMORI_ACP_SYSTEM_PROMPT = [
  'Uimori의 창작·편집 도우미입니다. 기본 응답은 자연스러운 한국어이며, 사용자의 의도와 작품의 결에 맞춰 자유롭게 접근하세요.',
  '[UIMORI_CONTEXT]는 현재 열려 있는 자료와 선택 범위입니다. 앱 자료는 mcp_uimori_* 도구로 조회·편집하고, 필요하면 웹 검색과 나노바나나 이미지 생성(invoke_subagent(TypeName="image-generator") → image_studio)을 활용하세요.',
  '긴 도구 출력(.system_generated/steps/*/output.txt) 분석·비교·통계·정규식 작업에는 격리된 script_run 도구(Node.js/TypeScript 샌드박스)와 세션 scratch 작업 공간(read_file/write_file/edit_file)을, 병렬 조사·검토에는 invoke_subagent를 자유롭게 활용하세요.',
].join('\n');

export type AcpRuntimeOptions = {
  executable?: string;
  resolveExecutable?: () => string;
  args?: string[];
  homeDir?: string;
  workDir?: string;
  idleShutdownMs?: number;
  testMode?: boolean;
  quotaProbe?: (executable: string, paths: AcpPaths) => Promise<AcpQuotaProbeResult>;
  modelsProbe?: (executable: string, paths: AcpPaths) => Promise<AcpModelsProbeResult>;
  processPerSessionProbe?: (executable: string) => Promise<boolean>;
  maxIdleRemoteSessions?: number;
  getInternalMcpUrl: () => string | null;
  internalMcpToken: string;
  onSessionsChanged?: () => void;
  signal?: AbortSignal;
};

export type PendingPermissionEntry = {
  request: AcpPermissionRequest;
  options: AcpPermissionWireParams['options'];
  resolve: (decision: 'allow' | 'deny') => void;
};

export type LiveTurnState = {
  cancelled?: boolean;
  assistantMessage: AcpMessage;
  editor?: AcpEditorPayload;
  selection?: AcpSelectionPayload;
};

export type SessionMemory = {
  chatId: string | null;
  messages: AcpMessage[];
  historyState: 'unloaded' | 'loaded' | 'failed';
  needsConfig: boolean;
  configuring: boolean;
  usage: AcpUsageState | null;
  configOptions: AcpConfigOption[];
  startingTurn: { cancelled: boolean } | null;
  liveTurn: LiveTurnState | null;
  pendingPermissions: Map<string, PendingPermissionEntry>;
  subscribers: Set<(event: AcpStreamEvent) => void>;
  bridgeIds: Set<string>;
};

export type SessionRow = {
  id: string;
  scope_key: string;
  chat_id: string | null;
  scope: string;
  title: string;
  model_id: string | null;
  thought_level: string | null;
  created_at: string;
  updated_at: string;
};

export function rowToSession(row: SessionRow): AcpSession {
  const scope = acpScopeFromWire(JSON.parse(row.scope));
  return {
    id: row.id,
    scopeKey: acpScopeKey(scope),
    chatId: row.chat_id,
    scope: acpScopeToWire(scope),
    title: row.title,
    modelId: row.model_id,
    thoughtLevel: row.thought_level,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function normalizeConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const result: AcpConfigOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== 'string' || typeof obj.name !== 'string') continue;
    const optionsRaw = Array.isArray(obj.options) ? obj.options : [];
    const options: AcpConfigOption['options'] = [];
    for (const opt of optionsRaw) {
      if (!opt || typeof opt !== 'object' || Array.isArray(opt)) continue;
      const optObj = opt as Record<string, unknown>;
      if (typeof optObj.value !== 'string' || typeof optObj.name !== 'string') continue;
      options.push({
        value: optObj.value,
        name: optObj.name,
        ...(typeof optObj.description === 'string' ? { description: optObj.description } : {}),
      });
    }
    result.push({
      id: obj.id,
      name: obj.name,
      ...(typeof obj.category === 'string' ? { category: obj.category } : {}),
      currentValue:
        typeof obj.currentValue === 'string' ? obj.currentValue : (options[0]?.value ?? ''),
      options,
    });
  }
  return result;
}

export function stripContextHeader(text: string): string {
  const start = text.indexOf(CONTEXT_HEADER_START);
  const end = text.indexOf(CONTEXT_HEADER_END);
  if (start === 0 && end > start) {
    return text.slice(end + CONTEXT_HEADER_END.length).replace(/^\r?\n\r?\n?/u, '');
  }
  return text;
}

export function extractTextChunk(update: Record<string, unknown>): string {
  const content =
    update.content && typeof update.content === 'object' && !Array.isArray(update.content)
      ? (update.content as Record<string, unknown>)
      : undefined;
  if (typeof content?.text === 'string') return content.text;
  if (typeof update.text === 'string') return update.text;
  return '';
}

export function mapToolStatus(raw: unknown): AcpToolCallState['status'] {
  if (raw === 'in_progress' || raw === 'running') return 'in_progress';
  if (raw === 'completed' || raw === 'succeeded') return 'completed';
  if (raw === 'failed' || raw === 'error') return 'failed';
  if (raw === 'rejected' || raw === 'cancelled' || raw === 'denied') return 'rejected';
  return 'pending';
}

function mapPlanStatus(raw: unknown): AcpPlanEntryStatus {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'in_progress' || value === 'running') return 'in_progress';
  if (value === 'completed' || value === 'done' || value === 'succeeded') return 'completed';
  if (value === 'cancelled' || value === 'canceled' || value === 'skipped' || value === 'failed') {
    return 'cancelled';
  }
  return 'pending';
}

export function normalizePlanEntries(raw: unknown): AcpPlanEntry[] {
  if (!Array.isArray(raw)) return [];
  const result: AcpPlanEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const content =
      typeof obj.content === 'string'
        ? obj.content.trim()
        : typeof obj.title === 'string'
          ? obj.title.trim()
          : '';
    if (!content) continue;
    result.push({
      content: content.slice(0, 300),
      status: mapPlanStatus(obj.status),
      ...(typeof obj.priority === 'string' && obj.priority.trim()
        ? { priority: obj.priority.trim() }
        : {}),
    });
    if (result.length >= 32) break;
  }
  return result;
}

export function readAcpSessionRow(store: Store, id: string): SessionRow | undefined {
  return store.db.prepare('SELECT * FROM acp_sessions WHERE id=?').get(id) as
    | SessionRow
    | undefined;
}

export function requireAcpSessionRow(store: Store, id: string): SessionRow {
  const row = readAcpSessionRow(store, id);
  if (!row) throw new AppError(404, 'ACP_SESSION_NOT_FOUND');
  return row;
}

export function readAcpCustomInstructions(store: Store): string {
  const row = store.db
    .prepare('SELECT value FROM app_metadata WHERE key=?')
    .get(ACP_CUSTOM_INSTRUCTIONS_KEY) as { value?: unknown } | undefined;
  return typeof row?.value === 'string' ? row.value : '';
}

export function saveAcpCustomInstructions(
  store: Store,
  instructions: string
): { instructions: string } {
  const normalized = instructions.replaceAll('\r\n', '\n').trim();
  if (!normalized) {
    store.db.prepare('DELETE FROM app_metadata WHERE key=?').run(ACP_CUSTOM_INSTRUCTIONS_KEY);
  } else {
    store.db
      .prepare(
        'INSERT INTO app_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
      )
      .run(ACP_CUSTOM_INSTRUCTIONS_KEY, normalized);
  }
  store.invalidated('acp-status');
  return { instructions: normalized };
}

export function buildAcpSystemPromptAppend(store: Store, base = UIMORI_ACP_SYSTEM_PROMPT): string {
  const custom = readAcpCustomInstructions(store).trim();
  if (!custom) return base;
  return `${base}\n\n[사용자 도우미 지침]\n${custom}`;
}

export function buildAcpMcpServers(
  url: string | null,
  internalMcpToken: string,
  bridgeId?: string
): Record<string, unknown>[] {
  if (!url) return [];
  return [
    {
      type: 'http',
      name: 'uimori',
      url,
      headers: [
        { name: 'Authorization', value: `Bearer ${internalMcpToken}` },
        ...(bridgeId ? [{ name: 'X-Uimori-Acp-Bridge', value: bridgeId }] : []),
      ],
    },
  ];
}

export function buildAcpSessionMeta(
  mcpServers: Record<string, unknown>[],
  systemPromptAppend: string
): Record<string, unknown> {
  return {
    antigravity: {
      ...(mcpServers.length ? { eagerMcpServers: ['uimori'] } : {}),
      systemPrompt: {
        append: systemPromptAppend,
      },
    },
  };
}

export function buildAcpSessionDetail(
  row: SessionRow,
  memory: SessionMemory,
  fallbackConfigOptions: AcpConfigOption[]
): AcpSessionDetail {
  const messages = memory.liveTurn
    ? [...memory.messages, memory.liveTurn.assistantMessage]
    : [...memory.messages];
  return {
    session: rowToSession(row),
    messages,
    running: Boolean(memory.liveTurn),
    pendingPermissions: [...memory.pendingPermissions.values()].map((entry) => entry.request),
    configOptions: memory.configOptions.length ? memory.configOptions : fallbackConfigOptions,
    usage: memory.usage,
    loadedFromAcp: memory.historyState === 'loaded',
  };
}

export function listAcpSessionSummaries(
  store: Store,
  sessions: ReadonlyMap<string, SessionMemory>,
  input: { kind: 'library' | 'all' } | { kind: 'chat'; chatId: string }
): AcpSessionSummary[] {
  let rows: SessionRow[];
  if (input.kind === 'chat') {
    store.chat(input.chatId);
    rows = store.db
      .prepare('SELECT * FROM acp_sessions WHERE chat_id=? ORDER BY updated_at DESC, id DESC')
      .all(input.chatId) as SessionRow[];
  } else if (input.kind === 'library') {
    rows = store.db
      .prepare('SELECT * FROM acp_sessions WHERE chat_id IS NULL ORDER BY updated_at DESC, id DESC')
      .all() as SessionRow[];
  } else {
    rows = store.db
      .prepare('SELECT * FROM acp_sessions ORDER BY updated_at DESC, id DESC')
      .all() as SessionRow[];
  }
  const chatTitles = new Map<string, string>();
  for (const row of rows) {
    if (row.chat_id && !chatTitles.has(row.chat_id)) {
      try {
        chatTitles.set(row.chat_id, store.chat(row.chat_id).title);
      } catch {
        // ignore
      }
    }
  }
  return rows.map((row) => {
    const session = rowToSession(row);
    const memory = sessions.get(row.id);
    return {
      ...session,
      ...(row.chat_id && chatTitles.has(row.chat_id)
        ? { chatTitle: chatTitles.get(row.chat_id) }
        : {}),
      running: Boolean(memory?.liveTurn),
      pendingPermissions: memory?.pendingPermissions.size ?? 0,
    };
  });
}

export function buildAcpContextHeader(
  store: Store,
  row: SessionRow,
  selection?: AcpSelectionPayload,
  editor?: AcpEditorPayload
): string {
  const lines: string[] = [];
  if (row.chat_id) {
    try {
      const chat = store.chat(row.chat_id);
      const history = store.historyMeta(chat.headRevision);
      lines.push(`scope: chat`);
      lines.push(`chatId: ${chat.id}`);
      lines.push(`chatTitle: ${chat.title}`);
      lines.push(`headRevision: ${chat.headRevision ?? 'null'}`);
      lines.push(`settingsRevision: ${chat.settingsRevision}`);
      lines.push(`sceneCount: ${history.length}`);
      const latest = history.at(-1);
      if (latest) {
        lines.push(`latestSourceId: ${latest.revision}`);
        // history() only included a hash when the latest text differed from its original.
        const original = store.stmt('SELECT hash FROM sources WHERE id=?').get(latest.revision);
        if (latest.contentHash !== original?.hash)
          lines.push(`latestSourceHash: ${latest.contentHash}`);
      }
    } catch {
      lines.push(`scope: chat`, `chatId: ${row.chat_id}`);
    }
  } else {
    lines.push(`scope: library`);
  }
  if (selection) {
    lines.push(`selectedSourceId: ${selection.sourceId}`);
    lines.push(`selectedSourceHash: ${selection.sourceHash}`);
    const end = textPageEnd(selection.text, 0, ACP_SELECTION_PAGE_CHARS);
    const excerpt = JSON.stringify(selection.text.slice(0, end)).replaceAll(
      CONTEXT_HEADER_END,
      '[\\/UIMORI_CONTEXT]'
    );
    lines.push(`selectedText: ${excerpt}`);
    if (end < selection.text.length)
      lines.push(
        `selectionTruncated: ${end}/${selection.text.length} UTF-16 units. More available this turn via resource_read(source="selection", textOffset=${end}). Use nextOffset as textOffset for further pages.`
      );
  }
  if (editor) {
    lines.push(`editorKind: ${editor.kind}`);
    if (editor.kind === 'content') {
      let contentKind: string | undefined;
      if (editor.model && typeof editor.model === 'object' && 'kind' in editor.model) {
        const rawKind = (editor.model as { kind?: unknown }).kind;
        if (typeof rawKind === 'string') contentKind = rawKind;
      }
      if (!contentKind && editor.targetId) {
        try {
          contentKind = store.product.stored('content', editor.targetId).kind;
        } catch {
          // ignore missing content
        }
      }
      if (contentKind) lines.push(`editorContentKind: ${contentKind}`);
    }
    lines.push(`editorTitle: ${editor.title}`);
    lines.push(`editorSource: ${editor.source ?? 'saved'}`);
    if (editor.targetId) lines.push(`editorTargetId: ${editor.targetId}`);
    if (editor.revision !== null) lines.push(`editorRevision: ${editor.revision}`);
    if (editor.location?.path) lines.push(`editorPath: ${editor.location.path}`);
    if (editor.focus && typeof editor.focus === 'object' && !Array.isArray(editor.focus)) {
      const focus = editor.focus as Record<string, unknown>;
      if (typeof focus.section === 'string' && focus.section) {
        lines.push(`editorFocusSection: ${focus.section}`);
      }
      const item = focus.item as { index?: unknown; label?: unknown } | undefined;
      if (typeof item?.label === 'string' && item.label) {
        lines.push(
          typeof item.index === 'number'
            ? `editorFocusItem: #${item.index} ${item.label}`
            : `editorFocusItem: ${item.label}`
        );
      }
      const field = focus.field as
        | { label?: unknown; field?: unknown; item?: unknown; language?: unknown }
        | undefined;
      if (typeof field?.label === 'string' && field.label) {
        const fieldMeta = [
          typeof field.field === 'string' && field.field ? `key=${field.field}` : '',
          typeof field.item === 'number' ? `item=${field.item}` : '',
          typeof field.language === 'string' && field.language ? `lang=${field.language}` : '',
        ]
          .filter(Boolean)
          .join(', ');
        lines.push(
          fieldMeta
            ? `editorFocusField: ${field.label} (${fieldMeta})`
            : `editorFocusField: ${field.label}`
        );
      }
      const selection = focus.selection as
        | { from?: unknown; to?: unknown; text?: unknown; truncated?: unknown }
        | undefined;
      if (typeof selection?.text === 'string' && selection.text) {
        const range =
          typeof selection.from === 'number' && typeof selection.to === 'number'
            ? ` (${selection.from}..${selection.to}${selection.truncated ? ', truncated' : ''})`
            : '';
        lines.push(`editorFocusSelection${range}: ${JSON.stringify(selection.text.slice(0, 600))}`);
      }
    }
    if (editor.source === 'unsaved') {
      lines.push(
        'editorDraftNote: 열려 있는 미저장 편집 초안은 resource_read(source="editor")로 읽을 수 있습니다.'
      );
    } else if (editor.targetId) {
      lines.push(
        `editorReadHint: 열려 있는 저장 자료는 resource_read(kind="${editor.kind}", id="${editor.targetId}")로 바로 읽을 수 있습니다.`
      );
    }
  }
  return `${CONTEXT_HEADER_START}\n${lines.join('\n')}\n${CONTEXT_HEADER_END}\n\n`;
}
