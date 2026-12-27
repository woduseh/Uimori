import { isNativeWorkContent } from '../../core/content-model.js';
import type { NativeWorkPolicy } from '../../core/creative-policy.js';
import type { Store } from '../../server/store.js';

// The focal ID only exists after creating the work and its graph.
export function setWorkFocus(
  store: Store,
  id: string,
  focalEntityId: string,
  context?: NativeWorkPolicy['context']
) {
  const current = store.product.stored('content', id);
  if (!isNativeWorkContent(current)) throw new Error('Expected a native work');
  const { format, kind, title, description, revision, work } = current;
  return store.product.content(
    {
      format,
      kind,
      title,
      description,
      expectedRevision: revision,
      work: {
        ...work,
        policy: {
          ...work.policy,
          perspective: { person: 'third', distance: 'limited', focalEntityId },
          ...(context ? { context } : {}),
        },
      },
    },
    id
  );
}
