import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import {
  ILLUSTRATION_MAX_PER_SOURCE,
  MAX_ILLUSTRATION_DIRECT_REFERENCES,
  MAX_ILLUSTRATION_PROFILES,
} from './limits.js';
import { queryInt } from '../query.js';
import { nonBlank } from '../text.js';

const ILLUSTRATION_PRESET_FOLDER_TITLE_MAX_CHARS = 80;
const ILLUSTRATION_PRESET_MAX_FOLDERS = 50;
const ILLUSTRATION_DIRECTING_MODES = ['standard', 'pov', 'ensemble', 'comic'] as const;
const ILLUSTRATION_ASPECT_SIZE_IDS = ['portrait', 'landscape', 'tall', 'wide', 'square'] as const;

const idInput = z.strictObject({ id: nonBlank(100) });
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const emptyInput = z.strictObject({});
const anyObject = z.looseObject({});
const cropRectSchema = z
  .strictObject({
    x: z.number().min(0).max(0.99),
    y: z.number().min(0).max(0.99),
    w: z.number().gt(0.01).max(1),
    h: z.number().gt(0.01).max(1),
  })
  .refine((rect) => rect.x + rect.w <= 1.0001 && rect.y + rect.h <= 1.0001, {
    message: 'Crop rectangle exceeds image bounds',
  });

const presetEdit = { expectedRevision: z.int().min(0).optional() };
export const illustrationPresetOrganizationInput = z.discriminatedUnion('action', [
  z.strictObject({
    ...presetEdit,
    action: z.literal('reorder-presets'),
    presetOrder: z.array(nonBlank(100)).max(2000),
  }),
  z.strictObject({
    ...presetEdit,
    action: z.literal('toggle-pin'),
    presetId: nonBlank(100),
    pinned: z.boolean(),
  }),
  z.strictObject({
    ...presetEdit,
    action: z.literal('create-folder'),
    title: nonBlank(ILLUSTRATION_PRESET_FOLDER_TITLE_MAX_CHARS),
  }),
  z.strictObject({
    ...presetEdit,
    action: z.literal('rename-folder'),
    folderId: nonBlank(100),
    title: nonBlank(ILLUSTRATION_PRESET_FOLDER_TITLE_MAX_CHARS),
  }),
  z.strictObject({
    ...presetEdit,
    action: z.literal('reorder-folders'),
    folderIds: z.array(nonBlank(100)).max(ILLUSTRATION_PRESET_MAX_FOLDERS),
  }),
  z.strictObject({
    ...presetEdit,
    action: z.literal('delete-folder'),
    folderId: nonBlank(100),
  }),
  z.strictObject({
    ...presetEdit,
    action: z.literal('move-preset'),
    presetId: nonBlank(100),
    folderId: nonBlank(100).nullable(),
    presetOrder: z.array(nonBlank(100)).max(2000).optional(),
  }),
  z.strictObject({
    ...presetEdit,
    action: z.literal('set-builtin-hidden'),
    hidden: z.boolean(),
  }),
  z.strictObject({
    ...presetEdit,
    action: z.literal('reset-order'),
  }),
  z.strictObject({
    ...presetEdit,
    action: z.literal('set-preview'),
    presetId: nonBlank(100),
    imageHash: sha256.nullable(),
  }),
]);
export type IllustrationPresetOrganizationInput = z.infer<
  typeof illustrationPresetOrganizationInput
>;

export const selectIllustrationPresetInput = z.strictObject({
  scope: z.enum(['global', 'bot', 'chat']),
  targetId: nonBlank(100).optional(),
  presetId: nonBlank(100).nullable(),
  expectedRevision: z.int().min(0).optional(),
});

export const deleteIllustrationPresetInput = z.strictObject({
  id: nonBlank(100),
  expectedRevision: z.int().min(0).optional(),
});

export const updateIllustrationSettingsInput = z.looseObject({
  expectedRevision: z.int().min(0).optional(),
});

export const updateIllustrationReferencesInput = z.strictObject({
  id: nonBlank(100),
  expectedRevision: z.int().min(0).optional(),
  references: z
    .array(
      z.strictObject({
        ref: nonBlank(300),
        role: z.enum(['character', 'style', 'outfit']),
        crop: cropRectSchema.optional(),
      })
    )
    .max(MAX_ILLUSTRATION_DIRECT_REFERENCES),
  characterProfiles: z.array(anyObject).max(MAX_ILLUSTRATION_PROFILES).optional(),
  chatCharacterProfiles: z.array(anyObject).max(MAX_ILLUSTRATION_PROFILES).optional(),
});

export const createSourceIllustrationsInput = z.strictObject({
  id: nonBlank(100),
  expectedSourceHash: nonBlank(64).optional(),
  fixture: z
    .strictObject({
      failures: z.int().min(0).max(10).optional(),
      delayMs: z.int().min(0).max(10_000).optional(),
    })
    .optional(),
  maxTargets: z.int().min(1).max(ILLUSTRATION_MAX_PER_SOURCE).optional(),
  idempotencyKey: nonBlank(200).optional(),
  direction: z.string().max(8000).optional(),
  directingMode: z.enum(ILLUSTRATION_DIRECTING_MODES).optional(),
  presetId: nonBlank(100).optional(),
});

const pinnedPlacementSchema = z
  .strictObject({
    contentHash: nonBlank(64),
    blockAnchor: nonBlank(150).optional(),
    endExcerpt: z.string().trim().min(1).max(160).optional(),
    boundaryIndex: z.int().min(0).max(10_000).optional(),
  })
  .refine(
    (value) =>
      value.blockAnchor !== undefined ||
      value.endExcerpt !== undefined ||
      value.boundaryIndex !== undefined,
    { message: 'Placement coordinate required' }
  );

export const updateSourcePresentationInput = z
  .strictObject({
    id: nonBlank(100),
    expectedSourceHash: nonBlank(64),
    expectedRevision: z.int().min(0).optional(),
    heroTargetId: nonBlank(100).nullable().optional(),
    pin: z
      .strictObject({
        targetId: nonBlank(100),
        mode: z.enum(['original', 'translation']),
        placement: pinnedPlacementSchema.nullable(),
      })
      .optional(),
  })
  .refine((value) => value.heroTargetId !== undefined || value.pin !== undefined, {
    message: 'Presentation change required',
  });

export const illustrationRerollOptionsInput = z.strictObject({
  keepSeed: z.boolean().optional(),
  aspectOverride: z.enum(ILLUSTRATION_ASPECT_SIZE_IDS).optional(),
  presetId: nonBlank(100).optional(),
  directingMode: z.enum(ILLUSTRATION_DIRECTING_MODES).optional(),
  reusePrompt: z.boolean().optional(),
  img2imgStrength: z.number().min(0.01).max(0.99).optional(),
});
export type RegenerateRerollOptions = z.infer<typeof illustrationRerollOptionsInput>;

export const regenerateIllustrationInput = z.strictObject({
  id: nonBlank(100),
  changeRequest: z.string().max(8000).optional(),
  ...illustrationRerollOptionsInput.shape,
});

export const inspectIllustrationMetadataInput = z.union([
  z.strictObject({
    base64: z.string(),
    filename: z.string().max(260).optional(),
  }),
  z.strictObject({
    chatId: nonBlank(100),
    ref: nonBlank(300),
  }),
]);

const illustrationStatus = z.enum([
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);

const illustrationView = z.looseObject({
  id: z.string(),
  chatId: z.string(),
  sourceRevision: z.string(),
  sourceHash: z.string(),
  origin: z.enum(['automatic', 'manual']),
  generator: z.string(),
  status: illustrationStatus,
  attempt: z.int().nonnegative(),
  maxAutoRetries: z.int().nonnegative(),
  error: z.string().nullable(),
  images: z.array(
    z.looseObject({
      id: z.string(),
      mime: z.string(),
      url: z.string(),
    })
  ),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const illustrationSettingsViewOutput = z.looseObject({
  revision: z.int().nonnegative(),
  novelaiTokenConfigured: z.boolean(),
});

const illustrationPresetPreferencesOutput = z.looseObject({
  revision: z.int().nonnegative(),
  defaultPresetId: z.string(),
  folders: z.array(z.strictObject({ id: z.string(), title: z.string() })),
  presetOrder: z.array(z.string()),
  pinnedPresetIds: z.array(z.string()),
  presetPreviews: z.record(z.string(), z.string()),
  hideBuiltinDefault: z.boolean(),
});

const illustrationUsageOutput = z.looseObject({
  modelCalls: z.int().nonnegative(),
});

const illustrationPresentationOutput = z.looseObject({
  version: z.literal(1),
  revision: z.int().nonnegative(),
  sourceHash: z.string(),
  heroTargetId: z.string().nullable(),
  targets: z.record(z.string(), z.unknown()),
});

export const illustrationOperations = {
  readSettings: defineOperation(
    'illustrations.readSettings',
    emptyInput,
    illustrationSettingsViewOutput
  ),
  testNovelAi: defineOperation(
    'illustrations.testNovelAi',
    z.strictObject({ token: z.unknown().optional() }),
    z.looseObject({ ok: z.boolean() })
  ),
  testComfyUi: defineOperation(
    'illustrations.testComfyUi',
    z.strictObject({
      baseUrl: z.unknown().optional(),
      authorizationEnv: z.string().max(128).optional(),
    }),
    z.looseObject({ ok: z.boolean() })
  ),
  listChatIllustrations: defineOperation(
    'illustrations.listChatIllustrations',
    idInput,
    z.array(illustrationView)
  ),
  listGallery: defineOperation(
    'illustrations.listGallery',
    z
      .strictObject({
        view: z.enum(['albums', 'scenes']).optional(),
        chatId: nonBlank(100).optional(),
        botId: nonBlank(100).optional(),
        generator: nonBlank(40).optional(),
        presetId: nonBlank(100).optional(),
        q: z.string().max(200).optional(),
        limit: queryInt(z.int().min(1).max(120)).optional(),
        cursor: nonBlank(200).optional(),
      })
      .refine((query) => query.view !== 'scenes' || !!query.chatId, 'Scene order requires a chat'),
    z.looseObject({
      items: z.array(
        z.looseObject({
          id: z.string(),
          imageId: z.string(),
          hash: z.string(),
          chatId: z.string(),
          sourceId: z.string(),
          cutId: z.string(),
          cutSize: z.int().positive(),
          albumSize: z.int().positive().optional(),
          url: z.string(),
        })
      ),
      nextCursor: z.string().nullable(),
      facets: z.looseObject({}),
    })
  ),
  readSourceUsage: defineOperation(
    'illustrations.readSourceUsage',
    idInput,
    z.strictObject({
      total: illustrationUsageOutput,
      stages: z.strictObject({
        plan: illustrationUsageOutput,
        render: illustrationUsageOutput,
        placement: illustrationUsageOutput,
      }),
    })
  ),
  requestPlacement: defineOperation(
    'illustrations.requestPlacement',
    z.strictObject({
      id: nonBlank(100),
      expectedSourceHash: z.string().max(200),
    }),
    illustrationView
  ),
  readIllustration: defineOperation(
    'illustrations.readIllustration',
    idInput,
    illustrationView.extend({
      generation: z.int().nonnegative(),
      input: anyObject,
      usage: illustrationUsageOutput,
    })
  ),
  retryIllustration: defineOperation('illustrations.retryIllustration', idInput, illustrationView),
  reconcileIllustration: defineOperation(
    'illustrations.reconcileIllustration',
    idInput,
    illustrationView
  ),
  cancelIllustration: defineOperation(
    'illustrations.cancelIllustration',
    idInput,
    illustrationView
  ),
  deleteIllustration: defineOperation(
    'illustrations.deleteIllustration',
    idInput,
    z.strictObject({ deleted: z.literal(true) })
  ),
  promoteReference: defineOperation(
    'illustrations.promoteReference',
    z.strictObject({
      id: nonBlank(100),
      imageId: nonBlank(100).optional(),
      role: z.enum(['character', 'style', 'outfit']),
      profileId: nonBlank(100).optional(),
      outfitId: nonBlank(100).optional(),
      crop: cropRectSchema.optional(),
    }),
    z.strictObject({
      asset: z.looseObject({ id: z.string(), chatId: z.string(), url: z.string() }),
      references: z.looseObject({
        chatId: z.string(),
        revision: z.int().nonnegative(),
        references: z.array(anyObject),
      }),
    })
  ),
  listPresets: defineOperation(
    'illustrations.listPresets',
    emptyInput,
    z.strictObject({
      presets: z.array(z.looseObject({ id: z.string(), title: z.string() })),
      preferences: illustrationPresetPreferencesOutput,
    })
  ),
  selectPreset: defineOperation(
    'illustrations.selectPreset',
    selectIllustrationPresetInput,
    illustrationPresetPreferencesOutput
  ),
  organizePresets: defineOperation(
    'illustrations.organizePresets',
    illustrationPresetOrganizationInput,
    z.strictObject({
      preferences: illustrationPresetPreferencesOutput,
      folder: z.strictObject({ id: z.string(), title: z.string() }).optional(),
    })
  ),
  deletePreset: defineOperation(
    'illustrations.deletePreset',
    deleteIllustrationPresetInput,
    z.strictObject({ deleted: z.string() })
  ),
  extractProfiles: defineOperation(
    'illustrations.extractProfiles',
    z.strictObject({ chatId: nonBlank(100) }),
    z.strictObject({ profiles: z.array(anyObject) })
  ),
  updateSettings: defineOperation(
    'illustrations.updateSettings',
    updateIllustrationSettingsInput,
    illustrationSettingsViewOutput
  ),
  readReferences: defineOperation(
    'illustrations.readReferences',
    idInput,
    z.looseObject({
      chatId: z.string(),
      revision: z.int().nonnegative(),
      references: z.array(anyObject),
      candidates: z.array(anyObject),
    })
  ),
  updateReferences: defineOperation(
    'illustrations.updateReferences',
    updateIllustrationReferencesInput,
    z.looseObject({
      chatId: z.string(),
      revision: z.int().nonnegative(),
      references: z.array(anyObject),
    })
  ),
  createSourceIllustrations: defineOperation(
    'illustrations.createSourceIllustrations',
    createSourceIllustrationsInput,
    illustrationView
  ),
  updateSourcePresentation: defineOperation(
    'illustrations.updateSourcePresentation',
    updateSourcePresentationInput,
    illustrationPresentationOutput
  ),
  regenerateIllustration: defineOperation(
    'illustrations.regenerateIllustration',
    regenerateIllustrationInput,
    illustrationView
  ),
  inspectMetadata: defineOperation(
    'illustrations.inspectMetadata',
    inspectIllustrationMetadataInput,
    z.strictObject({
      found: z.boolean(),
      report: anyObject,
      presetDraft: anyObject.nullable(),
      profileDrafts: z.array(anyObject),
    })
  ),
} as const;
