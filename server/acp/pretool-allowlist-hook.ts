import { existsSync, realpathSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { argv, stdin, stdout } from 'node:process';
import { fileURLToPath } from 'node:url';

const ALLOWED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,120}$/u;
// agy namespaces same-named per-session MCP servers as `uimori_<hex8>` when headers/env differ.
const UIMORI_MCP_SERVER_RE = /^uimori(?:_[0-9a-f]{6,16})?$/u;
const UIMORI_MCP_TOOL_RE = /^mcp_uimori_(?:[0-9a-f]{6,16}_)?([a-z][a-z0-9_]*)$/u;
const SAFE_TOOL_NAME_RE = /^[a-z][a-z0-9_]*$/u;

const AUTO_APPROVE_EXACT = new Set([
  'search_web',
  'update_steps',
  'update_focus',
  'ask_question',
  'define_subagent',
  'manage_subagents',
  'manage_task',
]);

const SESSION_SEARCH_TOOLS = new Set(['find_by_name', 'grep_search', 'list_dir']);
const PUBLIC_URL_TOOLS = new Set(['read_url', 'read_url_content']);

export function isUimoriMcpServerName(name: unknown): name is string {
  return typeof name === 'string' && UIMORI_MCP_SERVER_RE.test(name);
}

export function stripUimoriMcpToolPrefix(name: string): string | null {
  const match = UIMORI_MCP_TOOL_RE.exec(name);
  return match?.[1] ?? null;
}

export type PreToolUseAllowlistRoots = {
  stagedImagesDir?: string;
  brainDir?: string;
  mcpDir?: string;
};

export type PreToolUseDecision =
  | { allowed: true; decision: 'allow' | 'auto_approve' }
  | { allowed: false; decision: 'deny'; reason: string };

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

/**
 * Resolve symlinks on the nearest existing ancestor even when the target file
 * or intermediate subdirectories do not yet exist (e.g. write_file into scratch/).
 */
function safeRealpathWithMissingTail(targetPath: string): string | null {
  if (targetPath.includes('\0')) return null;
  try {
    let current = resolve(targetPath);
    const tail: string[] = [];
    while (!existsSync(current)) {
      const parent = dirname(current);
      if (parent === current) return current;
      const base = current.slice(parent.length).replace(/^[/\\]+/u, '');
      if (base) tail.unshift(base);
      current = parent;
    }
    const resolvedBase = realpathSync(current);
    return tail.length ? join(resolvedBase, ...tail) : resolvedBase;
  } catch {
    return null;
  }
}

function normalizeForPlatform(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function relativeToDir(targetPath: string, rootDir: string): string | null {
  const realRoot = safeRealpathWithMissingTail(rootDir);
  const realTarget = safeRealpathWithMissingTail(targetPath);
  if (!realRoot || !realTarget) return null;
  const rel = relative(normalizeForPlatform(realRoot), normalizeForPlatform(realTarget));
  if (rel.startsWith('..') || isAbsolute(rel)) return null;
  return rel;
}

function isWithinDir(filePath: string, rootDir: string, allowRootItself = false): boolean {
  const rel = relativeToDir(filePath, rootDir);
  if (rel === null) return false;
  return allowRootItself ? true : rel !== '';
}

function isWithinUimoriMcpDir(filePath: string, mcpDir?: string, allowDirItself = false): boolean {
  if (!mcpDir) return false;
  const rel = relativeToDir(filePath, mcpDir);
  if (rel === null || rel === '') return false;
  const segments = rel.split(sep).filter(Boolean);
  if (segments.length === 0) return false;
  if (!isUimoriMcpServerName(segments[0])) return false;
  return allowDirItself ? true : segments.length > 1;
}

function collectAllowedSessionIds(rootConversationId?: string, conversationId?: string): string[] {
  const ids: string[] = [];
  for (const candidate of [rootConversationId, conversationId]) {
    const trimmed = candidate?.trim() ?? '';
    if (trimmed && SAFE_SESSION_ID.test(trimmed) && !ids.includes(trimmed)) {
      ids.push(trimmed);
    }
  }
  return ids;
}

export function isAllowedAcpImageFilePath(
  filePath: unknown,
  roots: PreToolUseAllowlistRoots,
  rootConversationId?: string,
  conversationId?: string
): boolean {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const ext = extname(filePath).toLowerCase();
  if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) return false;

  const sessionIds = collectAllowedSessionIds(rootConversationId, conversationId);
  if (sessionIds.length === 0) return false;
  const allowedDirs: string[] = [];
  for (const sessionId of sessionIds) {
    if (roots.stagedImagesDir) allowedDirs.push(join(roots.stagedImagesDir, sessionId));
    if (roots.brainDir) allowedDirs.push(join(roots.brainDir, sessionId));
  }
  return allowedDirs.some((dir) => isWithinDir(filePath, dir));
}

export function isAllowedAcpReadPath(
  filePath: unknown,
  roots: PreToolUseAllowlistRoots,
  rootConversationId?: string,
  conversationId?: string
): boolean {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  if (isWithinUimoriMcpDir(filePath, roots.mcpDir, false)) return true;

  const sessionIds = collectAllowedSessionIds(rootConversationId, conversationId);
  if (sessionIds.length === 0) return false;
  for (const sessionId of sessionIds) {
    if (roots.brainDir && isWithinDir(filePath, join(roots.brainDir, sessionId))) return true;
    if (roots.stagedImagesDir && isWithinDir(filePath, join(roots.stagedImagesDir, sessionId))) {
      return true;
    }
  }
  return false;
}

export function isAllowedAcpWritePath(
  filePath: unknown,
  roots: PreToolUseAllowlistRoots,
  rootConversationId?: string,
  conversationId?: string
): boolean {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  if (!roots.brainDir) return false;
  const sessionIds = collectAllowedSessionIds(rootConversationId, conversationId);
  if (sessionIds.length === 0) return false;
  for (const sessionId of sessionIds) {
    const rel = relativeToDir(filePath, join(roots.brainDir, sessionId));
    if (rel === null || rel === '') continue;
    const firstSegment = rel.split(sep).filter(Boolean)[0]?.toLowerCase();
    // Protect internal runtime transcripts and system step outputs from mutation.
    if (firstSegment === '.system_generated') return false;
    return true;
  }
  return false;
}

export function isAllowedAcpSearchPath(
  dirPath: unknown,
  roots: PreToolUseAllowlistRoots,
  rootConversationId?: string,
  conversationId?: string
): boolean {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
  if (isWithinUimoriMcpDir(dirPath, roots.mcpDir, true)) return true;
  const sessionIds = collectAllowedSessionIds(rootConversationId, conversationId);
  if (sessionIds.length === 0) return false;
  for (const sessionId of sessionIds) {
    if (roots.brainDir && isWithinDir(dirPath, join(roots.brainDir, sessionId), true)) return true;
    if (
      roots.stagedImagesDir &&
      isWithinDir(dirPath, join(roots.stagedImagesDir, sessionId), true)
    ) {
      return true;
    }
  }
  return false;
}

function isPrivateOrLocalIpv4(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (!match) return false;
  const octets = match.slice(1).map((part) => Number(part));
  if (octets.some((n) => n < 0 || n > 255)) return true;
  const [a, b] = octets as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

export function isSafePublicHttpUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const rawHost = parsed.hostname.toLowerCase();
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  if (!host) return false;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return false;
  }
  if (isPrivateOrLocalIpv4(host)) return false;
  if (host.includes(':')) {
    // Reject loopback, unspecified, link-local, unique-local, and IPv4-mapped IPv6 literals.
    const compact = host.toLowerCase();
    if (
      compact === '::1' ||
      compact === '::' ||
      /^fe[89ab][0-9a-f]:/u.test(compact) ||
      compact.startsWith('fc') ||
      compact.startsWith('fd') ||
      compact.startsWith('::ffff:')
    ) {
      return false;
    }
  }
  return true;
}

export function extractSearchTargetPath(args: Record<string, unknown>): unknown {
  return args.SearchDirectory ?? args.SearchPath ?? args.DirectoryPath ?? args.Path ?? args.path;
}

export function extractUrlTarget(args: Record<string, unknown>): unknown {
  return args.Url ?? args.url;
}

export function evaluatePreToolUse(
  payload: unknown,
  roots: PreToolUseAllowlistRoots = {}
): PreToolUseDecision {
  const { toolName, args, conversationId, rootConversationId } = parsePayload(payload);

  // Uimori MCP tools pass through to session/request_permission so Uimori's
  // permission-gate can evaluate delete & paid-generation confirmation cards live.
  if (stripUimoriMcpToolPrefix(toolName) !== null) {
    return { allowed: true, decision: 'allow' };
  }

  if (toolName === 'call_mcp_tool') {
    const serverName = args.ServerName;
    const mcpTool = args.ToolName;
    if (
      isUimoriMcpServerName(serverName) &&
      typeof mcpTool === 'string' &&
      SAFE_TOOL_NAME_RE.test(mcpTool)
    ) {
      return { allowed: true, decision: 'allow' };
    }
    return {
      allowed: false,
      decision: 'deny',
      reason: `Blocked call_mcp_tool for server "${String(serverName ?? 'unknown')}": only Uimori MCP tools are allowed.`,
    };
  }

  if (AUTO_APPROVE_EXACT.has(toolName)) {
    return { allowed: true, decision: 'auto_approve' };
  }

  if (toolName === 'list_resources' || toolName === 'read_resource') {
    if (isUimoriMcpServerName(args.ServerName)) {
      return { allowed: true, decision: 'auto_approve' };
    }
    return {
      allowed: false,
      decision: 'deny',
      reason: `Blocked ${toolName} for server "${String(args.ServerName ?? 'unknown')}": only Uimori MCP resources are accessible.`,
    };
  }

  if (toolName === 'invoke_subagent') {
    const typeName = typeof args.TypeName === 'string' ? args.TypeName.trim() : '';
    const workspace = typeof args.Workspace === 'string' ? args.Workspace.trim() : '';
    if (!typeName) {
      return {
        allowed: false,
        decision: 'deny',
        reason: 'Blocked invoke_subagent: TypeName is required.',
      };
    }
    if (typeName === 'browser') {
      return {
        allowed: false,
        decision: 'deny',
        reason:
          'The browser subagent is unavailable in Uimori ACP mode. Use search_web for web lookups, mcp_uimori_* tools for app data, and research/self/image-generator subagents for delegated work.',
      };
    }
    if (workspace && workspace !== 'inherit') {
      return {
        allowed: false,
        decision: 'deny',
        reason: `Blocked invoke_subagent workspace="${workspace}": use Workspace="inherit" (or omit Workspace) in Uimori ACP mode.`,
      };
    }
    return { allowed: true, decision: 'auto_approve' };
  }

  if (toolName === 'generate_image') {
    const imagePaths = args.ImagePaths;
    if (imagePaths === undefined || (Array.isArray(imagePaths) && imagePaths.length === 0)) {
      return { allowed: true, decision: 'auto_approve' };
    }
    if (
      Array.isArray(imagePaths) &&
      imagePaths.every((item) =>
        isAllowedAcpImageFilePath(item, roots, rootConversationId, conversationId)
      )
    ) {
      return { allowed: true, decision: 'auto_approve' };
    }
    return {
      allowed: false,
      decision: 'deny',
      reason:
        'Blocked generate_image: reference ImagePaths must stay inside the current session staged-images or brain directory. Use mcp_uimori_image_studio(action="stage") to export Uimori images first.',
    };
  }

  if (toolName === 'read_file') {
    if (isAllowedAcpReadPath(args.Path, roots, rootConversationId, conversationId)) {
      return { allowed: true, decision: 'auto_approve' };
    }
    return {
      allowed: false,
      decision: 'deny',
      reason:
        'Blocked read_file outside the current session workspace. You can read files inside your session brain directory (including .system_generated/steps/*/output.txt and scratch/), staged-images, and Uimori MCP schema docs. Use mcp_uimori_db_query, mcp_uimori_resource_read, or mcp_uimori_story_edit for Uimori data.',
    };
  }

  if (toolName === 'write_file' || toolName === 'edit_file') {
    if (isAllowedAcpWritePath(args.Path, roots, rootConversationId, conversationId)) {
      return { allowed: true, decision: 'auto_approve' };
    }
    return {
      allowed: false,
      decision: 'deny',
      reason: `Blocked ${toolName} outside the session scratch/brain directory. Write working notes or intermediate artifacts inside your session brain directory (e.g. brain/<sessionId>/scratch/...), and save Uimori content through mcp_uimori_* tools.`,
    };
  }

  if (SESSION_SEARCH_TOOLS.has(toolName)) {
    const target = extractSearchTargetPath(args);
    if (isAllowedAcpSearchPath(target, roots, rootConversationId, conversationId)) {
      return { allowed: true, decision: 'auto_approve' };
    }
    return {
      allowed: false,
      decision: 'deny',
      reason: `Blocked ${toolName} outside the current session directory. Scope searches to your session brain directory (brain/<sessionId>), staged-images, or Uimori MCP schema docs.`,
    };
  }

  if (PUBLIC_URL_TOOLS.has(toolName)) {
    if (isSafePublicHttpUrl(extractUrlTarget(args))) {
      return { allowed: true, decision: 'auto_approve' };
    }
    return {
      allowed: false,
      decision: 'deny',
      reason: `Blocked ${toolName}: only public http/https URLs are allowed (loopback, private network, and metadata addresses are restricted).`,
    };
  }

  if (toolName === 'send_message') {
    const recipient = typeof args.Recipient === 'string' ? args.Recipient.trim() : '';
    const hasSession = collectAllowedSessionIds(rootConversationId, conversationId).length > 0;
    if (hasSession && recipient && recipient !== conversationId) {
      return { allowed: true, decision: 'auto_approve' };
    }
    return {
      allowed: false,
      decision: 'deny',
      reason: 'Blocked send_message: a valid subagent or parent Recipient ID is required.',
    };
  }

  if (toolName === 'run_command') {
    return {
      allowed: false,
      decision: 'deny',
      reason:
        'Host shell commands (run_command) are disabled to protect server secrets, credentials, and host files. Use mcp_uimori_script_run instead to run isolated JavaScript/TypeScript scripts (Node.js sandbox with read access to your session brain/output.txt and read-write access to scratch/) without interrupting the turn.',
    };
  }

  if (toolName === 'run_workflow') {
    return {
      allowed: false,
      decision: 'deny',
      reason:
        'run_workflow is unavailable in Uimori ACP mode. Use invoke_subagent for parallel delegated tasks and mcp_uimori_script_run for isolated data parsing, comparison, or transformation.',
    };
  }

  if (toolName === 'swarm') {
    return {
      allowed: false,
      decision: 'deny',
      reason:
        'swarm is unavailable in Uimori ACP mode. Use invoke_subagent (research, self, image-generator, or custom subagents via define_subagent) instead.',
    };
  }

  return {
    allowed: false,
    decision: 'deny',
    reason: `Tool "${toolName || 'unknown'}" is not available in Uimori ACP mode. Use mcp_uimori_* tools (including mcp_uimori_script_run for isolated JS/TS scripts), session brain read_file/write_file/edit_file, invoke_subagent, or search_web instead.`,
  };
}

function writeHookDecision(output: {
  decision: 'allow' | 'auto_approve' | 'deny';
  reason?: string;
}): void {
  stdout.write(`${JSON.stringify(output)}\n`);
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
    // User/workspace PreToolUse hooks fail open on non-zero exit codes; always exit 0 with explicit JSON deny.
    writeHookDecision({
      decision: 'deny',
      reason: 'Blocked tool call: invalid PreToolUse hook payload.',
    });
    process.exit(0);
  }
  const roots: PreToolUseAllowlistRoots = {
    ...(argv[2] ? { stagedImagesDir: argv[2] } : {}),
    ...(argv[3] ? { brainDir: argv[3] } : {}),
    ...(argv[4] ? { mcpDir: argv[4] } : {}),
  };
  const outcome = evaluatePreToolUse(parsed, roots);
  if (outcome.allowed) {
    writeHookDecision({ decision: outcome.decision });
    process.exit(0);
  }
  writeHookDecision({ decision: 'deny', reason: outcome.reason });
  process.exit(0);
}

const isEntrypoint =
  typeof argv[1] === 'string' &&
  safeRealpath(argv[1]) === safeRealpath(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  void main();
}
