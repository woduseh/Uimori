import { deletionOperations, promptOperations } from '#contracts/operations';
import { parseInput } from '../endpoint.js';
import type { HelperTask } from '../../core/helper.js';
import type { PromptRole, SavedPromptCombination } from '../../core/product.js';
import {
  combinationOwner,
  matchesPromptCombination,
  ownsPromptCombination,
} from '../../core/prompt-combinations.js';
import { promptControls } from '../../core/risu-prompt.js';
import { recordHelperTaskResult } from './helper-task-results.js';
import type { HelperWorkspace } from './helper-workspace.js';
import { deleteLibraryItem } from '../library/library-deletion.js';
import { updatePromptCombination } from '../library/prompt-combinations.js';
import { applyPromptCombination, promptWorkspace } from '../library/prompt-workspace.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';

type ResultTask = Pick<HelperTask, 'id' | 'conversationId'>;

function roleOf(value: unknown): PromptRole {
  if (value === undefined || value === 'main') return 'main';
  if (value === 'translation') return 'translation';
  throw new HttpError(400, 'Invalid prompt role');
}

function reportCombination(
  workspace: HelperWorkspace,
  task: ResultTask,
  receiptId: string,
  operation: string,
  item: { id: string; title: string; revision: number }
) {
  recordHelperTaskResult(workspace, task, {
    receiptId,
    operation,
    requestedTargets: 1,
    targets: [
      {
        kind: 'settings',
        id: item.id,
        title: item.title,
        revision: item.revision,
        setting: operation,
      },
    ],
  });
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
  const input = parseInput(deletionOperations.deleteLibraryItem.input, value);
  const item = store.transaction(() => {
    const item = store.product.editable('prompt-combination', input.id, input.expectedRevision);
    deleteLibraryItem(store, 'prompt-combination', input.id, input);
    return item;
  });
  return { item, result: { deleted: true, id: input.id, title: item.title } };
}

export function savePromptCombinationDirect(store: Store, value: unknown) {
  const args = record(value);
  fields(args, ['role', 'title', 'values', 'workspaceRevision']);
  const promptRole = roleOf(args.role);
  const saved = store.product.promptCombination({
    title: args.title,
    role: promptRole,
    values: args.values ?? promptWorkspace(store)[promptRole].values,
    workspaceRevision: args.workspaceRevision,
  }) as SavedPromptCombination;
  return {
    saved,
    result: { id: saved.id, revision: saved.revision, title: saved.title, values: saved.values },
  };
}

export function saveHelperPromptCombination(
  store: Store,
  workspace: HelperWorkspace,
  task: ResultTask,
  receiptId: string,
  value: unknown
) {
  const { saved, result } = savePromptCombinationDirect(store, value);
  reportCombination(workspace, task, receiptId, 'prompt.combination.save', saved);
  return result;
}

export function updatePromptCombinationDirect(store: Store, value: unknown) {
  const args = record(value);
  const saved = updatePromptCombination(
    store,
    () => promptWorkspace(store),
    parseInput(promptOperations.updateCombination.input, args)
  ) as SavedPromptCombination;
  return {
    saved,
    result: { id: saved.id, revision: saved.revision, title: saved.title, values: saved.values },
  };
}

export function updateHelperPromptCombination(
  store: Store,
  workspace: HelperWorkspace,
  task: ResultTask,
  receiptId: string,
  value: unknown
) {
  const { saved, result } = updatePromptCombinationDirect(store, value);
  reportCombination(workspace, task, receiptId, 'prompt.combination.update', saved);
  return result;
}

export function deleteHelperPromptCombination(
  store: Store,
  workspace: HelperWorkspace,
  task: ResultTask,
  receiptId: string,
  value: unknown
) {
  const { item, result } = deletePromptCombination(store, value);
  reportCombination(workspace, task, receiptId, 'prompt.combination.delete', item);
  return result;
}

export function applyPromptCombinationDirect(store: Store, value: unknown) {
  const args = record(value);
  fields(args, ['role', 'id', 'workspaceRevision']);
  const combinationId = text(args.id, 'option preset', 100);
  const updated = applyPromptCombination(store, {
    role: roleOf(args.role),
    combinationId,
    expectedRevision: number(args.workspaceRevision, 'prompt workspace revision'),
  });
  const item = store.product.stored('prompt-combination', combinationId);
  return {
    item,
    result: { applied: combinationId, title: item.title, workspaceRevision: updated.revision },
  };
}

export function applyHelperPromptCombinationPreset(
  store: Store,
  workspace: HelperWorkspace,
  task: ResultTask,
  receiptId: string,
  value: unknown
) {
  const { item, result } = applyPromptCombinationDirect(store, value);
  reportCombination(workspace, task, receiptId, 'prompt.combination.apply', item);
  return result;
}
