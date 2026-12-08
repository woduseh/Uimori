import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { REQUEST_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import type { HelperQuestion, HelperQuestionOption } from '../../../core/helper.js';
import { HelperToolError } from '../../app-errors.js';
import { executeDbQueryAsync } from '../../db/db-query.js';
import { HttpError } from '../../request-validation.js';
import {
  requireHelperContext,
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
    'Run one read-only SQL SELECT/CTE over 13 live views: agent_resources, agent_chats, agent_messages, agent_translations, agent_outline, agent_notes, agent_bookmarks, agent_world_state, agent_variables, agent_illustrations, agent_themes, agent_usage, agent_helper_inputs. Omit sql to view column schemas and query examples.',
  schema: dbQuerySchema,
  mcpExposed: true,
  effects: {
    readOnly: true,
    receipt: false,
    mcp: 'read',
    reviewAllowed: true,
  },
  handler: (args, ctx) => executeDbQueryAsync(ctx.store.path, args, { signal: ctx.signal }),
};

const guideReadSchema = z.strictObject({
  name: z.string().optional(),
  query: z.string().optional(),
  offset: nonNegInt.optional(),
  limit: z.int().min(1).max(100_000).optional(),
});

export const guideReadTool: SingleToolDef<typeof guideReadSchema> = {
  kind: 'single',
  name: 'guide_read',
  description:
    'Read Uimori and Risu reference guides (e.g. CBS-REFERENCE, RISU-LUA-API, RISU-RUNTIME-INTEROP, RISU-PRESET-FIELDS, STORY-UI-REFERENCE, BOT-CRAFT). Omit args to list, pass query to search, or name to read.',
  schema: guideReadSchema,
  mcpExposed: true,
  effects: {
    readOnly: true,
    receipt: false,
    mcp: 'read',
    reviewAllowed: true,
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
  kind: z.enum(['run', 'job', 'illustration', 'helper']).optional(),
  id: itemId.optional(),
  status: z.enum(['active', 'failed', 'all']).optional(),
  limit: z.int().min(1).max(20).optional(),
  includeDiagnostics: z.boolean().optional(),
  attemptsOffset: nonNegInt.optional(),
  toolsOffset: nonNegInt.optional(),
  includePrompt: z.boolean().optional(),
  effectsOffset: nonNegInt.optional(),
  request: z.string().min(1).max(REQUEST_TEXT_MAX_CHARS).optional(),
  expectedHeadRevision: nullableId.optional(),
  expectedSettingsRevision: posInt.optional(),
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
    'List, inspect, or cancel runs, jobs, illustrations, and helper tasks. In-app helper can also trigger/retry paid scene generation and translation.',
  schema: taskControlSchema,
  actionNames: TASK_ACTIONS,
  mcpExposed: true,
  actions: {
    list: {
      effects: { readOnly: true, receipt: false, mcp: 'read' },
      handler: (args, ctx) => {
        const rest = omitAction(args);
        if (ctx.mode === 'mcp') return listHelperTasks(ctx.store, rest);
        const service = ctx.services?.task;
        if (!service) throw new HelperToolError(400, 'TASK_CONTROL_UNAVAILABLE');
        return service(ctx.task, 'list', rest, ctx.operationId);
      },
    },
    inspect: {
      effects: { readOnly: true, receipt: false, mcp: 'read' },
      handler: (args, ctx) => {
        const rest = omitAction(args);
        if (ctx.mode === 'mcp') return inspectHelperTask(ctx.store, rest);
        const service = ctx.services?.task;
        if (!service) throw new HelperToolError(400, 'TASK_CONTROL_UNAVAILABLE');
        return service(ctx.task, 'inspect', rest, ctx.operationId);
      },
    },
    cancel: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx) => {
        const rest = omitAction(args);
        if (ctx.mode === 'mcp') return ctx.cancelTask(rest);
        const service = ctx.services?.task;
        if (!service) throw new HelperToolError(400, 'TASK_CONTROL_UNAVAILABLE');
        return service(ctx.task, 'cancel', rest, ctx.operationId);
      },
    },
    retry: {
      effects: { readOnly: false, receipt: true, confirm: 'paid', paid: true, mcp: false },
      handler: (args, ctx) => {
        const helper = requireHelperContext(ctx, 'task_control retry');
        const service = helper.services?.task;
        if (!service) throw new HelperToolError(400, 'TASK_CONTROL_UNAVAILABLE');
        return service(helper.task, 'retry', omitAction(args), helper.operationId);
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
        const helper = requireHelperContext(ctx, 'task_control scene_request');
        const targetChat = helper.requireChatId(args);
        const service = helper.services?.story;
        if (!service) throw new HelperToolError(400, 'STORY_REQUEST_UNAVAILABLE');
        let started: ReturnType<typeof requestHelperScene>['started'];
        const result = helper.runMutation('task_control', rawArgs, targetChat, () => {
          const outcome = requestHelperScene(
            helper.store,
            helper.workspace,
            helper.task,
            helper.receiptId,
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
        const helper = requireHelperContext(ctx, 'task_control scene_translate');
        const targetChat = helper.requireChatId(args);
        const service = helper.services?.story;
        if (!service) throw new HelperToolError(400, 'STORY_REQUEST_UNAVAILABLE');
        let started: ReturnType<typeof translateHelperScene>['started'];
        const result = helper.runMutation('task_control', rawArgs, targetChat, () => {
          const outcome = translateHelperScene(
            helper.store,
            helper.workspace,
            helper.task,
            helper.receiptId,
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

const helperAskSchema = z.strictObject({
  question: z.string().min(1).max(500),
  options: z
    .array(
      z.strictObject({
        label: z.string().min(1).max(120),
        description: z.string().max(240).optional(),
      })
    )
    .min(2)
    .max(5)
    .describe('2–5 distinct choices.'),
  allowFreeform: z.boolean().optional().describe('Default true.'),
});

export const helperAskTool: SingleToolDef<typeof helperAskSchema> = {
  kind: 'single',
  name: 'helper_ask',
  description:
    'Show a multiple-choice question card (2–5 options) when missing input materially changes the outcome, then end the turn.',
  schema: helperAskSchema,
  mcpExposed: false,
  effects: {
    readOnly: true,
    receipt: false,
    mcp: false,
  },
  handler: (args, ctx) => {
    const helper = requireHelperContext(ctx, 'helper_ask');
    const questionText = args.question.trim();
    if (!questionText) throw new HttpError(400, 'Question text required');
    const seen = new Set<string>();
    const options: HelperQuestionOption[] = [];
    for (const entry of args.options) {
      const label = entry.label.trim();
      if (!label) throw new HttpError(400, 'Option label required');
      const normalized = label.toLocaleLowerCase();
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      const description = entry.description?.trim() || undefined;
      options.push({ label, ...(description ? { description } : {}) });
    }
    if (options.length < 2) throw new HttpError(400, 'At least 2 distinct options are required');
    const asked: HelperQuestion = {
      id: randomUUID(),
      question: questionText,
      options,
      allowFreeform: args.allowFreeform ?? true,
    };
    helper.workspace.event(helper.task.conversationId, helper.task.id, 'question.asked', asked);
    return {
      status: 'asked',
      questionId: asked.id,
      guidance:
        'The question card is now shown to the user. End this turn cleanly with a short note if helpful; do not call more tools until the user answers.',
    };
  },
};
