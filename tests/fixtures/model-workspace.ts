import { isDeepStrictEqual } from 'node:util';
import { chatOperations } from '#contracts/operations';
import { parseInput } from '../../server/endpoint.js';
import { modelWorkspace, updateModelWorkspace } from '../../server/library/prompt-workspace.js';
import type { Store } from '../../server/store.js';

export function enableTranslationJudgment(store: Store) {
  const workspace = modelWorkspace(store);
  updateModelWorkspace(store, {
    expectedRevision: workspace.revision,
    routes: workspace.routes,
    translationPolicy: {
      ...workspace.translationPolicy,
      judgment: { ...workspace.translationPolicy.judgment, enabled: true },
    },
  });
}

export function updateTestProfile(store: Store, chatId: string, value: Record<string, unknown>) {
  const { routes, ...profile } = value;
  if (routes !== undefined) {
    const current = modelWorkspace(store);
    if (!isDeepStrictEqual(current.routes, routes))
      updateModelWorkspace(store, {
        expectedRevision: current.revision,
        routes: routes as never,
        translationPolicy: current.translationPolicy,
      });
  }
  return store.profiles.update(chatId, profileChange(chatId, profile));
}

export function profileChange(chatId: string, value: Record<string, unknown>) {
  const { chatId: _chatId, ...change } = parseInput(chatOperations.updateProfile.input, {
    ...value,
    chatId,
  });
  return change;
}
