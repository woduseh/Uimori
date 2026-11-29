import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { REQUEST_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import type { HelperQuestion, HelperQuestionOption } from '../../../core/helper.js';
import { HelperToolError } from '../../app-errors.js';
import { executeDbQuery } from '../../db/db-query.js';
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
  sql: z
    .string()
    .max(12_000)
    .optional()
    .describe('Single SELECT query with ? placeholders. Omit for schema.'),
  params: z
    .array(z.union([z.string(), z.number(), z.null()]))
    .max(50)
    .optional()
    .describe('Positional ? bind parameters (max 50).'),
  limit: z.int().min(1).max(200).optional().describe('Max rows to return (1-200).'),
  maxCellChars: z
    .int()
    .min(100)
    .max(8000)
    .optional()
    .describe('Max UTF-16 chars per cell (100-8000).'),
});

export const dbQueryTool: SingleToolDef<typeof dbQuerySchema> = {
  kind: 'single',
  name: 'db_query',
  description:
    'Run one read-only SQL SELECT/CTE over live views: agent_resources(id, revision, kind, category, title, description, document), agent_chats(id, title, created_at, head_revision, title_revision, settings_revision, attachments), agent_messages(id, chat_id, head_revision, hash, created_at, scene_number, request, text), agent_usage, agent_helper_inputs. Omit sql to see column schemas and lorebook/scene search examples. Use json_extract/json_each for fast library/lore searches and LIKE for scene searches.',
  schema: dbQuerySchema,
  mcpExposed: true,
  effects: {
    readOnly: true,
    receipt: false,
    mcp: 'read',
    reviewAllowed: true,
  },
  handler: (args, ctx) => executeDbQuery(ctx.store.path, args),
};

const guideReadSchema = z.strictObject({
  name: z.string().optional().describe('Guide name to read (e.g. CBS-REFERENCE, BOT-CRAFT).'),
  query: z
    .string()
    .optional()
    .describe('Search keyword (Korean UI terms or English technical names).'),
  offset: nonNegInt.optional().describe('UTF-16 character offset into the guide.'),
  limit: z.int().min(1).max(20_000).optional().describe('Max UTF-16 chars per page (1-20000).'),
});

export const guideReadTool: SingleToolDef<typeof guideReadSchema> = {
  kind: 'single',
  name: 'guide_read',
  description:
    "Read Uimori's user and Risu reference guides (CBS-REFERENCE, RISU-LUA-API, RISU-RUNTIME-INTEROP, RISU-PRESET-FIELDS, STORY-UI-REFERENCE, LORE-CONTEXT, etc.). Omit arguments to list guides, pass query (Korean UI terms or technical names) to search sections, or name to read a guide.",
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
  action: z
    .enum(TASK_ACTIONS)
    .describe('list, inspect, cancel, retry, scene_request, or scene_translate.'),
  chatId: itemId.optional().describe('Target chat ID.'),
  kind: z
    .enum(['run', 'job', 'illustration', 'helper'])
    .optional()
    .describe('Task kind for inspect/cancel/retry.'),
  id: itemId.optional().describe('Task ID for inspect/cancel/retry.'),
  status: z.enum(['active', 'failed', 'all']).optional().describe('Status filter for list.'),
  limit: z.int().min(1).max(20).optional().describe('Max tasks returned by list (1-20).'),
  includeDiagnostics: z
    .boolean()
    .optional()
    .describe('Include attempt and tool diagnostics in inspect.'),
  attemptsOffset: nonNegInt.optional().describe('Attempts pagination offset.'),
  toolsOffset: nonNegInt.optional().describe('Tool diagnostics pagination offset.'),
  includePrompt: z.boolean().optional().describe('Include request prompt excerpt in inspect.'),
  effectsOffset: nonNegInt.optional().describe('Committed effects pagination offset.'),
  request: z
    .string()
    .min(1)
    .max(REQUEST_TEXT_MAX_CHARS)
    .optional()
    .describe('Next scene request text for scene_request.'),
  expectedHeadRevision: nullableId
    .optional()
    .describe('Expected chat head revision (null if empty chat).'),
  expectedSettingsRevision: posInt.optional().describe('Expected chat settings revision.'),
  sourceId: itemId.optional().describe('Scene source ID for scene_translate.'),
  retranslate: z.boolean().optional().describe('Force retranslation even if current.'),
});

export const taskControlTool: MultiActionToolDef<
  typeof taskControlSchema,
  (typeof TASK_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'task_control',
  description:
    'List or inspect runs, translation/image jobs, illustration renders, and helper tasks (action=list|inspect). In the in-app helper, also cancel active tasks or trigger/retry paid generation (cancel, retry, scene_request, scene_translate). Over MCP only list and inspect are available.',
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
      effects: { readOnly: false, receipt: true, mcp: false },
      handler: (args, ctx) => {
        const helper = requireHelperContext(ctx, 'task_control cancel');
        const service = helper.services?.task;
        if (!service) throw new HelperToolError(400, 'TASK_CONTROL_UNAVAILABLE');
        return service(helper.task, 'cancel', omitAction(args), helper.operationId);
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
  question: z.string().min(1).max(500).describe('Short question to display to the user.'),
  options: z
    .array(
      z.strictObject({
        label: z.string().min(1).max(120).describe('Option label.'),
        description: z.string().max(240).optional().describe('Optional option explanation.'),
      })
    )
    .min(2)
    .max(5)
    .describe('2 to 5 distinct answer choices.'),
  allowFreeform: z.boolean().optional().describe('Allow custom text answer (default true).'),
});

export const helperAskTool: SingleToolDef<typeof helperAskSchema> = {
  kind: 'single',
  name: 'helper_ask',
  description:
    'Show a concise multiple-choice question card (2 to 5 distinct options) when a material ambiguity cannot be resolved from the workspace. End the turn cleanly after calling it.',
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
