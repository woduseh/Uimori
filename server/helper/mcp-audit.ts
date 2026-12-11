export type McpAuditEntry = {
  id: number;
  at: string;
  tool: string;
  action: string | null;
  targetId: string | null;
  readOnly: boolean;
  ok: boolean;
  errorCode: string | null;
  elapsedMs: number;
};

const MAX_AUDIT_ENTRIES = 100;
let nextAuditId = 1;
const entries: McpAuditEntry[] = [];

function pickTargetId(args: Record<string, unknown>): string | null {
  for (const key of ['id', 'presetId', 'chatId', 'sourceId', 'nodeId', 'name', 'taskId', 'jobId']) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 120);
  }
  return null;
}

export function recordMcpAudit(input: {
  tool: string;
  args: Record<string, unknown>;
  readOnly: boolean;
  ok: boolean;
  errorCode?: string | null;
  elapsedMs: number;
}): McpAuditEntry {
  const action =
    typeof input.args.action === 'string' && input.args.action.trim()
      ? input.args.action.trim().slice(0, 64)
      : null;
  const entry: McpAuditEntry = {
    id: nextAuditId++,
    at: new Date().toISOString(),
    tool: input.tool,
    action,
    targetId: pickTargetId(input.args),
    readOnly: input.readOnly,
    ok: input.ok,
    errorCode: input.errorCode ? String(input.errorCode).slice(0, 96) : null,
    elapsedMs: Math.max(0, Math.round(input.elapsedMs)),
  };
  entries.push(entry);
  if (entries.length > MAX_AUDIT_ENTRIES) {
    entries.splice(0, entries.length - MAX_AUDIT_ENTRIES);
  }
  return entry;
}

export function readMcpAuditLog(limit = 30): McpAuditEntry[] {
  const count = Math.max(1, Math.min(MAX_AUDIT_ENTRIES, Math.trunc(limit)));
  return entries.slice(-count).reverse();
}

export function clearMcpAuditLog(): void {
  entries.length = 0;
}
