import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import { workSessionSchema, workValuesSchema } from '../narrative/operations.js';
import { modelRefSchema } from '../prompts/operations.js';
import { storyUiStyles } from '../story-ui-styles.js';
import { autoTranslationDefaults } from '../translation/operations.js';
import { WRITTEN_LANGUAGES } from '../translation/written-language.js';
import { revision } from '../revision.js';
import { nonBlank } from '../text.js';
import {
  CHAT_AUTHOR_NOTE_MAX_CHARS,
  MAX_AUTO_REFUSAL_RETRIES,
  MAX_MAIN_MODEL_CALLS,
} from './limits.js';

const id = nonBlank(100);
const chatTarget = { chatId: id };
const botTarget = { botId: id };
const contentRef = z.strictObject({ id, revision: z.int().positive() });

const personaMode = <P extends z.ZodType>(persona: P) =>
  z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('inherit') }),
    z.strictObject({ mode: z.literal('none') }),
    z.strictObject({ mode: z.literal('persona'), persona }),
  ]);
const personaChoice = z.strictObject({ id });
export type PersonaChoice = z.infer<typeof personaChoice>;
export const botDefaults = z.strictObject({ revision, persona: personaMode(contentRef) });

const chat = z.looseObject({ id: z.string(), title: z.string() });

export const nativeStartInput = z.strictObject({
  packageRevision: z.int().positive(),
  startId: nonBlank(200).nullable(),
  values: workValuesSchema.optional(),
  modules: z.array(contentRef).max(100).optional(),
  storyUi: z.boolean().optional(),
  idempotencyKey: nonBlank(120),
});
export type NativeStartInput = z.infer<typeof nativeStartInput>;

export const createChatInput = z.strictObject({
  title: nonBlank(Number.MAX_SAFE_INTEGER),
  botId: id.optional(),
  autoTitle: z.boolean().optional(),
  titleLocale: z.string().max(20).optional(),
  persona: contentRef.nullable().optional(),
  nativeStart: nativeStartInput.optional(),
});

export const renameChatInput = z.strictObject({
  ...chatTarget,
  title: nonBlank(Number.MAX_SAFE_INTEGER),
  expectedTitleRevision: z.int().min(0).optional(),
});

export const updateChatSettingsInput = z.strictObject({
  ...chatTarget,
  expectedSettingsRevision: revision.optional(),
  expectedRevision: revision.optional(),
  maxCalls: z.unknown().optional(),
  autoTranslate: z.unknown().optional(),
  storyUi: z.unknown().optional(),
  storyUiStyle: z.unknown().optional(),
  autoRefusalRetryEnabled: z.unknown().optional(),
  autoRefusalMaxRetries: z.unknown().optional(),
  /** @deprecated Per-chat overrides are scheduled for removal in v2.0. */
  partialRefusalPolicy: z.unknown().optional(),
  botAssets: z.unknown().optional(),
  webSearch: z.unknown().optional(),
  excludedAssetGuidanceIds: z.unknown().optional(),
  promptCacheOptimizePrompt: z.unknown().optional(),
  promptCacheIsolateDynamicLore: z.unknown().optional(),
  workScriptAuxEnabled: z.unknown().optional(),
  /** @deprecated 1.x Risu onboarding compatibility. The reader no longer opens the wizard. */
  risuOnboardingDone: z.unknown().optional(),
});

const chatDetail = z.looseObject({
  chat,
  runs: z.array(z.looseObject({ id: z.string() })),
  sources: z.array(z.looseObject({ id: z.string() })),
  jobs: z.array(z.looseObject({ id: z.string() })),
});

export const updateBotDefaultsInput = z.strictObject({
  ...botTarget,
  expectedRevision: revision.optional(),
  persona: personaMode(personaChoice),
});
export type UpdateBotDefaults = z.infer<typeof updateBotDefaultsInput>;

export const moveChatInput = z.strictObject({
  ...chatTarget,
  expectedRevision: revision.optional(),
  beforeChatId: id.nullable().optional(),
});
export type MoveChat = z.infer<typeof moveChatInput>;
export const pinChatInput = z.strictObject({ ...chatTarget, pinned: z.boolean() });
export type PinChat = z.infer<typeof pinChatInput>;

export const forkChatInput = z.strictObject({
  ...chatTarget,
  fromRevision: id.nullable(),
  title: nonBlank(Number.MAX_SAFE_INTEGER).optional(),
  titleLocale: z.string().max(20).optional(),
  idempotencyKey: id.optional(),
});
export type ForkChat = z.infer<typeof forkChatInput>;

export const selectBranchInput = z.strictObject({
  ...chatTarget,
  targetHeadRevision: id,
  expectedHeadRevision: id.nullable().optional(),
});
export type SelectBranch = z.infer<typeof selectBranchInput>;

export const rewindBranchInput = z.strictObject({
  ...chatTarget,
  toSourceId: id.nullable(),
  expectedHeadRevision: id.nullable().optional(),
});
export type RewindBranch = z.infer<typeof rewindBranchInput>;

const packageAttachment = z.strictObject({
  id,
  revision: z.int().positive(),
  role: z.enum(['bot', 'persona', 'module']),
});
const packageAttachments = z
  .array(packageAttachment)
  .max(100)
  .refine(
    (refs) =>
      new Set(refs.map((ref) => `${ref.id}:${ref.role}`)).size === refs.length &&
      refs.filter((ref) => ref.role === 'bot').length <= 1 &&
      refs.filter((ref) => ref.role === 'persona').length <= 1,
    'Each package is attached once, with at most one bot and one persona'
  );
export const pinnedProfile = z.strictObject({
  mainPromptPresetId: id.optional(),
  mainModel: z.strictObject({ id }).optional(),
});
export const updateChatProfileInput = z.strictObject({
  ...chatTarget,
  expectedRevision: revision.optional(),
  expectedProfileRevision: revision.optional(),
  packageAttachments: packageAttachments.optional(),
  loreContext: z.unknown().optional(),
  pinned: pinnedProfile.optional(),
  authorNote: z.string().max(CHAT_AUTHOR_NOTE_MAX_CHARS).optional(),
});
export type UpdateChatProfile = z.infer<typeof updateChatProfileInput>;
const chatProfile = z.looseObject({ chatId: z.string(), revision });

const storyUiStyleSetting = z.union([
  z.literal('auto'),
  z.enum(storyUiStyles),
  z.templateLiteral(['theme:', z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/u)]),
]);
export const chatGenerationDefaults = z.strictObject({
  revision,
  maxCalls: z.int().min(1).max(MAX_MAIN_MODEL_CALLS),
  storyUi: z.boolean(),
  storyUiStyle: storyUiStyleSetting,
  autoTitle: z.boolean(),
  titleLanguage: z.enum(['ko', 'story']),
  autoRefusalRetryEnabled: z.boolean(),
  autoRefusalMaxRetries: z.int().min(0).max(MAX_AUTO_REFUSAL_RETRIES),
  partialRefusalPolicy: z.enum(['retry', 'hold', 'accept']),
  refusalFallbackModel: modelRefSchema.nullable(),
  botAssets: z.boolean(),
  webSearch: z.boolean(),
  promptCacheOptimizePrompt: z.boolean(),
  promptCacheIsolateDynamicLore: z.boolean(),
});
const {
  revision: _revision,
  refusalFallbackModel,
  autoTitle,
  titleLanguage,
  partialRefusalPolicy,
  botAssets,
  webSearch,
  promptCacheOptimizePrompt,
  promptCacheIsolateDynamicLore,
  ...generationValues
} = chatGenerationDefaults.shape;
export const updateChatGenerationDefaultsInput = z.strictObject({
  ...generationValues,
  autoTitle: autoTitle.optional(),
  titleLanguage: titleLanguage.optional(),
  partialRefusalPolicy: partialRefusalPolicy.optional(),
  refusalFallbackModel: refusalFallbackModel.optional(),
  botAssets: botAssets.optional(),
  webSearch: webSearch.optional(),
  promptCacheOptimizePrompt: promptCacheOptimizePrompt.optional(),
  promptCacheIsolateDynamicLore: promptCacheIsolateDynamicLore.optional(),
  expectedRevision: revision.optional(),
});
export type UpdateChatGenerationDefaults = z.infer<typeof updateChatGenerationDefaultsInput>;

const translationLanguage = z.enum(WRITTEN_LANGUAGES).nullable();

export const generationPolicy = z.strictObject({
  chat: chatGenerationDefaults,
  translation: autoTranslationDefaults,
  workspaceRevision: revision,
  translationPolicy: z.unknown(),
  mainJudgmentEnabled: z.boolean(),
  mainJudgmentThreshold: z.number(),
});
export type GenerationPolicy = z.infer<typeof generationPolicy>;

export const updateGenerationPolicyInput = z.strictObject({
  expectedRevisions: z
    .strictObject({
      chat: revision.optional(),
      translation: revision.optional(),
      workspace: revision.optional(),
    })
    .optional(),
  chat: z
    .strictObject({
      maxCalls: generationValues.maxCalls.optional(),
      storyUi: generationValues.storyUi.optional(),
      storyUiStyle: generationValues.storyUiStyle.optional(),
      autoTitle: autoTitle.optional(),
      titleLanguage: titleLanguage.optional(),
      autoRefusalRetryEnabled: generationValues.autoRefusalRetryEnabled.optional(),
      autoRefusalMaxRetries: generationValues.autoRefusalMaxRetries.optional(),
      partialRefusalPolicy: partialRefusalPolicy.optional(),
      refusalFallbackModel: refusalFallbackModel.optional(),
      botAssets: botAssets.optional(),
      webSearch: webSearch.optional(),
      promptCacheOptimizePrompt: promptCacheOptimizePrompt.optional(),
      promptCacheIsolateDynamicLore: promptCacheIsolateDynamicLore.optional(),
    })
    .optional(),
  translation: z
    .strictObject({
      autoTranslate: z.boolean().optional(),
      translationLanguage: translationLanguage.optional(),
      refusalFallbackModel: modelRefSchema.nullable().optional(),
    })
    .optional(),
  translationPolicy: z.unknown().optional(),
  mainJudgmentEnabled: z.boolean().optional(),
  mainJudgmentThreshold: z.unknown().optional(),
});
export type UpdateGenerationPolicy = z.infer<typeof updateGenerationPolicyInput>;

const assetText = (max: number) => z.string().max(max);
const assetDetails = {
  title: nonBlank(200),
  description: assetText(2000),
  actor: assetText(200).optional(),
  outfit: assetText(200).optional(),
  location: assetText(200).optional(),
  allowedUse: z.enum(['profile', 'inline', 'both']),
};
export const uploadChatAssetInput = z.strictObject({
  ...chatTarget,
  ...assetDetails,
  base64: z.string(),
});
export type ChatAssetDetails = z.infer<z.ZodObject<typeof assetDetails>>;
export const chatAssetTarget = z.strictObject({ ...chatTarget, assetId: id });
export const updateChatAssetInput = z.strictObject({
  ...chatTarget,
  assetId: id,
  expectedRevision: z.int().positive().optional(),
  title: assetDetails.title,
  description: assetDetails.description,
  actor: assetDetails.actor,
  outfit: assetDetails.outfit,
  location: assetDetails.location,
  allowedUse: assetDetails.allowedUse.optional(),
});
const asset = z.looseObject({ id: z.string(), chatId: z.string(), revision, url: z.string() });
const assetGuidanceTarget = z.strictObject({
  id: z.string(),
  kind: z.enum(['phi', 'lore']),
  packageId: z.string(),
  packageTitle: z.string(),
  title: z.string(),
  chars: z.int().min(0),
  estimatedTokens: z.int().min(1),
  preview: z.string(),
  loading: z.enum(['pinned', 'discoverable']),
});
const assetGuidanceTargets = z.strictObject({
  targets: z.array(assetGuidanceTarget),
});

export const chatWorkControlsOutput = z.strictObject({
  chatId: z.string(),
  headRevision: id.nullable(),
  revision: z.int().nonnegative(),
  workSession: workSessionSchema.nullable(),
  values: workValuesSchema,
  activeRun: z.boolean(),
});
export type ChatWorkControls = z.infer<typeof chatWorkControlsOutput>;

export const updateWorkControlsInput = z.strictObject({
  ...chatTarget,
  values: workValuesSchema,
  expectedHeadRevision: id.nullable().optional(),
  expectedRevision: z.int().nonnegative().optional(),
});
export type UpdateWorkControls = z.infer<typeof updateWorkControlsInput>;

const textDiffSegment = z.strictObject({
  op: z.enum(['equal', 'insert', 'delete']),
  text: z.string(),
});
const textDiffHunk = z.strictObject({
  beforeOffset: z.int().min(0),
  afterOffset: z.int().min(0),
  segments: z.array(textDiffSegment),
});
const bulkReplacePreviewItem = z.strictObject({
  sourceId: z.string(),
  sceneNumber: z.int().positive(),
  sceneLabel: z.string(),
  kind: z.enum(['translation', 'original']),
  matchCount: z.int().positive(),
  hunks: z.array(textDiffHunk),
  expectedRevision: z.int().min(0),
  expectedSourceHash: z.string(),
  expectedTextHash: z.string().optional(),
});

export const chatOperations = {
  readBotDefaults: defineOperation('chat.readBotDefaults', z.strictObject(botTarget), botDefaults),
  updateBotDefaults: defineOperation('chat.updateBotDefaults', updateBotDefaultsInput, botDefaults),
  pinChat: defineOperation('chat.pinChat', pinChatInput, chat),
  moveChat: defineOperation('chat.moveChat', moveChatInput, chat),
  forkChat: defineOperation('chat.forkChat', forkChatInput, chat),
  selectBranch: defineOperation('chat.selectBranch', selectBranchInput, chat),
  rewindBranch: defineOperation('chat.rewindBranch', rewindBranchInput, chat),
  deleteChat: defineOperation(
    'chat.deleteChat',
    z.strictObject(chatTarget),
    z.strictObject({ deleted: z.literal(true) })
  ),
  readProfile: defineOperation('chat.readProfile', z.strictObject(chatTarget), chatProfile),
  updateProfile: defineOperation('chat.updateProfile', updateChatProfileInput, chatProfile),
  readWorkControls: defineOperation(
    'chat.readWorkControls',
    z.strictObject(chatTarget),
    chatWorkControlsOutput
  ),
  updateWorkControls: defineOperation(
    'chat.updateWorkControls',
    updateWorkControlsInput,
    chatWorkControlsOutput
  ),
  readGenerationDefaults: defineOperation(
    'chat.readGenerationDefaults',
    z.strictObject({}),
    chatGenerationDefaults
  ),
  readGenerationPolicy: defineOperation(
    'chat.readGenerationPolicy',
    z.strictObject({}),
    generationPolicy
  ),
  updateGenerationPolicy: defineOperation(
    'chat.updateGenerationPolicy',
    updateGenerationPolicyInput,
    generationPolicy
  ),
  uploadAsset: defineOperation('chat.uploadAsset', uploadChatAssetInput, asset),
  updateAsset: defineOperation('chat.updateAsset', updateChatAssetInput, asset),
  deleteAsset: defineOperation(
    'chat.deleteAsset',
    chatAssetTarget,
    z.strictObject({ deleted: z.literal(true), id: z.string() })
  ),
  listChats: defineOperation('chat.listChats', z.strictObject({}), z.array(chat)),
  createChat: defineOperation('chat.createChat', createChatInput, chat),
  readChat: defineOperation('chat.readChat', z.strictObject(chatTarget), chatDetail),
  renameChat: defineOperation('chat.renameChat', renameChatInput, chat),
  updateSettings: defineOperation('chat.updateSettings', updateChatSettingsInput, chat),
  listAssetGuidanceTargets: defineOperation(
    'chat.listAssetGuidanceTargets',
    z.strictObject(chatTarget),
    assetGuidanceTargets
  ),
  previewBulkReplace: defineOperation(
    'chat.previewBulkReplace',
    z.looseObject(chatTarget),
    z.looseObject({
      totalMatches: z.int().min(0),
      items: z.array(bulkReplacePreviewItem),
    })
  ),
  applyBulkReplace: defineOperation(
    'chat.applyBulkReplace',
    z.looseObject(chatTarget),
    z.looseObject({ updatedCount: z.int() })
  ),
};
