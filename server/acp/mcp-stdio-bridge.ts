import { createInterface } from 'node:readline';
import { env, stderr, stdin, stdout } from 'node:process';

const MODERN_VERSION = '2026-07-28';
const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

const targetUrl = env.UIMORI_INTERNAL_MCP_URL?.trim();
const targetToken = env.UIMORI_INTERNAL_MCP_TOKEN?.trim();
const targetBridgeId = env.UIMORI_INTERNAL_MCP_BRIDGE_ID?.trim();

if (!targetUrl || !targetToken) {
  stderr.write('UIMORI_INTERNAL_MCP_URL and UIMORI_INTERNAL_MCP_TOKEN are required.\n');
  process.exit(1);
}

function writeMessage(payload: unknown): void {
  stdout.write(`${JSON.stringify(payload)}\n`);
}

function buildHeaders(message: JsonRpcMessage): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: `Bearer ${targetToken}`,
    ...(targetBridgeId ? { 'X-Uimori-Acp-Bridge': targetBridgeId } : {}),
  };
  const params =
    message.params && typeof message.params === 'object' && !Array.isArray(message.params)
      ? message.params
      : undefined;
  const meta =
    params?._meta && typeof params._meta === 'object' && !Array.isArray(params._meta)
      ? (params._meta as Record<string, unknown>)
      : undefined;
  if (meta?.[VERSION_KEY] === MODERN_VERSION && typeof message.method === 'string') {
    headers['MCP-Protocol-Version'] = MODERN_VERSION;
    headers['Mcp-Method'] = message.method;
    const named =
      message.method === 'tools/call'
        ? params?.name
        : message.method === 'resources/read' || message.method === 'skills/get'
          ? params?.uri
          : undefined;
    if (typeof named === 'string') headers['Mcp-Name'] = named;
  }
  return headers;
}

async function forwardLine(line: string): Promise<void> {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed: JsonRpcMessage;
  try {
    parsed = JSON.parse(trimmed) as JsonRpcMessage;
  } catch {
    writeMessage({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    });
    return;
  }
  const hasId = Object.hasOwn(parsed, 'id') && parsed.id !== undefined;
  try {
    const response = await fetch(targetUrl!, {
      method: 'POST',
      headers: buildHeaders(parsed),
      body: trimmed,
    });
    if (response.status === 202 || !hasId) return;
    const body = await response.text();
    if (!body.trim()) return;
    stdout.write(`${body.trim()}\n`);
  } catch (error) {
    if (!hasId) return;
    writeMessage({
      jsonrpc: '2.0',
      id: parsed.id ?? null,
      error: {
        code: -32603,
        message: error instanceof Error ? error.message : 'Internal MCP bridge error',
      },
    });
  }
}

const pending = new Set<Promise<void>>();
const rl = createInterface({ input: stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const task = forwardLine(line).finally(() => {
    pending.delete(task);
  });
  pending.add(task);
});

rl.on('close', () => {
  void Promise.allSettled([...pending]).then(() => {
    process.exit(0);
  });
});
