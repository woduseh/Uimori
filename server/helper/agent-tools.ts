import type { ProviderTool } from '../../core/transport.js';
import { HelperToolError } from '../app-errors.js';
import { mcpDeleteAllowed, mcpPaidGenerationAllowed } from './agent-permissions.js';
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
import { entityManageTool } from './actions/entity-actions.js';
import { chatManageTool } from './actions/chat-actions.js';
import { contextNotesTool } from './actions/context-actions.js';
import { storyEditTool } from './actions/story-actions.js';
import { illustrationManageTool } from './actions/illustration-actions.js';
import { imageStudioTool } from './actions/image-studio-actions.js';
import { settingsManageTool } from './actions/settings-actions.js';
import { dbQueryTool, guideReadTool, taskControlTool } from './actions/workspace-actions.js';

export type { AgentToolSpec, JsonSchema } from './agent-action-types.js';
export { parseToolArgs, zodToToolSchema } from './agent-action-types.js';

export const MCP_DELETE_SETTING = 'Allow deletion over MCP without confirmation';
export const MCP_PAID_SETTING = 'Allow paid generation over MCP';
export const MCP_SETTINGS_MENU = 'Agents and subscriptions';

export const AGENT_TOOL_REGISTRY: readonly AnyAgentToolDef[] = [
  dbQueryTool,
  resourceReadTool,
  resourcePatchTool,
  resourceSaveTool,
  entityManageTool,
  codeCheckTool,
  chatManageTool,
  storyEditTool,
  contextNotesTool,
  illustrationManageTool,
  imageStudioTool,
  settingsManageTool,
  guideReadTool,
  taskControlTool,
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
      ...(effects.paid ? { paid: true } : {}),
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

export function isAgentToolPaid(spec: AgentToolSpec, args: Record<string, unknown>): boolean {
  if (spec.paid === true) return true;
  if (Array.isArray(spec.paidActions))
    return typeof args.action === 'string' && spec.paidActions.includes(args.action);
  return false;
}

export function isAgentToolReadOnly(spec: AgentToolSpec, args: Record<string, unknown>): boolean {
  return typeof spec.readOnly === 'function' ? spec.readOnly(args) : spec.readOnly;
}

export function agentToolConfirmTrait(
  name: string,
  args: Record<string, unknown> = {}
): 'delete' | 'paid' | undefined {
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
    if (evalFlag(effects.paid, validated) && !mcpPaidGenerationAllowed(ctx.store)) {
      throw new HelperToolError(
        403,
        'MCP_PAID_GENERATION_DISABLED',
        `${tool.name}${action ? ` ${action}` : ''} runs paid model or illustration generation, and the owner has not allowed paid generation over MCP. Nothing was started. The owner can turn on "${MCP_PAID_SETTING}" under Settings, ${MCP_SETTINGS_MENU} in the app, or run it there.`
      );
    }
  }

  return await handler(validated, ctx, rawRecord);
}

const DELETE_PATTERN = /delete|remove/iu;
const PAID_ACTION_PATTERN =
  /^(?:scene_request|scene_translate|cut_redraw|cut_revise|vertex_compare)$/iu;

export function assertAgentToolSafety(specs: readonly AgentToolSpec[] = AGENT_TOOL_SPECS) {
  for (const spec of specs) {
    if (!spec.mcpExposed) continue;
    const blocked = new Set(spec.mcpBlockedActions ?? []);
    if (spec.actions) {
      for (const action of spec.actions) {
        if (blocked.has(action)) continue;
        const trait = agentToolConfirmTrait(spec.name, { action });
        if (
          (trait === 'paid' || PAID_ACTION_PATTERN.test(action)) &&
          !isAgentToolPaid(spec, { action })
        )
          throw new Error(`MCP paid action must be guarded under paid: ${spec.name}.${action}`);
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
      const trait = agentToolConfirmTrait(spec.name);
      if (trait === 'paid' && !isAgentToolPaid(spec, {}))
        throw new Error(`MCP paid tool must be guarded under paid: ${spec.name}`);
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
      if (tool.mcpExposed && tool.effects.confirm === 'paid' && !tool.effects.paid)
        throw new Error(`MCP paid tool must be guarded under paid: ${tool.name}`);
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
        if ((PAID_ACTION_PATTERN.test(action) || effects.confirm === 'paid') && !effects.paid)
          throw new Error(`MCP paid action must be guarded under paid: ${tool.name}.${action}`);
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
