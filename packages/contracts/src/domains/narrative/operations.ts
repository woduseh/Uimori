import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import {
  BUILTIN_THEME_IDS,
  isSafeThemeColor,
  THEME_COLOR_KEYS,
} from '../appearance/theme-vocabulary.js';
import { SOURCE_TEXT_MAX_CHARS } from '../limits.js';
import { revision } from '../revision.js';
import { storyUiStyles } from '../story-ui-styles.js';
import { nonBlank } from '../text.js';

const contentId = nonBlank(100);
const chatId = nonBlank(100);
const sourceId = nonBlank(100);
const safeId = z
  .string()
  .regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/u, 'Invalid identifier')
  .refine(
    (v) => v !== '__proto__' && v !== 'constructor' && v !== 'prototype',
    'Forbidden identifier'
  );
const routeId = z
  .string()
  .regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,79}$/u, 'Invalid route identifier')
  .refine(
    (v) => v !== '__proto__' && v !== 'constructor' && v !== 'prototype',
    'Forbidden identifier'
  );
const languageTag = z
  .string()
  .max(16)
  .regex(/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u, 'Invalid language tag');
const cardTag = nonBlank(40).transform((v) => v.trim());
const claimIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,99}$/u, 'Invalid claim identifier');
const slug = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,99}$/u, 'Slug must be lowercase ASCII alphanumeric, _ or -');
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const tag = nonBlank(80).transform((v) => v.trim());

export const creativePolicySchema = z.strictObject({
  mode: z.enum(['roleplay', 'novel']),
  frame: z.enum(['character', 'ensemble']),
  authorship: z.strictObject({
    userCharacter: z.enum(['reserved', 'shared']),
    actionOutcome: z.enum(['attempt', 'established']),
    responseUnit: z.enum(['exchange', 'manuscript']),
  }),
  perspective: z.strictObject({
    person: z.enum(['auto', 'first', 'second', 'third']),
    distance: z.enum(['auto', 'limited', 'deep', 'objective', 'omniscient']),
    focalEntityId: safeId.optional(),
    focalCharacterName: nonBlank(200).optional(),
    unreliableNarrator: z.boolean(),
  }),
  form: z.enum(['prose', 'epistolary', 'other']),
  context: z.strictObject({
    voice: z.enum(['situational', 'compact', 'off']),
    epistemicMode: z.enum(['strict', 'hint_only', 'dramatic_irony']),
    preloadActiveCast: z.boolean(),
  }),
});

export const packageImageSchema = z.strictObject({
  id: safeId,
  title: nonBlank(200),
  description: z.string().max(2000),
  blobHash: sha256,
  mime: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/avif', 'image/gif']),
  allowedUse: z.enum(['profile', 'inline', 'both']),
});

export const nativeOpeningStagingSchema = z.strictObject({
  focalEntityId: safeId.optional(),
  presentIds: z.array(safeId).max(100).optional(),
  absentIds: z.array(safeId).max(100).optional(),
  locationId: safeId.optional(),
  situationTags: z.array(tag).max(50).optional(),
  activeThreadIds: z.array(safeId).max(100).optional(),
});

export const nativeOpeningCardSchema = z.strictObject({
  routeId: routeId.optional(),
  language: languageTag.optional(),
  group: nonBlank(80)
    .transform((v) => v.trim())
    .optional(),
  coverImageId: safeId.optional(),
  summary: nonBlank(500)
    .transform((v) => v.trim())
    .optional(),
  tags: z
    .array(cardTag)
    .max(8)
    .refine((list) => new Set(list).size === list.length, { message: 'Duplicate card tags' })
    .optional(),
  recommended: z.boolean().optional(),
});

export const nativeOpeningSchema = z.strictObject({
  id: safeId,
  title: nonBlank(200),
  textMd: z.string().max(SOURCE_TEXT_MAX_CHARS),
  staging: nativeOpeningStagingSchema.optional(),
  card: nativeOpeningCardSchema.optional(),
  visualPresetId: safeId.optional(),
});

export const nativeWorkPolicyInheritanceSchema = z.strictObject({
  perspective: z.boolean().optional(),
  authorship: z.boolean().optional(),
  form: z.boolean().optional(),
  context: z.boolean().optional(),
});

export const workChoiceSchema = z.strictObject({
  id: safeId,
  label: nonBlank(120).transform((v) => v.trim()),
  intent: nonBlank(600)
    .transform((v) => v.trim())
    .optional(),
});

export const workSelectCustomValueSchema = z.strictObject({
  customText: nonBlank(500).transform((v) => v.trim()),
});

export const workValueSchema = z.union([
  z.boolean(),
  z.string().max(1000),
  workSelectCustomValueSchema,
  z.array(safeId).max(30),
]);

export const workValuesSchema = z.record(safeId, workValueSchema);

const workFieldBaseShape = {
  id: safeId,
  label: nonBlank(120).transform((v) => v.trim()),
  group: nonBlank(80)
    .transform((v) => v.trim())
    .optional(),
  description: nonBlank(400)
    .transform((v) => v.trim())
    .optional(),
};

export const workFieldSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...workFieldBaseShape,
    type: z.literal('boolean'),
    default: z.boolean().optional(),
    intent: nonBlank(600).transform((v) => v.trim()),
  }),
  z.strictObject({
    ...workFieldBaseShape,
    type: z.literal('select'),
    options: z.array(workChoiceSchema).min(1).max(30),
    default: safeId.optional(),
    allowCustomText: z.boolean().optional(),
    customPlaceholder: nonBlank(200)
      .transform((v) => v.trim())
      .optional(),
    customMaxLength: z.int().min(1).max(500).optional(),
  }),
  z.strictObject({
    ...workFieldBaseShape,
    type: z.literal('multi'),
    options: z.array(workChoiceSchema).min(1).max(30),
    default: z.array(safeId).max(30).optional(),
    maxSelected: z.int().min(1).max(30).optional(),
  }),
  z.strictObject({
    ...workFieldBaseShape,
    type: z.literal('text'),
    placeholder: nonBlank(200)
      .transform((v) => v.trim())
      .optional(),
    default: z.string().max(1000).optional(),
    multiline: z.boolean().optional(),
    maxLength: z.int().min(1).max(1000).optional(),
  }),
]);

export const workStartPresetSchema = z.strictObject({
  id: safeId,
  title: nonBlank(120).transform((v) => v.trim()),
  summary: nonBlank(400)
    .transform((v) => v.trim())
    .optional(),
  openingId: safeId.nullable().optional(),
  values: workValuesSchema,
});

export const nativeWorkStartSetupSchema = z.strictObject({
  title: nonBlank(120)
    .transform((v) => v.trim())
    .optional(),
  description: nonBlank(500)
    .transform((v) => v.trim())
    .optional(),
  controlIds: z.array(safeId).min(1).max(40),
  presets: z.array(workStartPresetSchema).max(24).optional(),
  allowBlankStart: z.boolean().optional(),
});

export const workSessionSchema = z.strictObject({
  fields: z.array(workFieldSchema).min(1).max(40),
  initialValues: workValuesSchema,
});

const safeThemeColorSchema = z
  .string()
  .transform((v) => v.trim())
  .refine((v) => isSafeThemeColor(v), 'Invalid CSS color');

export const workSurfacePaletteSchema = z.strictObject({
  paper: safeThemeColorSchema.optional(),
  surface: safeThemeColorSchema.optional(),
  ink: safeThemeColorSchema.optional(),
  muted: safeThemeColorSchema.optional(),
  border: safeThemeColorSchema.optional(),
  accent: safeThemeColorSchema.optional(),
  accentInk: safeThemeColorSchema.optional(),
});

export const workSurfaceTokensSchema = z.strictObject({
  light: workSurfacePaletteSchema.optional(),
  dark: workSurfacePaletteSchema.optional(),
  radius: z.int().min(0).max(32).optional(),
});

const nativeReaderColorModeSchema = z.partialRecord(z.enum(THEME_COLOR_KEYS), safeThemeColorSchema);

export const nativeProseStyleSchema = z.strictObject({
  surface: z.enum(['plain', 'stationery', 'paper', 'linen', 'manga', 'film', 'night']).optional(),
  typeface: z.enum(['reader', 'serif', 'sans', 'editorial', 'hand']).optional(),
  frame: z.enum(['none', 'letter', 'panel', 'book']).optional(),
  dialogue: z.enum(['plain', 'accent', 'bubble', 'marker']).optional(),
  divider: z.enum(['line', 'ornament', 'camellia', 'stars', 'film', 'manga']).optional(),
  dropCap: z.boolean().optional(),
});

export const nativeVisualAtmosphereSchema = z.enum([
  'clear',
  'day',
  'dusk',
  'night',
  'rain',
  'blackout',
  'festival',
  'comic',
]);

export const nativeStageStyleSchema = z.strictObject({
  aspect: z.enum(['16:9', '4:3', 'wide']).optional(),
  framing: z.enum(['bust', 'knee', 'full']).optional(),
  atmosphere: nativeVisualAtmosphereSchema.optional(),
});

export const nativeFigureStyleSchema = z.strictObject({
  style: z.enum(['plain', 'polaroid', 'editorial', 'manga', 'cinema', 'print', 'paper']).optional(),
  defaultScale: z.enum(['sm', 'md', 'lg']).optional(),
});

export const nativeReaderPresentationSchema = z.strictObject({
  baseThemeId: z.enum(BUILTIN_THEME_IDS).optional(),
  colors: z
    .strictObject({
      light: nativeReaderColorModeSchema.optional(),
      dark: nativeReaderColorModeSchema.optional(),
    })
    .optional(),
  prose: nativeProseStyleSchema.optional(),
  stage: nativeStageStyleSchema.optional(),
  figure: nativeFigureStyleSchema.optional(),
});

export const visibilityRuleSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('public') }),
  z.strictObject({ kind: z.literal('known-by'), entityIds: z.array(safeId).max(100) }),
  z.strictObject({ kind: z.literal('requires-secret'), secretId: safeId }),
  z.strictObject({ kind: z.literal('author-only') }),
]);

export const nativeVisualDensitySchema = z.enum(['off', 'subtle', 'expressive', 'vn']);

export const nativeVisualRoleSchema = z.enum([
  'background',
  'cutout',
  'portrait',
  'cg',
  'prop',
  'icon',
  'illustration',
]);

export const nativeVisualUseSchema = z.enum(['ambient', 'cue', 'explicit', 'hidden']);

export const nativeVisualAssetFramingSchema = z.strictObject({
  focalX: z.number().min(0).max(1).optional(),
  focalY: z.number().min(0).max(1).optional(),
  scale: z.number().min(0.25).max(4).optional(),
});

const visualAliasItemSchema = nonBlank(120).transform((v) => v.trim());
const visualTagItemSchema = nonBlank(80).transform((v) => v.trim());
const expressionAliasKeySchema = nonBlank(80)
  .transform((v) => v.trim())
  .refine(
    (v) => v !== '__proto__' && v !== 'constructor' && v !== 'prototype',
    'Forbidden identifier'
  );

export const nativeVisualAssetSchema = z.strictObject({
  role: nativeVisualRoleSchema,
  entityId: safeId.optional(),
  locationId: safeId.optional(),
  outfitId: safeId.optional(),
  expression: nonBlank(80)
    .transform((v) => v.trim())
    .optional(),
  event: nonBlank(120)
    .transform((v) => v.trim())
    .optional(),
  aliases: z
    .array(visualAliasItemSchema)
    .max(32)
    .refine((list) => new Set(list).size === list.length, { message: 'Duplicate asset aliases' })
    .optional(),
  tags: z
    .array(visualTagItemSchema)
    .max(32)
    .refine((list) => new Set(list).size === list.length, { message: 'Duplicate asset tags' })
    .optional(),
  use: nativeVisualUseSchema.optional(),
  visibility: visibilityRuleSchema.optional(),
  framing: nativeVisualAssetFramingSchema.optional(),
  alt: nonBlank(300)
    .transform((v) => v.trim())
    .optional(),
});

export const nativeVisualPresetActorSchema = z.strictObject({
  entityId: safeId.optional(),
  imageId: safeId,
});

export const nativeVisualPresetSchema = z.strictObject({
  mode: z.enum(['stage', 'portrait', 'figure', 'none']).optional(),
  backdropImageId: safeId.optional(),
  actors: z.array(nativeVisualPresetActorSchema).max(8).optional(),
  focusEntityId: safeId.optional(),
  focusIndex: z.int().min(0).max(7).optional(),
  atmosphere: nativeVisualAtmosphereSchema.optional(),
});

export const nativeVisualVariantSchema = z.strictObject({
  when: z.strictObject({
    field: safeId,
    equals: nonBlank(200).transform((v) => v.trim()),
  }),
  reader: nativeReaderPresentationSchema.optional(),
  defaultDensity: nativeVisualDensitySchema.optional(),
});

export const nativeVisualDefinitionSchema = z.strictObject({
  guideMd: z.string().max(12_000).optional(),
  defaultDensity: nativeVisualDensitySchema.optional(),
  assets: z
    .record(safeId, nativeVisualAssetSchema)
    .refine((assets) => Object.keys(assets).length <= 12_288, 'Too many visual assets')
    .optional(),
  expressionAliases: z
    .record(
      expressionAliasKeySchema,
      z
        .array(visualTagItemSchema)
        .max(32)
        .refine((list) => new Set(list).size === list.length, {
          message: 'Duplicate expression aliases',
        })
    )
    .refine((groups) => Object.keys(groups).length <= 100, 'Too many expression alias groups')
    .optional(),
  presets: z
    .record(safeId, nativeVisualPresetSchema)
    .refine((presets) => Object.keys(presets).length <= 200, 'Too many visual presets')
    .optional(),
  variants: z.array(nativeVisualVariantSchema).max(32).optional(),
});

const workLookNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,31}$/u, 'Invalid look name')
  .refine(
    (v) => v !== '__proto__' && v !== 'constructor' && v !== 'prototype',
    'Forbidden identifier'
  );

const starterPinSchema = z
  .string()
  .transform((v) => v.trim())
  .refine(
    (v) =>
      v.length >= 1 &&
      v.length <= 100_000 &&
      v.startsWith('<a2ui>') &&
      v.endsWith('</a2ui>') &&
      v.indexOf('</a2ui>') === v.length - '</a2ui>'.length,
    'Starter pin must be a single <a2ui>...</a2ui> block'
  );

export const nativeStoryUiPresentationSchema = z.strictObject({
  guideMd: z.string().max(40_000).optional(),
  baseStyle: z.enum(storyUiStyles).optional(),
  tokens: workSurfaceTokensSchema.optional(),
  looks: z
    .record(workLookNameSchema, workSurfaceTokensSchema)
    .refine((looks) => Object.keys(looks).length <= 16, 'Too many looks')
    .optional(),
  starterPins: z.array(starterPinSchema).max(8).optional(),
});

export const nativeWorkPresentationSchema = z.strictObject({
  reader: nativeReaderPresentationSchema.optional(),
  storyUi: nativeStoryUiPresentationSchema.optional(),
});

export const NATIVE_WORK_MAX_IMAGES = 12_288;
export const NARRATIVE_MAX_ASSET_ALIASES = 250;

export const translationGuideTermSchema = z.strictObject({
  source: nonBlank(300),
  target: nonBlank(300),
  note: z.string().max(2000).optional(),
});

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

export const nativeWorkDocumentSchema = z.strictObject({
  id: safeId,
  title: nonBlank(200).transform((v) => v.trim()),
  summary: nonBlank(500)
    .transform((v) => v.trim())
    .optional(),
  tags: z
    .array(tag)
    .max(50)
    .refine((list) => new Set(list).size === list.length, { message: 'Duplicate document tags' })
    .optional(),
  entityIds: z
    .array(safeId)
    .max(100)
    .refine((list) => new Set(list).size === list.length, {
      message: 'Duplicate document entityIds',
    })
    .optional(),
  visibility: visibilityRuleSchema.optional(),
  mode: z.enum(['canon', 'on-demand']).optional(),
  textMd: z.string().max(SOURCE_TEXT_MAX_CHARS),
});

export const nativeWorkSchema = z
  .strictObject({
    premiseMd: z.string().max(SOURCE_TEXT_MAX_CHARS),
    worldMd: z.string().max(SOURCE_TEXT_MAX_CHARS),
    defaultPolicy: creativePolicySchema,
    policyInheritance: nativeWorkPolicyInheritanceSchema.optional(),
    openings: z.array(nativeOpeningSchema).max(200),
    defaultOpeningId: safeId.nullable().optional(),
    documents: z.array(nativeWorkDocumentSchema).max(100).optional(),
    controls: z.array(workFieldSchema).max(40).optional(),
    startSetup: nativeWorkStartSetupSchema.optional(),
    presentation: nativeWorkPresentationSchema.optional(),
    visuals: nativeVisualDefinitionSchema.optional(),
    defaultCastIds: z.array(safeId).max(100),
    defaultLocationId: safeId.optional(),
    protagonistIds: z.array(safeId).max(100),
    images: z.array(packageImageSchema).max(NATIVE_WORK_MAX_IMAGES),
    portraitImageId: safeId.optional(),
    translationInstructionsMd: z.string().max(20_000).optional(),
    extraTranslationTerms: z.array(translationGuideTermSchema).max(500).optional(),
  })
  .superRefine((work, ctx) => {
    const openingIds = new Set<string>();
    const routeLanguages = new Set<string>();
    const imageMap = new Map(work.images.map((img) => [img.id, img]));
    if (work.documents) {
      const documentIds = new Set<string>();
      for (const [index, doc] of work.documents.entries()) {
        if (documentIds.has(doc.id)) {
          ctx.addIssue({
            code: 'custom',
            path: ['documents', index, 'id'],
            message: 'Duplicate document id',
          });
        }
        documentIds.add(doc.id);
      }
    }
    for (const [index, opening] of work.openings.entries()) {
      if (openingIds.has(opening.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['openings', index, 'id'],
          message: 'Duplicate opening id',
        });
      }
      openingIds.add(opening.id);
      if (opening.card?.coverImageId) {
        const coverImage = imageMap.get(opening.card.coverImageId);
        if (!coverImage) {
          ctx.addIssue({
            code: 'custom',
            path: ['openings', index, 'card', 'coverImageId'],
            message: 'Unknown cover image id',
          });
        } else {
          const coverMeta =
            work.visuals?.assets && Object.hasOwn(work.visuals.assets, coverImage.id)
              ? work.visuals.assets[coverImage.id]
              : undefined;
          const restrictedVisibility = Boolean(
            coverMeta?.visibility && coverMeta.visibility.kind !== 'public'
          );
          const restrictedHidden =
            coverMeta?.use === 'hidden' &&
            coverImage.allowedUse !== 'profile' &&
            coverImage.id !== work.portraitImageId;
          if (restrictedVisibility || restrictedHidden) {
            ctx.addIssue({
              code: 'custom',
              path: ['openings', index, 'card', 'coverImageId'],
              message: 'Opening cover image must not reference a hidden or secret-gated asset',
            });
          }
        }
      }
      if (
        opening.visualPresetId &&
        (!work.visuals?.presets || !Object.hasOwn(work.visuals.presets, opening.visualPresetId))
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['openings', index, 'visualPresetId'],
          message: 'Unknown visual preset id',
        });
      }
      if (opening.card?.routeId && opening.card.language) {
        const pairKey = `${opening.card.routeId}\0${opening.card.language.toLowerCase()}`;
        if (routeLanguages.has(pairKey)) {
          ctx.addIssue({
            code: 'custom',
            path: ['openings', index, 'card', 'language'],
            message: 'Duplicate routeId and language pair',
          });
        }
        routeLanguages.add(pairKey);
      }
    }
    if (typeof work.defaultOpeningId === 'string' && !openingIds.has(work.defaultOpeningId)) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultOpeningId'],
        message: 'Unknown default opening id',
      });
    }
    if (work.portraitImageId) {
      const portrait = imageMap.get(work.portraitImageId);
      if (!portrait || portrait.allowedUse === 'inline') {
        ctx.addIssue({
          code: 'custom',
          path: ['portraitImageId'],
          message: 'Portrait image must exist and allow profile use',
        });
      } else {
        const portraitMeta =
          work.visuals?.assets && Object.hasOwn(work.visuals.assets, work.portraitImageId)
            ? work.visuals.assets[work.portraitImageId]
            : undefined;
        if (portraitMeta?.visibility && portraitMeta.visibility.kind !== 'public') {
          ctx.addIssue({
            code: 'custom',
            path: ['portraitImageId'],
            message: 'Portrait image must not have non-public visibility',
          });
        }
      }
    }
    if (work.visuals?.guideMd) {
      const unrestrictedHashes = new Set<string>();
      const restrictedHashes = new Set<string>();
      for (const img of work.images) {
        const hash = img.blobHash.toLowerCase();
        const meta =
          work.visuals.assets && Object.hasOwn(work.visuals.assets, img.id)
            ? work.visuals.assets[img.id]
            : undefined;
        const isRestricted =
          img.allowedUse === 'profile' ||
          meta?.use === 'hidden' ||
          Boolean(meta?.visibility && meta.visibility.kind !== 'public');
        if (isRestricted) restrictedHashes.add(hash);
        else unrestrictedHashes.add(hash);
      }
      for (const hash of unrestrictedHashes) restrictedHashes.delete(hash);
      if (restrictedHashes.size > 0) {
        for (const match of work.visuals.guideMd.matchAll(
          /\/api\/package-image-blobs\/([a-f0-9]{64})/giu
        )) {
          if (restrictedHashes.has(match[1]!.toLowerCase())) {
            ctx.addIssue({
              code: 'custom',
              path: ['visuals', 'guideMd'],
              message: 'Visual guide must not directly reference hidden or secret-gated assets',
            });
            break;
          }
        }
      }
    }
    if (work.visuals?.assets) {
      for (const imageId of Object.keys(work.visuals.assets)) {
        if (!imageMap.has(imageId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['visuals', 'assets', imageId],
            message: 'Unknown visual asset image id',
          });
        }
      }
    }
    if (work.visuals?.presets) {
      for (const [presetId, preset] of Object.entries(work.visuals.presets)) {
        if (preset.backdropImageId && !imageMap.has(preset.backdropImageId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['visuals', 'presets', presetId, 'backdropImageId'],
            message: 'Unknown preset backdrop image id',
          });
        }
        if (preset.actors) {
          for (const [actorIndex, actor] of preset.actors.entries()) {
            if (!imageMap.has(actor.imageId)) {
              ctx.addIssue({
                code: 'custom',
                path: ['visuals', 'presets', presetId, 'actors', actorIndex, 'imageId'],
                message: 'Unknown preset actor image id',
              });
            }
          }
        }
        if (
          preset.focusIndex !== undefined &&
          (!preset.actors || preset.focusIndex >= preset.actors.length)
        ) {
          ctx.addIssue({
            code: 'custom',
            path: ['visuals', 'presets', presetId, 'focusIndex'],
            message: 'Preset focusIndex out of bounds',
          });
        }
      }
    }
    const controlMap = new Map<string, z.infer<typeof workFieldSchema>>();
    for (const [index, field] of (work.controls ?? []).entries()) {
      if (controlMap.has(field.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['controls', index, 'id'],
          message: 'Duplicate control id',
        });
      }
      controlMap.set(field.id, field);
      if (field.type === 'select' || field.type === 'multi') {
        const optionIds = new Set<string>();
        for (const [optionIndex, option] of field.options.entries()) {
          if (optionIds.has(option.id)) {
            ctx.addIssue({
              code: 'custom',
              path: ['controls', index, 'options', optionIndex, 'id'],
              message: 'Duplicate option id',
            });
          }
          optionIds.add(option.id);
        }
        if (
          field.type === 'select' &&
          field.default !== undefined &&
          !optionIds.has(field.default)
        ) {
          ctx.addIssue({
            code: 'custom',
            path: ['controls', index, 'default'],
            message: 'Unknown default option id',
          });
        }
        if (field.type === 'multi') {
          if (field.maxSelected !== undefined && field.maxSelected > field.options.length) {
            ctx.addIssue({
              code: 'custom',
              path: ['controls', index, 'maxSelected'],
              message: 'maxSelected exceeds options count',
            });
          }
          if (field.default !== undefined) {
            const seenDefaults = new Set<string>();
            for (const defaultId of field.default) {
              if (!optionIds.has(defaultId) || seenDefaults.has(defaultId)) {
                ctx.addIssue({
                  code: 'custom',
                  path: ['controls', index, 'default'],
                  message: 'Invalid multi default option',
                });
                break;
              }
              seenDefaults.add(defaultId);
            }
            if (field.default.length > (field.maxSelected ?? field.options.length)) {
              ctx.addIssue({
                code: 'custom',
                path: ['controls', index, 'default'],
                message: 'Multi default exceeds maxSelected',
              });
            }
          }
        }
      } else if (field.type === 'text' && field.default !== undefined) {
        const limit = field.maxLength ?? 500;
        if (field.default.trim().length > limit) {
          ctx.addIssue({
            code: 'custom',
            path: ['controls', index, 'default'],
            message: 'Text default exceeds maxLength',
          });
        }
      }
    }
    if (work.startSetup) {
      if (!work.controls?.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['startSetup'],
          message: 'startSetup requires controls',
        });
      }
      const seenControlIds = new Set<string>();
      for (const [index, controlId] of work.startSetup.controlIds.entries()) {
        if (!controlMap.has(controlId) || seenControlIds.has(controlId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['startSetup', 'controlIds', index],
            message: 'Invalid or duplicate startSetup controlId',
          });
        }
        seenControlIds.add(controlId);
      }
      const seenPresetIds = new Set<string>();
      for (const [index, preset] of (work.startSetup.presets ?? []).entries()) {
        if (seenPresetIds.has(preset.id)) {
          ctx.addIssue({
            code: 'custom',
            path: ['startSetup', 'presets', index, 'id'],
            message: 'Duplicate startSetup preset id',
          });
        }
        seenPresetIds.add(preset.id);
        if (typeof preset.openingId === 'string' && !openingIds.has(preset.openingId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['startSetup', 'presets', index, 'openingId'],
            message: 'Unknown preset opening id',
          });
        }
        for (const [key, value] of Object.entries(preset.values)) {
          const field = controlMap.get(key);
          if (!field) {
            ctx.addIssue({
              code: 'custom',
              path: ['startSetup', 'presets', index, 'values', key],
              message: 'Unknown preset control key',
            });
            continue;
          }
          if (field.type === 'boolean' && typeof value !== 'boolean') {
            ctx.addIssue({
              code: 'custom',
              path: ['startSetup', 'presets', index, 'values', key],
              message: 'Expected boolean value',
            });
          } else if (field.type === 'select') {
            if (typeof value === 'string') {
              if (!field.options.some((opt) => opt.id === value)) {
                ctx.addIssue({
                  code: 'custom',
                  path: ['startSetup', 'presets', index, 'values', key],
                  message: 'Unknown select option id',
                });
              }
            } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
              const limit = field.customMaxLength ?? 200;
              if (field.allowCustomText !== true || value.customText.trim().length > limit) {
                ctx.addIssue({
                  code: 'custom',
                  path: ['startSetup', 'presets', index, 'values', key],
                  message: 'Invalid custom select text',
                });
              }
            } else {
              ctx.addIssue({
                code: 'custom',
                path: ['startSetup', 'presets', index, 'values', key],
                message: 'Invalid select value',
              });
            }
          } else if (field.type === 'multi') {
            const optionIds = new Set(field.options.map((opt) => opt.id));
            if (
              !Array.isArray(value) ||
              new Set(value).size !== value.length ||
              value.length > (field.maxSelected ?? field.options.length) ||
              value.some((item) => !optionIds.has(item))
            ) {
              ctx.addIssue({
                code: 'custom',
                path: ['startSetup', 'presets', index, 'values', key],
                message: 'Invalid multi select value',
              });
            }
          } else if (field.type === 'text') {
            const limit = field.maxLength ?? 500;
            if (typeof value !== 'string' || value.trim().length > limit) {
              ctx.addIssue({
                code: 'custom',
                path: ['startSetup', 'presets', index, 'values', key],
                message: 'Invalid text value',
              });
            }
          }
        }
      }
    }
  });

export const narrativeEntityKindSchema = z.enum([
  'character',
  'location',
  'faction',
  'item',
  'rule',
  'concept',
]);

export const voiceProfileSchema = z.strictObject({
  baselineMd: z.string().max(16_000).optional(),
  interiorityMd: z.string().max(16_000).optional(),
  addressFormsMd: z.string().max(16_000).optional(),
  avoidanceMd: z.string().max(16_000).optional(),
});

export const entityProjectionConfigSchema = z.strictObject({
  translation: z
    .strictObject({
      sourceTerm: z.string().max(200).optional(),
      targetTerm: z.string().max(200).optional(),
      note: z.string().max(2000).optional(),
      registerMd: z.string().max(4000).optional(),
    })
    .optional(),
  illustration: z
    .strictObject({
      appearanceMd: z.string().max(16_000).optional(),
      gender: z.string().max(100).optional(),
      referenceImageId: safeId.optional(),
      outfits: z
        .array(
          z.strictObject({
            id: safeId,
            name: nonBlank(200),
            promptMd: z.string().max(8000),
            referenceImageId: safeId.optional(),
            referenceCrop: cropRectSchema.optional(),
          })
        )
        .max(50)
        .optional(),
      activeOutfitId: safeId.optional(),
    })
    .optional(),
  storyUi: z
    .strictObject({
      assetAliases: z
        .array(z.strictObject({ alias: nonBlank(120), imageId: safeId }))
        .max(NARRATIVE_MAX_ASSET_ALIASES)
        .optional(),
    })
    .optional(),
});

export const narrativeEntityOutput = z.strictObject({
  contentId: z.string(),
  id: z.string(),
  slug: z.string(),
  kind: narrativeEntityKindSchema,
  name: z.string(),
  aliases: z.array(z.string()),
  summaryMd: z.string(),
  sceneBriefMd: z.string(),
  canonDetailMd: z.string(),
  voiceProfile: voiceProfileSchema,
  projection: entityProjectionConfigSchema,
  sortOrder: z.int(),
  archived: z.boolean(),
  updatedAt: z.string(),
});

export const narrativeRelationOutput = z.strictObject({
  contentId: z.string(),
  id: z.string(),
  fromEntityId: z.string(),
  toEntityId: z.string(),
  relationKind: z.string(),
  direction: z.enum(['directed', 'mutual']),
  summaryMd: z.string(),
  voiceHintMd: z.string(),
  visibility: z.enum(['public', 'secret', 'known-by']),
  epistemicId: z.string().nullable(),
  updatedAt: z.string(),
});

export const narrativeVoiceSeedOutput = z.strictObject({
  contentId: z.string(),
  id: z.string(),
  entityId: z.string(),
  title: z.string(),
  channel: z.enum(['dialogue', 'interior', 'narration', 'letter']),
  partnerIds: z.array(z.string()),
  situationTags: z.array(z.string()),
  intentTags: z.array(z.string()),
  visibility: visibilityRuleSchema,
  textMd: z.string(),
  priority: z.int(),
  updatedAt: z.string(),
});

export const narrativeEpistemicHolderOutput = z.strictObject({
  contentId: z.string(),
  epistemicId: z.string(),
  holderEntityId: z.string(),
  state: z.enum(['knows', 'believes', 'suspects', 'unaware']),
  perceivedMd: z.string(),
  observableBehaviorMd: z.string(),
  coverStoryMd: z.string(),
  permittedCluesMd: z.string(),
  updatedAt: z.string(),
});

export const narrativeEpistemicOutput = z.strictObject({
  contentId: z.string(),
  id: z.string(),
  slug: z.string(),
  subjectEntityId: z.string().nullable(),
  title: z.string(),
  truthMd: z.string(),
  revealConditionMd: z.string(),
  disclosurePolicy: z.enum(['strict', 'hint_only', 'dramatic_irony']),
  defaultRevealed: z.boolean(),
  updatedAt: z.string(),
  holders: z.array(narrativeEpistemicHolderOutput),
});

export const narrativeGraphOutput = z.strictObject({
  contentId: z.string(),
  contentRevision: revision,
  entities: z.array(narrativeEntityOutput),
  relations: z.array(narrativeRelationOutput),
  voiceSeeds: z.array(narrativeVoiceSeedOutput),
  epistemics: z.array(narrativeEpistemicOutput),
});

const createEntityInput = z.strictObject({
  id: contentId,
  slug,
  kind: narrativeEntityKindSchema,
  name: nonBlank(200),
  aliases: z.array(nonBlank(100)).max(50).optional(),
  summaryMd: z.string().max(8_000).optional(),
  sceneBriefMd: z.string().max(32_000).optional(),
  canonDetailMd: z.string().max(200_000).optional(),
  voiceProfile: voiceProfileSchema.optional(),
  projection: entityProjectionConfigSchema.optional(),
  sortOrder: z.int().optional(),
  archived: z.boolean().optional(),
});

const updateEntityBaseFieldsSchema = z.strictObject({
  slug: slug.optional(),
  kind: narrativeEntityKindSchema.optional(),
  name: z.string().max(200).optional(),
  aliases: z.array(z.string().max(100)).max(50).optional(),
  summaryMd: z.string().max(8_000).optional(),
  sceneBriefMd: z.string().max(32_000).optional(),
  canonDetailMd: z.string().max(200_000).optional(),
  voiceProfile: voiceProfileSchema.optional(),
  projection: entityProjectionConfigSchema.optional(),
  sortOrder: z.int().optional(),
  archived: z.boolean().optional(),
});

const updateEntityInput = z.strictObject({
  id: contentId,
  entityId: safeId,
  slug: slug.optional(),
  kind: narrativeEntityKindSchema.optional(),
  name: nonBlank(200).optional(),
  aliases: z.array(nonBlank(100)).max(50).optional(),
  summaryMd: z.string().max(8_000).optional(),
  sceneBriefMd: z.string().max(32_000).optional(),
  canonDetailMd: z.string().max(200_000).optional(),
  voiceProfile: voiceProfileSchema.optional(),
  projection: entityProjectionConfigSchema.optional(),
  sortOrder: z.int().optional(),
  archived: z.boolean().optional(),
  expectedUpdatedAt: z.string().max(64).optional(),
  baseFields: updateEntityBaseFieldsSchema.optional(),
});

const createRelationInput = z.strictObject({
  id: contentId,
  fromEntityId: safeId,
  toEntityId: safeId,
  relationKind: nonBlank(100),
  direction: z.enum(['directed', 'mutual']).optional(),
  summaryMd: z.string().max(8_000).optional(),
  voiceHintMd: z.string().max(8_000).optional(),
  visibility: z.enum(['public', 'secret', 'known-by']).optional(),
  epistemicId: safeId.nullable().optional(),
});

const updateRelationBaseFieldsSchema = z.strictObject({
  fromEntityId: safeId.optional(),
  toEntityId: safeId.optional(),
  relationKind: z.string().max(100).optional(),
  direction: z.enum(['directed', 'mutual']).optional(),
  summaryMd: z.string().max(8_000).optional(),
  voiceHintMd: z.string().max(8_000).optional(),
  visibility: z.enum(['public', 'secret', 'known-by']).optional(),
  epistemicId: safeId.nullable().optional(),
});

const updateRelationInput = z.strictObject({
  id: contentId,
  relationId: safeId,
  fromEntityId: safeId.optional(),
  toEntityId: safeId.optional(),
  relationKind: nonBlank(100).optional(),
  direction: z.enum(['directed', 'mutual']).optional(),
  summaryMd: z.string().max(8_000).optional(),
  voiceHintMd: z.string().max(8_000).optional(),
  visibility: z.enum(['public', 'secret', 'known-by']).optional(),
  epistemicId: safeId.nullable().optional(),
  expectedUpdatedAt: z.string().max(64).optional(),
  baseFields: updateRelationBaseFieldsSchema.optional(),
});

const createVoiceSeedInput = z.strictObject({
  id: contentId,
  entityId: safeId,
  title: z.string().max(200).optional(),
  channel: z.enum(['dialogue', 'interior', 'narration', 'letter']).optional(),
  partnerIds: z.array(safeId).max(50).optional(),
  situationTags: z.array(tag).max(30).optional(),
  intentTags: z.array(tag).max(30).optional(),
  visibility: visibilityRuleSchema.optional(),
  textMd: nonBlank(32_000),
  priority: z.int().optional(),
});

const updateVoiceSeedInput = z.strictObject({
  id: contentId,
  seedId: safeId,
  entityId: safeId.optional(),
  title: z.string().max(200).optional(),
  channel: z.enum(['dialogue', 'interior', 'narration', 'letter']).optional(),
  partnerIds: z.array(safeId).max(50).optional(),
  situationTags: z.array(tag).max(30).optional(),
  intentTags: z.array(tag).max(30).optional(),
  visibility: visibilityRuleSchema.optional(),
  textMd: nonBlank(32_000).optional(),
  priority: z.int().optional(),
});

const createEpistemicInput = z.strictObject({
  id: contentId,
  slug,
  subjectEntityId: safeId.nullable().optional(),
  title: nonBlank(200),
  truthMd: nonBlank(64_000),
  revealConditionMd: z.string().max(16_000).optional(),
  disclosurePolicy: z.enum(['strict', 'hint_only', 'dramatic_irony']).optional(),
  defaultRevealed: z.boolean().optional(),
});

const updateEpistemicBaseFieldsSchema = z.strictObject({
  slug: slug.optional(),
  subjectEntityId: safeId.nullable().optional(),
  title: z.string().max(200).optional(),
  truthMd: z.string().max(64_000).optional(),
  revealConditionMd: z.string().max(16_000).optional(),
  disclosurePolicy: z.enum(['strict', 'hint_only', 'dramatic_irony']).optional(),
  defaultRevealed: z.boolean().optional(),
});

const updateEpistemicInput = z.strictObject({
  id: contentId,
  epistemicId: safeId,
  slug: slug.optional(),
  subjectEntityId: safeId.nullable().optional(),
  title: nonBlank(200).optional(),
  truthMd: nonBlank(64_000).optional(),
  revealConditionMd: z.string().max(16_000).optional(),
  disclosurePolicy: z.enum(['strict', 'hint_only', 'dramatic_irony']).optional(),
  defaultRevealed: z.boolean().optional(),
  expectedUpdatedAt: z.string().max(64).optional(),
  baseFields: updateEpistemicBaseFieldsSchema.optional(),
});

const upsertEpistemicHolderInput = z.strictObject({
  id: contentId,
  epistemicId: safeId,
  holderEntityId: safeId,
  state: z.enum(['knows', 'believes', 'suspects', 'unaware']),
  perceivedMd: z.string().max(16_000).optional(),
  observableBehaviorMd: z.string().max(16_000).optional(),
  coverStoryMd: z.string().max(16_000).optional(),
  permittedCluesMd: z.string().max(16_000).optional(),
});

export const narrativeLedgerKindSchema = z.enum(['fact', 'epistemic', 'thread']);
export const narrativeLedgerOpSchema = z.enum(['assert', 'supersede', 'resolve', 'retract']);
export const narrativeLedgerStatusSchema = z.enum(['confirmed', 'proposed']);
export const narrativeLedgerOriginSchema = z.enum([
  'author',
  'mcp',
  'handover',
  'reanchored',
  'extracted',
  'writer',
]);
export const factTypeSchema = z.enum([
  'possession',
  'location',
  'injury',
  'status',
  'relationship',
  'event',
  'world',
]);

export const relationshipFactDetailsSchema = z.strictObject({
  relationId: safeId,
  state: z.enum(['active', 'inactive']),
  summaryMd: z.string().max(4_000).optional(),
  voiceHintMd: z.string().max(4_000).optional(),
});

export const narrativeLedgerPayloadSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('fact'),
    factType: factTypeSchema,
    subjectEntityId: safeId.optional(),
    entityIds: z.array(safeId).max(100).optional(),
    locationId: safeId.optional(),
    textMd: z.string().max(8_000),
    relationship: relationshipFactDetailsSchema.optional(),
    visibility: visibilityRuleSchema.optional(),
    evidenceQuote: z.string().max(1_000).optional(),
  }),
  z.strictObject({
    kind: z.literal('epistemic'),
    epistemicId: safeId,
    holderEntityId: safeId,
    state: z.enum(['knows', 'believes', 'suspects', 'unaware']),
    perceivedMd: z.string().max(8_000).optional(),
    evidenceQuote: z.string().max(1_000).optional(),
  }),
  z.strictObject({
    kind: z.literal('thread'),
    title: z.string().max(200),
    summaryMd: z.string().max(8_000),
    entityIds: z.array(safeId).max(100).optional(),
    resolutionMd: z.string().max(8_000).optional(),
    visibility: visibilityRuleSchema.optional(),
    evidenceQuote: z.string().max(1_000).optional(),
  }),
]);

export const narrativeLedgerEventOutput = z.strictObject({
  id: z.string(),
  chatId: z.string(),
  sourceId: z.string().nullable(),
  sourceHash: z.string().nullable(),
  seq: z.int(),
  kind: narrativeLedgerKindSchema,
  op: narrativeLedgerOpSchema,
  claimId: z.string(),
  supersedesEventId: z.string().nullable(),
  status: narrativeLedgerStatusSchema,
  origin: narrativeLedgerOriginSchema,
  payload: narrativeLedgerPayloadSchema,
  createdAt: z.string(),
});

export const perspectiveOverrideSchema = z.strictObject({
  person: z.enum(['auto', 'first', 'second', 'third']).optional(),
  distance: z.enum(['auto', 'limited', 'deep', 'objective', 'omniscient']).optional(),
  focalEntityId: safeId.nullable().optional(),
  unreliableNarrator: z.boolean().optional(),
});

export const partialCreativePolicyOverridesSchema = z.strictObject({
  mode: z.enum(['roleplay', 'novel']).optional(),
  frame: z.enum(['character', 'ensemble']).optional(),
  authorship: z
    .strictObject({
      userCharacter: z.enum(['reserved', 'shared']).optional(),
      actionOutcome: z.enum(['attempt', 'established']).optional(),
      responseUnit: z.enum(['exchange', 'manuscript']).optional(),
    })
    .optional(),
  form: z.enum(['prose', 'epistolary', 'other']).optional(),
  context: z
    .strictObject({
      voice: z.enum(['situational', 'compact', 'off']).optional(),
      epistemicMode: z.enum(['strict', 'hint_only', 'dramatic_irony']).optional(),
      preloadActiveCast: z.boolean().optional(),
    })
    .optional(),
});

export const sceneVisibilityOverrideSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('omitted') }),
  z.strictObject({
    kind: z.literal('restricted'),
    visibleText: z.string().max(64_000),
    sourceHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/iu)
      .optional(),
  }),
]);

export const chatNarrativeDefaultsSchema = z.strictObject({
  defaultPerspective: perspectiveOverrideSchema.optional(),
  creativeOverrides: partialCreativePolicyOverridesSchema.optional(),
  autoExtract: z.boolean().optional(),
  sceneOverrides: z.record(safeId, sceneVisibilityOverrideSchema).optional(),
});

export const revealAuthorizationSchema = z.strictObject({
  secretId: safeId,
  intendedRecipients: z.array(safeId).min(1).max(50).optional(),
  scope: z.literal('next-generation'),
});

export const narrativeTimeAnchorSchema = z.strictObject({
  sourceId: safeId,
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/iu),
});

export const turnDirectionSchema = z.strictObject({
  includeIds: z.array(safeId).max(100).optional(),
  excludeIds: z.array(safeId).max(100).optional(),
  locationId: safeId.nullable().optional(),
  perspective: perspectiveOverrideSchema.optional(),
  revealAuthorizations: z.array(revealAuthorizationSchema).max(50).optional(),
  situationTags: z.array(tag).max(30).optional(),
  timeAnchor: narrativeTimeAnchorSchema.nullable().optional(),
});

export const chatTurnFrameOutput = z.strictObject({
  chatId: z.string(),
  headSourceId: z.string().nullable(),
  chatHeadRevision: sourceId.nullable().optional(),
  defaults: chatNarrativeDefaultsSchema,
  direction: turnDirectionSchema.nullable(),
  directionActiveForHead: z.boolean(),
  inheritedPerspective: perspectiveOverrideSchema.optional(),
  effectivePerspective: perspectiveOverrideSchema.optional(),
  revision: z.int().nonnegative(),
  updatedAt: z.string().nullable(),
});

const replayedFactOutput = z.strictObject({
  claimId: z.string(),
  eventId: z.string(),
  sourceId: z.string().nullable(),
  origin: narrativeLedgerOriginSchema,
  factType: factTypeSchema,
  subjectEntityId: z.string().optional(),
  entityIds: z.array(z.string()),
  locationId: z.string().optional(),
  textMd: z.string(),
  relationship: relationshipFactDetailsSchema.optional(),
  visibility: visibilityRuleSchema,
  evidenceQuote: z.string().optional(),
  sourceEditedAfterEvent: z.boolean(),
});

const replayedEpistemicHolderStateOutput = z.strictObject({
  epistemicId: z.string(),
  holderEntityId: z.string(),
  state: z.enum(['knows', 'believes', 'suspects', 'unaware']),
  perceivedMd: z.string().optional(),
  claimId: z.string().nullable(),
  eventId: z.string().nullable(),
  sourceId: z.string().nullable(),
  sourceEditedAfterEvent: z.boolean(),
});

const replayedThreadOutput = z.strictObject({
  claimId: z.string(),
  eventId: z.string(),
  sourceId: z.string().nullable(),
  origin: narrativeLedgerOriginSchema,
  title: z.string(),
  summaryMd: z.string(),
  entityIds: z.array(z.string()),
  status: z.enum(['open', 'resolved']),
  resolutionMd: z.string().optional(),
  visibility: visibilityRuleSchema,
  evidenceQuote: z.string().optional(),
  sourceEditedAfterEvent: z.boolean(),
});

export const replayedNarrativeStateOutput = z.strictObject({
  facts: z.array(replayedFactOutput),
  openThreads: z.array(replayedThreadOutput),
  resolvedThreads: z.array(replayedThreadOutput),
  epistemicStates: z.record(z.string(), z.record(z.string(), replayedEpistemicHolderStateOutput)),
  currentLocationId: z.string().optional(),
  appliedEventCount: z.int().nonnegative(),
  proposedEvents: z.array(narrativeLedgerEventOutput),
  staleAuthorEventIds: z.array(z.string()),
  orphanReferences: z.array(z.strictObject({ eventId: z.string(), missingEventId: z.string() })),
  digest: z.string(),
});

export const narrativeEyesOutput = z.strictObject({
  chatId: z.string(),
  entityId: z.string(),
  entityName: z.string(),
  mode: z.enum(['present', 'flashback']),
  anchorSourceId: z.string().nullable(),
  anchorSceneNumber: z.int().positive().nullable(),
  epistemicMode: z.enum(['strict', 'hint_only', 'dramatic_irony']),
  knownFacts: z.array(
    z.strictObject({
      kind: z.enum(['epistemic', 'ledger']),
      id: z.string(),
      title: z.string(),
      textMd: z.string(),
    })
  ),
  beliefs: z.array(
    z.strictObject({
      epistemicId: z.string().nullable(),
      title: z.string().nullable(),
      state: z.enum(['believes', 'suspects']),
      perceivedMd: z.string(),
    })
  ),
  observableCues: z.array(
    z.strictObject({
      holderEntityId: z.string(),
      holderName: z.string(),
      observableBehaviorMd: z.string().optional(),
      coverStoryMd: z.string().optional(),
      permittedCluesMd: z.string().optional(),
    })
  ),
  activeRelations: z.array(
    z.strictObject({
      id: z.string(),
      partnerEntityId: z.string(),
      partnerName: z.string(),
      relationKind: z.string(),
      direction: z.enum(['directed', 'mutual']),
      summaryMd: z.string(),
      voiceHintMd: z.string(),
    })
  ),
  voicePreview: z.strictObject({
    baselineMd: z.string().optional(),
    selectedSeeds: z.array(
      z.strictObject({
        id: z.string(),
        title: z.string(),
        channel: z.enum(['dialogue', 'interior', 'narration', 'letter']),
        textMd: z.string(),
      })
    ),
  }),
  hiddenSecretCount: z.int().nonnegative(),
});

export const narrativeOperations = {
  readGraph: defineOperation(
    'narrative.readGraph',
    z.strictObject({ id: contentId }),
    narrativeGraphOutput
  ),
  readEntity: defineOperation(
    'narrative.readEntity',
    z.strictObject({ id: contentId, entityId: safeId }),
    z.strictObject({ contentRevision: revision, entity: narrativeEntityOutput })
  ),
  createEntity: defineOperation(
    'narrative.createEntity',
    createEntityInput,
    z.strictObject({ contentRevision: revision, entity: narrativeEntityOutput })
  ),
  updateEntity: defineOperation(
    'narrative.updateEntity',
    updateEntityInput,
    z.strictObject({ contentRevision: revision, entity: narrativeEntityOutput })
  ),
  deleteEntity: defineOperation(
    'narrative.deleteEntity',
    z.strictObject({ id: contentId, entityId: safeId }),
    z.strictObject({ contentRevision: revision, deleted: z.literal(true), id: z.string() })
  ),
  createRelation: defineOperation(
    'narrative.createRelation',
    createRelationInput,
    z.strictObject({ contentRevision: revision, relation: narrativeRelationOutput })
  ),
  updateRelation: defineOperation(
    'narrative.updateRelation',
    updateRelationInput,
    z.strictObject({ contentRevision: revision, relation: narrativeRelationOutput })
  ),
  deleteRelation: defineOperation(
    'narrative.deleteRelation',
    z.strictObject({ id: contentId, relationId: safeId }),
    z.strictObject({ contentRevision: revision, deleted: z.literal(true), id: z.string() })
  ),
  createVoiceSeed: defineOperation(
    'narrative.createVoiceSeed',
    createVoiceSeedInput,
    z.strictObject({ contentRevision: revision, voiceSeed: narrativeVoiceSeedOutput })
  ),
  updateVoiceSeed: defineOperation(
    'narrative.updateVoiceSeed',
    updateVoiceSeedInput,
    z.strictObject({ contentRevision: revision, voiceSeed: narrativeVoiceSeedOutput })
  ),
  deleteVoiceSeed: defineOperation(
    'narrative.deleteVoiceSeed',
    z.strictObject({ id: contentId, seedId: safeId }),
    z.strictObject({ contentRevision: revision, deleted: z.literal(true), id: z.string() })
  ),
  readEpistemic: defineOperation(
    'narrative.readEpistemic',
    z.strictObject({ id: contentId, epistemicId: safeId }),
    z.strictObject({ contentRevision: revision, epistemic: narrativeEpistemicOutput })
  ),
  createEpistemic: defineOperation(
    'narrative.createEpistemic',
    createEpistemicInput,
    z.strictObject({ contentRevision: revision, epistemic: narrativeEpistemicOutput })
  ),
  updateEpistemic: defineOperation(
    'narrative.updateEpistemic',
    updateEpistemicInput,
    z.strictObject({ contentRevision: revision, epistemic: narrativeEpistemicOutput })
  ),
  deleteEpistemic: defineOperation(
    'narrative.deleteEpistemic',
    z.strictObject({ id: contentId, epistemicId: safeId }),
    z.strictObject({ contentRevision: revision, deleted: z.literal(true), id: z.string() })
  ),
  upsertEpistemicHolder: defineOperation(
    'narrative.upsertEpistemicHolder',
    upsertEpistemicHolderInput,
    z.strictObject({ contentRevision: revision, holder: narrativeEpistemicHolderOutput })
  ),
  deleteEpistemicHolder: defineOperation(
    'narrative.deleteEpistemicHolder',
    z.strictObject({ id: contentId, epistemicId: safeId, holderEntityId: safeId }),
    z.strictObject({ contentRevision: revision, deleted: z.literal(true) })
  ),
  readLedger: defineOperation(
    'narrative.readLedger',
    z.strictObject({ chatId, headRevision: sourceId.optional() }),
    z.strictObject({
      chatId: z.string(),
      headRevision: z.string().nullable(),
      state: replayedNarrativeStateOutput,
      events: z.array(narrativeLedgerEventOutput),
      headWriteback: z
        .strictObject({
          sourceId: z.string(),
          eventCount: z.int().nonnegative(),
          controlsUpdated: z.boolean(),
          stateUpdated: z.boolean(),
          appliedAt: z.string(),
          undoneAt: z.string().nullable(),
        })
        .nullable()
        .optional(),
    })
  ),
  listSourceEvents: defineOperation(
    'narrative.listSourceEvents',
    z.strictObject({ chatId, sourceId }),
    z.strictObject({
      chatId: z.string(),
      sourceId: z.string(),
      events: z.array(narrativeLedgerEventOutput),
    })
  ),
  appendLedgerEvent: defineOperation(
    'narrative.appendLedgerEvent',
    z.strictObject({
      chatId,
      sourceId: sourceId.nullable().optional(),
      kind: narrativeLedgerKindSchema,
      op: narrativeLedgerOpSchema,
      claimId: claimIdSchema.optional(),
      supersedesEventId: safeId.nullable().optional(),
      status: narrativeLedgerStatusSchema.optional(),
      payload: narrativeLedgerPayloadSchema,
    }),
    z.strictObject({ event: narrativeLedgerEventOutput })
  ),
  updateLedgerEvent: defineOperation(
    'narrative.updateLedgerEvent',
    z.strictObject({
      chatId,
      eventId: safeId,
      op: narrativeLedgerOpSchema.optional(),
      status: narrativeLedgerStatusSchema.optional(),
      payload: narrativeLedgerPayloadSchema.optional(),
      forceConfirmStale: z.boolean().optional(),
    }),
    z.strictObject({ event: narrativeLedgerEventOutput })
  ),
  deleteLedgerEvent: defineOperation(
    'narrative.deleteLedgerEvent',
    z.strictObject({ chatId, eventId: safeId, onlyIfProposed: z.boolean().optional() }),
    z.strictObject({ deleted: z.literal(true), id: z.string() })
  ),
  readTurnFrame: defineOperation(
    'narrative.readTurnFrame',
    z.strictObject({ chatId }),
    chatTurnFrameOutput
  ),
  updateTurnFrame: defineOperation(
    'narrative.updateTurnFrame',
    z.strictObject({
      chatId,
      defaults: chatNarrativeDefaultsSchema.optional(),
      direction: turnDirectionSchema.nullable().optional(),
      expectedHeadRevision: sourceId.nullable().optional(),
      expectedFrameRevision: z.int().min(0).max(1e9).optional(),
    }),
    chatTurnFrameOutput
  ),
  readNarrativeEyes: defineOperation(
    'narrative.readNarrativeEyes',
    z.strictObject({
      chatId,
      entityId: safeId,
      anchorSourceId: sourceId.optional(),
    }),
    narrativeEyesOutput
  ),
  extractLedgerEvents: defineOperation(
    'narrative.extractLedgerEvents',
    z.strictObject({
      chatId,
      sourceId: sourceId.optional(),
    }),
    z.strictObject({
      chatId: z.string(),
      sourceId: z.string(),
      status: z.enum([
        'extracted',
        'no-candidates',
        'skipped-prefilter',
        'skipped-flashback',
        'skipped-opening',
        'skipped-omitted',
      ]),
      events: z.array(narrativeLedgerEventOutput),
      rejectedCount: z.int().nonnegative(),
      duplicateCount: z.int().nonnegative(),
    })
  ),
  undoWriterWriteback: defineOperation(
    'narrative.undoWriterWriteback',
    z.strictObject({
      chatId,
      sourceId: sourceId.optional(),
    }),
    z.strictObject({
      chatId: z.string(),
      sourceId: z.string(),
      undone: z.boolean(),
      removedEventCount: z.int().nonnegative(),
      controlsRestored: z.boolean(),
      stateRestored: z.boolean(),
    })
  ),
};
