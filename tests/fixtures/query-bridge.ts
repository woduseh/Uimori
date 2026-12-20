import type { QueryClient } from '@tanstack/react-query';
import type { Store } from '../../server/store.js';
import { attachSseInvalidationBridge } from '../../web/lib/query-client.js';

export function connectStoreQueries(store: Store, client: QueryClient) {
  return attachSseInvalidationBridge(client, {
    stream: {
      state: () => 'open',
      subscribe: (_filter, emit) => {
        store.observeInvalidations((name) => emit({ event: 'invalidate', name }));
        return () => store.observeInvalidations(() => {});
      },
    },
    hidden: () => false,
    target: { addEventListener() {}, removeEventListener() {} },
  });
}
