import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { WORK_STATE_MAX_MUTATIONS_PER_BATCH } from '../../../core/work-state-actions.js';
import {
  NARRATIVE_LEDGER_KINDS,
  type NarrativeLedgerKind,
} from '../../../core/narrative-ledger.js';
import {
  enrichTurnFrameWithPerspective,
  inspectNarrativeEyes,
} from '../../story/narrative-context.js';
import {
  applyChatWorkStateAction,
  readChatWorkState,
} from '../../story/work-state-action-routes.js';
import { undoWriterWriteback } from '../../story/writer-writeback.js';
import { HelperToolError } from '../../app-errors.js';
import { chatVariableView } from '../../chat/chat-variable-context.js';
import { resolveWorkControlsAtRevision } from '../../chat/scene-tree.js';
import { readChatWorkControls, updateChatWorkControls } from '../../chat/work-controls.js';
import type { WorkValues } from '../../../core/work-fields.js';
import { record } from '../../request-validation.js';
import type { MultiActionToolDef } from '../agent-action-types.js';
import { readHelperChatVariables, updateHelperChatVariables } from '../helper-chat-state-tools.js';
import { readHelperChatContext } from '../helper-context.js';
import {
  hash64,
  itemId,
  nonNegInt,
  nullableId,
  omitChatAndAction,
  openObject,
} from './schema-primitives.js';

const CONTEXT_NOTES_ACTIONS = [
  'read',
  'notes_write',
  'variables_read',
  'variables_update',
  'ledger_read',
  'ledger_write',
  'writeback_undo',
  'frame_update',
  'work_controls_read',
  'work_controls_update',
  'work_state_read',
  'work_state_apply',
  'narrative_eyes',
] as const;

const contextNotesSchema = z.strictObject({
  action: z.enum(CONTEXT_NOTES_ACTIONS),
  chatId: itemId.optional(),
  expectedRevision: nonNegInt.optional(),
  expectedHeadRevision: itemId.nullable().optional(),
  expectedFrameRevision: nonNegInt
    .optional()
    .describe('Optional turn frame revision guard for frame_update (allows 0).'),
  expectedSourceHash: hash64.nullable().optional(),
  text: z.string().max(32_000).optional(),
  replacesId: itemId.optional(),
  retired: z.boolean().optional(),
  kind: z.string().max(40).optional(),
  origin: z.string().max(40).optional(),
  author: z.string().max(200).optional(),
  body: openObject
    .optional()
    .describe(
      'Optional object wrapper for notes_write fields (prefer top-level text/replacesId/retired/kind).'
    ),
  query: z.string().max(200).optional(),
  name: z.string().optional(),
  offset: nonNegInt.optional(),
  limit: z.int().min(1).max(200).optional(),
  textOffset: nonNegInt.optional(),
  textLimit: z.int().min(1).max(200_000).optional(),
  updates: openObject.optional().describe('Alias of set for variables_update.'),
  removals: z.array(z.string()).optional().describe('Alias of unset for variables_update.'),
  set: openObject.optional().describe('Key-value map to set in variables_update.'),
  unset: z.array(z.string()).optional().describe('Variable names to remove in variables_update.'),
  sourceId: nullableId
    .optional()
    .describe(
      'Single-scene filter for ledger_read, anchor scene for ledger_write/writeback_undo, or branch revision for work_controls_read/work_state_read/work_state_apply.'
    ),
  atSourceId: nullableId
    .optional()
    .describe(
      'Branch/flashback scene ID for cumulative ledger_read replay, context_notes read, or narrative_eyes inspection (null for root).'
    ),
  atRevision: nullableId
    .optional()
    .describe('Optional scene anchor ID for notes_write (null anchors a chat-root note).'),
  entityId: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('Entity ID, slug, name, or alias for $0 narrative_eyes character inspection.'),
  values: openObject
    .optional()
    .describe('Control key-value updates for work_controls_update (partial merge supported).'),
  operations: z
    .array(openObject)
    .min(1)
    .max(WORK_STATE_MAX_MUTATIONS_PER_BATCH)
    .optional()
    .describe('Zero-LLM mutation operations array for work_state_apply.'),
  eventId: itemId.optional().describe('Target ledger event ID for ledger_write update/delete.'),
  ledgerOp: z
    .enum(['append', 'update', 'delete'])
    .optional()
    .describe('Operation for ledger_write (defaults to append).'),
  op: z
    .enum(['assert', 'supersede', 'resolve', 'retract'])
    .optional()
    .describe('Ledger event operation for ledger_write.'),
  claimId: z.string().max(100).optional().describe('Optional stable claim ID for ledger_write.'),
  supersedesEventId: itemId
    .optional()
    .describe('Prior event ID superseded by this event in ledger_write.'),
  status: z
    .literal('confirmed')
    .optional()
    .describe('Confirmation status for ledger_write (always confirmed).'),
  payload: openObject
    .optional()
    .describe('Structured fact, epistemic, or thread payload for ledger_write.'),
  defaults: openObject
    .optional()
    .describe(
      'Set sceneOverrides by source ID to {kind:"omitted"} to hide scenes. An empty defaults object clears them.'
    ),
  direction: openObject
    .nullable()
    .optional()
    .describe(
      'Head-bound next generation only. Set timeAnchor for a flashback or revealAuthorizations for temporary secret access. Null clears both.'
    ),
});

export const contextNotesTool: MultiActionToolDef<
  typeof contextNotesSchema,
  (typeof CONTEXT_NOTES_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'context_notes',
  description:
    'Manage chat context, memory & branch state: author notes, Risu variables, branch-safe narrative ledger & turn frame, NativeWork controls & 0-LLM workState, and $0 character perspective inspection (narrative_eyes).',
  schema: contextNotesSchema,
  actionNames: CONTEXT_NOTES_ACTIONS,
  mcpExposed: true,
  actions: {
    read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        readHelperChatContext(ctx.store, ctx.requireChatId(args), omitChatAndAction(args)),
    },
    notes_write: {
      effects: {
        readOnly: false,
        receipt: true,
        mcp: 'full',
        chatScoped: true,
      },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const noteBody = args.body !== undefined ? record(args.body) : omitChatAndAction(args);
        const saved = ctx.runMutation('context_notes', rawArgs, targetChat, () => {
          const chat = ctx.store.chat(targetChat);
          const currentNotesRevision = ctx.store.story.notes.revision(targetChat);
          return ctx.store.story.notes.write(targetChat, {
            author: ctx.mode === 'acp' ? '도우미' : 'MCP 에이전트',
            ...noteBody,
            expectedRevision:
              noteBody.expectedRevision !== undefined
                ? noteBody.expectedRevision
                : currentNotesRevision,
            expectedHeadRevision:
              noteBody.expectedHeadRevision !== undefined
                ? noteBody.expectedHeadRevision
                : chat.headRevision,
            idempotencyKey: `${ctx.mode}:${randomUUID()}`,
          });
        });
        ctx.effects.chatChanged(targetChat);
        return saved;
      },
    },
    variables_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) =>
        readHelperChatVariables(
          ctx.store,
          ctx.requireChatId(args),
          omitChatAndAction(args),
          ctx.readFit
        ),
    },
    variables_update: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const receiptId = `${ctx.mode}:${randomUUID()}`;
        const raw = omitChatAndAction(args);
        const { updates, removals, set, unset, expectedRevision, expectedSourceHash, ...rest } =
          raw;
        const result = ctx.runMutation('context_notes', rawArgs, targetChat, () => {
          const currentView = chatVariableView(ctx.store, targetChat);
          const normalized: Record<string, unknown> = {
            ...rest,
            expectedRevision:
              expectedRevision !== undefined ? expectedRevision : currentView.revision,
            expectedSourceHash:
              expectedSourceHash !== undefined ? expectedSourceHash : currentView.sourceHash,
            ...(set !== undefined || updates !== undefined ? { set: set ?? updates } : {}),
            ...(unset !== undefined || removals !== undefined ? { unset: unset ?? removals } : {}),
          };
          return updateHelperChatVariables(ctx.store, receiptId, targetChat, normalized);
        });
        if (result.changed) ctx.effects.chatChanged(targetChat);
        return result;
      },
    },
    ledger_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) => {
        const targetChat = ctx.requireChatId(args);
        const offset = args.offset ?? 0;
        const limit = args.limit ?? 50;
        if (typeof args.sourceId === 'string' && args.sourceId.length > 0) {
          const allEvents = ctx.store.narrativeLedger.listSourceEvents(targetChat, args.sourceId);
          const events = allEvents.slice(offset, offset + limit);
          return {
            chatId: targetChat,
            sourceId: args.sourceId,
            total: allEvents.length,
            offset,
            limit,
            truncated: offset + events.length < allEvents.length,
            events,
          };
        }
        if (args.atSourceId !== undefined && args.atSourceId !== null) {
          let owned = false;
          try {
            owned = ctx.store.sourceMetadata(args.atSourceId).chatId === targetChat;
          } catch {
            owned = false;
          }
          if (!owned) {
            throw new HelperToolError(
              404,
              'SCENE_NOT_IN_CHAT',
              'Find the scene id with chat_manage action=read or story_edit action=branch_tree.'
            );
          }
        }
        const replayed =
          args.atSourceId !== undefined
            ? ctx.store.narrativeLedger.readReplayedState(targetChat, args.atSourceId)
            : ctx.store.narrativeLedger.readReplayedState(targetChat);
        const frame = enrichTurnFrameWithPerspective(
          ctx.store,
          ctx.store.narrativeLedger.readFrame(targetChat)
        );
        const events = replayed.events.slice(offset, offset + limit);
        return {
          chatId: targetChat,
          headRevision: replayed.headRevision,
          ...(args.atSourceId !== undefined ? { atSourceId: args.atSourceId } : {}),
          state: replayed.state,
          frame,
          total: replayed.events.length,
          offset,
          limit,
          truncated: offset + events.length < replayed.events.length,
          events,
        };
      },
    },
    ledger_write: {
      effects: {
        readOnly: false,
        receipt: true,
        mcp: 'full',
        chatScoped: true,
        deletes: (args) => args.ledgerOp === 'delete',
        confirm: (args) => (args.ledgerOp === 'delete' ? 'delete' : false),
      },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        const ledgerOp = args.ledgerOp ?? 'append';
        if (ledgerOp === 'delete') {
          if (!args.eventId) {
            throw new HelperToolError(
              400,
              'INVALID_ARGUMENTS',
              'eventId is required for ledger_write delete.'
            );
          }
          const result = ctx.runMutation('context_notes', rawArgs, targetChat, () =>
            ctx.store.narrativeLedger.deleteEvent(targetChat, args.eventId!)
          );
          ctx.effects.chatChanged(targetChat);
          return result;
        }
        if (ledgerOp === 'update') {
          if (!args.eventId) {
            throw new HelperToolError(
              400,
              'INVALID_ARGUMENTS',
              'eventId is required for ledger_write update.'
            );
          }
          if (args.op === undefined && args.status === undefined && args.payload === undefined) {
            throw new HelperToolError(
              400,
              'INVALID_ARGUMENTS',
              'At least one of op, status, or payload is required for ledger_write update.'
            );
          }
          const result = ctx.runMutation('context_notes', rawArgs, targetChat, () => ({
            event: ctx.store.narrativeLedger.updateEvent(targetChat, args.eventId!, {
              ...(args.op !== undefined ? { op: args.op } : {}),
              ...(args.status !== undefined ? { status: args.status } : {}),
              ...(args.payload !== undefined ? { payload: args.payload } : {}),
            }),
          }));
          ctx.effects.chatChanged(targetChat);
          return result;
        }
        if (
          !args.kind ||
          !(NARRATIVE_LEDGER_KINDS as readonly string[]).includes(args.kind) ||
          !args.op ||
          !args.payload
        ) {
          throw new HelperToolError(
            400,
            'INVALID_ARGUMENTS',
            'kind (fact|epistemic|thread), op, and payload are required for ledger_write append.'
          );
        }
        if (args.sourceId === '') {
          throw new HelperToolError(
            400,
            'INVALID_ARGUMENTS',
            'sourceId must be a non-empty scene ID or null.'
          );
        }
        const kind = args.kind as NarrativeLedgerKind;
        const result = ctx.runMutation('context_notes', rawArgs, targetChat, () => ({
          event: ctx.store.narrativeLedger.appendEvent(targetChat, {
            ...(args.sourceId !== undefined ? { sourceId: args.sourceId } : {}),
            kind,
            op: args.op!,
            ...(args.claimId !== undefined ? { claimId: args.claimId } : {}),
            ...(args.supersedesEventId !== undefined
              ? { supersedesEventId: args.supersedesEventId }
              : {}),
            status: 'confirmed',
            origin: 'mcp',
            payload: args.payload!,
          }),
        }));
        ctx.effects.chatChanged(targetChat);
        return result;
      },
    },
    writeback_undo: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        if (args.sourceId === null) {
          throw new HelperToolError(
            400,
            'INVALID_ARGUMENTS',
            'sourceId for writeback_undo must be a scene ID or omitted (defaults to headRevision).'
          );
        }
        const result = ctx.runMutation('context_notes', rawArgs, targetChat, () =>
          undoWriterWriteback(ctx.store, targetChat, {
            ...(typeof args.sourceId === 'string' ? { sourceId: args.sourceId } : {}),
          })
        );
        if (result.undone) ctx.effects.chatChanged(targetChat);
        return result;
      },
    },
    frame_update: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        if (args.defaults === undefined && args.direction === undefined) {
          throw new HelperToolError(
            400,
            'INVALID_ARGUMENTS',
            'At least one of defaults or direction is required for frame_update.'
          );
        }
        const saved = ctx.runMutation('context_notes', rawArgs, targetChat, () =>
          enrichTurnFrameWithPerspective(
            ctx.store,
            ctx.store.narrativeLedger.updateFrame(targetChat, {
              ...(args.defaults !== undefined ? { defaults: args.defaults } : {}),
              ...(args.direction !== undefined ? { direction: args.direction } : {}),
              ...(args.expectedHeadRevision !== undefined
                ? { expectedHeadRevision: args.expectedHeadRevision }
                : {}),
              ...(args.expectedFrameRevision !== undefined
                ? { expectedFrameRevision: args.expectedFrameRevision }
                : {}),
            })
          )
        );
        ctx.effects.chatChanged(targetChat);
        return saved;
      },
    },
    work_controls_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) => {
        const targetChat = ctx.requireChatId(args);
        const base = readChatWorkControls(ctx.store, targetChat);
        const branchRevision = args.atSourceId !== undefined ? args.atSourceId : args.sourceId;
        if (branchRevision === undefined) return base;
        if (branchRevision !== null) {
          let owned = false;
          try {
            owned = ctx.store.sourceMetadata(branchRevision).chatId === targetChat;
          } catch {
            owned = false;
          }
          if (!owned) {
            throw new HelperToolError(
              404,
              'SCENE_NOT_IN_CHAT',
              'Find the scene id with chat_manage action=read or story_edit action=branch_tree.'
            );
          }
        }
        const profile = ctx.store.profiles.get(targetChat);
        const values = base.workSession
          ? (resolveWorkControlsAtRevision(ctx.store, targetChat, branchRevision, { profile }) ??
            base.values)
          : {};
        return {
          ...base,
          atSourceId: branchRevision,
          values,
        };
      },
    },
    work_controls_update: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        if (!args.values || typeof args.values !== 'object' || Array.isArray(args.values)) {
          throw new HelperToolError(
            400,
            'INVALID_ARGUMENTS',
            'values object is required for work_controls_update.'
          );
        }
        const updated = ctx.runMutation('context_notes', rawArgs, targetChat, () => {
          const current = readChatWorkControls(ctx.store, targetChat);
          const mergedValues = {
            ...current.values,
            ...(args.values as Record<string, unknown>),
          } as WorkValues;
          return updateChatWorkControls(ctx.store, targetChat, {
            expectedRevision:
              args.expectedRevision !== undefined ? args.expectedRevision : current.revision,
            expectedHeadRevision:
              args.expectedHeadRevision !== undefined
                ? args.expectedHeadRevision
                : current.headRevision,
            values: mergedValues,
          });
        });
        ctx.effects.chatChanged(targetChat);
        return updated;
      },
    },
    work_state_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) => {
        const targetChat = ctx.requireChatId(args);
        const hasExplicitRev = args.atSourceId !== undefined || args.sourceId !== undefined;
        const targetRev = args.atSourceId !== undefined ? args.atSourceId : args.sourceId;
        return readChatWorkState(
          ctx.store,
          targetChat,
          hasExplicitRev ? (targetRev ?? null) : undefined
        );
      },
    },
    work_state_apply: {
      effects: { readOnly: false, receipt: true, mcp: 'full', chatScoped: true },
      handler: (args, ctx, rawArgs) => {
        const targetChat = ctx.requireChatId(args);
        if (!Array.isArray(args.operations) || args.operations.length === 0) {
          throw new HelperToolError(
            400,
            'INVALID_ARGUMENTS',
            `operations array (1..${WORK_STATE_MAX_MUTATIONS_PER_BATCH}) is required for work_state_apply.`
          );
        }
        const hasExplicitRev = args.sourceId !== undefined || args.atSourceId !== undefined;
        const targetRev = args.sourceId !== undefined ? args.sourceId : args.atSourceId;
        const normalizedOps = args.operations.map((entry) => {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
          const rec = entry as Record<string, unknown>;
          const rawType =
            typeof rec.type === 'string'
              ? rec.type
              : typeof rec.op === 'string'
                ? rec.op
                : undefined;
          if (!rawType) return entry;
          const aliasMap: Record<string, string> = {
            set: 'setState',
            patch: 'patchState',
            inc: 'incrementState',
            increment: 'incrementState',
            toggle: 'toggleState',
            dice: 'rollDice',
            roll: 'rollDice',
            bgm: 'setBgm',
            outfit: 'setOutfit',
          };
          const mappedType = aliasMap[rawType] ?? rawType;
          const { op: _ignoredOp, ...rest } = rec;
          return { ...rest, type: mappedType };
        });
        const result = ctx.runMutation('context_notes', rawArgs, targetChat, () =>
          applyChatWorkStateAction(ctx.store, {
            chatId: targetChat,
            ...(hasExplicitRev ? { sourceId: targetRev ?? null } : {}),
            operations: normalizedOps,
          })
        );
        if (result.changedControls || result.changedState) {
          ctx.effects.chatChanged(targetChat);
        }
        return result;
      },
    },
    narrative_eyes: {
      effects: { readOnly: true, receipt: false, mcp: 'read', chatScoped: true },
      handler: (args, ctx) => {
        const targetChat = ctx.requireChatId(args);
        const entityRef = args.entityId ?? args.name;
        if (typeof entityRef !== 'string' || !entityRef.trim()) {
          throw new HelperToolError(
            400,
            'INVALID_ARGUMENTS',
            'entityId (entity ID, slug, name, or alias) is required for narrative_eyes.'
          );
        }
        const hasAnchor = args.atSourceId !== undefined || args.sourceId !== undefined;
        const anchorSourceId = args.atSourceId !== undefined ? args.atSourceId : args.sourceId;
        return inspectNarrativeEyes(ctx.store, {
          chatId: targetChat,
          entityId: entityRef,
          ...(hasAnchor ? { anchorSourceId: anchorSourceId ?? null } : {}),
        });
      },
    },
  },
};
