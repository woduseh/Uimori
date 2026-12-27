import { randomUUID } from 'node:crypto';
import {
  NATIVE_MODULE_FORMAT,
  NATIVE_PERSONA_FORMAT,
  NATIVE_WORK_FORMAT,
  type LibraryContent,
} from '../../core/content-model.js';
import { normalizeEntitySlug, type PortableNarrativeGraph } from '../../core/narrative-entities.js';
import { createEmptyNativeModule } from '../../core/native-module.js';
import { createEmptyNativePersona } from '../../core/native-persona.js';
import { createEmptyNativeWork } from '../../core/native-work.js';
import { normalizeLegacyWorkPolicy } from '../../core/native-work-policy-compat.js';
import type { ContentEditModel, ResourceModel } from '../../core/resource-editing.js';
import { AppError, asAppError } from '../app-errors.js';
import {
  exportPortableNarrativeGraph,
  replaceNarrativeGraphInTransaction,
} from '../library/narrative-graph-store.js';
import { readForEdit, saveResource } from '../library/resource-service.js';
import { record } from '../request-validation.js';
import type { Store } from '../store.js';
import {
  emptyPortableGraph,
  stripGraphOverlay,
  UNIFIED_GRAPH_ROOT_KEYS,
  validateAndNormalizeUnifiedWorkOverlay,
  WORK_POLICY_NOTICE,
} from './unified-work-document.js';

export function normalizeNativeContentForSave(rawModel: Record<string, unknown> | undefined) {
  if (!rawModel || typeof rawModel !== 'object' || Array.isArray(rawModel))
    return { model: rawModel };
  const format = rawModel.format;
  if (
    format !== NATIVE_WORK_FORMAT &&
    format !== NATIVE_PERSONA_FORMAT &&
    format !== NATIVE_MODULE_FORMAT
  )
    return { model: rawModel };
  const key =
    format === NATIVE_WORK_FORMAT
      ? 'work'
      : format === NATIVE_PERSONA_FORMAT
        ? 'persona'
        : 'module';
  const defaults =
    key === 'work'
      ? createEmptyNativeWork()
      : key === 'persona'
        ? createEmptyNativePersona()
        : createEmptyNativeModule();
  const raw = rawModel[key];
  const detail: Record<string, unknown> = {
    ...defaults,
    ...(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}),
  };
  if (detail.portraitImageId === null) delete detail.portraitImageId;
  if (key === 'work' && detail.defaultLocationId === null) delete detail.defaultLocationId;
  // Graph saves resolve entity slugs before going through the ordinary content input.
  const normalized = key === 'work' ? normalizeLegacyWorkPolicy(detail) : detail;
  return {
    model: { kind: key === 'work' ? 'bot' : key, description: '', ...rawModel, [key]: normalized },
    ...(normalized !== detail ? { warnings: [WORK_POLICY_NOTICE] } : {}),
  };
}

export function extractGraphInputFromSaveArgs(
  rawModel: Record<string, unknown>,
  explicitGraph: unknown
): {
  cleanModel: Record<string, unknown>;
  graphInput: PortableNarrativeGraph | null;
} {
  const hasModelOverlay = [...UNIFIED_GRAPH_ROOT_KEYS].some((k) => rawModel[k] !== undefined);
  if (!hasModelOverlay && explicitGraph === undefined) {
    return { cleanModel: rawModel, graphInput: null };
  }
  const { cleanModel, overlayGraph } = stripGraphOverlay(rawModel as unknown as ResourceModel);
  if (explicitGraph === undefined) {
    return {
      cleanModel: cleanModel as unknown as Record<string, unknown>,
      graphInput: overlayGraph,
    };
  }
  const rec = record(explicitGraph);
  const graph: PortableNarrativeGraph = {
    entities: Array.isArray(rec.entities)
      ? (rec.entities as PortableNarrativeGraph['entities'])
      : overlayGraph.entities,
    relations: Array.isArray(rec.relations)
      ? (rec.relations as PortableNarrativeGraph['relations'])
      : overlayGraph.relations,
    voiceSeeds: Array.isArray(rec.voiceSeeds)
      ? (rec.voiceSeeds as PortableNarrativeGraph['voiceSeeds'])
      : overlayGraph.voiceSeeds,
    epistemics: Array.isArray(rec.epistemics)
      ? (rec.epistemics as PortableNarrativeGraph['epistemics'])
      : overlayGraph.epistemics,
  };
  return { cleanModel: cleanModel as unknown as Record<string, unknown>, graphInput: graph };
}

// Full saves may address existing graph rows by slug instead of UUID. Preserve the
// IDs before validation so references in the manuscript and existing chats stay valid.
function inheritGraphIds<T extends { id: string; slug: string }>(
  incoming: T[],
  previous: T[],
  label: 'name' | 'title'
) {
  const ids = new Map(previous.map((row) => [row.slug, row.id]));
  return incoming.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
    if (typeof row.id === 'string' && row.id.trim()) return row;
    const name = (row as Record<string, unknown>)[label];
    const slug =
      typeof row.slug === 'string' && row.slug.trim()
        ? row.slug.trim()
        : typeof name === 'string' && name
          ? normalizeEntitySlug(name, label === 'name' ? 'entity' : 'secret')
          : '';
    const id = slug ? ids.get(slug) : undefined;
    return id ? { ...row, id } : row;
  });
}

export function saveContentWithUnifiedGraph(
  store: Store,
  input: {
    id?: string | null;
    expectedRevision?: number;
    cleanModel: Record<string, unknown>;
    graphInput: PortableNarrativeGraph;
  }
) {
  return store.transaction(() => {
    const existing = input.id ? (readForEdit(store, 'content', input.id) as LibraryContent) : null;
    if (
      existing &&
      input.expectedRevision !== undefined &&
      existing.revision !== input.expectedRevision
    ) {
      throw new AppError(409, 'REVISION_CONFLICT');
    }

    const previousGraph = existing
      ? (exportPortableNarrativeGraph(store.db, existing.id) ?? emptyPortableGraph())
      : null;
    const hydratedGraphInput = previousGraph
      ? {
          ...input.graphInput,
          entities: inheritGraphIds(input.graphInput.entities, previousGraph.entities, 'name'),
          epistemics: inheritGraphIds(
            input.graphInput.epistemics,
            previousGraph.epistemics,
            'title'
          ),
        }
      : input.graphInput;
    const removedEntityIds = new Set<string>((previousGraph?.entities ?? []).map((e) => e.id));
    const removedEpistemicIds = new Set<string>((previousGraph?.epistemics ?? []).map((e) => e.id));

    let validatedModel: ContentEditModel;
    let validatedGraph: PortableNarrativeGraph;
    try {
      const normalized = validateAndNormalizeUnifiedWorkOverlay(
        store,
        existing,
        input.cleanModel as unknown as ContentEditModel,
        hydratedGraphInput,
        removedEntityIds,
        removedEpistemicIds,
        true
      );
      validatedModel = normalized.validatedModel;
      validatedGraph = normalized.validatedGraph;
    } catch (error) {
      throw asAppError(error);
    }

    const graphCounts = {
      entities: validatedGraph.entities.length,
      relations: validatedGraph.relations.length,
      voiceSeeds: validatedGraph.voiceSeeds.length,
      epistemics: validatedGraph.epistemics.length,
    };
    if (existing) {
      replaceNarrativeGraphInTransaction(store, existing.id, validatedGraph, {
        priorGraph: previousGraph,
      });
      const nextGraphOrNull = Object.values(graphCounts).some((count) => count > 0)
        ? validatedGraph
        : null;
      const savedResult = saveResource(
        store,
        {
          kind: 'content',
          id: existing.id,
          expectedRevision: existing.revision,
          model: validatedModel,
        },
        { previousGraphOverride: previousGraph, currentGraphOverride: nextGraphOrNull }
      );
      return { ...savedResult, graphCounts };
    }

    const createdContent = store.product.content(
      validatedModel,
      undefined,
      true,
      randomUUID()
    ) as LibraryContent;
    replaceNarrativeGraphInTransaction(store, createdContent.id, validatedGraph, {
      priorGraph: null,
    });
    return { saved: createdContent, created: true, graphCounts };
  });
}
