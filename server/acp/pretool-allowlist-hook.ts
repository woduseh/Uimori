import { stdin, stderr } from 'node:process';

const ALLOWED_EXACT = new Set(['search_web']);

function extractToolName(payload: unknown): string {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return '';
  const record = payload as Record<string, unknown>;
  const toolCall =
    record.toolCall && typeof record.toolCall === 'object' && !Array.isArray(record.toolCall)
      ? (record.toolCall as Record<string, unknown>)
      : undefined;
  if (typeof toolCall?.name === 'string') return toolCall.name;
  if (typeof record.tool_name === 'string') return record.tool_name;
  if (typeof record.toolName === 'string') return record.toolName;
  return '';
}

function isAllowedTool(name: string): boolean {
  return name.startsWith('mcp_uimori_') || ALLOWED_EXACT.has(name);
}

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  let parsed: unknown;
  try {
    parsed = raw ? JSON.parse(raw) : {};
  } catch {
    stderr.write('Blocked tool call: invalid PreToolUse hook payload.\n');
    process.exit(2);
  }
  const toolName = extractToolName(parsed);
  if (isAllowedTool(toolName)) {
    process.exit(0);
  }
  stderr.write(
    `Blocked tool "${toolName || 'unknown'}": only Uimori MCP tools (mcp_uimori_*) and web search are allowed in Uimori ACP mode.\n`
  );
  process.exit(2);
}

void main();
