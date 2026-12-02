import { useQuery } from '@tanstack/react-query';
import type { Connection, LibraryConnection } from '../../../core/product.js';
import { api } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';

type Catalog = Connection['catalog'];

export const connectionCatalogPath = (connectionId: string) =>
  `/connections/${encodeURIComponent(connectionId)}/catalog`;

export type ConnectionCatalogState = {
  loading: boolean;
  error: string | null;
  retry: () => void;
};

export function useConnectionCatalog(
  connection: LibraryConnection | undefined,
  active: boolean
): ConnectionCatalogState & { connection: Connection | undefined } {
  const listed = connection?.catalog;
  const id = connection?.id ?? '';
  const revision = connection?.revision ?? 0;
  const updatedAt = connection?.catalogUpdatedAt ?? '';
  const needed = active && !!connection && !listed;

  const query = useQuery<Catalog>({
    queryKey: queryKeys.connectionCatalog(id, revision, updatedAt),
    queryFn: async ({ signal }) => {
      const value = await api<{ catalog: Catalog }>(
        connectionCatalogPath(id),
        undefined,
        'GET',
        signal
      );
      return value.catalog;
    },
    enabled: needed,
  });

  const retry = () => {
    void query.refetch();
  };
  if (!connection) return { connection: undefined, loading: false, error: null, retry };
  if (listed)
    return { connection: { ...connection, catalog: listed }, loading: false, error: null, retry };
  const error = query.error ? toUiMessage(query.error) : null;
  return {
    connection: { ...connection, catalog: query.data ?? [] },
    loading: needed && !error && query.isPending,
    error,
    retry,
  };
}
