import { readUndoTop } from '../db/undo-history.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readImportReceipt, saveImportReceipt } from './import-operations.js';
import {
  readIllustrationPreset,
  saveIllustrationPreset,
} from '../illustration/illustration-presets.js';
import { validateIllustrationPreset } from '../../core/illustration-presets.js';
import { readTheme, saveTheme } from './themes.js';
import { validateTheme } from '../../core/themes.js';
import { assertThemeAssetsStored } from './theme-assets.js';
import { ValidationError } from '../../core/validation-error.js';
import type { Store } from '../store.js';
import { isNativePromptProgram } from '../../core/creative-preset.js';
import { isAnyNativeContent } from '../../core/content-model.js';
import type {
  ContentEditModel,
  LegacyRisuContentEditModel,
  PromptEditModel,
  ResourceKind,
  ResourceModel,
  SavedResource,
} from '../../core/resource-editing.js';
import type { PortableNarrativeGraph } from '../../core/narrative-entities.js';
import {
  cloneNarrativeGraphInTransaction,
  exportPortableNarrativeGraph,
  hasNarrativeGraph,
  removedGraphReferences,
  replaceNarrativeGraphInTransaction,
} from './narrative-graph-store.js';
import { promptWorkspace, updatePromptWorkspace } from './prompt-workspace.js';
import { editableResource } from '../../core/resource-editing.js';
import {
  buildWorkUndoPayload,
  extractLatestUndoSnapshot,
  popResourceUndoSnapshotInTransaction,
  pushResourceUndoSnapshotInTransaction,
} from './work-undo.js';
import {
  AppError,
  asAppError,
  assertRevision,
  HelperToolError,
  validationAppError,
} from '../app-errors.js';
import type { CloneResource } from '#contracts';
import { promptOperations } from '#contracts/operations';
import { parseInput } from '../endpoint.js';

const promptWorkspaceModel = promptOperations.updateWorkspace.input.omit({
  expectedRevision: true,
});

type CreationReceipt = { kind: ResourceKind; id: string; organizationRevision?: number };

function creationReceipt(key: string, payload: unknown) {
  const receiptKey = `resource:save:${key}`;
  const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return { receiptKey, digest };
}

export function readResource(store: Store, kind: ResourceKind, id: string): SavedResource {
  if (kind === 'prompt-workspace') return promptWorkspace(store);
  if (kind === 'illustration-preset') return readIllustrationPreset(store, id);
  if (kind === 'theme') return readTheme(store, id);
  return store.product.available(kind, id);
}

const deleted = (error: unknown) =>
  error instanceof AppError && error.code === 'LIBRARY_ITEM_DELETED';

export function readForEdit(store: Store, kind: ResourceKind, id: string): SavedResource {
  try {
    return readResource(store, kind, id);
  } catch (error) {
    if (deleted(error)) throw new AppError(409, 'REVISION_CONFLICT');
    throw error;
  }
}

function readCreatedResource(store: Store, receipt: CreationReceipt): SavedResource {
  try {
    return readResource(store, receipt.kind, receipt.id);
  } catch (error) {
    if (deleted(error)) throw new AppError(410, 'RESOURCE_CREATION_REMOVED');
    throw error;
  }
}

export function validateResourceDryRun(
  store: Store,
  edit: {
    kind: ResourceKind;
    id: string;
    expectedRevision?: number;
    model: ResourceModel;
  }
): void {
  const id = edit.kind === 'prompt-workspace' ? 'current' : edit.id;
  const previous = readForEdit(store, edit.kind, id);
  if (edit.expectedRevision !== undefined && previous.revision !== edit.expectedRevision) {
    throw new AppError(409, 'REVISION_CONFLICT');
  }
  if (edit.kind === 'illustration-preset') {
    if (id.startsWith('builtin:')) {
      throw new HelperToolError(
        400,
        'ILLUSTRATION_PRESET_BUILTIN_READONLY',
        'Save a copy under a new ID.'
      );
    }
    try {
      validateIllustrationPreset(edit.model);
    } catch (error) {
      if (error instanceof ValidationError) throw validationAppError(error);
      throw new HelperToolError(400, 'ILLUSTRATION_PRESET_INVALID', (error as Error).message);
    }
    return;
  }
  if (edit.kind === 'theme') {
    if (id.startsWith('builtin:')) {
      throw new HelperToolError(400, 'THEME_BUILTIN_READONLY', 'Save a copy under a new ID.');
    }
    let validated: ReturnType<typeof validateTheme>;
    try {
      validated = validateTheme(edit.model);
    } catch (error) {
      throw asAppError(error);
    }
    assertThemeAssetsStored(store.db, validated.assets);
    return;
  }
  if (edit.kind === 'prompt-workspace') {
    parseInput(promptWorkspaceModel, edit.model);
    return;
  }
  const input = {
    ...edit.model,
    expectedRevision: previous.revision,
  };
  if (edit.kind === 'content') {
    store.product.validateContentDryRun(input, id);
    return;
  }
  store.product.validatePromptPresetDryRun(input, id);
}

export function saveResource(
  store: Store,
  edit: {
    kind: ResourceKind;
    id: string | null;
    expectedRevision?: number;
    model: ResourceModel;
    idempotencyKey?: string;
  },
  internal?: {
    popUndo?: ReturnType<typeof readPreviousSnapshotRow>;
    restoreCheckpoint?: boolean;
    skipUndo?: boolean;
    previousGraphOverride?: PortableNarrativeGraph | null;
    currentGraphOverride?: PortableNarrativeGraph | null;
  }
) {
  return store.transaction(() => {
    const receipt =
      !edit.id && edit.kind !== 'prompt-workspace' && edit.idempotencyKey
        ? creationReceipt(edit.idempotencyKey, { kind: edit.kind, model: edit.model })
        : null;
    if (receipt) {
      const previous = readImportReceipt<CreationReceipt>(
        store,
        receipt.receiptKey,
        receipt.digest
      );
      if (previous)
        return {
          saved: readCreatedResource(store, previous),
          created: false,
          ...(previous.organizationRevision === undefined
            ? {}
            : { creationOrganizationRevision: previous.organizationRevision }),
        };
    }
    const id = edit.kind === 'prompt-workspace' ? 'current' : edit.id;
    const previous = id ? readForEdit(store, edit.kind, id) : null;
    if (
      previous &&
      edit.expectedRevision !== undefined &&
      previous.revision !== edit.expectedRevision
    )
      throw new AppError(409, 'REVISION_CONFLICT');
    const effectiveExpectedRevision = previous ? previous.revision : edit.expectedRevision;
    const previousGraph =
      previous && id && edit.kind === 'content' && !internal?.popUndo && !internal?.skipUndo
        ? internal?.previousGraphOverride !== undefined
          ? internal.previousGraphOverride
          : (exportPortableNarrativeGraph(store.db, id) ?? null)
        : null;
    const input = {
      ...edit.model,
      ...(effectiveExpectedRevision === undefined
        ? {}
        : { expectedRevision: effectiveExpectedRevision }),
    };
    const saved: SavedResource =
      edit.kind === 'illustration-preset'
        ? saveIllustrationPreset(store, edit.model, id ?? undefined, effectiveExpectedRevision)
        : edit.kind === 'theme'
          ? saveTheme(store, edit.model, id ?? undefined, effectiveExpectedRevision)
          : edit.kind === 'prompt-workspace'
            ? updatePromptWorkspace(
                store,
                {
                  ...parseInput(promptWorkspaceModel, edit.model),
                  expectedRevision: previous!.revision,
                },
                internal?.popUndo || internal?.restoreCheckpoint ? 'restore' : undefined,
                true
              )
            : edit.kind === 'content'
              ? (store.product.content(input, id ?? undefined, true) as SavedResource)
              : (store.product.promptPreset(input, id ?? undefined) as SavedResource);
    if (previous && id && !internal?.skipUndo) {
      const currentGraph =
        edit.kind === 'content'
          ? internal?.currentGraphOverride !== undefined
            ? internal.currentGraphOverride
            : (exportPortableNarrativeGraph(store.db, id) ?? null)
          : null;
      if (internal?.popUndo) {
        popResourceUndoSnapshotInTransaction(
          store,
          edit.kind,
          id,
          saved.revision,
          [saved, currentGraph],
          editableResource(edit.kind, previous),
          internal.popUndo
        );
      } else {
        const undoPayload =
          edit.kind === 'content'
            ? buildWorkUndoPayload(editableResource('content', previous), previousGraph)
            : editableResource(edit.kind, previous);
        pushResourceUndoSnapshotInTransaction(store, edit.kind, id, saved.revision, undoPayload, [
          saved,
          previous,
          currentGraph,
        ]);
      }
    }
    const organizationRevision =
      !previous && (edit.kind === 'content' || edit.kind === 'prompt-preset')
        ? (
            store.db
              .prepare('SELECT revision FROM library_organization_state WHERE id=1')
              .get() as {
              revision: number;
            }
          ).revision
        : undefined;
    if (receipt)
      saveImportReceipt(store, receipt.receiptKey, receipt.digest, {
        kind: edit.kind,
        id: (saved as { id: string }).id,
        ...(organizationRevision === undefined ? {} : { organizationRevision }),
      });
    return {
      saved,
      created: previous === null,
      ...(organizationRevision === undefined
        ? {}
        : { creationOrganizationRevision: organizationRevision }),
    };
  });
}

export function cloneResource(store: Store, request: CloneResource) {
  return store.transaction(() => {
    const source = readForEdit(store, request.kind, request.sourceId);
    if (request.expectedSourceRevision !== undefined) {
      assertRevision(source.revision, request.expectedSourceRevision);
    }
    const model = structuredClone(editableResource(request.kind, source));
    if (request.kind === 'content') {
      if (isAnyNativeContent(model as ContentEditModel)) {
        (model as { title: string }).title = request.title;
      } else {
        const content = model as LegacyRisuContentEditModel;
        content.title = request.title;
        content.relatedIds = [];
        content.package.title = request.title;
        const native = content.package.nativeRisu;
        if (!Object.keys(native.card).length && native.module) native.module.name = request.title;
        else native.card.name = request.title;
      }
    } else if (request.kind === 'prompt-preset') {
      const preset = model as PromptEditModel;
      preset.title = request.title;
      if (request.syncNativeName && !isNativePromptProgram(preset.program)) {
        preset.program.nativeRisuPreset.preset.name = request.title;
      }
    } else {
      (model as { title: string }).title = request.title;
    }
    const result = saveResource(store, { kind: request.kind, id: null, model });
    if (request.kind === 'content') {
      cloneNarrativeGraphInTransaction(
        store.db,
        request.sourceId,
        (result.saved as { id: string }).id
      );
    }
    return { ...result, source: { id: request.sourceId, revision: source.revision } };
  });
}

function readPreviousSnapshotRow(store: Store, kind: ResourceKind, id: string) {
  const row = readUndoTop(store.db, kind, id);
  const snapshot = row ? extractLatestUndoSnapshot(row.model) : null;
  if (!row || !snapshot) throw new AppError(404, 'RESOURCE_UNDO_UNAVAILABLE');
  return { savedRevision: row.savedRevision, row, snapshot };
}

export function readPreviousResource(store: Store, kind: ResourceKind, id: string) {
  const { savedRevision, snapshot } = readPreviousSnapshotRow(store, kind, id);
  const previous = { savedRevision, model: snapshot.model };
  if (kind !== 'content' || !('kind' in snapshot.model) || snapshot.model.kind !== 'bot')
    return previous;
  if (!snapshot.hasGraphSnapshot) {
    return { ...previous, graphSnapshot: 'unavailable' as const };
  }
  const current = exportPortableNarrativeGraph(store.db, id);
  const sections = ['entities', 'relations', 'voiceSeeds', 'epistemics'] as const;
  const graphChanges = sections.filter(
    (key) => !isDeepStrictEqual(snapshot.narrativeGraph?.[key] ?? [], current?.[key] ?? [])
  );
  const graphSnapshot = sections.some((key) => snapshot.narrativeGraph?.[key]?.length)
    ? ('present' as const)
    : ('empty' as const);
  const removed = current && removedGraphReferences(current, snapshot.narrativeGraph);
  return {
    ...previous,
    graphSnapshot,
    ...(graphChanges.length ? { graphChanges } : {}),
    ...(removed ? { removesGraphReferences: true } : {}),
  };
}

export function undoResource(store: Store, kind: ResourceKind, id: string, revision?: number) {
  return store.transaction(() => {
    const current = readForEdit(store, kind, id);
    if (revision !== undefined) {
      assertRevision(current.revision, revision);
    }
    const top = readPreviousSnapshotRow(store, kind, id);
    const { savedRevision, snapshot } = top;
    if (savedRevision !== current.revision) throw new AppError(409, 'REVISION_CONFLICT');
    if (kind === 'content' && snapshot.hasGraphSnapshot) {
      replaceNarrativeGraphInTransaction(store, id, snapshot.narrativeGraph);
    }
    const result = saveResource(
      store,
      { kind, id, expectedRevision: current.revision, model: snapshot.model },
      { popUndo: top }
    );
    if (kind === 'content' && !snapshot.hasGraphSnapshot && hasNarrativeGraph(store.db, id)) {
      return { ...result, graphNotUndone: true };
    }
    return result;
  });
}
