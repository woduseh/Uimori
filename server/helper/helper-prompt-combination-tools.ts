import { deletionOperations, promptOperations } from '#contracts/operations';
import type { PromptRole, SavedPromptCombination } from '../../core/product.js';
import {
  combinationOwner,
  matchesPromptCombination,
  ownsPromptCombination,
} from '../../core/prompt-combinations.js';
import { promptControls } from '../../core/risu-prompt.js';
import { parseInput } from '../endpoint.js';
import { deleteLibraryItem } from '../library/library-deletion.js';
import { updatePromptCombination } from '../library/prompt-combinations.js';
import { applyPromptCombination, promptWorkspace } from '../library/prompt-workspace.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';

function roleOf(value: unknown): PromptRole {
  if (value === undefined || value === 'main') return 'main';
  if (value === 'translation') return 'translation';
  throw new HttpError(400, 'Invalid prompt role');
}

export function readHelperPromptCombinations(store: Store, value: unknown) {
  const args = record(value);
  fields(args, ['role', 'presetId']);
  const promptRole = roleOf(args.role);
  const workspace = promptWorkspace(store);
  if (args.presetId != null) {
    const presetId = text(args.presetId, 'prompt preset ID', 100);
    const preset = store.product.available('prompt-preset', presetId);
    const owner = { kind: 'preset' as const, id: preset.id };
    const items = store.product
      .all('prompt-combination')
      .filter((item) => ownsPromptCombination(item, owner, preset.role));
    return {
      role: preset.role,
      presetId: preset.id,
      prompt: preset.title,
      workspaceRevision: workspace.revision,
      sourceRevision: preset.revision,
      definitions: promptControls(preset.program),
      currentValues: preset.values,
      combinations: items.map((item) => ({
        id: item.id,
        revision: item.revision,
        title: item.title,
        compatible: matchesPromptCombination(item, owner, preset.role, preset.program),
        values: item.values,
      })),
    };
  }
  const current = workspace[promptRole];
  const owner = combinationOwner(current, promptRole);
  const items = store.product
    .all('prompt-combination')
    .filter((item) => ownsPromptCombination(item, owner, promptRole));
  return {
    role: promptRole,
    prompt: current.title,
    workspaceRevision: workspace.revision,
    sourceRevision: current.presetRevision ?? workspace.revision,
    definitions: promptControls(current.program),
    currentValues: current.values,
    combinations: items.map((item) => ({
      id: item.id,
      revision: item.revision,
      title: item.title,
      compatible: matchesPromptCombination(item, owner, promptRole, current.program),
      values: item.values,
    })),
  };
}

export function deletePromptCombination(store: Store, value: unknown) {
  const args = record(value);
  return store.transaction(() => {
    const withRev =
      args.expectedRevision === undefined && typeof args.id === 'string'
        ? {
            ...args,
            expectedRevision: store.product.writable(
              'prompt-combination',
              text(args.id, 'option preset', 100)
            ).revision,
          }
        : args;
    const input = parseInput(deletionOperations.deleteLibraryItem.input, withRev);
    const item = store.product.editable('prompt-combination', input.id, input.expectedRevision);
    deleteLibraryItem(store, 'prompt-combination', input.id, input);
    return { item, result: { deleted: true, id: input.id, title: item.title } };
  });
}

export function savePromptCombinationDirect(store: Store, value: unknown) {
  const args = record(value);
  fields(args, ['role', 'title', 'values', 'workspaceRevision']);
  const promptRole = roleOf(args.role);
  return store.transaction(() => {
    const workspace = promptWorkspace(store);
    const saved = store.product.promptCombination({
      title: args.title,
      role: promptRole,
      values: args.values ?? workspace[promptRole].values,
      workspaceRevision: args.workspaceRevision ?? workspace.revision,
    }) as SavedPromptCombination;
    return {
      saved,
      result: { id: saved.id, revision: saved.revision, title: saved.title, values: saved.values },
    };
  });
}

export function updatePromptCombinationDirect(store: Store, value: unknown) {
  const args = record(value);
  return store.transaction(() => {
    let filled = args;
    if (
      typeof args.id === 'string' &&
      (args.expectedRevision === undefined || args.sourceRevision === undefined)
    ) {
      const targetId = text(args.id, 'option preset', 100);
      const existing = store.product.writable('prompt-combination', targetId);
      const defaultSourceRevision =
        existing.owner.kind === 'preset'
          ? store.product.writable('prompt-preset', existing.owner.id).revision
          : promptWorkspace(store).revision;
      filled = {
        ...args,
        ...(args.expectedRevision === undefined ? { expectedRevision: existing.revision } : {}),
        ...(args.sourceRevision === undefined ? { sourceRevision: defaultSourceRevision } : {}),
      };
    }
    const saved = updatePromptCombination(
      store,
      () => promptWorkspace(store),
      parseInput(promptOperations.updateCombination.input, filled)
    ) as SavedPromptCombination;
    return {
      saved,
      result: { id: saved.id, revision: saved.revision, title: saved.title, values: saved.values },
    };
  });
}

export function applyPromptCombinationDirect(store: Store, value: unknown) {
  const args = record(value);
  fields(args, ['role', 'id', 'workspaceRevision', 'expectedRevision']);
  const combinationId = text(args.id, 'option preset', 100);
  return store.transaction(() => {
    const rawRev = args.workspaceRevision ?? args.expectedRevision;
    const expectedRevision =
      rawRev === undefined
        ? promptWorkspace(store).revision
        : number(rawRev, 'prompt workspace revision');
    const updated = applyPromptCombination(store, {
      role: roleOf(args.role),
      combinationId,
      expectedRevision,
    });
    const item = store.product.stored('prompt-combination', combinationId);
    return {
      item,
      result: { applied: combinationId, title: item.title, workspaceRevision: updated.revision },
    };
  });
}
