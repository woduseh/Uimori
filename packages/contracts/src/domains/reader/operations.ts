import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import { queryInt } from '../query.js';
import { revision } from '../revision.js';
import { nonBlank } from '../text.js';
import {
  REQUEST_TEXT_MAX_CHARS,
  SOURCE_TEXT_MAX_CHARS,
  TRANSLATION_TEXT_MAX_CHARS,
} from '../limits.js';
import { turnDirectionSchema } from '../narrative/operations.js';
import {
  INPUT_SUGGESTION_DRAFT_PREFIX_MAX_CHARS,
  INPUT_SUGGESTION_MAX_AVOID,
  INPUT_SUGGESTION_MAX_CANDIDATES,
  inputSuggestionMaxChars,
  INPUT_SUGGESTION_MAX_HISTORY,
  INPUT_TRANSLATION_LANGUAGE_CODES,
  REQUEST_IMAGE_DIMENSION_MAX,
  REQUEST_IMAGE_MAX_COUNT,
  REQUEST_IMAGE_NAME_MAX_CHARS,
  RESPONSE_TASK_KINDS,
  REVISION_CONTEXTS,
} from './limits.js';

const id = nonBlank(100);
const hash = nonBlank(64);
const anyObject = z.looseObject({});

const sceneCache = z.strictObject({
  readTokens: z.number().nullable(),
  writeTokens: z.number().nullable(),
  write5mTokens: z.number().nullable().optional(),
  write1hTokens: z.number().nullable().optional(),
});

const sceneUsageDetail = z.strictObject({
  cache: sceneCache.nullable(),
  lore: anyObject.nullable(),
});

const lastSceneLore = z.strictObject({
  sourceRevision: z.string().nullable(),
  attemptId: z.string().nullable(),
  lore: anyObject.nullable(),
});

const chatJob = z.strictObject({
  id: z.string(),
  sourceRevision: z.string(),
  kind: z.literal('translation'),
  status: z.enum([
    'queued',
    'running',
    'completed',
    'failed',
    'stale',
    'partial',
    'cancelled',
    'interrupted',
  ]),
  error: z.string().nullable(),
  attempt: z.int().nonnegative(),
});
export type ChatJob = z.infer<typeof chatJob>;

const sceneDeletionRequest = {
  expectedHeadRevision: id.nullable(),
  expectedSettingsRevision: z.int().min(1),
  expectedSourceHash: hash,
  expectedHistoryHash: hash,
  expectedVariablesRevision: revision,
};
export const sceneDeletionImpact = z.strictObject({
  sourceId: z.string(),
  onlyCount: z.int().nonnegative(),
  followingCount: z.int().nonnegative(),
  orphanNoteCount: z.strictObject({
    only: z.int().nonnegative(),
    following: z.int().nonnegative(),
  }),
  affectedLedgerEventCount: z
    .strictObject({
      only: z.int().nonnegative(),
      following: z.int().nonnegative(),
      reanchoredChildCount: z.int().nonnegative(),
    })
    .optional(),
  request: z.strictObject(sceneDeletionRequest),
});
export type SceneDeletionImpact = z.infer<typeof sceneDeletionImpact>;
export const sceneDeletionResult = z.strictObject({
  deleted: z.literal(true),
  chatId: z.string(),
  sourceIds: z.array(z.string()),
  headRevision: z.string().nullable(),
  settingsRevision: z.int(),
});
export type SceneDeletionResult = z.infer<typeof sceneDeletionResult>;
export const deleteScenesInput = z.strictObject({
  chatId: id,
  sourceId: id,
  ...sceneDeletionRequest,
  idempotencyKey: id,
  scope: z.enum(['only', 'following']),
});
export type DeleteScenesInput = z.infer<typeof deleteScenesInput>;

const selectionRevisionCommon = {
  sourceId: id,
  start: revision,
  end: z.int().positive(),
  instruction: nonBlank(REQUEST_TEXT_MAX_CHARS),
  expectedSourceHash: hash.optional(),
  expectedRevision: revision.optional(),
  context: z.enum(REVISION_CONTEXTS).optional(),
};
export const selectionRevisionInput = z.discriminatedUnion('target', [
  z.strictObject({
    ...selectionRevisionCommon,
    target: z.literal('source'),
    draft: nonBlank(SOURCE_TEXT_MAX_CHARS),
  }),
  z.strictObject({
    ...selectionRevisionCommon,
    target: z.literal('translation'),
    draft: nonBlank(TRANSLATION_TEXT_MAX_CHARS),
    expectedTextHash: hash.optional(),
  }),
]);
export type SelectionRevisionInput = z.infer<typeof selectionRevisionInput>;
export const selectionRevisionResult = z.strictObject({ text: z.string() });
export type SelectionRevisionResult = z.infer<typeof selectionRevisionResult>;

const draftPrefixText = z
  .string()
  .refine((s) => [...s].length <= INPUT_SUGGESTION_DRAFT_PREFIX_MAX_CHARS);
const suggestionText = z.string().min(1);
function suggestionsFit(items: string[], draftPrefix?: string) {
  const max = inputSuggestionMaxChars(draftPrefix);
  return items.every((s) => [...s].length <= max);
}

const suggestInput = z
  .strictObject({
    chatId: id,
    sourceId: id,
    sourceHash: hash,
    contextRevision: revision,
    frameRevision: revision,
    settingsRevision: revision,
    suggestionRevision: revision,
    trigger: z.enum(['manual', 'auto']),
    avoid: z
      .array(suggestionText.refine((s) => !!s.trim()))
      .max(INPUT_SUGGESTION_MAX_AVOID)
      .optional(),
    draftPrefix: draftPrefixText.refine((s) => !!s.trim()).optional(),
    preferTranslation: z.boolean().optional(),
  })
  .refine(({ avoid, draftPrefix }) => !avoid || suggestionsFit(avoid, draftPrefix), {
    path: ['avoid'],
  })
  .refine((input) => input.trigger !== 'auto' || input.draftPrefix === undefined, {
    message: 'Automatic suggestions cannot include draft text',
    path: ['draftPrefix'],
  });
export type SuggestInput = z.infer<typeof suggestInput>;

export const storedInputSuggestionSlot = z
  .strictObject({
    draftPrefix: draftPrefixText,
    items: z.array(suggestionText).min(1).max(INPUT_SUGGESTION_MAX_HISTORY),
    activeIndex: z.int().nonnegative(),
    updatedAt: z.string(),
  })
  .refine(({ items, draftPrefix }) => suggestionsFit(items, draftPrefix));
export type StoredInputSuggestionSlot = z.infer<typeof storedInputSuggestionSlot>;

export const storedInputSuggestions = z.strictObject({
  sourceId: id.nullable(),
  sourceHash: hash.nullable(),
  empty: storedInputSuggestionSlot.nullable(),
  draft: storedInputSuggestionSlot.nullable(),
});
export type StoredInputSuggestions = z.infer<typeof storedInputSuggestions>;

export const inputTranslationInput = z.strictObject({
  chatId: id,
  text: nonBlank(REQUEST_TEXT_MAX_CHARS),
  targetLanguage: z.enum(INPUT_TRANSLATION_LANGUAGE_CODES),
});
export const inputTranslationResult = z.strictObject({
  text: z.string(),
  targetLanguage: z.enum(INPUT_TRANSLATION_LANGUAGE_CODES),
});
export type InputTranslationResult = z.infer<typeof inputTranslationResult>;

const promptPreviewCommon = {
  chatId: id,
  program: z.unknown().optional(),
  request: nonBlank(REQUEST_TEXT_MAX_CHARS),
  values: z.record(z.string(), z.unknown()).optional(),
};
export const promptPreviewInput = z.discriminatedUnion('role', [
  z.strictObject({
    ...promptPreviewCommon,
    role: z.literal('main'),
    loreContext: z.unknown().optional(),
    loreContextReset: z.boolean().optional(),
  }),
  z.strictObject({ ...promptPreviewCommon, role: z.literal('translation') }),
]);
export const promptPreview = z.strictObject({
  compilation: z.unknown(),
  provider: z.unknown(),
  translationGuide: z.unknown().optional(),
  loreContext: z.unknown().optional(),
  previewSource: z.unknown().optional(),
  error: z.strictObject({ code: z.string(), detail: z.string().optional() }).optional(),
  scope: z.literal('preview-only-no-provider-call'),
});
export type PromptPreview = z.infer<typeof promptPreview>;

const dimension = z.int().min(1).max(REQUEST_IMAGE_DIMENSION_MAX);
export const requestPreviewInput = z
  .strictObject({
    chatId: id,
    request: z.string().max(REQUEST_TEXT_MAX_CHARS),
    loreContextReset: z.boolean().optional(),
    requestImages: z
      .array(
        z.strictObject({
          name: z.string().min(1).max(REQUEST_IMAGE_NAME_MAX_CHARS),
          width: dimension,
          height: dimension,
        })
      )
      .max(REQUEST_IMAGE_MAX_COUNT)
      .optional(),
  })
  .refine((input) => input.request.trim() !== '' || (input.requestImages?.length ?? 0) > 0, {
    message: 'Expected a non-blank request or an image',
    path: ['request'],
  });

export const responseStreamInput = z.strictObject({
  taskKind: z.enum(RESPONSE_TASK_KINDS),
  taskId: id,
  after: queryInt(z.int().nonnegative()).optional(),
});

const chatId = z.strictObject({ chatId: id });
const chatTaskScope = chatId.extend({ runId: id.optional() });
const sourceId = z.strictObject({ sourceId: id });

export const applyRisuActionInput = z.strictObject({
  chatId: id,
  sourceId: id,
  kind: z.enum(['trigger', 'button', 'form']),
  name: nonBlank(1000),
  expectedHeadRevision: z.string().max(100).nullable(),
  expectedHeadHash: z.string().max(64).nullable(),
  expectedVariableRevision: z.int().min(0),
  idempotencyKey: nonBlank(120),
  data: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
  triggerId: z.string().max(1000).optional(),
});
export const applyRisuActionResult = z.strictObject({
  created: z.boolean(),
  runId: z.string(),
  notifications: z
    .array(z.strictObject({ kind: z.enum(['normal', 'error']), text: z.string() }))
    .optional(),
});

export const applyPackageStartInput = z.strictObject({
  chatId: id,
  packageId: id,
  packageRevision: z.int().positive(),
  startId: nonBlank(200).nullable(),
  expectedSettingsRevision: z.int().min(1).max(1e9),
  expectedProfileRevision: z.int().min(1).max(1e9),
  idempotencyKey: nonBlank(120),
  expectedRevision: nonBlank(200).optional(),
  expectedSourceHash: hash.optional(),
});
export const applyPackageStartResult = z.strictObject({
  run: z.looseObject({ id: z.string(), sourceRevision: z.string().nullable() }).nullable(),
  created: z.boolean(),
});

export const readReaderInput = z.strictObject({
  chatId: id,
  source: z.string().max(200).optional(),
  since: queryInt(z.int().nonnegative()).optional(),
  known: z.string().max(20_000).optional(),
  navigationCursor: z.string().max(100).optional(),
  illustrationDelta: z.literal('1').optional(),
  workPresentationHash: hash.optional(),
  limit: queryInt(z.int().min(1).max(50)).optional(),
});
const sceneContextState = z.strictObject({
  requestText: z.string().nullable(),
  requestEnabled: z.boolean(),
  sceneEnabled: z.boolean(),
});
export const sceneContextResult = sceneContextState.extend({ revision });
export type SceneContext = z.output<typeof sceneContextResult>;
const sceneContextChange = sceneContextState
  .extend({ requestText: z.string().max(REQUEST_TEXT_MAX_CHARS).nullable() })
  .partial();
export type SceneContextChange = z.output<typeof sceneContextChange>;
export const sceneContextBody = sceneContextChange
  .extend({ expectedRevision: revision.optional() })
  .refine(
    (input) =>
      input.requestText !== undefined ||
      input.requestEnabled !== undefined ||
      input.sceneEnabled !== undefined,
    'Nothing to change'
  );
export const updateSceneContextInput = sceneContextBody.safeExtend({ sourceId: id });
const blockRange = z.strictObject({
  anchor: z.string(),
  index: z.int().nonnegative(),
  start: z.int().nonnegative(),
  end: z.int().nonnegative(),
});
const readerSource = z.looseObject({
  id,
  chatId: id,
  runId: id.nullable(),
  parentRevision: id.nullable(),
  requestText: z.string().nullable().optional(),
  isOpening: z.boolean().optional(),
  text: z.string(),
  hash,
  editRevision: revision.optional(),
  translationRevision: revision.optional(),
  sceneContext: sceneContextResult,
  blocks: z.array(blockRange).optional(),
});
const readerDetailOutput = z.looseObject({
  chat: z.looseObject({ id: z.string() }),
  runs: z.array(z.looseObject({ id: z.string() })),
  sources: z.array(readerSource),
  jobs: z.array(z.looseObject({ id: z.string() })),
  reader: z.looseObject({
    cursor: z.int().nonnegative(),
    order: z.array(z.string()),
    navigation: z.array(z.looseObject({ id, number: z.int().nonnegative(), label: z.string() })),
    navigationUnchanged: z.boolean(),
    illustrationSourceIds: z.array(id).optional(),
    workPresentationHash: hash.optional(),
    projection: z.literal(true),
  }),
});
export type ReaderPayload = z.output<typeof readerDetailOutput>;

export const listChatActivitiesInput = z.strictObject({
  chatId: id,
  limit: queryInt(z.int().min(1).max(100)).optional(),
  before: z.string().max(500).optional(),
  illustrationFilter: z.enum(['all', 'running', 'issue']).optional(),
});
const chatActivitiesOutput = z.strictObject({
  items: z.array(z.looseObject({ id: z.string(), kind: z.string(), status: z.string() })),
  nextCursor: z.string().nullable(),
  illustrationCounts: z
    .strictObject({
      all: z.int().nonnegative(),
      running: z.int().nonnegative(),
      issue: z.int().nonnegative(),
    })
    .optional(),
});

const sourceVersionEntry = z.strictObject({
  revision: z.int().nonnegative(),
  text: z.string(),
  createdAt: z.string(),
});
export const sourceVersionsResult = z.strictObject({
  currentRevision: z.int().nonnegative(),
  versions: z.array(sourceVersionEntry),
});

export const editSourceTextInput = z.strictObject({
  sourceId: id,
  text: nonBlank(SOURCE_TEXT_MAX_CHARS),
  expectedRevision: z.int().min(0),
});
export const editSourceTranslationInput = z.strictObject({
  sourceId: id,
  text: nonBlank(TRANSLATION_TEXT_MAX_CHARS),
  expectedRevision: z.int().min(0),
  expectedSourceHash: hash,
  expectedTextHash: hash.optional(),
});

export const readerOperations = {
  readSceneDetail: defineOperation(
    'reader.readSceneDetail',
    z.strictObject({ attemptId: id }),
    sceneUsageDetail
  ),
  readLastSceneLore: defineOperation('reader.readLastSceneLore', chatId, lastSceneLore),
  listChatAttempts: defineOperation(
    'reader.listChatAttempts',
    chatTaskScope,
    z.array(z.looseObject({ id: z.string() }))
  ),
  readAttempt: defineOperation(
    'reader.readAttempt',
    z.strictObject({ attemptId: id }),
    z.looseObject({ id: z.string() })
  ),
  listChatJobs: defineOperation('reader.listChatJobs', chatTaskScope, z.array(chatJob)),
  readJob: defineOperation(
    'reader.readJob',
    z.strictObject({ jobId: id }),
    z.looseObject({ id: z.string(), chatId: z.string() })
  ),
  readSceneDeletionImpact: defineOperation(
    'reader.readSceneDeletionImpact',
    z.strictObject({ chatId: id, sourceId: id }),
    sceneDeletionImpact
  ),
  deleteScenes: defineOperation('reader.deleteScenes', deleteScenesInput, sceneDeletionResult),
  reviseSelection: defineOperation(
    'reader.reviseSelection',
    selectionRevisionInput,
    selectionRevisionResult
  ),
  readInputSuggestions: defineOperation(
    'reader.readInputSuggestions',
    z.strictObject({ chatId: id, sourceId: id.optional() }),
    storedInputSuggestions
  ),
  suggestInput: defineOperation(
    'reader.suggestInput',
    suggestInput,
    z
      .strictObject({
        suggestion: suggestionText.nullable(),
        suggestions: z.array(suggestionText).max(INPUT_SUGGESTION_MAX_CANDIDATES),
        stored: storedInputSuggestionSlot.nullable(),
      })
      .refine(({ suggestion, suggestions, stored }) =>
        suggestionsFit(
          suggestion === null ? suggestions : [suggestion, ...suggestions],
          stored?.draftPrefix
        )
      )
  ),
  translateInput: defineOperation(
    'reader.translateInput',
    inputTranslationInput,
    inputTranslationResult
  ),
  previewPrompt: defineOperation('reader.previewPrompt', promptPreviewInput, promptPreview),
  previewRequest: defineOperation(
    'reader.previewRequest',
    requestPreviewInput,
    z.looseObject({ scope: z.literal('next-request-read-only') })
  ),
  readResponseStream: defineOperation(
    'reader.readResponseStream',
    responseStreamInput,
    z.looseObject({ taskKind: z.enum(RESPONSE_TASK_KINDS), taskId: z.string() })
  ),
  updateSceneTitle: defineOperation(
    'reader.updateSceneTitle',
    z.strictObject({
      sourceId: id,
      title: z.string().max(200),
      expectedTitle: z.string().max(200).optional(),
    }),
    z.strictObject({ chatId: z.string(), title: z.string() })
  ),
  suggestSceneTitle: defineOperation(
    'reader.suggestSceneTitle',
    z.strictObject({ sourceId: id }),
    z.strictObject({ title: z.string() })
  ),
  createChatRun: defineOperation(
    'reader.createChatRun',
    z.strictObject({
      chatId: id,
      request: z.string().max(REQUEST_TEXT_MAX_CHARS),
      expectedRevision: id.nullable(),
      expectedSettingsRevision: z.int().min(1).max(1e9),
      idempotencyKey: nonBlank(120),
      expectedProfileRevision: z.int().min(1).max(1e9).optional(),
      expectedQueueOptions: z
        .strictObject({
          optionsRevision: revision,
          workspaceRevision: revision,
        })
        .optional(),
      loreContextReset: z.boolean().optional(),
      requestImages: z.unknown().optional(),
      expectedNarrativeFrameRevision: z.int().min(0).max(1e9).optional(),
      turnDirection: turnDirectionSchema.optional(),
    }),
    z.looseObject({ id: z.string(), chatId: z.string(), status: z.string() })
  ),
  retryRun: defineOperation(
    'reader.retryRun',
    z.strictObject({
      runId: id,
      idempotencyKey: nonBlank(120),
      request: z.string().max(REQUEST_TEXT_MAX_CHARS).optional(),
      mode: z.enum(['replace', 'copy']).optional(),
    }),
    z.looseObject({ id: z.string(), chatId: z.string(), status: z.string() })
  ),
  rejudgeRun: defineOperation(
    'reader.rejudgeRun',
    z.strictObject({
      runId: id,
      idempotencyKey: nonBlank(120),
    }),
    z.looseObject({ id: z.string(), chatId: z.string(), status: z.string() })
  ),
  acceptPartialRun: defineOperation(
    'reader.acceptPartialRun',
    z.strictObject({
      runId: id,
    }),
    z.looseObject({ id: z.string(), chatId: z.string(), status: z.string() })
  ),
  cancelRun: defineOperation(
    'reader.cancelRun',
    z.strictObject({ runId: id }),
    z.looseObject({ id: z.string(), chatId: z.string(), status: z.string() })
  ),
  dismissReaderRun: defineOperation(
    'reader.dismissReaderRun',
    z.strictObject({ runId: id }),
    z.strictObject({
      chatId: z.string(),
      runId: z.string(),
      readerDismissed: z.literal(true),
    })
  ),
  requestSourceTranslation: defineOperation(
    'reader.requestSourceTranslation',
    z.strictObject({ sourceId: id }),
    z.looseObject({ id: z.string(), chatId: z.string(), status: z.string() })
  ),
  retranslateSource: defineOperation(
    'reader.retranslateSource',
    z.strictObject({ sourceId: id }),
    z.looseObject({ id: z.string(), chatId: z.string(), status: z.string() })
  ),
  retryJob: defineOperation(
    'reader.retryJob',
    z.strictObject({ jobId: id }),
    z.looseObject({ id: z.string(), chatId: z.string(), status: z.string() })
  ),
  cancelJob: defineOperation(
    'reader.cancelJob',
    z.strictObject({ jobId: id }),
    z.looseObject({ id: z.string(), chatId: z.string(), status: z.string() })
  ),
  rejudgeJob: defineOperation(
    'reader.rejudgeJob',
    z.strictObject({ jobId: id }),
    z.looseObject({ id: z.string(), chatId: z.string(), status: z.string() })
  ),
  acceptTranslationCandidate: defineOperation(
    'reader.acceptTranslationCandidate',
    z.strictObject({ jobId: id }),
    z.looseObject({ id: z.string(), chatId: z.string(), status: z.literal('completed') })
  ),
  continueJob: defineOperation(
    'reader.continueJob',
    z.strictObject({ jobId: id }),
    z.looseObject({ id: z.string(), chatId: z.string(), status: z.string() })
  ),
  readChatStory: defineOperation(
    'reader.readChatStory',
    z.strictObject({ chatId: id }),
    z.looseObject({
      notes: z.array(z.looseObject({ id: z.string(), text: z.string() })),
      notesRevision: z.int().nonnegative(),
    })
  ),
  applyRisuAction: defineOperation(
    'reader.applyRisuAction',
    applyRisuActionInput,
    applyRisuActionResult
  ),
  applyPackageStart: defineOperation(
    'reader.applyPackageStart',
    applyPackageStartInput,
    applyPackageStartResult
  ),
  readReader: defineOperation('reader.readReader', readReaderInput, readerDetailOutput),
  listReaderRuns: defineOperation(
    'reader.listReaderRuns',
    chatTaskScope,
    z.array(z.looseObject({ id: z.string(), chatId: z.string(), status: z.string() }))
  ),
  listChatActivities: defineOperation(
    'reader.listChatActivities',
    listChatActivitiesInput,
    chatActivitiesOutput
  ),
  readRun: defineOperation(
    'reader.readRun',
    z.strictObject({ runId: id }),
    z.looseObject({
      id: z.string(),
      chatId: z.string(),
      status: z.string(),
      sourceRevision: z.string().nullable(),
    })
  ),
  updateSceneContext: defineOperation(
    'reader.updateSceneContext',
    updateSceneContextInput,
    sceneContextResult
  ),
  readSourceVersions: defineOperation('reader.readSourceVersions', sourceId, sourceVersionsResult),
  readTranslationVersions: defineOperation(
    'reader.readTranslationVersions',
    sourceId,
    sourceVersionsResult
  ),
  editSourceText: defineOperation(
    'reader.editSourceText',
    editSourceTextInput,
    z.looseObject({ id: z.string(), chatId: z.string(), text: z.string(), hash: z.string() })
  ),
  editSourceTranslation: defineOperation(
    'reader.editSourceTranslation',
    editSourceTranslationInput,
    z.looseObject({
      id: z.string(),
      chatId: z.string(),
      sourceRevision: z.string(),
      status: z.string(),
    })
  ),
  generateTranslationGuide: defineOperation(
    'reader.generateTranslationGuide',
    z.strictObject({
      kind: z.enum(['bot', 'persona', 'module']).default('bot'),
      title: z.string().max(300),
      description: z.string().max(40_000).default(''),
      personality: z.string().max(16_000).default(''),
      scenario: z.string().max(16_000).default(''),
      firstMessage: z.string().max(16_000).default(''),
      loreExcerpt: z.string().max(24_000).default(''),
      personaTitle: z.string().max(300).default(''),
      personaDescription: z.string().max(8_000).default(''),
      existingGuide: z.unknown().optional(),
    }),
    z.strictObject({
      guide: z.strictObject({
        instructions: z.string(),
        terms: z.array(
          z.strictObject({
            source: z.string(),
            target: z.string(),
            note: z.string().optional(),
          })
        ),
      }),
    })
  ),
};
