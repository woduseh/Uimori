import { createHash } from 'node:crypto';
import { readImportReceipt, saveImportReceipt } from './import-operations.js';
import {
  readIllustrationPreset,
  saveIllustrationPreset,
} from '../illustration/illustration-presets.js';
import { imageDataHashes, scheduleImageCleanup } from '../db/unused-data.js';
import { decodeUndoModel, encodeUndoModel, parseUndoModel } from '../db/undo-codec.js';
import { readTheme, saveTheme } from './themes.js';
import type { Store } from '../store.js';
import { isNativeCreativeProgram } from '../../core/creative-preset.js';
import { isNativeWorkContent } from '../../core/content-model.js';
import type {
  ContentEditModel,
  LegacyRisuContentEditModel,
  NativeWorkContentEditModel,
  PromptEditModel,
  ResourceKind,
  ResourceModel,
  SavedResource,
} from '../../core/resource-editing.js';
import { cloneNarrativeGraphInTransaction, hasNarrativeGraph } from './narrative-graph-store.js';
import { promptWorkspace, updatePromptWorkspace } from './prompt-workspace.js';
import { editableResource } from '../../core/resource-editing.js';
import { pruneThemeAssets, themeAssetHashes } from './theme-assets.js';
import { AppError, assertRevision } from '../app-errors.js';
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

const RESOURCE_UNDO_STACK_LIMIT = 25;

export function extractLatestUndoModel(raw: unknown): ResourceModel | null {
  const parsed = parseUndoModel(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.__uimoriUndoStack === 1 && Array.isArray(record.entries)) {
    const top = record.entries[0] as { model?: unknown } | undefined;
    return top?.model && typeof top.model === 'object' && !Array.isArray(top.model)
      ? (top.model as ResourceModel)
      : null;
  }
  return parsed as ResourceModel;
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
  internal?: { popUndo?: boolean }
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
    if (previous && previous.revision !== edit.expectedRevision)
      throw new AppError(409, 'REVISION_CONFLICT');
    const input = { ...edit.model, expectedRevision: edit.expectedRevision };
    const saved: SavedResource =
      edit.kind === 'illustration-preset'
        ? saveIllustrationPreset(store, edit.model, id ?? undefined, edit.expectedRevision)
        : edit.kind === 'theme'
          ? saveTheme(store, edit.model, id ?? undefined, edit.expectedRevision)
          : edit.kind === 'prompt-workspace'
            ? updatePromptWorkspace(store, {
                ...parseInput(promptWorkspaceModel, edit.model),
                expectedRevision: previous!.revision,
              })
            : edit.kind === 'content'
              ? (store.product.content(input, id ?? undefined) as SavedResource)
              : (store.product.promptPreset(input, id ?? undefined) as SavedResource);
    const droppedModels: ResourceModel[] = [];
    if (previous && id) {
      if (internal?.popUndo) {
        const topTwo = store.db
          .prepare(
            'SELECT seq,model FROM resource_undo_entries WHERE kind=? AND id=? ORDER BY seq DESC LIMIT 2'
          )
          .all(edit.kind, id) as { seq: number; model: string }[];
        if (topTwo[0]) {
          const parsed = parseUndoModel(topTwo[0].model);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            droppedModels.push(parsed as ResourceModel);
          }
          store.db
            .prepare('DELETE FROM resource_undo_entries WHERE kind=? AND id=? AND seq=?')
            .run(edit.kind, id, topTwo[0].seq);
        }
        if (topTwo[1]) {
          store.db
            .prepare(
              'UPDATE resource_undo_entries SET saved_revision=? WHERE kind=? AND id=? AND seq=?'
            )
            .run(saved.revision, edit.kind, id, topTwo[1].seq);
        }
      } else {
        const nextSeqRow = store.db
          .prepare(
            'SELECT COALESCE(MAX(seq),0)+1 AS next_seq FROM resource_undo_entries WHERE kind=? AND id=?'
          )
          .get(edit.kind, id) as { next_seq: number };
        store.db
          .prepare(
            'INSERT INTO resource_undo_entries(kind,id,seq,saved_revision,model) VALUES(?,?,?,?,?)'
          )
          .run(
            edit.kind,
            id,
            Number(nextSeqRow.next_seq),
            saved.revision,
            encodeUndoModel(JSON.stringify(editableResource(edit.kind, previous)))
          );
        const overflow = store.db
          .prepare(
            'SELECT seq,model FROM resource_undo_entries WHERE kind=? AND id=? ORDER BY seq DESC LIMIT -1 OFFSET ?'
          )
          .all(edit.kind, id, RESOURCE_UNDO_STACK_LIMIT) as { seq: number; model: string }[];
        if (overflow.length) {
          const del = store.db.prepare(
            'DELETE FROM resource_undo_entries WHERE kind=? AND id=? AND seq=?'
          );
          for (const row of overflow) {
            const parsed = parseUndoModel(row.model);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              droppedModels.push(parsed as ResourceModel);
            }
            del.run(edit.kind, id, row.seq);
          }
        }
      }
    }
    if (droppedModels.length) {
      if (edit.kind === 'theme') {
        const prunedThemeAssets = pruneThemeAssets(
          store.db,
          droppedModels.flatMap((item) => themeAssetHashes(item))
        );
        if (prunedThemeAssets.length) store.scheduleBlobUnlink(prunedThemeAssets);
      }
      const droppedText = JSON.stringify(droppedModels);
      const retainedRows = id
        ? (
            store.db
              .prepare('SELECT model FROM resource_undo_entries WHERE kind=? AND id=?')
              .all(edit.kind, id) as { model: string }[]
          )
            .map((r) => decodeUndoModel(r.model))
            .filter((value): value is string => value !== null)
        : [];
      const retained = JSON.stringify([saved, previous, retainedRows]);
      const removedImage = [...droppedText.matchAll(/[a-f0-9]{64}/gu)].some(
        ([hash]) =>
          !retained.includes(hash) &&
          !!store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(hash)
      );
      if (removedImage) scheduleImageCleanup(store, imageDataHashes(droppedText));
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
    assertRevision(source.revision, request.expectedSourceRevision);
    const model = structuredClone(editableResource(request.kind, source));
    if (request.kind === 'content') {
      if (isNativeWorkContent(model as ContentEditModel)) {
        (model as NativeWorkContentEditModel).title = request.title;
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
      if (request.syncNativeName && !isNativeCreativeProgram(preset.program)) {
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

export function readPreviousResource(store: Store, kind: ResourceKind, id: string) {
  const row = store.db
    .prepare(
      'SELECT saved_revision,model FROM resource_undo_entries WHERE kind=? AND id=? ORDER BY seq DESC LIMIT 1'
    )
    .get(kind, id) as { saved_revision: number; model: string } | undefined;
  const model = row ? extractLatestUndoModel(row.model) : null;
  if (!row || !model) throw new AppError(404, 'RESOURCE_UNDO_UNAVAILABLE');
  return { savedRevision: Number(row.saved_revision), model };
}

export function undoResource(store: Store, kind: ResourceKind, id: string, revision: number) {
  return store.transaction(() => {
    assertRevision(readForEdit(store, kind, id).revision, revision);
    const previous = readPreviousResource(store, kind, id);
    if (previous.savedRevision !== revision) throw new AppError(409, 'REVISION_CONFLICT');
    const result = saveResource(
      store,
      { kind, id, expectedRevision: revision, model: previous.model },
      { popUndo: true }
    );
    if (kind === 'content' && hasNarrativeGraph(store.db, id)) {
      return { ...result, graphNotUndone: true };
    }
    return result;
  });
}
