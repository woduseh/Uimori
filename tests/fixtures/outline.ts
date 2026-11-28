import type { OutlineCreatedNode, OutlineOperation } from '#contracts';
import type { Store } from '../../server/store.js';

export function seedOutline(
  store: Store,
  chatId: string,
  operations: readonly OutlineOperation[]
): OutlineCreatedNode[] {
  return store.transaction(() => store.outline.applyBatch(chatId, operations));
}
