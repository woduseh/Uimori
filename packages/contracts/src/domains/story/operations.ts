import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import { nonBlank } from '../text.js';

const id = nonBlank(100);
const hash = z.string().regex(/^[a-f0-9]{64}$/u, 'Invalid source hash');
const chatTarget = { chatId: id };

export const writeNoteInput = z.strictObject({
  ...chatTarget,
  expectedRevision: z.int().min(0).optional(),
  expectedHeadRevision: id.nullable().optional(),
  author: nonBlank(200),
  text: z.string().max(32_000).optional(),
  idempotencyKey: nonBlank(120).optional(),
  replacesId: id.optional(),
  retired: z.literal(true).optional(),
  kind: z.unknown().optional(),
  origin: z.unknown().optional(),
});

const writeNoteOutput = z.strictObject({
  note: z.looseObject({ id: z.string(), chatId: z.string() }),
  revision: z.int().nonnegative(),
});

export const readStoryUiPinsInput = z.strictObject({
  ...chatTarget,
  at: nonBlank(100).optional(),
});

const storyUiPinsOutput = z.strictObject({
  pins: z.array(
    z.strictObject({
      slot: z.string(),
      sourceId: z.string().nullable(),
      starter: z.literal(true).optional(),
      original: z.looseObject({ kind: z.literal('ui') }),
      translated: z.looseObject({ kind: z.literal('ui') }).optional(),
    })
  ),
});

export const runStoryUiActionInput = z.strictObject({
  ...chatTarget,
  sourceRevision: id,
  sourceHash: hash,
  blockId: id,
  componentId: nonBlank(200).optional(),
  eventName: nonBlank(200),
  context: z.record(z.string(), z.unknown()),
  mode: z.enum(['short', 'continue']),
  idempotencyKey: nonBlank(120),
});

const workStateSnapshotOutput = z.strictObject({
  chatId: id,
  sourceId: id.nullable(),
  workState: z.record(z.string(), z.unknown()),
  workStateRevision: z.int().nonnegative(),
  workControls: z.record(z.string(), z.unknown()).nullable(),
  workControlsRevision: z.int().nonnegative(),
  corruptCheckpointIds: z.array(z.string()).optional(),
});

const applyWorkStateActionInput = z.strictObject({
  ...chatTarget,
  sourceId: id.optional(),
  operations: z
    .array(z.looseObject({ type: nonBlank(40) }))
    .min(1)
    .max(128),
});

const openingChangedOutput = z.strictObject({
  startId: z.string().nullable(),
  sourceId: z.string().nullable(),
});

const applyWorkStateActionOutput = z.strictObject({
  chatId: id,
  sourceId: id.nullable(),
  changedControls: z.boolean(),
  changedState: z.boolean(),
  workState: z.record(z.string(), z.unknown()),
  workStateRevision: z.int().nonnegative(),
  workControls: z.record(z.string(), z.unknown()).nullable(),
  workControlsRevision: z.int().nonnegative(),
  diceResults: z
    .record(
      z.string(),
      z.strictObject({
        total: z.number(),
        rolls: z.array(z.number()),
        modifier: z.number(),
        sides: z.int().positive(),
        count: z.int().positive(),
        notation: z.string(),
        rolledAt: z.string(),
      })
    )
    .optional(),
  openingChanged: openingChangedOutput.optional(),
});

const runWorkScriptActionInput = z.strictObject({
  ...chatTarget,
  sourceId: id.optional(),
  action: nonBlank(120),
  payload: z.unknown().optional(),
  form: z.record(z.string(), z.unknown()).optional(),
  viewTag: nonBlank(40).optional(),
  dataset: z.record(z.string(), z.string()).optional(),
});

const runWorkScriptActionOutput = z.strictObject({
  chatId: id,
  sourceId: id.nullable(),
  changedControls: z.boolean(),
  changedState: z.boolean(),
  workState: z.record(z.string(), z.unknown()),
  workStateRevision: z.int().nonnegative(),
  workControls: z.record(z.string(), z.unknown()).nullable(),
  workControlsRevision: z.int().nonnegative(),
  uiEffects: z.array(z.looseObject({ type: z.string() })),
  notice: z.string().optional(),
  openingChanged: openingChangedOutput.optional(),
  logs: z.array(z.string()),
  error: z.string().optional(),
});

const validateWorkScriptsInput = z.strictObject({
  scripts: z.unknown(),
});

const validateWorkScriptsOutput = z.strictObject({
  ok: z.boolean(),
  hooks: z.array(z.string()),
  exports: z.array(z.string()),
  logs: z.array(z.string()),
  code: z.string().optional(),
  moduleId: z.string().optional(),
  message: z.string().optional(),
});

export const storyOperations = {
  readUserNotes: defineOperation(
    'story.readUserNotes',
    z.strictObject(chatTarget),
    z.looseObject({
      notes: z.array(z.looseObject({ id: z.string(), text: z.string() })),
      notesRevision: z.int().nonnegative(),
    })
  ),
  writeNote: defineOperation('story.writeNote', writeNoteInput, writeNoteOutput),
  readStoryUiPins: defineOperation(
    'story.readStoryUiPins',
    readStoryUiPinsInput,
    storyUiPinsOutput
  ),
  runStoryUiAction: defineOperation(
    'story.runStoryUiAction',
    runStoryUiActionInput,
    z.looseObject({ id: z.string(), chatId: z.string(), status: z.string() })
  ),
  readWorkState: defineOperation(
    'story.readWorkState',
    z.strictObject({ ...chatTarget, sourceId: id.optional() }),
    workStateSnapshotOutput
  ),
  applyWorkStateAction: defineOperation(
    'story.applyWorkStateAction',
    applyWorkStateActionInput,
    applyWorkStateActionOutput
  ),
  runWorkScriptAction: defineOperation(
    'story.runWorkScriptAction',
    runWorkScriptActionInput,
    runWorkScriptActionOutput
  ),
  validateWorkScripts: defineOperation(
    'story.validateWorkScripts',
    validateWorkScriptsInput,
    validateWorkScriptsOutput
  ),
};
