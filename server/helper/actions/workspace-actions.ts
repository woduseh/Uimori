import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { REQUEST_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import { HelperToolError } from '../../app-errors.js';
import { executeDbQueryAsync } from '../../db/db-query.js';
import type { MultiActionToolDef, SingleToolDef } from '../agent-action-types.js';
import { previewNextRequest } from '../../execution/request-preview.js';
import { invokeHelperGuideTool } from '../helper-guide-tools.js';
import { requestHelperScene, translateHelperScene } from '../helper-scene-generation-tools.js';
import { inspectHelperTask, listHelperTasks } from '../helper-task-tools.js';
import {
  itemId,
  nonNegInt,
  nullableId,
  omitAction,
  omitChatAndAction,
  openObject,
  posInt,
} from './schema-primitives.js';

const dbQuerySchema = z.strictObject({
  sql: z.string().max(12_000).optional().describe('SELECT/CTE with ? binds; omit for schema.'),
  params: z
    .array(z.union([z.string(), z.number(), z.null()]))
    .max(50)
    .optional(),
  limit: z.int().min(1).max(500).optional(),
  maxCellChars: z.int().min(100).max(200_000).optional(),
});

export const dbQueryTool: SingleToolDef<typeof dbQuerySchema> = {
  kind: 'single',
  name: 'db_query',
  description:
    'Run one read-only SQL SELECT/CTE over 18 live views: agent_resources, agent_chats, agent_messages (including inactive branches via active_branch & parent_revision), agent_translations, agent_notes, agent_bookmarks, agent_variables, agent_illustrations, agent_themes, agent_usage, agent_narrative_entities, agent_narrative_relations, agent_narrative_voice_seeds, agent_narrative_epistemics, agent_narrative_epistemic_holders, agent_narrative_ledger, agent_turn_frames, agent_scene_checkpoints. Omit sql to view column schemas and query examples.',
  schema: dbQuerySchema,
  mcpExposed: true,
  effects: {
    readOnly: true,
    receipt: false,
    mcp: 'read',
  },
  handler: (args, ctx) => executeDbQueryAsync(ctx.store.path, args, { signal: ctx.signal }),
};

const guideReadSchema = z.strictObject({
  name: z
    .string()
    .optional()
    .describe('Guide name to read, or to scope query search to one guide.'),
  query: z
    .string()
    .optional()
    .describe('Search terms across all guides, or within name when both are passed.'),
  offset: nonNegInt.optional(),
  limit: z.int().min(1).max(100_000).optional(),
});

export const guideReadTool: SingleToolDef<typeof guideReadSchema> = {
  kind: 'single',
  name: 'guide_read',
  description:
    'Read or search Uimori and Risu reference guides (e.g. CBS-REFERENCE, RISU-LUA-API, RISU-RUNTIME-INTEROP, RISU-PRESET-FIELDS, STORY-UI-REFERENCE, BOT-CRAFT). Omit args to list, pass query to search all guides, pass name+query to search within one guide, or pass name to read.',
  schema: guideReadSchema,
  mcpExposed: true,
  effects: {
    readOnly: true,
    receipt: false,
    mcp: 'read',
  },
  handler: (args) => invokeHelperGuideTool(args),
};

const TASK_ACTIONS = [
  'list',
  'inspect',
  'preview',
  'cancel',
  'retry',
  'scene_request',
  'scene_translate',
] as const;

const taskControlSchema = z.strictObject({
  action: z.enum(TASK_ACTIONS),
  chatId: itemId.optional(),
  kind: z
    .enum(['run', 'job', 'illustration'])
    .optional()
    .describe('Required for inspect/cancel/retry; optional filter for list.'),
  id: itemId.optional().describe('Task ID (required for inspect/cancel/retry).'),
  status: z.enum(['active', 'failed', 'all']).optional(),
  limit: z.int().min(1).max(20).optional(),
  includeDiagnostics: z.boolean().optional(),
  attemptsOffset: nonNegInt.optional(),
  toolsOffset: nonNegInt.optional(),
  includePrompt: z.boolean().optional(),
  loreContextReset: z
    .boolean()
    .optional()
    .describe('For preview: simulate excluding retained lookup lore entries.'),
  request: z
    .string()
    .min(1)
    .max(REQUEST_TEXT_MAX_CHARS)
    .optional()
    .describe('Scene request text for scene_request, or optional draft text for preview.'),
  expectedHeadRevision: nullableId.optional(),
  expectedSettingsRevision: posInt.optional(),
  turnDirection: openObject
    .optional()
    .describe('Optional timeAnchor or revealAuthorizations for this scene_request only.'),
  readScope: openObject
    .optional()
    .describe('Optional flashback/readScope override for scene_request.'),
  sourceId: itemId.optional(),
  retranslate: z.boolean().optional(),
});

export const taskControlTool: MultiActionToolDef<
  typeof taskControlSchema,
  (typeof TASK_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'task_control',
  description:
    'List, inspect, preview next-request context/cache/delivery diagnostics, cancel, or retry runs, jobs, and illustrations, or trigger scene generation and translation.',
  schema: taskControlSchema,
  actionNames: TASK_ACTIONS,
  mcpExposed: true,
  actions: {
    list: {
      effects: { readOnly: true, receipt: false, mcp: 'read' },
      handler: (args, ctx) => listHelperTasks(ctx.store, omitAction(args)),
    },
    inspect: {
      effects: { readOnly: true, receipt: false, mcp: 'read' },
      handler: (args, ctx) => inspectHelperTask(ctx.store, omitAction(args)),
    },
    preview: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) => {
        const targetChat = ctx.requireChatId(args);
        return previewNextRequest(
          ctx.store,
          targetChat,
          args.request ?? '현재 컨텍스트 확인',
          args.loreContextReset === true,
          []
        );
      },
    },
    cancel: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx) => ctx.cancelTask(omitAction(args)),
    },
    retry: {
      effects: { readOnly: false, receipt: true, confirm: 'paid', paid: true, mcp: 'full' },
      handler: (args, ctx) => {
        const retry = ctx.services?.retryTask;
        if (!retry) throw new HelperToolError(400, 'TASK_CONTROL_UNAVAILABLE');
        return retry(omitAction(args));
      },
    },
    scene_request: {
      effects: {
        readOnly: false,
        receipt: true,
        confirm: 'paid',
        paid: true,
        mcp: 'full',
        chatScoped: true,
      },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const service = ctx.services?.story;
        if (!service) throw new HelperToolError(400, 'STORY_REQUEST_UNAVAILABLE');
        let started: ReturnType<typeof requestHelperScene>['started'];
        const result = ctx.runMutation('task_control', rawArgs, targetChat, () => {
          const outcome = requestHelperScene(
            ctx.store,
            `${ctx.mode}:${randomUUID()}`,
            targetChat,
            omitChatAndAction(args),
            service
          );
          started = outcome.started;
          return outcome.result;
        });
        if (started) service.started(started);
        return result;
      },
    },
    scene_translate: {
      effects: {
        readOnly: false,
        receipt: true,
        confirm: 'paid',
        paid: true,
        mcp: 'full',
        chatScoped: true,
      },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const service = ctx.services?.story;
        if (!service) throw new HelperToolError(400, 'STORY_REQUEST_UNAVAILABLE');
        let started: ReturnType<typeof translateHelperScene>['started'];
        const result = ctx.runMutation('task_control', rawArgs, targetChat, () => {
          const outcome = translateHelperScene(
            ctx.store,
            targetChat,
            omitChatAndAction(args),
            service
          );
          started = outcome.started;
          return outcome.result;
        });
        if (started) service.started(started);
        return result;
      },
    },
  },
};
