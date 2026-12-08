import type { ProviderTool } from '../../core/transport.js';
import { MAIN_READ_TOOLS } from '../../core/read-tools.js';
import { HelperToolError } from '../app-errors.js';
import { mcpDeleteAllowed } from './agent-permissions.js';
import {
  helperConfirmationTrait,
  registerToolConfirmResolver,
  type HelperConfirmationTrait,
} from './helper-confirmation-traits.js';
import { GEMINI_HELPER_SEARCH_TOOL } from './helper-web-search-tool.js';
import {
  evalFlag,
  parseToolArgs,
  zodToToolSchema,
  type ActionEffects,
  type AgentActionContext,
  type AgentToolSpec,
  type AnyAgentToolDef,
  type JsonSchema,
} from './agent-action-types.js';
import {
  codeCheckTool,
  resourcePatchTool,
  resourceReadTool,
  resourceSaveTool,
} from './actions/resource-actions.js';
import { chatManageTool } from './actions/chat-actions.js';
import { contextNotesTool } from './actions/context-actions.js';
import { outlineManageTool, storyEditTool } from './actions/story-actions.js';
import { illustrationManageTool } from './actions/illustration-actions.js';
import { settingsManageTool } from './actions/settings-actions.js';
import {
  dbQueryTool,
  guideReadTool,
  helperAskTool,
  taskControlTool,
} from './actions/workspace-actions.js';

export type { AgentToolSpec, JsonSchema } from './agent-action-types.js';
export { parseToolArgs, zodToToolSchema } from './agent-action-types.js';

export const MCP_DELETE_SETTING = 'Allow deletion over MCP without confirmation';
export const MCP_SETTINGS_MENU = 'Assistant and MCP';

export const AGENT_TOOL_REGISTRY: readonly AnyAgentToolDef[] = [
  dbQueryTool,
  resourceReadTool,
  resourcePatchTool,
  resourceSaveTool,
  codeCheckTool,
  chatManageTool,
  storyEditTool,
  outlineManageTool,
  contextNotesTool,
  illustrationManageTool,
  settingsManageTool,
  guideReadTool,
  taskControlTool,
  helperAskTool,
];

function resolveEffects(
  tool: AnyAgentToolDef,
  args: Record<string, unknown>
): ActionEffects<any> | undefined {
  if (tool.kind === 'single') return tool.effects;
  const action = typeof args.action === 'string' ? args.action : '';
  return tool.actions[action]?.effects;
}

function deriveToolSpec(tool: AnyAgentToolDef): AgentToolSpec {
  const inputSchema = zodToToolSchema(tool.schema);
  const definition: ProviderTool = {
    name: tool.name,
    description: tool.description,
    inputSchema,
  };
  if (tool.kind === 'single') {
    const { effects } = tool;
    return {
      name: tool.name,
      definition,
      mcpExposed: tool.mcpExposed,
      readOnly: effects.readOnly,
      ...(effects.deletes ? { deletes: effects.deletes } : {}),
      ...(effects.reviewAllowed !== undefined ? { reviewAllowed: effects.reviewAllowed } : {}),
      ...(effects.chatScoped !== undefined ? { chatScoped: effects.chatScoped } : {}),
      ...(effects.returnsImage !== undefined
        ? {
            returnsImage:
              typeof effects.returnsImage === 'function'
                ? effects.returnsImage
                : () => effects.returnsImage === true,
          }
        : {}),
    };
  }
  const entries = tool.actionNames.map(
    (action) => [action, tool.actions[action]!.effects] as const
  );
  const allReadOnly = entries.every(([, e]) => e.readOnly === true);
  const noneReadOnly = entries.every(([, e]) => e.readOnly === false);
  const allReviewAllowed = entries.every(([, e]) => e.reviewAllowed === true);
  const anyReviewAllowed = entries.some(
    ([, e]) => e.reviewAllowed !== undefined && e.reviewAllowed !== false
  );
  const allChatScoped = entries.every(([, e]) => e.chatScoped === true);
  const anyChatScoped = entries.some(
    ([, e]) => e.chatScoped !== undefined && e.chatScoped !== false
  );
  const anyReturnsImage = entries.some(
    ([, e]) => e.returnsImage !== undefined && e.returnsImage !== false
  );
  const paidActions = entries.filter(([, e]) => e.paid === true).map(([name]) => name);
  const mcpBlockedActions = entries.filter(([, e]) => e.mcp === false).map(([name]) => name);
  const hasDynamicDelete = entries.some(([, e]) => typeof e.deletes === 'function');
  const staticDeletes = entries.filter(([, e]) => e.deletes === true).map(([name]) => name);

  return {
    name: tool.name,
    definition,
    mcpExposed: tool.mcpExposed,
    actions: tool.actionNames,
    readOnly: allReadOnly
      ? true
      : noneReadOnly
        ? false
        : (args) => {
            const effects = resolveEffects(tool, args);
            return effects ? evalFlag(effects.readOnly, args) : false;
          },
    ...(hasDynamicDelete
      ? {
          deletes: (args) => {
            const effects = resolveEffects(tool, args);
            return effects ? evalFlag(effects.deletes, args) : false;
          },
        }
      : staticDeletes.length
        ? { deletes: staticDeletes }
        : {}),
    ...(paidActions.length ? { paidActions } : {}),
    ...(mcpBlockedActions.length ? { mcpBlockedActions } : {}),
    ...(allReviewAllowed
      ? { reviewAllowed: true }
      : anyReviewAllowed
        ? {
            reviewAllowed: (args) => {
              const effects = resolveEffects(tool, args);
              return effects ? evalFlag(effects.reviewAllowed, args) : false;
            },
          }
        : {}),
    ...(allChatScoped
      ? { chatScoped: true }
      : anyChatScoped
        ? {
            chatScoped: (args) => {
              const effects = resolveEffects(tool, args);
              return effects ? evalFlag(effects.chatScoped, args) : false;
            },
          }
        : {}),
    ...(anyReturnsImage
      ? {
          returnsImage: (args) => {
            const effects = resolveEffects(tool, args);
            return effects ? evalFlag(effects.returnsImage, args) : false;
          },
        }
      : {}),
  };
}

export const AGENT_TOOL_SPECS: readonly AgentToolSpec[] = AGENT_TOOL_REGISTRY.map(deriveToolSpec);

const HELPER_READ_DESCRIPTIONS: Record<string, string> = {
  'knowledge.search':
    "Search or browse this chat's frozen bot, persona, and module lore (use db_query or resource_read for live library or other chats). Modes: search (all terms, or empty to list), relevant (ranked partial matches), browse (packages/folders via nodeRef).",
  'knowledge.read':
    'Read full text for 1–16 reference ids from knowledge.search. Follow nextIndex or nextOffset if truncated.',
  'skills.list': 'List or search available writing guides. Load full text with skills.load.',
  'skills.load': 'Read one writing guide by id from skills.list. Follow nextOffset if truncated.',
};

export const HELPER_WRITING_READ_TOOLS: ProviderTool[] = MAIN_READ_TOOLS.map((tool) => {
  const description = HELPER_READ_DESCRIPTIONS[tool.name];
  return description ? { ...tool, description } : tool;
});

const WRITING_READ_NAMES = new Set(MAIN_READ_TOOLS.map((tool) => tool.name));
const TOOL_BY_NAME = new Map(AGENT_TOOL_REGISTRY.map((tool) => [tool.name, tool]));
const SPEC_BY_NAME = new Map(AGENT_TOOL_SPECS.map((spec) => [spec.name, spec]));

export function findAgentTool(name: string): AnyAgentToolDef | undefined {
  return TOOL_BY_NAME.get(name);
}

export function findAgentToolSpec(name: string): AgentToolSpec | undefined {
  return SPEC_BY_NAME.get(name);
}

export function isAgentToolDelete(spec: AgentToolSpec, args: Record<string, unknown>): boolean {
  if (spec.deletes === true) return true;
  if (Array.isArray(spec.deletes))
    return typeof args.action === 'string' && spec.deletes.includes(args.action);
  if (typeof spec.deletes === 'function') return spec.deletes(args);
  return false;
}

export function isAgentToolReadOnly(spec: AgentToolSpec, args: Record<string, unknown>): boolean {
  return typeof spec.readOnly === 'function' ? spec.readOnly(args) : spec.readOnly;
}

function resolveRegistryConfirmationTrait(
  name: string,
  args: Record<string, unknown>
): HelperConfirmationTrait | undefined {
  const tool = TOOL_BY_NAME.get(name);
  if (!tool) return undefined;
  const effects = resolveEffects(tool, args);
  const confirm = effects?.confirm;
  if (typeof confirm === 'function') {
    const resolved = confirm(args);
    return resolved === false ? undefined : resolved;
  }
  if (confirm === 'delete' || confirm === 'paid') return confirm;
  return undefined;
}

registerToolConfirmResolver(resolveRegistryConfirmationTrait);

export { helperConfirmationTrait };

export function agentToolTraits(name: string, args: Record<string, unknown> = {}) {
  if (WRITING_READ_NAMES.has(name)) {
    return {
      readOnly: true,
      confirmation: undefined,
      reviewAllowed: true,
      chatScoped: true,
      writingRead: true,
      writing: true,
    };
  }
  if (name === 'web_search' || name === 'web.search') {
    return {
      readOnly: true,
      confirmation: undefined,
      reviewAllowed: true,
      chatScoped: false,
      writingRead: false,
      writing: false,
    };
  }
  const tool = TOOL_BY_NAME.get(name);
  const spec = SPEC_BY_NAME.get(name);
  if (!tool || !spec) {
    return {
      readOnly: false,
      confirmation: helperConfirmationTrait(name, args),
      reviewAllowed: false,
      chatScoped: false,
      writingRead: false,
      writing: false,
    };
  }
  const effects = resolveEffects(tool, args);
  return {
    readOnly: isAgentToolReadOnly(spec, args),
    confirmation: helperConfirmationTrait(name, args),
    reviewAllowed: effects ? evalFlag(effects.reviewAllowed, args) : false,
    chatScoped: effects ? evalFlag(effects.chatScoped, args) : false,
    writingRead: false,
    writing: effects ? evalFlag(effects.writingSnapshot, args) : false,
  };
}

export function helperToolDefinitions(options: {
  review: boolean;
  separateWebSearch: boolean;
}): ProviderTool[] {
  const tools = AGENT_TOOL_SPECS.filter((spec) =>
    options.review ? spec.reviewAllowed !== undefined && spec.reviewAllowed !== false : true
  ).map((spec) => spec.definition);
  return [
    ...tools,
    ...(options.review ? HELPER_WRITING_READ_TOOLS : []),
    ...(options.separateWebSearch ? [{ ...GEMINI_HELPER_SEARCH_TOOL, name: 'web_search' }] : []),
  ];
}

export async function executeAgentTool(
  name: string,
  rawInput: unknown,
  ctx: AgentActionContext,
  validatedInput?: Record<string, unknown>
): Promise<unknown> {
  const tool = TOOL_BY_NAME.get(name);
  if (!tool) throw new HelperToolError(400, 'UNKNOWN_HELPER_TOOL');
  const validated =
    validatedInput ?? (parseToolArgs(tool.schema, rawInput) as Record<string, unknown>);
  const rawRecord = (
    rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {}
  ) as Record<string, unknown>;

  let effects: ActionEffects<any>;
  let handler: (args: any, ctx: AgentActionContext, raw: Record<string, unknown>) => unknown;
  let action = '';

  if (tool.kind === 'single') {
    effects = tool.effects;
    handler = tool.handler;
  } else {
    action = String(validated.action);
    const entry = tool.actions[action];
    if (!entry) throw new HelperToolError(400, 'INVALID_ARGUMENTS', `unknown action ${action}`);
    effects = entry.effects;
    handler = entry.handler;
  }

  if (ctx.mode === 'mcp') {
    if (!tool.mcpExposed || effects.mcp === false) {
      throw new HelperToolError(
        403,
        'MCP_OPERATION_UNAVAILABLE',
        `${tool.name}${action ? ` action=${action}` : ''} is not available over MCP; run it in the Uimori app.`
      );
    }
    if (effects.mcp === 'read' && !evalFlag(effects.readOnly, validated)) {
      throw new HelperToolError(
        403,
        'MCP_OPERATION_UNAVAILABLE',
        `Over MCP ${tool.name}${action ? ` ${action}` : ''} supports read only.`
      );
    }
    if (evalFlag(effects.deletes, validated) && !mcpDeleteAllowed(ctx.store)) {
      throw new HelperToolError(
        403,
        'MCP_DELETE_DISABLED',
        `${tool.name}${action ? ` ${action}` : ''} deletes, and the owner has not allowed deletion over MCP. Nothing was changed. The owner can turn on "${MCP_DELETE_SETTING}" under Settings, ${MCP_SETTINGS_MENU} in the app, or delete it there.`
      );
    }
  }

  return await handler(validated, ctx, rawRecord);
}

const DELETE_PATTERN = /delete|remove/iu;

export function assertAgentToolSafety(specs: readonly AgentToolSpec[] = AGENT_TOOL_SPECS) {
  for (const spec of specs) {
    if (!spec.mcpExposed) continue;
    const blocked = new Set(spec.mcpBlockedActions ?? []);
    if (spec.actions) {
      for (const action of spec.actions) {
        if (blocked.has(action)) continue;
        const trait = helperConfirmationTrait(spec.name, { action });
        if (trait === 'paid' || spec.paidActions?.includes(action))
          throw new Error(`MCP paid action must be blocked: ${spec.name}.${action}`);
        if (
          (trait === 'delete' || DELETE_PATTERN.test(action)) &&
          !isAgentToolDelete(spec, { action })
        )
          throw new Error(
            `MCP delete action must be guarded under deletes: ${spec.name}.${action}`
          );
      }
      const schema = spec.definition.inputSchema;
      const schemaProps =
        schema && typeof schema === 'object' && !Array.isArray(schema)
          ? (schema as { properties?: Record<string, unknown> }).properties
          : undefined;
      const opsProp = schemaProps?.operations as
        | { items?: { properties?: { op?: { enum?: unknown[] } } } }
        | undefined;
      const nestedOps = Array.isArray(opsProp?.items?.properties?.op?.enum)
        ? opsProp.items.properties.op.enum.map(String)
        : [];
      for (const op of nestedOps) {
        if (!DELETE_PATTERN.test(op)) continue;
        const sampleAction = spec.actions.find(
          (candidate) => !blocked.has(candidate) && candidate !== 'read'
        );
        if (
          sampleAction &&
          !isAgentToolDelete(spec, { action: sampleAction, operations: [{ op }] })
        ) {
          throw new Error(
            `MCP nested delete operation must be guarded under deletes: ${spec.name}.${sampleAction}(op=${op})`
          );
        }
      }
    } else {
      const trait = helperConfirmationTrait(spec.name);
      if (trait === 'paid') throw new Error(`MCP paid tool must not be exposed: ${spec.name}`);
      if ((trait === 'delete' || DELETE_PATTERN.test(spec.name)) && !isAgentToolDelete(spec, {}))
        throw new Error(`MCP delete tool must be guarded under deletes: ${spec.name}`);
    }
  }
}

function assertConfirmationGates(effects: ActionEffects<any>, label: string) {
  if (effects.paid && effects.confirm !== 'paid')
    throw new Error(`Paid action must require paid confirmation: ${label}`);
  if (effects.deletes === true && effects.confirm !== 'delete')
    throw new Error(`Delete action must require delete confirmation: ${label}`);
  if (typeof effects.deletes === 'function' && typeof effects.confirm !== 'function')
    throw new Error(`Conditional delete must decide its confirmation per call: ${label}`);
  if (effects.confirm === 'delete' && !effects.deletes)
    throw new Error(`Delete confirmation must be guarded under deletes: ${label}`);
}

export function assertRegistryIntegrity(
  registry: readonly AnyAgentToolDef[] = AGENT_TOOL_REGISTRY
) {
  for (const tool of registry) {
    const schema = (
      registry === AGENT_TOOL_REGISTRY
        ? (SPEC_BY_NAME.get(tool.name)?.definition.inputSchema ?? zodToToolSchema(tool.schema))
        : zodToToolSchema(tool.schema)
    ) as JsonSchema;
    if (schema.type !== 'object' || 'oneOf' in schema || 'anyOf' in schema || 'allOf' in schema)
      throw new Error(`Tool root schema must be a plain object: ${tool.name}`);
    if (tool.kind === 'single') {
      if (tool.effects.readOnly === true && tool.effects.receipt === true)
        throw new Error(`Read-only tool cannot declare receipt: ${tool.name}`);
      assertConfirmationGates(tool.effects, tool.name);
      if (tool.mcpExposed && (tool.effects.paid || tool.effects.confirm === 'paid'))
        throw new Error(`MCP paid tool must not be exposed: ${tool.name}`);
      continue;
    }
    const actionProp = schema.properties?.action as { enum?: unknown[] } | undefined;
    const schemaActions = Array.isArray(actionProp?.enum) ? actionProp.enum.map(String) : [];
    const handlerActions = Object.keys(tool.actions);
    if (
      schemaActions.length !== tool.actionNames.length ||
      handlerActions.length !== tool.actionNames.length ||
      !tool.actionNames.every(
        (name) => schemaActions.includes(name) && handlerActions.includes(name)
      )
    )
      throw new Error(`Action schema/handler mismatch on tool ${tool.name}`);
    for (const action of tool.actionNames) {
      const { effects } = tool.actions[action]!;
      if (effects.readOnly === true && effects.receipt === true)
        throw new Error(`Read-only action cannot declare receipt: ${tool.name}.${action}`);
      assertConfirmationGates(effects, `${tool.name}.${action}`);
      if (tool.mcpExposed && effects.mcp !== false) {
        if (effects.paid || effects.confirm === 'paid')
          throw new Error(`MCP paid action must be blocked: ${tool.name}.${action}`);
        if ((DELETE_PATTERN.test(action) || effects.confirm === 'delete') && !effects.deletes)
          throw new Error(
            `MCP delete action must be guarded under deletes: ${tool.name}.${action}`
          );
      }
    }
  }
}

assertRegistryIntegrity();
assertAgentToolSafety();
