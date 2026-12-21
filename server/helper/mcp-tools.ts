import { performance } from 'node:perf_hooks';
import type { AcpTurnContext } from '../../core/acp.js';
import { countTextTokens } from '../../core/text-tokens.js';
import type { AcpPaths } from '../acp/acp-environment.js';
import { resolveAcpSessionAssetRoots } from '../acp/acp-image-airlock.js';
import { HelperToolError } from '../app-errors.js';
import { cancelIllustration } from '../illustration/illustrations.js';
import { text } from '../request-validation.js';
import type { Store } from '../store.js';
import type {
  AcpActionContext,
  AcpToolServices,
  AgentActionContext,
  AgentToolSpec,
  AnyAgentToolDef,
  HelperImageRead,
  JsonSchema,
  McpActionContext,
} from './agent-action-types.js';
import {
  AGENT_TOOL_REGISTRY,
  AGENT_TOOL_SPECS,
  executeAgentTool,
  findAgentToolSpec,
  isAgentToolReadOnly,
  MCP_DELETE_SETTING,
  MCP_PAID_SETTING,
  MCP_SETTINGS_MENU,
} from './agent-tools.js';
import { tokenFit } from './helper-read-fit.js';
import { smallerHelperRead } from './helper-read-shrinking.js';
import { cancelHelperTask } from './helper-task-tools.js';
import { helperToolError } from './helper-tool-error.js';
import { recordMcpAudit } from './mcp-audit.js';

export { MCP_DELETE_SETTING, MCP_PAID_SETTING, MCP_SETTINGS_MENU, findAgentToolSpec };

export type McpEffects = {
  chatChanged: (chatId: string) => void;
  chatDeleted: (chatId: string) => void;
  sceneChanged: (sourceId: string) => void;
  chatCreated?: (chatId: string, autoTitle: boolean) => void;
  abortRun?: (id: string, reason?: string) => void;
  cancelTask?: (args: Record<string, unknown>) => unknown;
  services?: AcpToolServices;
  testMode?: boolean;
};

export type AcpMcpEffects = McpEffects & {
  getTurnContext?: () => AcpTurnContext;
  acpPaths?: Pick<AcpPaths, 'stagedImagesDir' | 'brainDir'>;
};

export type McpPorts = { store: Store; signal: AbortSignal } & McpEffects;
export type AcpMcpPorts = { store: Store; signal: AbortSignal } & AcpMcpEffects;

export const MCP_READ_TOKEN_BUDGET = 120_000;

const mcpReadFit = tokenFit(MCP_READ_TOKEN_BUDGET);

const MCP_ONLY_PRUNED_PARAMS: Record<string, readonly string[]> = {
  settings_manage: ['locations', 'url'],
};

function pruneMcpSchema(tool: AnyAgentToolDef, schema: JsonSchema): JsonSchema {
  if (tool.kind === 'multi' && schema.properties?.action) {
    const actionSchema = schema.properties.action as { enum?: unknown[] };
    if (Array.isArray(actionSchema.enum)) {
      const blocked = new Set(
        Object.entries(tool.actions)
          .filter(([, def]) => def.effects.mcp === false)
          .map(([name]) => name)
      );
      if (blocked.size > 0) {
        actionSchema.enum = actionSchema.enum.filter((item) => !blocked.has(String(item)));
      }
    }
  }
  const drop = MCP_ONLY_PRUNED_PARAMS[tool.name];
  if (drop && schema.properties) {
    for (const key of drop) delete schema.properties[key];
    if (Array.isArray(schema.required)) {
      schema.required = schema.required.filter((key) => !drop.includes(key));
    }
  }
  return schema;
}

function toolCanDelete(tool: AnyAgentToolDef, includeInternal: boolean): boolean {
  if (tool.kind === 'single') return Boolean(tool.effects.deletes);
  return Object.values(tool.actions).some(
    (def) => (includeInternal || def.effects.mcp !== false) && Boolean(def.effects.deletes)
  );
}

export type McpToolDefinition = {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: false;
  };
  _meta?: Record<string, unknown>;
};

type McpToolEntry = {
  tool: AnyAgentToolDef;
  spec: AgentToolSpec;
  definition: McpToolDefinition;
};

const MCP_TOOLS: McpToolEntry[] = AGENT_TOOL_REGISTRY.flatMap((tool, index) => {
  if (!tool.mcpExposed) return [];
  const spec = AGENT_TOOL_SPECS[index]!;
  const cloned = pruneMcpSchema(tool, structuredClone(spec.definition.inputSchema) as JsonSchema);
  const inputSchema = tool.mcpSchemaOverride ? tool.mcpSchemaOverride(cloned) : cloned;
  const readOnlyHint = spec.readOnly === true;
  return [
    {
      tool,
      spec,
      definition: {
        name: spec.name,
        title: spec.name.replaceAll('_', ' '),
        description: spec.definition.description,
        inputSchema,
        annotations: {
          readOnlyHint,
          destructiveHint: !readOnlyHint && toolCanDelete(tool, false),
          idempotentHint: readOnlyHint,
          openWorldHint: false,
        },
      },
    },
  ];
});

const ACP_TOOLS: McpToolEntry[] = AGENT_TOOL_REGISTRY.flatMap((tool, index) => {
  if (!(tool.acpExposed ?? tool.mcpExposed)) return [];
  const spec = AGENT_TOOL_SPECS[index]!;
  const inputSchema = structuredClone(spec.definition.inputSchema) as JsonSchema;
  const readOnlyHint = spec.readOnly === true;
  return [
    {
      tool,
      spec,
      definition: {
        name: spec.name,
        title: spec.name.replaceAll('_', ' '),
        description: spec.definition.description,
        inputSchema,
        annotations: {
          readOnlyHint,
          destructiveHint: !readOnlyHint && toolCanDelete(tool, true),
          idempotentHint: readOnlyHint,
          openWorldHint: false,
        },
        // Keep Uimori tools eager even when agy namespaces same-named per-session HTTP servers.
        _meta: {
          'antigravity/alwaysLoad': true,
        },
      },
    },
  ];
});

export const mcpToolDefinitions = () => MCP_TOOLS.map((entry) => entry.definition);
export const acpMcpToolDefinitions = () => ACP_TOOLS.map((entry) => entry.definition);

export class McpUnknownToolError extends Error {}

const textContent = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }];

function createDefaultCancelTask(ports: McpPorts) {
  return (args: Record<string, unknown>) => {
    const afterCommit: (() => void)[] = [];
    const result = ports.store.transaction(() =>
      cancelHelperTask(ports.store, args, {
        cancelRun: (id) => {
          ports.abortRun?.(id, 'Run cancelled');
          const run = ports.store.finishRun(id, 'cancelled', 'Run cancelled');
          afterCommit.push(() => ports.chatChanged(run.chatId));
        },
        cancelJob: (id) => {
          const job = ports.store.cancelJob(id);
          afterCommit.push(() => ports.chatChanged(job.chatId));
        },
        cancelIllustration: (id) => {
          const job = cancelIllustration(ports.store, id);
          afterCommit.push(() => ports.chatChanged(job.chatId));
        },
      })
    );
    for (const run of afterCommit) run();
    return result;
  };
}

async function runToolWithContext(
  entry: McpToolEntry,
  name: string,
  rawInput: unknown,
  ports: McpPorts,
  ctx: AgentActionContext,
  getImageBlock: () => { type: 'image'; data: string; mimeType: string } | undefined,
  audit: boolean
) {
  const startedAt = performance.now();
  const preArgs =
    rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {};
  const readOnly = isAgentToolReadOnly(entry.spec, preArgs);

  const recordAudit = (actualReadOnly: boolean, ok: boolean, errorCode: string | null = null) => {
    if (!audit) return;
    recordMcpAudit({
      tool: name,
      args: preArgs,
      readOnly: actualReadOnly,
      ok,
      errorCode,
      elapsedMs: performance.now() - startedAt,
    });
    if (!actualReadOnly || !ok) ports.store.invalidated('mcp-audit');
  };

  try {
    const value = await executeAgentTool(name, rawInput, ctx);
    const actualReadOnly = isAgentToolReadOnly(entry.spec, preArgs);
    if (actualReadOnly && !mcpReadFit(value)) {
      const serialized = JSON.stringify(value);
      const chatId = typeof preArgs.chatId === 'string' ? preArgs.chatId : undefined;
      const nextRead = smallerHelperRead(name, preArgs, chatId);
      recordAudit(actualReadOnly, false, 'HELPER_READ_TOO_LARGE');
      return {
        content: textContent({
          error: 'HELPER_READ_TOO_LARGE',
          returned: false,
          originalResultChars: serialized.length,
          originalResultTokens: countTextTokens(serialized),
          guidance:
            'This result exceeded the MCP read token budget and was not returned. Retry with a narrower path, smaller limit/textLimit, or use nextRead.',
          ...(nextRead ? { nextRead } : {}),
        }),
        isError: true,
      };
    }
    if (!actualReadOnly) ports.store.changed(null);
    recordAudit(actualReadOnly, true);
    const imageBlock = getImageBlock();
    return { content: [...textContent(value), ...(imageBlock ? [imageBlock] : [])] };
  } catch (error) {
    ports.signal.throwIfAborted();
    const failure = helperToolError(error, readOnly, name);
    const chatId = typeof preArgs.chatId === 'string' ? preArgs.chatId : undefined;
    const enriched =
      failure.error === 'HELPER_READ_TOO_LARGE'
        ? (() => {
            const nextRead = smallerHelperRead(name, preArgs, chatId);
            return nextRead ? { ...failure, nextRead } : failure;
          })()
        : failure;
    recordAudit(readOnly, false, failure.error);
    return { content: textContent(enriched), isError: true };
  }
}

export async function executeMcpTool(name: string, rawInput: unknown, ports: McpPorts) {
  const entry = MCP_TOOLS.find((candidate) => candidate.spec.name === name);
  if (!entry) throw new McpUnknownToolError(name);
  let imageBlock: { type: 'image'; data: string; mimeType: string } | undefined;
  const ctx: McpActionContext = {
    mode: 'mcp',
    store: ports.store,
    signal: ports.signal,
    readFit: mcpReadFit,
    schedulePlacement: false,
    testMode: ports.testMode === true,
    services: ports.services,
    cancelTask: ports.cancelTask ?? createDefaultCancelTask(ports),
    effects: {
      chatChanged: ports.chatChanged,
      chatDeleted: ports.chatDeleted,
      sceneChanged: ports.sceneChanged,
      chatCreated: ports.chatCreated,
      storyStarted: ports.services?.story?.started,
      illustrationsUpdated: ports.services?.illustrationsUpdated,
      emitEvent: (kind) => {
        if (kind === 'settings.updated') ports.store.invalidated('settings');
        else if (kind === 'theme.updated') ports.store.invalidated('themes');
        else if (kind === 'font.updated') ports.store.invalidated('fonts');
        else if (kind === 'illustration-preset.updated')
          ports.store.invalidated('illustration-presets');
      },
    },
    requireChatId: (args) => {
      if (args.chatId === undefined)
        throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'missing argument chatId');
      return text(args.chatId, 'chat ID', 100);
    },
    optionalChatId: (args) =>
      args.chatId === undefined ? undefined : text(args.chatId, 'chat ID', 100),
    deliverImage: (read: HelperImageRead) => {
      imageBlock = {
        type: 'image',
        data: read.resolved.base64,
        mimeType: read.resolved.mime,
      };
      return read.result;
    },
    runMutation: (_toolName, _rawArgs, _chatId, apply) =>
      ports.store.db.isTransaction ? apply() : ports.store.transaction(apply),
  };
  return runToolWithContext(entry, name, rawInput, ports, ctx, () => imageBlock, true);
}

export async function executeAcpMcpTool(name: string, rawInput: unknown, ports: AcpMcpPorts) {
  const entry = ACP_TOOLS.find((candidate) => candidate.spec.name === name);
  if (!entry) throw new McpUnknownToolError(name);
  const turn = ports.getTurnContext?.() ?? {};
  const allowedAssetFileRoots = resolveAcpSessionAssetRoots(ports.acpPaths, turn.sessionId);
  let imageBlock: { type: 'image'; data: string; mimeType: string } | undefined;
  const ctx: AcpActionContext = {
    mode: 'acp',
    store: ports.store,
    signal: ports.signal,
    readFit: mcpReadFit,
    schedulePlacement: true,
    activeChatId: turn.activeChatId,
    editor: turn.editor,
    selection: turn.selection,
    allowedAssetFileRoots,
    testMode: ports.testMode === true,
    services: ports.services,
    cancelTask: ports.cancelTask ?? createDefaultCancelTask(ports),
    effects: {
      chatChanged: ports.chatChanged,
      chatDeleted: ports.chatDeleted,
      sceneChanged: ports.sceneChanged,
      chatCreated: ports.chatCreated,
      storyStarted: ports.services?.story?.started,
      illustrationsUpdated: ports.services?.illustrationsUpdated,
      emitEvent: (kind) => {
        if (kind === 'settings.updated') ports.store.invalidated('settings');
        else if (kind === 'theme.updated') ports.store.invalidated('themes');
        else if (kind === 'font.updated') ports.store.invalidated('fonts');
        else if (kind === 'illustration-preset.updated')
          ports.store.invalidated('illustration-presets');
      },
    },
    requireChatId: (args) => {
      const chosen = args.chatId ?? turn.activeChatId;
      if (chosen === undefined)
        throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'missing argument chatId');
      return text(chosen, 'chat ID', 100);
    },
    optionalChatId: (args) => {
      const chosen = args.chatId ?? turn.activeChatId;
      return chosen === undefined ? undefined : text(chosen, 'chat ID', 100);
    },
    deliverImage: (read: HelperImageRead) => {
      imageBlock = {
        type: 'image',
        data: read.resolved.base64,
        mimeType: read.resolved.mime,
      };
      return read.result;
    },
    runMutation: (_toolName, _rawArgs, _chatId, apply) =>
      ports.store.db.isTransaction ? apply() : ports.store.transaction(apply),
  };
  return runToolWithContext(entry, name, rawInput, ports, ctx, () => imageBlock, false);
}
