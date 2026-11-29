import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import { revision } from '../revision.js';
import { nonBlank } from '../text.js';
import { HELPER_PERSONA_MAX_CHARS } from './limits.js';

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
};
