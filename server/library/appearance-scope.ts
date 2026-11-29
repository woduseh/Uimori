import type { Store } from '../store.js';
import { AppError } from '../app-errors.js';

export function assertAppearanceTargetLive(
  store: Store,
  scope: 'global' | 'bot' | 'chat',
  targetId: string
) {
  if (scope === 'chat') store.chat(targetId);
  else if (scope === 'bot' && !store.product.isLive('content', targetId))
    throw new AppError(404, 'LIBRARY_ITEM_DELETED');
}
