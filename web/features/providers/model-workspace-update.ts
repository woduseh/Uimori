import type { UpdateModelWorkspace } from '#contracts';
import type { ModelWorkspace } from '../../../core/product.js';

// Send only the selections this form actually edited so concurrent changes
// to other roles or generation policy are preserved without revision locks.
export function modelWorkspacePatch(
  base: ModelWorkspace,
  draft: ModelWorkspace
): UpdateModelWorkspace {
  const update: UpdateModelWorkspace = {};
  const routes: NonNullable<UpdateModelWorkspace['routes']> = {};
  for (const role of ['main', 'translation'] as const) {
    if (draft.routes[role]?.id !== base.routes[role]?.id) {
      routes[role] = draft.routes[role];
    }
  }
  if (Object.keys(routes).length > 0) update.routes = routes;
  for (const key of [
    'titleModel',
    'selectionRevisionModel',
    'illustrationPromptModel',
    'contextModel',
    'scriptModel',
  ] as const) {
    if (draft[key]?.id !== base[key]?.id) {
      update[key] = draft[key] ?? null;
    }
  }
  for (const key of ['judgment', 'judgmentPricing'] as const) {
    if (JSON.stringify(draft[key]) !== JSON.stringify(base[key])) {
      update[key] = draft[key];
    }
  }
  return update;
}
