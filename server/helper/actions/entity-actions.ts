import { z } from 'zod/v4';
import type { EntityProjectionPatch } from '#contracts/operations';
import {
  DISCLOSURE_POLICIES,
  EPISTEMIC_HOLDER_STATES,
  NARRATIVE_CUSTOM_KIND_PATTERN,
  normalizeEntitySlug,
  RELATION_DIRECTIONS,
  RELATION_VISIBILITIES,
  type DisclosurePolicy,
  type EntityProjectionConfig,
  type EpistemicHolderState,
  type NarrativeEntityKind,
  type RelationDirection,
  type RelationVisibility,
  type VisibilityRule,
  type VoiceProfile,
  type VoiceSeedChannel,
} from '../../../core/narrative-entities.js';
import { HelperToolError } from '../../app-errors.js';
import {
  createEntity,
  createEpistemic,
  createRelation,
  createVoiceSeed,
  deleteEntity,
  deleteEpistemic,
  deleteEpistemicHolder,
  deleteRelation,
  deleteVoiceSeed,
  readContentNarrativeGraph,
  readEntity,
  readEpistemic,
  updateEntity,
  updateEpistemic,
  updateRelation,
  updateVoiceSeed,
  upsertEpistemicHolder,
} from '../../library/narrative-graph-store.js';
import type { MultiActionToolDef } from '../agent-action-types.js';
import { itemId, nonNegInt, nullableId, openObject } from './schema-primitives.js';

const ENTITY_MANAGE_ACTIONS = [
  'graph_read',
  'entity_read',
  'epistemic_read',
  'entity_upsert',
  'entity_delete',
  'relation_upsert',
  'relation_delete',
  'voice_seed_upsert',
  'voice_seed_delete',
  'epistemic_upsert',
  'epistemic_delete',
  'holder_upsert',
  'holder_delete',
] as const;

const GRAPH_SECTIONS = ['entities', 'relations', 'voiceSeeds', 'epistemics'] as const;

const entityManageSchema = z.strictObject({
  action: z.enum(ENTITY_MANAGE_ACTIONS),
  contentId: itemId.describe('Target library content (bot/work) ID.'),
  entityId: itemId.optional().describe('Target entity ID (omit on entity_upsert to create).'),
  relationId: itemId.optional().describe('Target relation ID (omit on relation_upsert to create).'),
  seedId: itemId.optional().describe('Target voice seed ID (omit on voice_seed_upsert to create).'),
  epistemicId: nullableId
    .optional()
    .describe(
      'Target epistemic/secret ID (omit on epistemic_upsert to create; nullable on relation_upsert).'
    ),
  holderEntityId: itemId.optional().describe('Holder entity ID for holder_upsert/holder_delete.'),
  slug: z.string().max(100).optional(),
  kind: z
    .string()
    .regex(NARRATIVE_CUSTOM_KIND_PATTERN)
    .refine((v) => v !== '__proto__' && v !== 'constructor' && v !== 'prototype')
    .optional()
    .describe(
      'Entity kind slug (built-ins: character, location, faction, item, rule, concept, or any custom lowercase slug).'
    ),
  name: z.string().max(200).optional(),
  aliases: z.array(z.string().max(100)).max(50).optional(),
  summaryMd: z.string().max(8_000).optional(),
  sceneBriefMd: z.string().max(32_000).optional(),
  canonDetailMd: z.string().max(200_000).optional(),
  voiceProfile: openObject.optional(),
  projection: openObject
    .optional()
    .describe(
      'On update, omit fields to preserve them. Set illustration.referenceImageId or illustration.activeOutfitId to null to clear it.'
    ),
  sortOrder: z.int().optional(),
  archived: z.boolean().optional(),
  fromEntityId: itemId.optional(),
  toEntityId: itemId.optional(),
  relationKind: z.string().max(100).optional(),
  direction: z.enum(RELATION_DIRECTIONS).optional(),
  voiceHintMd: z.string().max(8_000).optional(),
  relationVisibility: z
    .enum(RELATION_VISIBILITIES)
    .optional()
    .describe('Relation visibility: public, secret, or known-by.'),
  title: z.string().max(200).optional(),
  channel: z
    .string()
    .regex(NARRATIVE_CUSTOM_KIND_PATTERN)
    .refine((v) => v !== '__proto__' && v !== 'constructor' && v !== 'prototype')
    .optional()
    .describe(
      'Voice seed channel slug (built-ins: dialogue, interior, narration, letter, or any custom lowercase slug).'
    ),
  partnerIds: z.array(itemId).max(50).optional(),
  situationTags: z.array(z.string().max(80)).max(30).optional(),
  intentTags: z.array(z.string().max(80)).max(30).optional(),
  visibility: openObject
    .optional()
    .describe(
      'VoiceSeed visibility rule object ({ kind: "public" | "author-only" | "known-by" | "requires-secret", ... }).'
    ),
  textMd: z.string().max(32_000).optional(),
  priority: z.int().optional(),
  subjectEntityId: nullableId.optional(),
  truthMd: z.string().max(64_000).optional(),
  revealConditionMd: z.string().max(16_000).optional(),
  disclosurePolicy: z.enum(DISCLOSURE_POLICIES).optional(),
  defaultRevealed: z.boolean().optional(),
  state: z.enum(EPISTEMIC_HOLDER_STATES).optional(),
  perceivedMd: z.string().max(16_000).optional(),
  observableBehaviorMd: z.string().max(16_000).optional(),
  coverStoryMd: z.string().max(16_000).optional(),
  permittedCluesMd: z.string().max(16_000).optional(),
  query: z.string().max(200).optional().describe('Search query for graph_read.'),
  sections: z
    .array(z.enum(GRAPH_SECTIONS))
    .min(1)
    .max(4)
    .optional()
    .describe(
      'Optional subset of graph sections to read (entities, relations, voiceSeeds, epistemics).'
    ),
  offset: nonNegInt.optional(),
  limit: z.int().min(1).max(200).optional(),
  secretOffset: nonNegInt.optional(),
  secretLimit: z.int().min(1).max(200).optional(),
  includeSecrets: z
    .boolean()
    .optional()
    .describe(
      'Defaults to false on graph_read/entity_read (omits truthMd/revealConditionMd) and true on epistemic_read; pass true for explicit secret authoring inspection.'
    ),
  expectedUpdatedAt: z
    .string()
    .max(64)
    .optional()
    .describe(
      'Optional optimistic concurrency timestamp from a prior read; enables 3-way field merge with baseFields.'
    ),
  baseFields: openObject
    .optional()
    .describe(
      'Optional baseline field values read at expectedUpdatedAt for automatic 3-way field merging.'
    ),
});

function requireField<T>(value: T | null | undefined, name: string): T {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', `${name} is required`);
  }
  return value;
}

export const entityManageTool: MultiActionToolDef<
  typeof entityManageSchema,
  (typeof ENTITY_MANAGE_ACTIONS)[number]
> = {
  kind: 'multi',
  name: 'entity_manage',
  description:
    'Read and edit structured narrative entities (built-in character/location/faction/item/rule/concept or custom slug kinds), relations, pure-Markdown situational voice seeds (built-in dialogue/interior/narration/letter or custom slug channels), and epistemic secrets/holders for a work or bot.',
  schema: entityManageSchema,
  actionNames: ENTITY_MANAGE_ACTIONS,
  mcpExposed: true,
  actions: {
    graph_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read' },
      handler: (args, ctx) => {
        const graph = readContentNarrativeGraph(ctx.store, args.contentId);
        const query = args.query?.trim().normalize('NFKC').toLowerCase() ?? '';
        const offset = args.offset ?? 0;
        const limit = args.limit ?? 50;
        const secretOffset = args.secretOffset ?? 0;
        const secretLimit = args.secretLimit ?? limit;
        const includeSecrets = args.includeSecrets === true;
        const wanted = new Set<string>(args.sections ?? GRAPH_SECTIONS);

        const filteredEntities = wanted.has('entities')
          ? graph.entities.filter((entity) => {
              if (args.kind && entity.kind !== args.kind) return false;
              if (!query) return true;
              const hay = [entity.name, entity.slug, ...entity.aliases, entity.summaryMd]
                .join(' ')
                .normalize('NFKC')
                .toLowerCase();
              return hay.includes(query);
            })
          : [];

        const mapRelation = (rel: (typeof graph.relations)[number]) =>
          includeSecrets || rel.visibility === 'public'
            ? rel
            : {
                id: rel.id,
                fromEntityId: rel.fromEntityId,
                toEntityId: rel.toEntityId,
                relationKind: rel.relationKind,
                direction: rel.direction,
                visibility: rel.visibility,
                epistemicId: rel.epistemicId,
                updatedAt: rel.updatedAt,
              };

        const mapVoiceSeed = (seed: (typeof graph.voiceSeeds)[number]) =>
          includeSecrets || seed.visibility.kind === 'public'
            ? seed
            : {
                id: seed.id,
                entityId: seed.entityId,
                title: seed.title,
                channel: seed.channel,
                partnerIds: seed.partnerIds,
                situationTags: seed.situationTags,
                intentTags: seed.intentTags,
                visibility: seed.visibility,
                priority: seed.priority,
                updatedAt: seed.updatedAt,
              };

        const mapEpistemic = (ep: (typeof graph.epistemics)[number]) =>
          includeSecrets
            ? ep
            : {
                id: ep.id,
                slug: ep.slug,
                subjectEntityId: ep.subjectEntityId,
                title: ep.title,
                disclosurePolicy: ep.disclosurePolicy,
                defaultRevealed: ep.defaultRevealed,
                holderCount: ep.holders.length,
                updatedAt: ep.updatedAt,
              };

        let entityCount = Math.min(limit, Math.max(0, filteredEntities.length - offset));
        let epCount = secretLimit;

        const buildPayload = (entTake: number, epTake: number) => {
          const pageEntities = filteredEntities.slice(offset, offset + entTake);
          const pageEntityIds = new Set(pageEntities.map((e) => e.id));
          const entityScoped =
            wanted.has('entities') &&
            (Boolean(args.kind) || Boolean(query) || pageEntities.length < filteredEntities.length);

          const relations = wanted.has('relations')
            ? graph.relations
                .filter((rel) => {
                  if (entityScoped) {
                    return pageEntityIds.has(rel.fromEntityId) || pageEntityIds.has(rel.toEntityId);
                  }
                  if (query) {
                    return [rel.relationKind, rel.summaryMd, rel.voiceHintMd]
                      .join(' ')
                      .normalize('NFKC')
                      .toLowerCase()
                      .includes(query);
                  }
                  return true;
                })
                .map(mapRelation)
            : [];

          const voiceSeeds = wanted.has('voiceSeeds')
            ? graph.voiceSeeds
                .filter((seed) => {
                  if (entityScoped) return pageEntityIds.has(seed.entityId);
                  if (query) {
                    return [seed.title, ...seed.situationTags, ...seed.intentTags, seed.textMd]
                      .join(' ')
                      .normalize('NFKC')
                      .toLowerCase()
                      .includes(query);
                  }
                  return true;
                })
                .map(mapVoiceSeed)
            : [];

          const filteredEpistemics = wanted.has('epistemics')
            ? graph.epistemics.filter((ep) => {
                if (!query) return true;
                const matchesText = [ep.title, ep.slug, ...(includeSecrets ? [ep.truthMd] : [])]
                  .join(' ')
                  .normalize('NFKC')
                  .toLowerCase()
                  .includes(query);
                if (matchesText) return true;
                if (wanted.has('entities')) {
                  if (ep.subjectEntityId && pageEntityIds.has(ep.subjectEntityId)) return true;
                  if (ep.holders.some((h) => pageEntityIds.has(h.holderEntityId))) return true;
                }
                return false;
              })
            : [];

          const actualEpTake = Math.min(
            epTake,
            Math.max(0, filteredEpistemics.length - secretOffset)
          );
          const pageEpistemics = filteredEpistemics
            .slice(secretOffset, secretOffset + actualEpTake)
            .map(mapEpistemic);

          const nextOffset =
            offset + pageEntities.length < filteredEntities.length
              ? offset + pageEntities.length
              : null;
          const nextSecretOffset =
            secretOffset + pageEpistemics.length < filteredEpistemics.length
              ? secretOffset + pageEpistemics.length
              : null;

          return {
            contentId: graph.contentId,
            contentRevision: graph.contentRevision,
            totalEntities: filteredEntities.length,
            offset,
            limit,
            nextOffset,
            totalEpistemics: filteredEpistemics.length,
            secretOffset,
            secretLimit,
            nextSecretOffset,
            ...(nextOffset !== null
              ? {
                  nextRead: {
                    name: 'entity_manage',
                    arguments: {
                      action: 'graph_read',
                      contentId: args.contentId,
                      ...(args.kind ? { kind: args.kind } : {}),
                      ...(args.query ? { query: args.query } : {}),
                      ...(args.sections ? { sections: args.sections } : {}),
                      ...(includeSecrets ? { includeSecrets: true } : {}),
                      offset: nextOffset,
                      limit,
                    },
                  },
                }
              : nextSecretOffset !== null
                ? {
                    nextRead: {
                      name: 'entity_manage',
                      arguments: {
                        action: 'graph_read',
                        contentId: args.contentId,
                        sections: ['epistemics'],
                        ...(args.query ? { query: args.query } : {}),
                        ...(includeSecrets ? { includeSecrets: true } : {}),
                        secretOffset: nextSecretOffset,
                        secretLimit: Math.max(1, pageEpistemics.length),
                      },
                    },
                  }
                : {}),
            entities: pageEntities,
            relations,
            voiceSeeds,
            epistemics: pageEpistemics,
          };
        };

        let payload = buildPayload(entityCount, epCount);
        while (!ctx.readFit(payload) && (epCount > 1 || entityCount > 1)) {
          if (epCount >= entityCount && epCount > 1) {
            epCount = Math.max(1, Math.floor(epCount / 2));
          } else if (entityCount > 1) {
            entityCount = Math.max(1, Math.floor(entityCount / 2));
          } else {
            epCount = Math.max(1, Math.floor(epCount / 2));
          }
          payload = buildPayload(entityCount, epCount);
        }
        if (!ctx.readFit(payload) && epCount > 0 && entityCount > 0) {
          payload = buildPayload(entityCount, 0);
        }
        if (!ctx.readFit(payload)) {
          throw new HelperToolError(
            413,
            'HELPER_READ_TOO_LARGE',
            'Single graph item exceeds read budget; use entity_read, epistemic_read, or resource_read on specific fields.'
          );
        }
        return payload;
      },
    },

    entity_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read' },
      handler: (args, ctx) => {
        const graph = readContentNarrativeGraph(ctx.store, args.contentId);
        const resolvedId =
          args.entityId?.trim() ||
          (args.slug?.trim()
            ? graph.entities.find((e) => e.slug === args.slug!.trim())?.id
            : undefined);
        const entityId = requireField(resolvedId, 'entityId or matching slug');
        const { contentRevision, entity } = readEntity(ctx.store, args.contentId, entityId);
        const includeSecrets = args.includeSecrets === true;
        const relations = graph.relations
          .filter((rel) => rel.fromEntityId === entityId || rel.toEntityId === entityId)
          .map((rel) =>
            includeSecrets || rel.visibility === 'public'
              ? rel
              : {
                  id: rel.id,
                  fromEntityId: rel.fromEntityId,
                  toEntityId: rel.toEntityId,
                  relationKind: rel.relationKind,
                  direction: rel.direction,
                  visibility: rel.visibility,
                  epistemicId: rel.epistemicId,
                  updatedAt: rel.updatedAt,
                }
          );
        const voiceSeeds = graph.voiceSeeds
          .filter((seed) => seed.entityId === entityId)
          .map((seed) =>
            includeSecrets || seed.visibility.kind === 'public'
              ? seed
              : {
                  id: seed.id,
                  entityId: seed.entityId,
                  title: seed.title,
                  channel: seed.channel,
                  partnerIds: seed.partnerIds,
                  situationTags: seed.situationTags,
                  intentTags: seed.intentTags,
                  visibility: seed.visibility,
                  priority: seed.priority,
                  updatedAt: seed.updatedAt,
                }
          );
        return {
          contentId: args.contentId,
          contentRevision,
          entity,
          relations,
          voiceSeeds,
        };
      },
    },

    epistemic_read: {
      effects: { readOnly: true, receipt: false, mcp: 'read' },
      handler: (args, ctx) => {
        const graph = readContentNarrativeGraph(ctx.store, args.contentId);
        const resolvedId =
          (typeof args.epistemicId === 'string' && args.epistemicId.trim()
            ? args.epistemicId.trim()
            : undefined) ||
          (args.slug?.trim()
            ? graph.epistemics.find((e) => e.slug === args.slug!.trim())?.id
            : undefined);
        const epistemicId = requireField(resolvedId, 'epistemicId or matching slug');
        const { contentRevision, epistemic } = readEpistemic(
          ctx.store,
          args.contentId,
          epistemicId
        );
        const includeSecrets = args.includeSecrets !== false;
        return {
          contentId: args.contentId,
          contentRevision,
          epistemic: includeSecrets
            ? epistemic
            : {
                id: epistemic.id,
                slug: epistemic.slug,
                subjectEntityId: epistemic.subjectEntityId,
                title: epistemic.title,
                disclosurePolicy: epistemic.disclosurePolicy,
                defaultRevealed: epistemic.defaultRevealed,
                holderCount: epistemic.holders.length,
                updatedAt: epistemic.updatedAt,
              },
        };
      },
    },

    entity_upsert: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) =>
        ctx.runMutation('entity_manage', rawArgs, undefined, () =>
          args.entityId
            ? updateEntity(ctx.store, args.contentId, args.entityId, {
                ...(args.slug !== undefined ? { slug: args.slug } : {}),
                ...(args.kind !== undefined ? { kind: args.kind as NarrativeEntityKind } : {}),
                ...(args.name !== undefined ? { name: args.name } : {}),
                ...(args.aliases !== undefined ? { aliases: args.aliases } : {}),
                ...(args.summaryMd !== undefined ? { summaryMd: args.summaryMd } : {}),
                ...(args.sceneBriefMd !== undefined ? { sceneBriefMd: args.sceneBriefMd } : {}),
                ...(args.canonDetailMd !== undefined ? { canonDetailMd: args.canonDetailMd } : {}),
                ...(args.voiceProfile !== undefined
                  ? { voiceProfile: args.voiceProfile as VoiceProfile }
                  : {}),
                ...(args.projection !== undefined
                  ? { projection: args.projection as EntityProjectionPatch }
                  : {}),
                ...(args.sortOrder !== undefined ? { sortOrder: args.sortOrder } : {}),
                ...(args.archived !== undefined ? { archived: args.archived } : {}),
                ...(args.expectedUpdatedAt !== undefined
                  ? { expectedUpdatedAt: args.expectedUpdatedAt }
                  : {}),
                ...(args.baseFields !== undefined ? { baseFields: args.baseFields } : {}),
              })
            : createEntity(ctx.store, args.contentId, {
                slug:
                  args.slug?.trim() ||
                  normalizeEntitySlug(requireField(args.name, 'name'), 'entity'),
                kind: requireField(args.kind, 'kind') as NarrativeEntityKind,
                name: requireField(args.name, 'name'),
                ...(args.aliases !== undefined ? { aliases: args.aliases } : {}),
                ...(args.summaryMd !== undefined ? { summaryMd: args.summaryMd } : {}),
                ...(args.sceneBriefMd !== undefined ? { sceneBriefMd: args.sceneBriefMd } : {}),
                ...(args.canonDetailMd !== undefined ? { canonDetailMd: args.canonDetailMd } : {}),
                ...(args.voiceProfile !== undefined
                  ? { voiceProfile: args.voiceProfile as VoiceProfile }
                  : {}),
                ...(args.projection !== undefined
                  ? { projection: args.projection as EntityProjectionConfig }
                  : {}),
                ...(args.sortOrder !== undefined ? { sortOrder: args.sortOrder } : {}),
                ...(args.archived !== undefined ? { archived: args.archived } : {}),
                ...(args.expectedUpdatedAt !== undefined
                  ? { expectedUpdatedAt: args.expectedUpdatedAt }
                  : {}),
                ...(args.baseFields !== undefined ? { baseFields: args.baseFields } : {}),
              })
        ),
    },

    entity_delete: {
      effects: {
        readOnly: false,
        receipt: true,
        mcp: 'full',
        deletes: true,
        confirm: 'delete',
      },
      handler: (args, ctx, rawArgs) =>
        ctx.runMutation('entity_manage', rawArgs, undefined, () =>
          deleteEntity(ctx.store, args.contentId, requireField(args.entityId, 'entityId'))
        ),
    },

    relation_upsert: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) =>
        ctx.runMutation('entity_manage', rawArgs, undefined, () =>
          args.relationId
            ? updateRelation(ctx.store, args.contentId, args.relationId, {
                ...(args.fromEntityId !== undefined ? { fromEntityId: args.fromEntityId } : {}),
                ...(args.toEntityId !== undefined ? { toEntityId: args.toEntityId } : {}),
                ...(args.relationKind !== undefined ? { relationKind: args.relationKind } : {}),
                ...(args.direction !== undefined
                  ? { direction: args.direction as RelationDirection }
                  : {}),
                ...(args.summaryMd !== undefined ? { summaryMd: args.summaryMd } : {}),
                ...(args.voiceHintMd !== undefined ? { voiceHintMd: args.voiceHintMd } : {}),
                ...(args.relationVisibility !== undefined
                  ? { visibility: args.relationVisibility as RelationVisibility }
                  : {}),
                ...(args.epistemicId !== undefined ? { epistemicId: args.epistemicId } : {}),
                ...(args.expectedUpdatedAt !== undefined
                  ? { expectedUpdatedAt: args.expectedUpdatedAt }
                  : {}),
                ...(args.baseFields !== undefined ? { baseFields: args.baseFields } : {}),
              })
            : createRelation(ctx.store, args.contentId, {
                fromEntityId: requireField(args.fromEntityId, 'fromEntityId'),
                toEntityId: requireField(args.toEntityId, 'toEntityId'),
                relationKind: requireField(args.relationKind, 'relationKind'),
                ...(args.direction !== undefined
                  ? { direction: args.direction as RelationDirection }
                  : {}),
                ...(args.summaryMd !== undefined ? { summaryMd: args.summaryMd } : {}),
                ...(args.voiceHintMd !== undefined ? { voiceHintMd: args.voiceHintMd } : {}),
                ...(args.relationVisibility !== undefined
                  ? { visibility: args.relationVisibility as RelationVisibility }
                  : {}),
                ...(args.epistemicId !== undefined ? { epistemicId: args.epistemicId } : {}),
                ...(args.expectedUpdatedAt !== undefined
                  ? { expectedUpdatedAt: args.expectedUpdatedAt }
                  : {}),
                ...(args.baseFields !== undefined ? { baseFields: args.baseFields } : {}),
              })
        ),
    },

    relation_delete: {
      effects: {
        readOnly: false,
        receipt: true,
        mcp: 'full',
        deletes: true,
        confirm: 'delete',
      },
      handler: (args, ctx, rawArgs) =>
        ctx.runMutation('entity_manage', rawArgs, undefined, () =>
          deleteRelation(ctx.store, args.contentId, requireField(args.relationId, 'relationId'))
        ),
    },

    voice_seed_upsert: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) =>
        ctx.runMutation('entity_manage', rawArgs, undefined, () =>
          args.seedId
            ? updateVoiceSeed(ctx.store, args.contentId, args.seedId, {
                ...(args.entityId !== undefined ? { entityId: args.entityId } : {}),
                ...(args.title !== undefined ? { title: args.title } : {}),
                ...(args.channel !== undefined
                  ? { channel: args.channel as VoiceSeedChannel }
                  : {}),
                ...(args.partnerIds !== undefined ? { partnerIds: args.partnerIds } : {}),
                ...(args.situationTags !== undefined ? { situationTags: args.situationTags } : {}),
                ...(args.intentTags !== undefined ? { intentTags: args.intentTags } : {}),
                ...(args.visibility !== undefined
                  ? { visibility: args.visibility as VisibilityRule }
                  : {}),
                ...(args.textMd !== undefined ? { textMd: args.textMd } : {}),
                ...(args.priority !== undefined ? { priority: args.priority } : {}),
              })
            : createVoiceSeed(ctx.store, args.contentId, {
                entityId: requireField(args.entityId, 'entityId'),
                textMd: requireField(args.textMd, 'textMd'),
                ...(args.title !== undefined ? { title: args.title } : {}),
                ...(args.channel !== undefined
                  ? { channel: args.channel as VoiceSeedChannel }
                  : {}),
                ...(args.partnerIds !== undefined ? { partnerIds: args.partnerIds } : {}),
                ...(args.situationTags !== undefined ? { situationTags: args.situationTags } : {}),
                ...(args.intentTags !== undefined ? { intentTags: args.intentTags } : {}),
                ...(args.visibility !== undefined
                  ? { visibility: args.visibility as VisibilityRule }
                  : {}),
                ...(args.priority !== undefined ? { priority: args.priority } : {}),
              })
        ),
    },

    voice_seed_delete: {
      effects: {
        readOnly: false,
        receipt: true,
        mcp: 'full',
        deletes: true,
        confirm: 'delete',
      },
      handler: (args, ctx, rawArgs) =>
        ctx.runMutation('entity_manage', rawArgs, undefined, () =>
          deleteVoiceSeed(ctx.store, args.contentId, requireField(args.seedId, 'seedId'))
        ),
    },

    epistemic_upsert: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) =>
        ctx.runMutation('entity_manage', rawArgs, undefined, () =>
          typeof args.epistemicId === 'string' && args.epistemicId.trim()
            ? updateEpistemic(ctx.store, args.contentId, args.epistemicId, {
                ...(args.slug !== undefined ? { slug: args.slug } : {}),
                ...(args.subjectEntityId !== undefined
                  ? { subjectEntityId: args.subjectEntityId }
                  : {}),
                ...(args.title !== undefined ? { title: args.title } : {}),
                ...(args.truthMd !== undefined ? { truthMd: args.truthMd } : {}),
                ...(args.revealConditionMd !== undefined
                  ? { revealConditionMd: args.revealConditionMd }
                  : {}),
                ...(args.disclosurePolicy !== undefined
                  ? { disclosurePolicy: args.disclosurePolicy as DisclosurePolicy }
                  : {}),
                ...(args.defaultRevealed !== undefined
                  ? { defaultRevealed: args.defaultRevealed }
                  : {}),
                ...(args.expectedUpdatedAt !== undefined
                  ? { expectedUpdatedAt: args.expectedUpdatedAt }
                  : {}),
                ...(args.baseFields !== undefined ? { baseFields: args.baseFields } : {}),
              })
            : createEpistemic(ctx.store, args.contentId, {
                slug:
                  args.slug?.trim() ||
                  normalizeEntitySlug(requireField(args.title, 'title'), 'secret'),
                title: requireField(args.title, 'title'),
                truthMd: requireField(args.truthMd, 'truthMd'),
                ...(args.subjectEntityId !== undefined
                  ? { subjectEntityId: args.subjectEntityId }
                  : {}),
                ...(args.revealConditionMd !== undefined
                  ? { revealConditionMd: args.revealConditionMd }
                  : {}),
                ...(args.disclosurePolicy !== undefined
                  ? { disclosurePolicy: args.disclosurePolicy as DisclosurePolicy }
                  : {}),
                ...(args.defaultRevealed !== undefined
                  ? { defaultRevealed: args.defaultRevealed }
                  : {}),
                ...(args.expectedUpdatedAt !== undefined
                  ? { expectedUpdatedAt: args.expectedUpdatedAt }
                  : {}),
                ...(args.baseFields !== undefined ? { baseFields: args.baseFields } : {}),
              })
        ),
    },

    epistemic_delete: {
      effects: {
        readOnly: false,
        receipt: true,
        mcp: 'full',
        deletes: true,
        confirm: 'delete',
      },
      handler: (args, ctx, rawArgs) =>
        ctx.runMutation('entity_manage', rawArgs, undefined, () =>
          deleteEpistemic(ctx.store, args.contentId, requireField(args.epistemicId, 'epistemicId'))
        ),
    },

    holder_upsert: {
      effects: { readOnly: false, receipt: true, mcp: 'full' },
      handler: (args, ctx, rawArgs) =>
        ctx.runMutation('entity_manage', rawArgs, undefined, () =>
          upsertEpistemicHolder(
            ctx.store,
            args.contentId,
            requireField(args.epistemicId, 'epistemicId'),
            requireField(args.holderEntityId, 'holderEntityId'),
            {
              state: requireField(args.state, 'state') as EpistemicHolderState,
              ...(args.perceivedMd !== undefined ? { perceivedMd: args.perceivedMd } : {}),
              ...(args.observableBehaviorMd !== undefined
                ? { observableBehaviorMd: args.observableBehaviorMd }
                : {}),
              ...(args.coverStoryMd !== undefined ? { coverStoryMd: args.coverStoryMd } : {}),
              ...(args.permittedCluesMd !== undefined
                ? { permittedCluesMd: args.permittedCluesMd }
                : {}),
            }
          )
        ),
    },

    holder_delete: {
      effects: {
        readOnly: false,
        receipt: true,
        mcp: 'full',
        deletes: true,
        confirm: 'delete',
      },
      handler: (args, ctx, rawArgs) =>
        ctx.runMutation('entity_manage', rawArgs, undefined, () =>
          deleteEpistemicHolder(
            ctx.store,
            args.contentId,
            requireField(args.epistemicId, 'epistemicId'),
            requireField(args.holderEntityId, 'holderEntityId')
          )
        ),
    },
  },
};
