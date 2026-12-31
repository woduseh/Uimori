import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import {
  nativeFigureStyleSchema,
  nativeReaderPresentationSchema,
  nativeStageStyleSchema,
  nativeVisualAssetFramingSchema,
  nativeVisualAtmosphereSchema,
  nativeVisualDensitySchema,
  nativeVisualRoleSchema,
} from '../narrative/operations.js';
import { queryInt } from '../query.js';
import { revision } from '../revision.js';
import { nonBlank } from '../text.js';

const id = nonBlank(100);
export const libraryCategory = z.enum(['bot', 'persona', 'module', 'prompts']);
export type LibraryCategory = z.infer<typeof libraryCategory>;
const itemKind = z.enum(['content', 'prompt-preset']);
export const libraryItemKey = z.strictObject({ kind: itemKind, id });
export type LibraryItemKey = z.infer<typeof libraryItemKey>;

export const libraryFolder = z.strictObject({
  id: z.string(),
  category: libraryCategory,
  title: z.string(),
  sortPosition: z.int().nonnegative(),
  coverImageHash: z.string().nullable(),
});
export type LibraryFolder = z.infer<typeof libraryFolder>;
export const libraryPlacement = z.strictObject({
  kind: itemKind,
  id: z.string(),
  category: libraryCategory,
  folderId: z.string().nullable(),
});
export type LibraryPlacement = z.infer<typeof libraryPlacement>;
export const starterWorkSummary = z.strictObject({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  sourceNotice: z.string(),
  tags: z.array(z.string()),
});
export type StarterWorkSummary = z.infer<typeof starterWorkSummary>;
export const libraryOrganization = z.strictObject({
  revision,
  folders: z.array(libraryFolder),
  items: z.array(libraryPlacement),
});
export type LibraryOrganization = z.infer<typeof libraryOrganization>;

const folderTitle = nonBlank(200).transform((title) => title.trim());

export const createLibraryFolderInput = z.strictObject({
  category: libraryCategory,
  title: folderTitle,
});
export type CreateLibraryFolder = z.infer<typeof createLibraryFolderInput>;

export const updateLibraryFolderInput = z
  .strictObject({
    id,
    title: folderTitle.optional(),
    beforeFolderId: id.nullable().optional(),
    coverImageHash: nonBlank(64).nullable().optional(),
  })
  .refine(
    (input) =>
      input.title !== undefined ||
      input.beforeFolderId !== undefined ||
      input.coverImageHash !== undefined,
    { message: 'A folder update changes the title, the order or the cover', path: ['title'] }
  );
export type UpdateLibraryFolder = z.infer<typeof updateLibraryFolderInput>;

export const deleteLibraryFolderInput = z.strictObject({ id });
export type DeleteLibraryFolder = z.infer<typeof deleteLibraryFolderInput>;

const moveTarget = { folderId: id.nullable() };
const distinctItems = <T extends { id: string }>(items: z.ZodType<T>) =>
  z
    .array(items)
    .min(1)
    .max(1000)
    .refine((list) => new Set(list.map((item) => item.id)).size === list.length, {
      message: 'Each library item is listed once',
    });
export const moveLibraryItemsInput = z.union([
  z.strictObject({
    ...moveTarget,
    category: z.enum(['bot', 'persona', 'module']),
    items: distinctItems(z.strictObject({ kind: z.literal('content'), id })),
  }),
  z.strictObject({
    ...moveTarget,
    category: z.literal('prompts'),
    items: distinctItems(z.strictObject({ kind: z.literal('prompt-preset'), id })),
  }),
]);
export type MoveLibraryItems = z.infer<typeof moveLibraryItemsInput>;

const contentAttachment = z.strictObject({
  id: z.string(),
  revision,
  role: z.enum(['bot', 'persona', 'module']),
});

const packagePresentationPart = z.looseObject({
  text: z.string(),
  changed: z.boolean(),
  applied: z.array(z.string()),
  html: z.string().optional(),
  css: z.string().optional(),
});

export const sceneVisualStageBackdropSchema = z.strictObject({
  imageId: z.string(),
  url: z.string(),
  role: nativeVisualRoleSchema,
  canonicalAlias: z.string().optional(),
  alt: z.string().optional(),
  locationId: z.string().optional(),
  framing: nativeVisualAssetFramingSchema.optional(),
});

export const sceneVisualStageActorSchema = z.strictObject({
  entityId: z.string().optional(),
  entitySlug: z.string().optional(),
  entityName: z.string().optional(),
  imageId: z.string(),
  url: z.string(),
  role: nativeVisualRoleSchema,
  outfitId: z.string().optional(),
  expression: z.string().optional(),
  canonicalAlias: z.string().optional(),
  alt: z.string().optional(),
  framing: nativeVisualAssetFramingSchema.optional(),
});

export const sceneVisualInitialStateSchema = z.strictObject({
  presetId: z.string().optional(),
  mode: z.enum(['stage', 'portrait', 'figure', 'none']),
  backdrop: sceneVisualStageBackdropSchema.optional(),
  actors: z.array(sceneVisualStageActorSchema).max(3),
  focus: z.int().min(0).max(2).optional(),
  focusEntityId: z.string().optional(),
  atmosphere: nativeVisualAtmosphereSchema.optional(),
  locationId: z.string().optional(),
  locationName: z.string().optional(),
});

export const sceneVisualBeatSchema = z.strictObject({
  ordinal: z.int().nonnegative(),
  raw: z.string(),
  imageId: z.string(),
  url: z.string(),
  role: nativeVisualRoleSchema,
  entityId: z.string().optional(),
  entitySlug: z.string().optional(),
  outfitId: z.string().optional(),
  expression: z.string().optional(),
  alt: z.string().optional(),
  framing: nativeVisualAssetFramingSchema.optional(),
  match: z.enum([
    'exact',
    'normalized',
    'default-id',
    'entity-alias',
    'expression-synonym',
    'outfit-default',
  ]),
  standalone: z.boolean().optional(),
});

export const workVisualDefaultsSchema = z.strictObject({
  defaultDensity: nativeVisualDensitySchema.optional(),
  stage: nativeStageStyleSchema.optional(),
  figure: nativeFigureStyleSchema.optional(),
});

export const presentationVisualSceneSchema = z.strictObject({
  version: z.literal(1),
  initial: sceneVisualInitialStateSchema,
  beats: z.array(sceneVisualBeatSchema),
  activeOutfitByEntity: z.record(z.string(), z.string()).optional(),
  workVisualDefaults: workVisualDefaultsSchema.optional(),
  resolvedReaderPresentation: nativeReaderPresentationSchema.optional(),
});

export const viewportDependencySchema = z.enum(['none', 'mobile', 'exact']);
export type ViewportDependency = z.infer<typeof viewportDependencySchema>;

export const packagePresentation = z.strictObject({
  sourceRevision: z.string(),
  sourceHash: z.string(),
  format: z.enum(['plain-text', 'risu-html']),
  displayHints: z
    .strictObject({
      charName: z.string().optional(),
      userName: z.string().optional(),
    })
    .optional(),
  nativeAction: z
    .strictObject({
      program: z.string(),
      sourceIdentity: z.string(),
      expectedHeadRevision: z.string(),
      expectedHeadHash: z.string(),
      expectedVariableRevision: z.int().nonnegative(),
    })
    .optional(),
  original: packagePresentationPart,
  translation: packagePresentationPart.optional(),
  request: z
    .strictObject({
      text: z.string(),
      changed: z.boolean(),
      applied: z.array(z.string()),
    })
    .optional(),
  translationId: z.string().nullable(),
  translationRevision: z.int().nonnegative().nullable(),
  issues: z.array(z.string()),
  volatile: z.boolean().optional(),
  viewportDependency: viewportDependencySchema.optional(),
  imageAliases: z.record(z.string(), z.string()).optional(),
  allowedImageUrls: z.array(z.string()).optional(),
  botAssetsDisabled: z.boolean().optional(),
  visualScene: presentationVisualSceneSchema.optional(),
});
export type PackagePresentation = z.infer<typeof packagePresentation>;

export const risuPreviewOutput = z.strictObject({
  html: z.string(),
  css: z.string(),
  issues: z.array(z.string()),
  storyUiText: z.string().optional(),
});

const stringOrNumber = z.union([z.string(), z.number()]);

export const libraryOperations = {
  readOrganization: defineOperation(
    'library.readOrganization',
    z.strictObject({}),
    libraryOrganization
  ),
  createFolder: defineOperation(
    'library.createFolder',
    createLibraryFolderInput,
    libraryOrganization
  ),
  updateFolder: defineOperation(
    'library.updateFolder',
    updateLibraryFolderInput,
    libraryOrganization
  ),
  deleteFolder: defineOperation(
    'library.deleteFolder',
    deleteLibraryFolderInput,
    libraryOrganization
  ),
  moveItems: defineOperation('library.moveItems', moveLibraryItemsInput, libraryOrganization),
  uploadPackageImage: defineOperation(
    'library.uploadPackageImage',
    z.strictObject({ base64: z.string() }),
    z.strictObject({
      hash: z.string().regex(/^[a-f0-9]{64}$/u),
      mime: z.enum(['image/webp', 'image/png', 'image/jpeg', 'image/avif', 'image/gif']),
      url: z.string(),
    })
  ),
  uploadPackageMedia: defineOperation(
    'library.uploadPackageMedia',
    z.strictObject({
      kind: z.enum(['font', 'audio']),
      mime: nonBlank(80),
      base64: z.string().optional(),
      uploadId: nonBlank(64).optional(),
    }),
    z.strictObject({
      hash: z.string().regex(/^[a-f0-9]{64}$/u),
      kind: z.enum(['font', 'audio']),
      mime: z.string(),
      byteLength: z.int().positive(),
      url: z.string(),
    })
  ),
  readLibrary: defineOperation(
    'library.readLibrary',
    z.strictObject({ view: z.literal('summary').optional() }),
    z.looseObject({ contents: z.array(z.looseObject({ id: z.string() })) })
  ),
  readContent: defineOperation(
    'library.readContent',
    z.strictObject({ id }),
    z.looseObject({ id: z.string(), revision })
  ),
  createContent: defineOperation(
    'library.createContent',
    z.looseObject({}),
    z.looseObject({ id: z.string(), revision })
  ),
  updateContent: defineOperation(
    'library.updateContent',
    z.looseObject({ id }),
    z.looseObject({ id: z.string(), revision })
  ),
  readRevision: defineOperation(
    'library.readRevision',
    z.strictObject({
      kind: nonBlank(100),
      id,
      revision: queryInt(z.int().positive()),
    }),
    z.looseObject({ id: z.string(), revision })
  ),
  previewRisuContent: defineOperation(
    'library.previewRisuContent',
    z.strictObject({
      id,
      revision: stringOrNumber.optional(),
      startId: z.string().optional(),
      userName: z.string().optional(),
      viewportWidth: stringOrNumber.optional(),
      viewportHeight: stringOrNumber.optional(),
    }),
    risuPreviewOutput
  ),
  previewRisuContentDraft: defineOperation(
    'library.previewRisuContentDraft',
    z.strictObject({
      id,
      revision: stringOrNumber,
      nativeRisu: z.unknown(),
      text: z.string(),
      userName: z.string().optional(),
      viewportWidth: stringOrNumber.optional(),
      viewportHeight: stringOrNumber.optional(),
    }),
    z.union([risuPreviewOutput, z.strictObject({ failure: z.string() })])
  ),
  resolvePackages: defineOperation(
    'library.resolvePackages',
    z.strictObject({
      attachments: z.array(z.unknown()).max(100),
      view: z.literal('summary').optional(),
    }),
    z.strictObject({
      attachments: z.array(contentAttachment),
      packages: z.array(z.looseObject({ id: z.string(), revision })),
      required: z.array(contentAttachment),
    })
  ),
  readPackagePresentation: defineOperation(
    'library.readPackagePresentation',
    z.strictObject({
      id,
      sourceId: id,
      viewportWidth: stringOrNumber.optional(),
      viewportHeight: stringOrNumber.optional(),
    }),
    packagePresentation
  ),
  readPackagePresentations: defineOperation(
    'library.readPackagePresentations',
    z.strictObject({
      id,
      sourceIds: z.array(id).min(1).max(50),
      viewportWidth: stringOrNumber.optional(),
      viewportHeight: stringOrNumber.optional(),
    }),
    z.strictObject({
      presentations: z.record(z.string(), packagePresentation),
      errors: z
        .record(
          z.string(),
          z.strictObject({
            status: z.int().min(400).max(599),
            code: z.string().optional(),
            error: z.string(),
          })
        )
        .optional(),
    })
  ),
  listStarterWorks: defineOperation(
    'library.listStarterWorks',
    z.strictObject({}),
    z.array(starterWorkSummary)
  ),
  installStarterWork: defineOperation(
    'library.installStarterWork',
    z.strictObject({
      id,
      openChat: z.boolean().optional(),
    }),
    z.strictObject({
      work: z.strictObject({
        id: z.string(),
        revision,
        title: z.string(),
      }),
      chat: z
        .strictObject({
          id: z.string(),
          title: z.string(),
        })
        .nullable(),
    })
  ),
};
