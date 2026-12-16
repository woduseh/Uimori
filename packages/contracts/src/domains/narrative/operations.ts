import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import { SOURCE_TEXT_MAX_CHARS } from '../limits.js';
import { revision } from '../revision.js';
import { nonBlank } from '../text.js';

const contentId = nonBlank(100);
const safeId = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/u, 'Invalid identifier');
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

export const nativeOpeningSchema = z.strictObject({
  id: safeId,
  title: nonBlank(200),
  textMd: z.string().max(SOURCE_TEXT_MAX_CHARS),
  staging: nativeOpeningStagingSchema.optional(),
});

export const nativeWorkSchema = z.strictObject({
  premiseMd: z.string().max(SOURCE_TEXT_MAX_CHARS),
  worldMd: z.string().max(SOURCE_TEXT_MAX_CHARS),
  defaultPolicy: creativePolicySchema,
  openings: z.array(nativeOpeningSchema).max(200),
  defaultCastIds: z.array(safeId).max(100),
  defaultLocationId: safeId.optional(),
  protagonistIds: z.array(safeId).max(100),
  images: z.array(packageImageSchema).max(500),
  portraitImageId: safeId.optional(),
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
        .max(100)
        .optional(),
    })
    .optional(),
});

export const visibilityRuleSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('public') }),
  z.strictObject({ kind: z.literal('known-by'), entityIds: z.array(safeId).max(100) }),
  z.strictObject({ kind: z.literal('requires-secret'), secretId: safeId }),
  z.strictObject({ kind: z.literal('author-only') }),
]);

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
};
