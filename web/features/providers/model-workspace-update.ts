import type { UpdateModelWorkspace } from '#contracts';
import type { ModelWorkspace, PromptWorkspace } from '../../../core/product.js';

type ModelUpdate = UpdateModelWorkspace & { expectedRevision: number };

// Generation policy and prompts share this revision. Only selections this editor
// actually changed can conflict. The API requires both routes even on a partial edit.
export function modelWorkspaceUpdate(
  base: ModelWorkspace,
  draft: ModelWorkspace,
  latest: ModelWorkspace | PromptWorkspace
): ModelUpdate | null {
  const routes = 'modelRoutes' in latest ? latest.modelRoutes : latest.routes;
  const update: ModelUpdate = {
    expectedRevision: latest.revision,
    routes: { ...routes },
  };
  for (const role of ['main', 'translation'] as const) {
    const next = draft.routes[role];
    if (next?.id === base.routes[role]?.id) continue;
    if (routes[role]?.id !== base.routes[role]?.id && routes[role]?.id !== next?.id) return null;
    update.routes[role] = next;
  }
  for (const key of [
    'titleModel',
    'helperModel',
    'illustrationPromptModel',
    'contextModel',
    'scriptModel',
  ] as const) {
    const next = draft[key];
    if (next?.id === base[key]?.id) continue;
    if (latest[key]?.id !== base[key]?.id && latest[key]?.id !== next?.id) return null;
    update[key] = next ?? null;
  }
  for (const key of ['judgment', 'judgmentPricing'] as const) {
    const before = JSON.stringify(base[key]);
    const next = JSON.stringify(draft[key]);
    if (before === next) continue;
    const current = JSON.stringify(latest[key]);
    if (current !== before && current !== next) return null;
    update[key] = draft[key];
  }
  return update;
}
