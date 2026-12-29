import { randomUUID } from 'node:crypto';
import {
  NATIVE_MODULE_FORMAT,
  NATIVE_PERSONA_FORMAT,
  NATIVE_WORK_FORMAT,
  type LibraryContent,
} from '../../core/content-model.js';
import type { NativeWorkPolicy } from '../../core/creative-policy.js';
import type { PortableNarrativeGraph } from '../../core/narrative-entities.js';
import { createEmptyNativeModule } from '../../core/native-module.js';
import { createEmptyNativePersona } from '../../core/native-persona.js';
import { createEmptyNativeWork } from '../../core/native-work.js';
import { normalizeLegacyWorkPolicy } from '../../core/native-work-policy-compat.js';
import type { ContentEditModel } from '../../core/resource-editing.js';
import { AppError, asAppError, HelperToolError } from '../app-errors.js';
import {
  exportPortableNarrativeGraph,
  replaceNarrativeGraphInTransaction,
} from '../library/narrative-graph-store.js';
import { readForEdit, saveResource } from '../library/resource-service.js';
import { fields, record } from '../request-validation.js';
import type { Store } from '../store.js';
import {
  readPartialGraphSections,
  UNIFIED_GRAPH_ROOT_KEYS,
  validateAndNormalizeUnifiedWorkOverlay,
  WORK_POLICY_NOTICE,
} from './unified-work-document.js';

export function normalizeNativeContentForSave(
  rawModel: Record<string, unknown>,
  previous?: NativeWorkPolicy
) {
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
    ...(raw === undefined ? {} : record(raw)),
  };
  if (detail.portraitImageId === null) delete detail.portraitImageId;
  if (key === 'work' && detail.defaultLocationId === null) delete detail.defaultLocationId;
  // Graph saves resolve entity slugs before going through the ordinary content input.
  const normalized = key === 'work' ? normalizeLegacyWorkPolicy(detail, previous) : detail;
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
  graphInput: Partial<PortableNarrativeGraph> | null;
} {
  const sections = [...UNIFIED_GRAPH_ROOT_KEYS];
  const hasModelOverlay = sections.some((key) => rawModel[key] !== undefined);
  if (!hasModelOverlay && explicitGraph === undefined) {
    return { cleanModel: rawModel, graphInput: null };
  }
  const cleanModel = structuredClone(rawModel);
  const overlayGraph = readPartialGraphSections(cleanModel);
  for (const section of sections) delete cleanModel[section];
  if (explicitGraph === undefined) {
    return { cleanModel, graphInput: overlayGraph };
  }
  const rec = record(explicitGraph);
  fields(rec, [...sections, 'contentId', 'contentRevision']);
  if (!hasModelOverlay && !sections.some((key) => rec[key] !== undefined)) {
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      '기존 그래프를 유지하려면 narrativeGraph를 생략하고, 지울 섹션은 빈 배열([])로 명시해 주세요.'
    );
  }
  return {
    cleanModel,
    graphInput: readPartialGraphSections(rec, overlayGraph),
  };
}

export function saveContentWithUnifiedGraph(
  store: Store,
  input: {
    id?: string | null;
    expectedRevision?: number;
    cleanModel: Record<string, unknown>;
    graphInput: Partial<PortableNarrativeGraph>;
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
      ? (exportPortableNarrativeGraph(store.db, existing.id) ?? null)
      : null;

    // Preserve omitted graph sections on updates; callers clear a section by passing [].
    const mergedGraphInput: PortableNarrativeGraph = {
      entities: input.graphInput.entities ?? previousGraph?.entities ?? [],
      relations: input.graphInput.relations ?? previousGraph?.relations ?? [],
      voiceSeeds: input.graphInput.voiceSeeds ?? previousGraph?.voiceSeeds ?? [],
      epistemics: input.graphInput.epistemics ?? previousGraph?.epistemics ?? [],
    };

    let validatedModel: ContentEditModel;
    let validatedGraph: PortableNarrativeGraph;
    try {
      const normalized = validateAndNormalizeUnifiedWorkOverlay(
        store,
        existing,
        input.cleanModel as unknown as ContentEditModel,
        mergedGraphInput,
        previousGraph,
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
