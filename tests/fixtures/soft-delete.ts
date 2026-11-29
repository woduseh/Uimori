import { deleteLibraryItem, type LibraryKind } from '../../server/library/library-deletion.js';
import type { ProductKindMap } from '../../server/library/product-store.js';
import type { Store } from '../../server/store.js';

export function softDeleteLibraryItem<K extends LibraryKind>(
  store: Store,
  kind: K,
  item: Pick<ProductKindMap[K], 'id' | 'revision'>
): ProductKindMap[K] {
  store.product.content({
    kind: 'module',
    title: 'Soft-delete reference',
    description: item.id,
    text: 'Keeps the deleted item referenced, as saved text that names it does.',
    loading: 'pinned',
    relatedIds: [],
  });
  deleteLibraryItem(store, kind, item.id, { expectedRevision: item.revision });
  if (!store.product.isHidden(kind, item.id)) throw new Error(`${kind} was purged`);
  return store.product.stored(kind, item.id);
}
