import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { REQUEST_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import { HelperToolError } from '../../app-errors.js';
import { executeDbQueryAsync } from '../../db/db-query.js';
import {
  requireInAppContext,
  type MultiActionToolDef,
  type SingleToolDef,
} from '../agent-action-types.js';
import { invokeHelperGuideTool } from '../helper-guide-tools.js';
import { requestHelperScene, translateHelperScene } from '../helper-story-tools.js';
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
  request: z.string().min(1).max(REQUEST_TEXT_MAX_CHARS).optional(),
  expectedHeadRevision: nullableId.optional(),
  expectedSettingsRevision: posInt.optional(),
  turnDirection: openObject
    .optional()
    .describe('Optional inline 1-shot TurnDirection for scene_request (in-app only).'),
  readScope: openObject
    .optional()
    .describe('Optional flashback/readScope override for scene_request (in-app only).'),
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
    'List, inspect, or cancel runs, jobs, and illustrations. In-app assistant can also trigger/retry paid scene generation and translation.',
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
    cancel: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx) => ctx.cancelTask(omitAction(args)),
    },
    retry: {
      effects: { readOnly: false, receipt: true, confirm: 'paid', paid: true, mcp: false },
      handler: (args, ctx) => {
        const inApp = requireInAppContext(ctx, 'task_control retry');
        const retry = inApp.services?.retryTask;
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
        mcp: false,
        chatScoped: true,
      },
      handler: (args, ctx, rawArgs) => {
        const inApp = requireInAppContext(ctx, 'task_control scene_request');
        const targetChat = inApp.requireChatId(args);
        const service = inApp.services?.story;
        if (!service) throw new HelperToolError(400, 'STORY_REQUEST_UNAVAILABLE');
        let started: ReturnType<typeof requestHelperScene>['started'];
        const result = inApp.runMutation('task_control', rawArgs, targetChat, () => {
          const outcome = requestHelperScene(
            inApp.store,
            `acp:${randomUUID()}`,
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
        mcp: false,
        chatScoped: true,
      },
      handler: (args, ctx, rawArgs) => {
        const inApp = requireInAppContext(ctx, 'task_control scene_translate');
        const targetChat = inApp.requireChatId(args);
        const service = inApp.services?.story;
        if (!service) throw new HelperToolError(400, 'STORY_REQUEST_UNAVAILABLE');
        let started: ReturnType<typeof translateHelperScene>['started'];
        const result = inApp.runMutation('task_control', rawArgs, targetChat, () => {
          const outcome = translateHelperScene(
            inApp.store,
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
