import { randomUUID } from 'node:crypto';
import { applyOutlineBody } from '#contracts/operations';
import { mcpDeleteAllowed } from './agent-permissions.js';
import {
  AGENT_TOOL_SPECS,
  assertAgentToolSafety,
  checkedToolArguments,
  findAgentToolSpec,
  isAgentToolDelete,
  isAgentToolReadOnly,
  type AgentToolSpec,
  type JsonSchema,
} from './agent-tools.js';
import { HelperToolError } from '../app-errors.js';
import { readHelperOptions } from '../chat/chat-options.js';
import { ChatOverridesStore } from '../chat/chat-overrides.js';
import { executeDbQuery } from '../db/db-query.js';
import { parseInput } from '../endpoint.js';
import { deleteListedChat } from './helper-chat-lifecycle-tools.js';
import { readHelperChatOrganization } from './helper-chat-organization-tools.js';
import { readHelperChatState } from './helper-chat-state-tools.js';
import { invokeHelperCodeTool } from './helper-code-tools.js';
import { readHelperChatContext } from './helper-context.js';
import { invokeHelperGuideTool } from './helper-guide-tools.js';
import {
  deleteIllustrationCut,
  inspectIllustrationCut,
  listIllustrationCuts,
  readIllustrationCutImage,
  readIllustrationScene,
} from './helper-illustration-cuts.js';
import { readIllustrationProfiles } from './helper-illustration-profiles.js';
import {
  listHelperImages,
  listIllustrationHelperImages,
  readHelperImage,
  readIllustrationHelperImage,
} from './helper-image-tools.js';
import { readHelperChatLore } from './helper-lore-read.js';
import { invokePresentationTool } from './helper-presentation-tools.js';
import {
  deletePromptCombination,
  readHelperPromptCombinations,
} from './helper-prompt-combination-tools.js';
import { tokenFit } from './helper-read-fit.js';
import { invokeResourceTool } from './helper-resource-tools.js';
import { invokeHelperSceneTool } from './helper-scene-tools.js';
import { invokeHelperSettingsTool } from './helper-settings-tools.js';
import {
  listHelperChats,
  organizeHelperLibrary,
  readHelperArtifact,
  readHelperChatIndex,
} from './helper-store-operations.js';
import { readTaskTool } from './helper-task-tools.js';
import { helperToolError } from './helper-tool-error.js';
import { readVertexLocations } from './helper-vertex-location-tools.js';
import { HelperWorkspace } from './helper-workspace.js';
import { readIllustrationContinuity } from '../illustration/illustration-continuity.js';
import { applyChatBulkReplace, previewChatBulkReplace } from '../chat/bulk-replace.js';
import { sceneMemo, sceneMemos, setSceneMemo } from '../chat/scene-memos.js';
import { applyOutlineBatch } from '../story/outline-routes.js';
import { readHelperOutline } from '../story/outline-read.js';
import { readChatWorldState, saveChatWorldState } from '../story/world-state.js';
import { normalizeStoryGuideCards } from '../../core/story-guide.js';
import { chatTitle, number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';

export type McpEffects = {
  chatChanged: (chatId: string) => void;
  chatDeleted: (chatId: string) => void;
  sceneChanged: (sourceId: string) => void;
};
export type McpPorts = { store: Store; signal: AbortSignal } & McpEffects;

export const MCP_READ_TOKEN_BUDGET = 32_000;
export const MCP_DELETE_SETTING = 'Allow deletion over MCP without confirmation';
export const MCP_SETTINGS_MENU = 'Assistant and MCP';

const mcpReadFit = tokenFit(MCP_READ_TOKEN_BUDGET);

assertAgentToolSafety(AGENT_TOOL_SPECS);

type McpToolEntry = {
  spec: AgentToolSpec;
  definition: {
    name: string;
    description: string;
    inputSchema: JsonSchema;
    annotations: { readOnlyHint: boolean; openWorldHint: false };
  };
};

const MCP_TOOLS: McpToolEntry[] = AGENT_TOOL_SPECS.filter((spec) => spec.mcpExposed).map((spec) => {
  const schema = structuredClone(spec.definition.inputSchema) as JsonSchema;
  if (spec.name === 'resource_read' && schema.properties?.source) {
    schema.properties = {
      ...schema.properties,
      source: {
        type: 'string',
        enum: ['saved'],
        description: 'Over MCP only saved library resources are available.',
      },
    };
  }
  const description = spec.mcpReadBudgetNote
    ? `${spec.definition.description} Over MCP each response page is capped at about ${MCP_READ_TOKEN_BUDGET} tokens.`
    : spec.definition.description;
  return {
    spec,
    definition: {
      name: spec.name,
      description,
      inputSchema: schema,
      annotations: {
        readOnlyHint: spec.readOnly === true,
        openWorldHint: false,
      },
    },
  };
});

export const mcpToolDefinitions = () => MCP_TOOLS.map((entry) => entry.definition);

export class McpUnknownToolError extends Error {}

const textContent = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }];
type ImageRead = { result: unknown; resolved: { mime: string; base64: string } };
const imageBlock = (read: unknown) => {
  const { result, resolved } = read as ImageRead;
  return {
    value: result,
    image: { type: 'image' as const, data: resolved.base64, mimeType: resolved.mime },
  };
};

function requireChatId(args: Record<string, unknown>): string {
  if (args.chatId === undefined)
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'missing argument chatId');
  return text(args.chatId, 'chat ID', 100);
}

function stripAction(args: Record<string, unknown>): Record<string, unknown> {
  const { action: _action, ...rest } = args;
  return rest;
}

function stripChatAndAction(args: Record<string, unknown>): Record<string, unknown> {
  const { action: _action, chatId: _chatId, ...rest } = args;
  return rest;
}

async function dispatchMcpTool(
  spec: AgentToolSpec,
  args: Record<string, unknown>,
  ports: McpPorts
): Promise<{ value: unknown; image?: { type: 'image'; data: string; mimeType: string } }> {
  const { store, signal } = ports;
  const action = typeof args.action === 'string' ? args.action : '';

  if (spec.mcpBlockedActions?.includes(action)) {
    throw new HelperToolError(
      403,
      'MCP_OPERATION_UNAVAILABLE',
      `${spec.name} action=${action} is not available over MCP; run it in the Uimori app.`
    );
  }
  if (isAgentToolDelete(spec, args) && !mcpDeleteAllowed(store)) {
    throw new HelperToolError(
      403,
      'MCP_DELETE_DISABLED',
      `${spec.name}${action ? ` ${action}` : ''} deletes, and the owner has not allowed deletion over MCP. Nothing was changed. The owner can turn on "${MCP_DELETE_SETTING}" under Settings, ${MCP_SETTINGS_MENU} in the app, or delete it there.`
    );
  }

  switch (spec.name) {
    case 'db_query':
      return { value: executeDbQuery(store.path, args) };

    case 'guide_read':
      return { value: invokeHelperGuideTool(args) };

    case 'resource_read': {
      if (args.source === 'editor')
        throw new HelperToolError(
          400,
          'DATA_SCOPE_INVALID',
          'Over MCP only saved library resources are available.'
        );
      const { source: _source, action: readAction, ...rest } = args;
      if (rest.kind === 'image') {
        const { kind: _kind, ...imageArgs } = rest;
        if (readAction === 'list') return { value: listHelperImages(store, imageArgs) };
        return imageBlock(await readHelperImage(store, imageArgs, signal));
      }
      if (readAction === 'list' || readAction === 'guide') {
        if (rest.kind !== 'theme' && rest.kind !== 'illustration-preset')
          throw new HelperToolError(
            400,
            'INVALID_ARGUMENTS',
            'list/guide requires theme or illustration-preset'
          );
        return { value: invokeResourceTool(store, `${rest.kind}.${readAction}`, {}, mcpReadFit) };
      }
      if (Array.isArray(rest.items))
        return {
          value: invokeResourceTool(store, 'resource.readMany', { items: rest.items }, mcpReadFit),
        };
      return { value: invokeResourceTool(store, 'resource.read', rest, mcpReadFit) };
    }

    case 'resource_patch': {
      if (Array.isArray(args.items))
        return {
          value: invokeResourceTool(store, 'resource.patchMany', { items: args.items }, mcpReadFit),
        };
      return { value: invokeResourceTool(store, 'resource.patch', args, mcpReadFit) };
    }

    case 'resource_save': {
      const rest = stripAction(args);
      if (action === 'save')
        return { value: invokeResourceTool(store, 'resource.save', rest, mcpReadFit) };
      if (action === 'clone')
        return { value: invokeResourceTool(store, 'resource.clone', rest, mcpReadFit) };
      if (action === 'undo')
        return { value: invokeResourceTool(store, 'resource.undo', rest, mcpReadFit) };
      if (action === 'delete')
        return { value: invokeResourceTool(store, 'resource.delete', rest, mcpReadFit) };
      if (action === 'image_metadata')
        return { value: invokeResourceTool(store, 'image.update-metadata', rest, mcpReadFit) };
      if (action === 'organize') {
        const { folderAction, body, ...extra } = rest;
        if (Object.keys(extra).length)
          throw new HelperToolError(
            400,
            'INVALID_ARGUMENTS',
            `unknown argument ${Object.keys(extra).join(', ')}`
          );
        return {
          value: organizeHelperLibrary(store, {
            action: folderAction ?? 'read',
            ...(body !== undefined ? { body } : {}),
          }),
        };
      }
      throw new HelperToolError(400, 'INVALID_ARGUMENTS', `unknown action ${action}`);
    }

    case 'code_check': {
      const rest = stripAction(args);
      if (action === 'preset_validate')
        return { value: invokeResourceTool(store, 'preset.validate', rest, mcpReadFit) };
      return {
        value: await invokeHelperCodeTool(store, `code.${action}`, rest, signal, mcpReadFit),
      };
    }

    case 'chat_manage': {
      if (action === 'list') return { value: listHelperChats(store, stripAction(args)) };
      if (action === 'read')
        return { value: readHelperChatIndex(store, requireChatId(args), stripChatAndAction(args)) };
      if (action === 'rename') {
        const chatId = requireChatId(args);
        return {
          value: store.renameChat(
            chatId,
            chatTitle(args.title),
            number(args.expectedRevision, 'title revision', 0)
          ),
        };
      }
      if (action === 'delete') {
        const { result } = deleteListedChat(store, requireChatId(args));
        ports.chatDeleted(result.chatId);
        return { value: result };
      }
      if (action === 'profile_read')
        return {
          value: await readHelperChatState(
            store,
            requireChatId(args),
            'chat.profile.read',
            stripChatAndAction(args),
            mcpReadFit
          ),
        };
      if (action === 'preview')
        return {
          value: await readHelperChatState(
            store,
            requireChatId(args),
            'chat.preview',
            stripChatAndAction(args),
            mcpReadFit
          ),
        };
      if (action === 'bookmark') {
        if (args.bookmarkAction && args.bookmarkAction !== 'read')
          throw new HelperToolError(
            403,
            'MCP_OPERATION_UNAVAILABLE',
            'Over MCP chat_manage bookmark supports read only.'
          );
        return {
          value: await readHelperChatState(
            store,
            requireChatId(args),
            'chat.bookmark',
            { action: 'read' },
            mcpReadFit
          ),
        };
      }
      if (action === 'organize') {
        if (args.organizeAction && args.organizeAction !== 'read')
          throw new HelperToolError(
            403,
            'MCP_OPERATION_UNAVAILABLE',
            'Over MCP chat_manage organize supports read only.'
          );
        return {
          value: readHelperChatOrganization(store, { action: 'read', botId: args.botId }),
        };
      }
      throw new HelperToolError(
        403,
        'MCP_OPERATION_UNAVAILABLE',
        `chat_manage action=${action} is only available inside the Uimori app.`
      );
    }

    case 'story_edit': {
      if (action === 'artifact_read')
        return {
          value: readHelperArtifact(new HelperWorkspace(store), stripAction(args), mcpReadFit),
        };
      const chatId = requireChatId(args);
      const rest = stripChatAndAction(args);
      if (action === 'lore')
        return {
          value: await readHelperChatState(store, chatId, 'scene.lore', rest, mcpReadFit),
        };
      if (action === 'read' || action === 'search' || action === 'versions')
        return {
          value: invokeHelperSceneTool(store, chatId, `scene.${action}`, rest, mcpReadFit),
        };
      if (action === 'patch' || action === 'patch_many' || action === 'restore') {
        const legacy = action === 'patch_many' ? 'scene.patchMany' : `scene.${action}`;
        const result = invokeHelperSceneTool(store, chatId, legacy, rest, mcpReadFit, {
          schedulePlacement: false,
        }) as { changed?: boolean; sourceId?: unknown; sourceIds?: unknown };
        if (result.changed) {
          const ids = Array.isArray(result.sourceIds) ? result.sourceIds : [result.sourceId];
          for (const id of new Set(ids)) if (typeof id === 'string') ports.sceneChanged(id);
        }
        return { value: result };
      }
      if (action === 'memo_read') {
        store.chat(chatId);
        if (args.sourceId !== undefined) {
          const sid = text(args.sourceId, 'source ID', 100);
          if (store.sourceMetadata(sid).chatId !== chatId)
            throw new HelperToolError(404, 'NOT_FOUND', 'scene not found in chat');
          return { value: { chatId, sourceId: sid, memo: sceneMemo(store, sid) } };
        }
        return {
          value: {
            chatId,
            memos: [...sceneMemos(store, chatId).entries()].map(([sourceId, memo]) => ({
              sourceId,
              memo,
            })),
          },
        };
      }
      if (action === 'memo_write') {
        store.chat(chatId);
        if (args.sourceId === undefined)
          throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'missing argument sourceId');
        const sid = text(args.sourceId, 'source ID', 100);
        if (store.sourceMetadata(sid).chatId !== chatId)
          throw new HelperToolError(404, 'NOT_FOUND', 'scene not found in chat');
        const saved = setSceneMemo(store, sid, { memo: args.memo ?? '' });
        ports.sceneChanged(sid);
        return { value: saved };
      }
      if (action === 'bulk_replace_preview') {
        return {
          value: previewChatBulkReplace(store, chatId, {
            find: rest.find,
            replace: rest.replace ?? '',
            kind: rest.kind ?? rest.target ?? 'original',
            ...(rest.caseSensitive === undefined ? {} : { caseSensitive: rest.caseSensitive }),
          }),
        };
      }
      if (action === 'bulk_replace_apply') {
        const applied = applyChatBulkReplace(
          store,
          chatId,
          {
            find: rest.find,
            replace: rest.replace ?? '',
            kind: rest.kind ?? rest.target ?? 'original',
            ...(rest.caseSensitive === undefined ? {} : { caseSensitive: rest.caseSensitive }),
            targets: rest.targets,
          },
          (sourceId) => ports.sceneChanged(sourceId)
        );
        if (applied.updatedCount > 0) ports.chatChanged(chatId);
        return { value: applied };
      }
      throw new HelperToolError(
        403,
        'MCP_OPERATION_UNAVAILABLE',
        `story_edit action=${action} is only available inside the Uimori app.`
      );
    }

    case 'outline_manage': {
      const chatId = requireChatId(args);
      const rest = stripChatAndAction(args);
      if (action === 'read')
        return { value: readHelperOutline(store, chatId, rest, undefined, mcpReadFit) };
      if (action === 'write') {
        const parsed = parseInput(applyOutlineBody, { operations: args.operations });
        const applied = applyOutlineBatch(store, {
          chatId,
          idempotencyKey: `mcp:${randomUUID()}`,
          operations: parsed.operations,
        });
        ports.chatChanged(chatId);
        return { value: applied.result };
      }
      throw new HelperToolError(400, 'INVALID_ARGUMENTS', `unknown action ${action}`);
    }

    case 'context_notes': {
      const chatId = requireChatId(args);
      const rest = stripChatAndAction(args);
      if (action === 'read') return { value: readHelperChatContext(store, chatId, rest) };
      if (action === 'world_read') return { value: readChatWorldState(store, chatId) };
      if (action === 'world_write') {
        const payload = args.body !== undefined ? args.body : rest;
        const saved = saveChatWorldState(store, chatId, payload);
        ports.chatChanged(chatId);
        return { value: saved };
      }
      if (action === 'guide_cards_write') {
        store.chat(chatId);
        if (!Array.isArray(args.cards))
          throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'cards must be an array');
        const saved = store.storyGuide.saveCards(chatId, normalizeStoryGuideCards(args.cards));
        ports.chatChanged(chatId);
        return { value: { revision: saved.revision, cards: saved.cards } };
      }
      if (action === 'variables_read')
        return {
          value: await readHelperChatState(store, chatId, 'chat.variables.read', rest, mcpReadFit),
        };
      if (action === 'lore_read')
        return {
          value: readHelperChatLore(store, chatId, { action: 'read', ...rest }, mcpReadFit),
        };
      if (action === 'lore_remove') {
        const service = new ChatOverridesStore(store);
        const saved = service.remove(
          chatId,
          { ...record(args.body), operationId: `mcp:${randomUUID()}` },
          'mcp'
        );
        ports.chatChanged(chatId);
        return {
          value: {
            revision: saved.revision,
            overrideId: saved.entry.id,
            selector: saved.entry.selector,
            retired: saved.entry.retired,
          },
        };
      }
      throw new HelperToolError(
        403,
        'MCP_OPERATION_UNAVAILABLE',
        `context_notes action=${action} is only available inside the Uimori app.`
      );
    }

    case 'illustration_manage': {
      const chatId = requireChatId(args);
      const rest = stripChatAndAction(args);
      if (action === 'profiles_read')
        return { value: readIllustrationProfiles(store, chatId, rest) };
      if (action === 'cuts_list') return { value: listIllustrationCuts(store, chatId, rest) };
      if (action === 'scene_read') return { value: readIllustrationScene(store, chatId, rest) };
      if (action === 'continuity_read')
        return { value: readIllustrationContinuity(store, chatId, rest) };
      if (action === 'images_list')
        return { value: listIllustrationHelperImages(store, chatId, rest) };
      if (action === 'image_read')
        return imageBlock(await readIllustrationHelperImage(store, chatId, rest, signal));
      if (action === 'cut_read') {
        if (rest.includeImage === false)
          return { value: inspectIllustrationCut(store, chatId, rest) };
        return imageBlock(await readIllustrationCutImage(store, chatId, rest, signal));
      }
      if (action === 'cut_delete') {
        const result = deleteIllustrationCut(store, chatId, rest, { schedulePlacement: false });
        ports.chatChanged(result.chatId);
        return { value: result };
      }
      throw new HelperToolError(
        403,
        'MCP_OPERATION_UNAVAILABLE',
        `illustration_manage action=${action} is only available inside the Uimori app.`
      );
    }

    case 'settings_manage': {
      const { action: _action, chatId, ...rest } = args;
      const scopedChat = chatId === undefined ? undefined : text(chatId, 'chat ID', 100);
      if (action === 'read')
        return { value: invokeHelperSettingsTool(store, 'settings.read', rest, scopedChat) };
      if (action === 'models_list')
        return { value: invokeHelperSettingsTool(store, 'model.list', rest) };
      if (action === 'model_pricing_read')
        return { value: invokeHelperSettingsTool(store, 'model.pricing.read', rest) };
      if (action === 'model_parameters_read')
        return { value: invokeHelperSettingsTool(store, 'model.parameters.read', rest) };
      if (action === 'usage_read')
        return { value: invokeHelperSettingsTool(store, 'usage.read', rest) };
      if (action === 'model_delete')
        return { value: invokeHelperSettingsTool(store, 'model.delete', rest) };
      if (action === 'vertex_read') return { value: readVertexLocations(store, rest) };
      if (action === 'options_read')
        return { value: readHelperOptions(store, requireChatId(args), rest) };
      if (action === 'combinations_list')
        return { value: readHelperPromptCombinations(store, rest) };
      if (action === 'combination_delete')
        return { value: deletePromptCombination(store, rest).result };
      if (action === 'presentation_list') {
        const kind = rest.kind === 'palette' ? 'palette.list' : 'font.list';
        return { value: invokePresentationTool(store, kind, {}) };
      }
      if (action === 'presentation_delete') {
        const { kind, ...target } = rest;
        const legacy = kind === 'palette' ? 'palette.delete' : 'font.delete';
        return { value: invokePresentationTool(store, legacy, target) };
      }
      throw new HelperToolError(
        403,
        'MCP_OPERATION_UNAVAILABLE',
        `settings_manage action=${action} is only available inside the Uimori app.`
      );
    }

    case 'task_control': {
      const rest = stripAction(args);
      if (action === 'list') return { value: readTaskTool(store, 'task.list', rest) };
      if (action === 'inspect') return { value: readTaskTool(store, 'task.inspect', rest) };
      throw new HelperToolError(
        403,
        'MCP_OPERATION_UNAVAILABLE',
        `task_control action=${action} is not available over MCP; run it in the Uimori app.`
      );
    }
  }
  throw new McpUnknownToolError(spec.name);
}

export async function executeMcpTool(name: string, rawInput: unknown, ports: McpPorts) {
  const entry = MCP_TOOLS.find((candidate) => candidate.spec.name === name);
  if (!entry) throw new McpUnknownToolError(name);
  const preArgs =
    rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {};
  const readOnly = isAgentToolReadOnly(entry.spec, preArgs);
  try {
    const args = checkedToolArguments(entry.definition.inputSchema, rawInput);
    const actualReadOnly = isAgentToolReadOnly(entry.spec, args);
    const { value, image } = await dispatchMcpTool(entry.spec, args, ports);
    if (!actualReadOnly) ports.store.changed(null);
    return { content: [...textContent(value), ...(image ? [image] : [])] };
  } catch (error) {
    ports.signal.throwIfAborted();
    const failure = helperToolError(error, readOnly, name);
    return { content: textContent(failure), isError: true };
  }
}

export { findAgentToolSpec };
