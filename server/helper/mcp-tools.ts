import { HelperToolError } from '../app-errors.js';
import { cancelIllustration } from '../illustration/illustrations.js';
import { text } from '../request-validation.js';
import type { Store } from '../store.js';
import type {
  AgentToolSpec,
  AnyAgentToolDef,
  HelperImageRead,
  JsonSchema,
  McpActionContext,
} from './agent-action-types.js';
import {
  AGENT_TOOL_REGISTRY,
  AGENT_TOOL_SPECS,
  assertAgentToolSafety,
  executeAgentTool,
  findAgentToolSpec,
  isAgentToolReadOnly,
  MCP_DELETE_SETTING,
  MCP_SETTINGS_MENU,
} from './agent-tools.js';
import { tokenFit } from './helper-read-fit.js';
import { cancelHelperTask } from './helper-task-tools.js';
import { helperToolError } from './helper-tool-error.js';
import { HelperWorkspace } from './helper-workspace.js';

export { MCP_DELETE_SETTING, MCP_SETTINGS_MENU, findAgentToolSpec };

export type McpEffects = {
  chatChanged: (chatId: string) => void;
  chatDeleted: (chatId: string) => void;
  sceneChanged: (sourceId: string) => void;
  abortRun?: (id: string, reason?: string) => void;
  cancelTask?: (args: Record<string, unknown>) => unknown;
};
export type McpPorts = { store: Store; signal: AbortSignal } & McpEffects;

export const MCP_READ_TOKEN_BUDGET = 120_000;

const mcpReadFit = tokenFit(MCP_READ_TOKEN_BUDGET);

assertAgentToolSafety(AGENT_TOOL_SPECS);

type McpToolEntry = {
  tool: AnyAgentToolDef;
  spec: AgentToolSpec;
  definition: {
    name: string;
    description: string;
    inputSchema: JsonSchema;
    annotations: { readOnlyHint: boolean; openWorldHint: false };
  };
};

const MCP_TOOLS: McpToolEntry[] = AGENT_TOOL_REGISTRY.flatMap((tool, index) => {
  if (!tool.mcpExposed) return [];
  const spec = AGENT_TOOL_SPECS[index]!;
  const cloned = structuredClone(spec.definition.inputSchema) as JsonSchema;
  const inputSchema = tool.mcpSchemaOverride ? tool.mcpSchemaOverride(cloned) : cloned;
  return [
    {
      tool,
      spec,
      definition: {
        name: spec.name,
        description: spec.definition.description,
        inputSchema,
        annotations: {
          readOnlyHint: spec.readOnly === true,
          openWorldHint: false,
        },
      },
    },
  ];
});

export const mcpToolDefinitions = () => MCP_TOOLS.map((entry) => entry.definition);

export class McpUnknownToolError extends Error {}

const textContent = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }];

export async function executeMcpTool(name: string, rawInput: unknown, ports: McpPorts) {
  const entry = MCP_TOOLS.find((candidate) => candidate.spec.name === name);
  if (!entry) throw new McpUnknownToolError(name);
  const preArgs =
    rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {};
  const readOnly = isAgentToolReadOnly(entry.spec, preArgs);

  let imageBlock: { type: 'image'; data: string; mimeType: string } | undefined;
  const cancelTaskDefault = (args: Record<string, unknown>) => {
    const afterCommit: (() => void)[] = [];
    const workspace = new HelperWorkspace(ports.store);
    const result = ports.store.transaction(() =>
      cancelHelperTask(ports.store, null, args, {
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
        cancelHelper: (id) => {
          workspace.cancel(id);
        },
      })
    );
    for (const run of afterCommit) run();
    return result;
  };
  const ctx: McpActionContext = {
    mode: 'mcp',
    store: ports.store,
    signal: ports.signal,
    readFit: mcpReadFit,
    schedulePlacement: false,
    cancelTask: ports.cancelTask ?? cancelTaskDefault,
    effects: {
      chatChanged: ports.chatChanged,
      chatDeleted: ports.chatDeleted,
      sceneChanged: ports.sceneChanged,
    },
    requireChatId: (args) => {
      if (args.chatId === undefined)
        throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'missing argument chatId');
      return text(args.chatId, 'chat ID', 100);
    },
    optionalChatId: (args) =>
      args.chatId === undefined ? undefined : text(args.chatId, 'chat ID', 100),
    assertImageInputSupported: () => {},
    deliverImage: (read: HelperImageRead) => {
      imageBlock = {
        type: 'image',
        data: read.resolved.base64,
        mimeType: read.resolved.mime,
      };
      return read.result;
    },
    // MCP executes task-independent services without creating helper_tasks / helper_operations rows
    // (helper_operations.task_id has a NOT NULL FK to helper_tasks, and MCP stays stateless).
    runMutation: (_toolName, _rawArgs, _chatId, apply) => apply(),
    replayResult: () => undefined,
  };

  try {
    const value = await executeAgentTool(name, rawInput, ctx);
    const actualReadOnly = isAgentToolReadOnly(entry.spec, preArgs);
    if (!actualReadOnly) ports.store.changed(null);
    return { content: [...textContent(value), ...(imageBlock ? [imageBlock] : [])] };
  } catch (error) {
    ports.signal.throwIfAborted();
    const failure = helperToolError(error, readOnly, name);
    return { content: textContent(failure), isError: true };
  }
}
