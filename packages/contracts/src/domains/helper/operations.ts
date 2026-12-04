import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import { REQUEST_TEXT_MAX_CHARS } from '../limits.js';
import { queryInt } from '../query.js';
import { revision } from '../revision.js';
import { nonBlank } from '../text.js';
import { HELPER_DECLINED_CALLS_LIMIT, HELPER_PERSONA_MAX_CHARS } from './limits.js';

const id = nonBlank(100);
const requestKey = nonBlank(100);
const conversationTarget = { id };
const eventSequence = z.int().nonnegative();
const taskStatus = z.enum(['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted']);

export const helperScope = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('chat'), chatId: id }),
  z.strictObject({ kind: z.literal('library'), workId: id }),
]);

const storedScope = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('chat'), chatId: z.string() }),
  z.strictObject({ kind: z.literal('library'), workId: z.string() }),
]);

export const helperConversation = z.strictObject({
  id: z.string(),
  scope: storedScope,
  title: z.string(),
  revision,
  historyRevision: z.int().nonnegative().optional(),
  persona: z.string(),
  limits: z.strictObject({ totalCalls: z.int(), helperCalls: z.int() }),
  createdAt: z.string(),
  updatedAt: z.string(),
  projectId: z.string().nullable().optional(),
});
export const helperConversationSummary = helperConversation.extend({
  projectId: z.string().nullable(),
  chatTitle: z.string().optional(),
  activity: z.strictObject({ running: z.int(), queued: z.int() }),
  latestEventSeq: eventSequence,
  latestActivityEventSeq: eventSequence,
  readActivityEventSeq: eventSequence,
  lastTaskStatus: taskStatus.optional(),
  lastActivityAt: z.string(),
  unused: z.literal(true).optional(),
});
const deleted = z.strictObject({ deleted: z.literal(true) });
const boundedPositiveInt = z.int().min(1).max(1e9);

export const helperContextReference = z.strictObject({
  kind: z.enum(['scene', 'outline', 'content', 'prompt-preset']),
  id: z.string(),
  title: z.string(),
  chatId: z.string().optional(),
  sceneNumber: z.int().optional(),
  role: z.enum(['bot', 'persona', 'module']).optional(),
});

const helperMessage = z.looseObject({
  id: z.string(),
  conversationId: z.string(),
  taskId: z.string(),
  role: z.enum(['user', 'assistant']),
  text: z.string(),
  artifacts: z.array(z.strictObject({ id: z.string(), revision: z.int() })),
  createdAt: z.string(),
});

const helperTaskView = z.looseObject({
  id: z.string(),
  conversationId: z.string(),
  request: z.string(),
  mode: z.enum(['apply', 'plan']),
  status: taskStatus,
  generation: z.int(),
  error: z.string().nullable(),
  usage: z.looseObject({}),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  updatedAt: z.string(),
  modelTitle: z.string(),
});

const helperContextCompactionSummary = z.strictObject({
  compactedMessages: z.int().nonnegative(),
  uncompactedMessages: z.int().nonnegative(),
  totalMessages: z.int().nonnegative(),
  checkpointRevision: z.int().nonnegative(),
  summaryChars: z.int().nonnegative(),
  compaction: z.strictObject({
    running: z.strictObject({ startedAt: z.string() }).nullable(),
    last: z
      .union([
        z.strictObject({
          status: z.literal('completed'),
          finishedAt: z.string(),
          compactedMessages: z.number(),
          beforeTokens: z.number(),
          afterTokens: z.number(),
          origin: z.enum(['edit', 'reset']).optional(),
        }),
        z.strictObject({
          status: z.literal('failed'),
          finishedAt: z.string(),
          code: z.string(),
        }),
      ])
      .nullable(),
  }),
});

export const helperConversationView = z.strictObject({
  eventCursor: eventSequence,
  conversation: helperConversation,
  messages: z.array(helperMessage),
  tasks: z.array(helperTaskView),
  context: helperContextCompactionSummary,
});

const helperActivityTarget = z.union([
  z.strictObject({ kind: z.string(), title: z.string().optional() }),
  z.strictObject({ count: z.int() }),
]);

const helperProviderRetry = z.strictObject({
  attempt: z.int(),
  attempts: z.int(),
  delayMs: z.number(),
  code: z.string(),
});

const helperActivityEvent = z.strictObject({
  seq: z.int(),
  kind: z.string(),
  attemptId: z.string().optional(),
  purpose: z.string().optional(),
  name: z.string().optional(),
  status: z.string().optional(),
  denied: z.boolean().optional(),
  error: z.string().optional(),
  text: z.string().optional(),
  textTruncated: z.boolean().optional(),
  applied: z.boolean().optional(),
  callId: z.string().optional(),
  elapsedMs: z.number().optional(),
  resultChars: z.number().optional(),
  target: helperActivityTarget.optional(),
  retry: helperProviderRetry.optional(),
});

export const helperActivity = z.strictObject({
  taskId: z.string(),
  status: taskStatus,
  events: z.array(helperActivityEvent),
  hasEarlier: z.boolean(),
  helperCalls: z.int().nonnegative(),
});

export const helperTaskResults = z.strictObject({
  taskId: z.string(),
  status: taskStatus,
  results: z.array(
    z.looseObject({
      eventSeq: z.int(),
      receiptId: z.string(),
      operation: z.string(),
      requestedTargets: z.int(),
      changedTargets: z.int(),
      targets: z.array(
        z.looseObject({
          kind: z.string(),
          id: z.string(),
          title: z.string(),
          revision: z.int(),
        })
      ),
    })
  ),
  confirmations: z.array(
    z.strictObject({
      id: z.string(),
      taskId: z.string(),
      operation: z.string(),
      reason: z.enum(['delete', 'bulk', 'paid']),
      chatId: z.string().nullable(),
      targets: z.array(
        z.strictObject({ kind: z.string(), id: z.string(), title: z.string().optional() })
      ),
      count: z.int().optional(),
      grantedBy: z.string().nullable(),
      grantable: z.boolean(),
    })
  ),
  question: z
    .strictObject({
      id: z.string(),
      question: z.string(),
      options: z.array(z.strictObject({ label: z.string(), description: z.string().optional() })),
      allowFreeform: z.boolean(),
    })
    .nullable()
    .optional(),
  unrecordedOperations: z.int().nonnegative(),
  usage: z.strictObject({
    attempts: z.array(z.looseObject({})),
    toolExecutions: z.int().nonnegative(),
    latestInputTokens: z.int().nullable().optional(),
    latestCacheReadTokens: z.int().nullable().optional(),
    latestInputEstimate: z.int().nullable(),
    knownInputEstimate: z.int().nullable().optional(),
    unmeasuredFileCount: z.int().nonnegative().optional(),
    latestInputLimit: z.int().nullable().optional(),
    latestInputParts: z
      .strictObject({
        instructions: z.int().nullable(),
        toolSchemas: z.int().nullable(),
        history: z.int().nullable(),
        source: z.int().nullable(),
        toolResults: z.int().nullable(),
      })
      .nullable()
      .optional(),
    latestInputExecution: z.enum(['provider-tool-loop', 'codex-native']).nullable().optional(),
  }),
});

export const helperEvent = z.strictObject({
  seq: eventSequence,
  conversationId: z.string(),
  taskId: z.string().nullable(),
  kind: z.string(),
  data: z.unknown(),
});

const helperEditorInput = z
  .strictObject({
    targetId: nonBlank(100).nullable(),
    revision: boundedPositiveInt.nullable(),
    title: z.string().max(200),
    kind: z.enum(['content', 'prompt-preset', 'prompt-workspace']),
    source: z.enum(['saved', 'unsaved']).optional(),
    location: z
      .strictObject({
        path: z
          .string()
          .max(1024)
          .regex(/^(\/|$)/u),
        label: z.string().max(200).optional(),
      })
      .optional(),
    focus: z.unknown().optional(),
    model: z.unknown().optional(),
  })
  .refine((editor) => !(editor.source === 'saved' && editor.model !== undefined), {
    message: 'A saved editor is sent by ID and revision, without a model',
  })
  .refine((editor) => !(editor.source === 'unsaved' && editor.model === undefined), {
    message: 'An unsaved editor needs its model',
  });

export const sendHelperMessageInput = z.strictObject({
  ...conversationTarget,
  requestKey,
  text: z.string().max(REQUEST_TEXT_MAX_CHARS),
  editor: helperEditorInput.optional(),
  selection: z
    .strictObject({
      sourceId: nonBlank(100),
      sourceHash: nonBlank(64),
      text: nonBlank(REQUEST_TEXT_MAX_CHARS),
    })
    .optional(),
  retryOf: nonBlank(100).optional(),
  resume: z.literal(true).optional(),
  outline: z
    .strictObject({
      nodeId: nonBlank(100).nullable(),
      expectedRevision: boundedPositiveInt.nullable(),
      purpose: z.enum(['compose', 'review']),
    })
    .optional(),
  references: z
    .array(
      z.strictObject({
        kind: z.enum(['scene', 'outline', 'content', 'prompt-preset']),
        id: nonBlank(100),
      })
    )
    .optional(),
  images: z.array(z.unknown()).optional(),
  files: z.array(z.unknown()).optional(),
  confirmations: z.array(nonBlank(64)).max(16).optional(),
  declinedConfirmations: z.array(nonBlank(64)).max(HELPER_DECLINED_CALLS_LIMIT).optional(),
});

export const listHelperConversationsInput = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['library', 'all']) }),
  z.strictObject({ kind: z.literal('chat'), chatId: id }),
]);
export const openHelperConversationInput = z.strictObject({ scope: helperScope });
export const createHelperConversationInput = z.strictObject({
  scope: helperScope,
  requestKey,
  title: nonBlank(200).optional(),
});
export const updateHelperConversationInput = z
  .strictObject({
    ...conversationTarget,
    title: nonBlank(200).optional(),
    persona: z.string().max(HELPER_PERSONA_MAX_CHARS).optional(),
  })
  .refine((input) => input.title !== undefined || input.persona !== undefined);
export const markHelperConversationReadInput = z.strictObject({
  ...conversationTarget,
  activityEventSeq: eventSequence,
});
export const deleteHelperConversationInput = z.strictObject({
  ...conversationTarget,
});

export const helperOperations = {
  listConversations: defineOperation(
    'helper.listConversations',
    listHelperConversationsInput,
    z.array(helperConversationSummary)
  ),
  openConversation: defineOperation(
    'helper.openConversation',
    openHelperConversationInput,
    helperConversation
  ),
  createConversation: defineOperation(
    'helper.createConversation',
    createHelperConversationInput,
    helperConversation
  ),
  readConversation: defineOperation(
    'helper.readConversation',
    z.strictObject(conversationTarget),
    helperConversation
  ),
  updateConversation: defineOperation(
    'helper.updateConversation',
    updateHelperConversationInput,
    helperConversation
  ),
  markConversationRead: defineOperation(
    'helper.markConversationRead',
    markHelperConversationReadInput,
    z.strictObject({ readActivityEventSeq: eventSequence })
  ),
  deleteConversation: defineOperation(
    'helper.deleteConversation',
    deleteHelperConversationInput,
    deleted
  ),
  readConversationView: defineOperation(
    'helper.readConversationView',
    z.strictObject(conversationTarget),
    helperConversationView
  ),
  searchReferences: defineOperation(
    'helper.searchReferences',
    z.strictObject({ ...conversationTarget, q: z.string().optional() }),
    z.array(helperContextReference)
  ),
  listMessages: defineOperation(
    'helper.listMessages',
    z.strictObject({ ...conversationTarget, before: z.string().optional() }),
    z.array(helperMessage)
  ),
  listTasks: defineOperation(
    'helper.listTasks',
    z.strictObject({ ...conversationTarget, before: z.string().optional() }),
    z.array(helperTaskView)
  ),
  sendMessage: defineOperation('helper.sendMessage', sendHelperMessageInput, helperTaskView),
  readTask: defineOperation('helper.readTask', z.strictObject(conversationTarget), helperTaskView),
  readTaskActivity: defineOperation(
    'helper.readTaskActivity',
    z.strictObject(conversationTarget),
    helperActivity
  ),
  readTaskResults: defineOperation(
    'helper.readTaskResults',
    z.strictObject(conversationTarget),
    helperTaskResults
  ),
  cancelTask: defineOperation(
    'helper.cancelTask',
    z.strictObject(conversationTarget),
    helperTaskView
  ),
  listConversationEvents: defineOperation(
    'helper.listConversationEvents',
    z.strictObject({
      ...conversationTarget,
      after: queryInt(z.int().min(0)).optional(),
    }),
    z.array(helperEvent)
  ),
};
