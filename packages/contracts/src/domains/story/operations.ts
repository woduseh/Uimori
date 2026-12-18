import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import { SOURCE_TEXT_MAX_CHARS } from '../limits.js';
import { queryInt } from '../query.js';
import { nonBlank } from '../text.js';

const id = nonBlank(100);
const hash = z.string().regex(/^[a-f0-9]{64}$/u, 'Invalid source hash');
const chatTarget = { chatId: id };
const contextJobTarget = { chatId: id, jobId: id };

const contextJob = z.looseObject({
  id: z.string(),
  chatId: z.string(),
  status: z.string(),
});

const contextDetail = z.looseObject({
  scopeKey: z.string(),
  activeRevision: z.int().nonnegative(),
  notesRevision: z.int().nonnegative(),
  headRevision: z.string().nullable(),
  usable: z.boolean(),
  jobs: z.array(contextJob),
});

export const editContextSummaryInput = z.strictObject({
  ...chatTarget,
  expectedRevision: z.int().min(0),
  expectedHeadRevision: id.nullable(),
  idempotencyKey: nonBlank(120),
  summary: nonBlank(SOURCE_TEXT_MAX_CHARS),
});

export const compactContextInput = z.strictObject({
  ...chatTarget,
  expectedRevision: z.int().min(0),
  expectedHeadRevision: id.nullable(),
  idempotencyKey: nonBlank(120),
  priorities: z.string().max(4000).optional(),
});

export const writeNoteInput = z.strictObject({
  ...chatTarget,
  expectedRevision: z.int().min(0),
  expectedHeadRevision: id.nullable(),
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

export const searchAssetManifestInput = z.strictObject({
  ...chatTarget,
  query: z.string().optional(),
  actor: z.string().optional(),
  outfit: z.string().optional(),
  location: z.string().optional(),
  allowedUse: z.enum(['inline', 'profile']).optional(),
  offset: queryInt(z.int()).optional(),
  limit: queryInt(z.int()).optional(),
});

const assetMetadata = z.looseObject({
  id: z.string(),
  chatId: z.string(),
  revision: z.int(),
});

const searchAssetManifestOutput = z.strictObject({
  items: z.array(assetMetadata),
  total: z.int().nonnegative(),
  nextOffset: z.int().nonnegative().nullable(),
});

export const resolveAssetManifestInput = z.strictObject({
  ...chatTarget,
  ref: z.unknown().optional(),
  use: z.unknown().optional(),
  actor: z.unknown().optional(),
  outfit: z.unknown().optional(),
  location: z.unknown().optional(),
});

const resolveAssetManifestOutput = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), asset: assetMetadata }),
  z.strictObject({ ok: z.literal(false), fallback: z.literal('no-image'), error: z.string() }),
]);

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

export const saveStoryUiInputsInput = z.strictObject({
  ...chatTarget,
  sourceRevision: id,
  sourceHash: hash,
  blockId: id,
  values: z.record(z.string(), z.unknown()),
});

const saveStoryUiInputsOutput = z.strictObject({
  ok: z.literal(true),
  revision: z.int().nonnegative(),
  values: z.record(z.string(), z.string()),
});

export const runStoryUiActionInput = z.strictObject({
  ...chatTarget,
  sourceRevision: id,
  sourceHash: hash,
  blockId: id,
  surfaceId: z
    .string()
    .max(100)
    .refine((value): value is 'main' => value === 'main', 'Invalid surface ID')
    .optional(),
  componentId: nonBlank(200).optional(),
  eventName: nonBlank(200),
  context: z.record(z.string(), z.unknown()),
  mode: z.enum(['short', 'continue']),
  idempotencyKey: nonBlank(120),
  inputValues: z.record(z.string(), z.unknown()).optional(),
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
  readContext: defineOperation('story.readContext', z.strictObject(chatTarget), contextDetail),
  editContextSummary: defineOperation(
    'story.editContextSummary',
    editContextSummaryInput,
    contextDetail
  ),
  compactContext: defineOperation('story.compactContext', compactContextInput, contextJob),
  readContextJob: defineOperation(
    'story.readContextJob',
    z.strictObject(contextJobTarget),
    contextJob
  ),
  cancelContextJob: defineOperation(
    'story.cancelContextJob',
    z.strictObject(contextJobTarget),
    contextJob
  ),
  writeNote: defineOperation('story.writeNote', writeNoteInput, writeNoteOutput),
  searchAssetManifest: defineOperation(
    'story.searchAssetManifest',
    searchAssetManifestInput,
    searchAssetManifestOutput
  ),
  resolveAssetManifest: defineOperation(
    'story.resolveAssetManifest',
    resolveAssetManifestInput,
    resolveAssetManifestOutput
  ),
  readStoryUiPins: defineOperation(
    'story.readStoryUiPins',
    readStoryUiPinsInput,
    storyUiPinsOutput
  ),
  saveStoryUiInputs: defineOperation(
    'story.saveStoryUiInputs',
    saveStoryUiInputsInput,
    saveStoryUiInputsOutput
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
