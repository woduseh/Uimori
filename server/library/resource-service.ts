import { createHash } from 'node:crypto';
import { readImportReceipt, saveImportReceipt } from './import-operations.js';
import {
  readIllustrationPreset,
  saveIllustrationPreset,
} from '../illustration/illustration-presets.js';
import { imageDataHashes, scheduleImageCleanup } from '../db/unused-data.js';
import { readTheme, saveTheme } from './themes.js';
import type { Store } from '../store.js';
import type {
  ContentEditModel,
  PromptEditModel,
  ResourceKind,
  ResourceModel,
  SavedResource,
} from '../../core/resource-editing.js';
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

type UndoStackEntry = { savedRevision: number; model: ResourceModel };
type UndoStackEnvelope = { __uimoriUndoStack: 1; entries: UndoStackEntry[] };

function parseUndoStack(raw: unknown, fallbackSavedRevision: number): UndoStackEntry[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const record = parsed as Record<string, unknown>;
    if (record.__uimoriUndoStack === 1 && Array.isArray(record.entries)) {
      return record.entries
        .filter(
          (entry): entry is UndoStackEntry =>
            !!entry &&
            typeof entry === 'object' &&
            typeof (entry as UndoStackEntry).savedRevision === 'number' &&
            !!(entry as UndoStackEntry).model &&
            typeof (entry as UndoStackEntry).model === 'object' &&
            !Array.isArray((entry as UndoStackEntry).model)
        )
        .slice(0, RESOURCE_UNDO_STACK_LIMIT);
    }
    return [{ savedRevision: fallbackSavedRevision, model: parsed as ResourceModel }];
  } catch {
    return [];
  }
}

export function extractLatestUndoModel(raw: unknown): ResourceModel | null {
  return parseUndoStack(raw, 0)[0]?.model ?? null;
}

function serializeUndoStack(entries: UndoStackEntry[]): string {
  const payload: UndoStackEnvelope = {
    __uimoriUndoStack: 1,
    entries: entries.slice(0, RESOURCE_UNDO_STACK_LIMIT),
  };
  return JSON.stringify(payload);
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
    const oldUndoRow = id
      ? (store.db
          .prepare('SELECT saved_revision,model FROM resource_undo WHERE kind=? AND id=?')
          .get(edit.kind, id) as { saved_revision: number; model: string } | undefined)
      : undefined;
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
    let droppedModels: ResourceModel[] = [];
    if (previous && id) {
      const priorEntries = oldUndoRow
        ? parseUndoStack(oldUndoRow.model, Number(oldUndoRow.saved_revision))
        : [];
      if (internal?.popUndo) {
        const popped = priorEntries[0];
        if (popped) droppedModels = [popped.model];
        const remaining = priorEntries.slice(1);
        if (remaining.length) {
          remaining[0] = { ...remaining[0]!, savedRevision: saved.revision };
          store.db
            .prepare(`INSERT INTO resource_undo(kind,id,saved_revision,model) VALUES(?,?,?,?)
      ON CONFLICT(kind,id) DO UPDATE SET saved_revision=excluded.saved_revision,model=excluded.model`)
            .run(edit.kind, id, saved.revision, serializeUndoStack(remaining));
        } else {
          store.db.prepare('DELETE FROM resource_undo WHERE kind=? AND id=?').run(edit.kind, id);
        }
      } else {
        const nextEntries: UndoStackEntry[] = [
          { savedRevision: saved.revision, model: editableResource(edit.kind, previous) },
          ...priorEntries,
        ];
        droppedModels = nextEntries.slice(RESOURCE_UNDO_STACK_LIMIT).map((entry) => entry.model);
        store.db
          .prepare(`INSERT INTO resource_undo(kind,id,saved_revision,model) VALUES(?,?,?,?)
      ON CONFLICT(kind,id) DO UPDATE SET saved_revision=excluded.saved_revision,model=excluded.model`)
          .run(edit.kind, id, saved.revision, serializeUndoStack(nextEntries));
      }
    }
    if (droppedModels.length) {
      if (edit.kind === 'theme') {
        pruneThemeAssets(
          store.db,
          droppedModels.flatMap((item) => themeAssetHashes(item))
        );
      }
      const droppedText = JSON.stringify(droppedModels);
      const retainedRow = id
        ? store.db
            .prepare('SELECT model FROM resource_undo WHERE kind=? AND id=?')
            .get(edit.kind, id)?.model
        : null;
      const retained = JSON.stringify([saved, previous, retainedRow]);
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
      const content = model as ContentEditModel;
      content.title = request.title;
      content.relatedIds = [];
      content.package.title = request.title;
      const native = content.package.nativeRisu;
      if (!Object.keys(native.card).length && native.module) native.module.name = request.title;
      else native.card.name = request.title;
    } else {
      const preset = model as PromptEditModel;
      preset.title = request.title;
      if (request.syncNativeName) preset.program.nativeRisuPreset.preset.name = request.title;
    }
    const result = saveResource(store, { kind: request.kind, id: null, model });
    return { ...result, source: { id: request.sourceId, revision: source.revision } };
  });
}

export function readPreviousResource(store: Store, kind: ResourceKind, id: string) {
  const row = store.db
    .prepare('SELECT saved_revision,model FROM resource_undo WHERE kind=? AND id=?')
    .get(kind, id);
  const stack = row ? parseUndoStack(row.model, Number(row.saved_revision)) : [];
  const top = stack[0];
  if (!row || !top) throw new AppError(404, 'RESOURCE_UNDO_UNAVAILABLE');
  return { savedRevision: top.savedRevision, model: top.model };
}

export function undoResource(store: Store, kind: ResourceKind, id: string, revision: number) {
  return store.transaction(() => {
    assertRevision(readForEdit(store, kind, id).revision, revision);
    const previous = readPreviousResource(store, kind, id);
    if (previous.savedRevision !== revision) throw new AppError(409, 'REVISION_CONFLICT');
    return saveResource(
      store,
      { kind, id, expectedRevision: revision, model: previous.model },
      { popUndo: true }
    );
  });
}
