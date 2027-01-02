import type { FastifyInstance } from 'fastify';
import type { PromptWorkspace, SavedPromptCombination } from '../../core/product.js';
import {
  comparePromptCombinationDisplayOrder,
  ownsPromptCombination,
} from '../../core/prompt-combinations.js';
import { promptControls, resolveEditablePromptValues } from '../../core/risu-prompt.js';
import {
  promptEndpoints,
  type MovePromptCombination,
  type UpdatePromptCombination,
} from '#contracts';
import { promptOperations } from '#contracts/operations';
import { HttpError } from '../request-validation.js';
import { registerEndpoint } from '../endpoint.js';
import type { Store } from '../store.js';
import { assertRevision } from '../app-errors.js';

export function updatePromptCombination(
  store: Store,
  getWorkspace: () => PromptWorkspace,
  { id, expectedRevision, sourceRevision: expectedSource, title, values }: UpdatePromptCombination
) {
  return store.transaction(() => {
    const item = store.product.writable('prompt-combination', id);
    const current =
      item.owner.kind === 'preset'
        ? store.product.writable('prompt-preset', item.owner.id)
        : getWorkspace()[item.role];
    if ('role' in current && current.role !== item.role)
      throw new HttpError(409, 'Prompt role mismatch');
    if (!ownsPromptCombination(item, item.owner, item.role))
      throw new HttpError(409, 'Prompt role mismatch');
    if (expectedSource !== undefined) {
      assertRevision(
        'revision' in current ? current.revision : getWorkspace().revision,
        expectedSource
      );
    }
    return store.product.saveInTransaction(
      'prompt-combination',
      {
        title,
        role: item.role,
        owner: item.owner,
        controls: promptControls(current.program),
        values: resolveEditablePromptValues(
          current.program,
          values as SavedPromptCombination['values']
        ),
        ...(item.displayOrder !== undefined ? { displayOrder: item.displayOrder } : {}),
      },
      item.id,
      expectedRevision
    );
  });
}

export function movePromptCombination(
  store: Store,
  { id, targetId, position, expectedRevision }: MovePromptCombination
) {
  return store.transaction(() => {
    const moving = store.product.editable('prompt-combination', id, expectedRevision);
    if (targetId === id) return { moved: false };
    const group = store.product
      .all('prompt-combination')
      .filter((item) => ownsPromptCombination(item, moving.owner, moving.role))
      .sort(comparePromptCombinationDisplayOrder);
    const from = group.findIndex((item) => item.id === id);
    if (from < 0) return { moved: false };
    const [picked] = group.splice(from, 1);
    const target = group.findIndex((item) => item.id === targetId);
    if (target < 0) throw new HttpError(400, 'Move target outside the list');
    group.splice(target + (position === 'after' ? 1 : 0), 0, picked!);
    const update = store.db.prepare(
      "UPDATE versions SET body=json_set(body, '$.displayOrder', ?) WHERE kind='prompt-combination' AND id=?"
    );
    group.forEach((item, order) => {
      if (item.displayOrder !== order) update.run(order, item.id);
    });
    return { moved: true };
  });
}

export function promptCombinationRoutes(
  app: FastifyInstance,
  store: Store,
  getWorkspace: () => PromptWorkspace
) {
  registerEndpoint(
    app,
    promptEndpoints.updateCombination,
    promptOperations.updateCombination,
    (input) => updatePromptCombination(store, getWorkspace, input)
  );
  registerEndpoint(
    app,
    promptEndpoints.moveCombination,
    promptOperations.moveCombination,
    (input) => movePromptCombination(store, input)
  );
}
