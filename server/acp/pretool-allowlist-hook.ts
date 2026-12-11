import { existsSync, realpathSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { argv, stderr, stdin } from 'node:process';
import { fileURLToPath } from 'node:url';

const ALLOWED_EXACT = new Set(['search_web']);
const ALLOWED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,120}$/u;
// agy namespaces same-named per-session MCP servers as `uimori_<hex8>` when headers/env differ.
const UIMORI_MCP_TOOL_RE = /^mcp_uimori_(?:[0-9a-f]{6,16}_)?([a-z][a-z0-9_]*)$/u;

export function stripUimoriMcpToolPrefix(name: string): string | null {
  const match = UIMORI_MCP_TOOL_RE.exec(name);
  return match?.[1] ?? null;
}

export type PreToolUseAllowlistRoots = {
  stagedImagesDir?: string;
  brainDir?: string;
};

type ParsedPreToolPayload = {
  toolName: string;
  args: Record<string, unknown>;
  conversationId: string;
  rootConversationId: string;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parsePayload(payload: unknown): ParsedPreToolPayload {
  const record = asRecord(payload);
  const toolCall = asRecord(record.toolCall);
  const toolName =
    typeof toolCall.name === 'string'
      ? toolCall.name
      : typeof record.tool_name === 'string'
        ? record.tool_name
        : typeof record.toolName === 'string'
          ? record.toolName
          : '';
  const args = asRecord(toolCall.args ?? record.tool_input ?? record.args);
  const conversationId = typeof record.conversationId === 'string' ? record.conversationId : '';
  const rootConversationId =
    typeof record.rootConversationId === 'string' ? record.rootConversationId : '';
  return { toolName, args, conversationId, rootConversationId };
}

function safeRealpath(targetPath: string): string | null {
  try {
    return existsSync(targetPath) ? realpathSync(targetPath) : resolve(targetPath);
  } catch {
    return null;
  }
}

function isWithinDir(filePath: string, rootDir: string): boolean {
  const realRoot = safeRealpath(rootDir);
  const realTarget = safeRealpath(filePath);
  if (!realRoot || !realTarget) return false;
  const normalizedRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const normalizedTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const rel = relative(normalizedRoot, normalizedTarget);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

export function isAllowedAcpImageFilePath(
  filePath: unknown,
  roots: PreToolUseAllowlistRoots,
  rootConversationId?: string
): boolean {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const ext = extname(filePath).toLowerCase();
  if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) return false;

  const allowedDirs: string[] = [];
  if (roots.stagedImagesDir) {
    if (rootConversationId && SAFE_SESSION_ID.test(rootConversationId)) {
      allowedDirs.push(join(roots.stagedImagesDir, rootConversationId));
    } else {
      allowedDirs.push(roots.stagedImagesDir);
    }
  }
  if (roots.brainDir && rootConversationId && SAFE_SESSION_ID.test(rootConversationId)) {
    allowedDirs.push(join(roots.brainDir, rootConversationId));
  }
  return allowedDirs.some((dir) => isWithinDir(filePath, dir));
}

export function evaluatePreToolUse(
  payload: unknown,
  roots: PreToolUseAllowlistRoots = {}
): { allowed: true } | { allowed: false; reason: string } {
  const { toolName, args, conversationId, rootConversationId } = parsePayload(payload);
  if (stripUimoriMcpToolPrefix(toolName) !== null || ALLOWED_EXACT.has(toolName)) {
    return { allowed: true };
  }

  if (toolName === 'invoke_subagent') {
    if (args.TypeName === 'image-generator') {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: `Blocked subagent "${String(args.TypeName ?? 'unknown')}": only image-generator is allowed in Uimori ACP mode.`,
    };
  }

  if (toolName === 'generate_image') {
    const imagePaths = args.ImagePaths;
    if (imagePaths === undefined || (Array.isArray(imagePaths) && imagePaths.length === 0)) {
      return { allowed: true };
    }
    if (
      Array.isArray(imagePaths) &&
      imagePaths.every((item) => isAllowedAcpImageFilePath(item, roots, rootConversationId))
    ) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason:
        'Blocked generate_image: reference ImagePaths must stay inside the session airlock or brain image directory.',
    };
  }

  if (toolName === 'read_file') {
    if (isAllowedAcpImageFilePath(args.Path, roots, rootConversationId)) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason:
        'Blocked read_file: only staged or generated image files inside the current session airlock are readable.',
    };
  }

  if (toolName === 'send_message') {
    const recipient = typeof args.Recipient === 'string' ? args.Recipient : '';
    const isSubagentToRoot =
      Boolean(conversationId) &&
      Boolean(rootConversationId) &&
      conversationId !== rootConversationId &&
      recipient === rootConversationId;
    if (isSubagentToRoot) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason:
        'Blocked send_message: only image-generator subagent replies to the parent session are allowed.',
    };
  }

  return {
    allowed: false,
    reason: `Blocked tool "${toolName || 'unknown'}": only Uimori MCP tools (mcp_uimori_*), Nano Banana image generation, and web search are allowed in Uimori ACP mode.`,
  };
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
  const roots: PreToolUseAllowlistRoots = {
    ...(argv[2] ? { stagedImagesDir: argv[2] } : {}),
    ...(argv[3] ? { brainDir: argv[3] } : {}),
  };
  const decision = evaluatePreToolUse(parsed, roots);
  if (decision.allowed) {
    process.exit(0);
  }
  stderr.write(`${decision.reason}\n`);
  process.exit(2);
}

const isEntrypoint =
  typeof argv[1] === 'string' &&
  safeRealpath(argv[1]) === safeRealpath(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  void main();
}
